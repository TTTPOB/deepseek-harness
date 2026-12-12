import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import {
  openSearchDatabase, rebuildDocumentKeysBatch,
  SESSION_QUERY_SQLITE_KEYS_SCHEMA_VERSION, SESSION_QUERY_SQLITE_SCHEMA_VERSION,
} from '../src/schema.ts'

it('resumes copying sidecar rows after close, and never marks a partial copy ready', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-key-resume-'))
  const path = join(directory, 'derived.db')
  const keys = path + '.keys.db'
  try {
    let checkpoint: number
    {
      using db = await openSearchDatabase(path, 'wal', keys, 'fixture', 'normal')
      db.exec(`WITH RECURSIVE offsets(seq) AS (
        VALUES (0) UNION ALL SELECT seq + 1 FROM offsets WHERE seq < 3999
      ) INSERT INTO persisted_docs (text, session_id, seq, type, time, surface, codepoint_length)
        SELECT 'needle', 'session', seq, 'user/message', seq, 'current', 6 FROM offsets`)
      expect(rebuildDocumentKeysBatch(db)).toBe(false)
      expect(rebuildDocumentKeysBatch(db)).toBe(false)
      const state = db.prepare('SELECT main_generation, rebuild_cursor FROM keys.key_state').get()!
      expect(state.main_generation).toBeNull()
      checkpoint = Number(state.rebuild_cursor)
      expect(checkpoint).toBeGreaterThan(0)
      expect(db.prepare('SELECT max(doc_rowid) AS cursor FROM keys.persisted_doc_keys').get()?.cursor).toBe(checkpoint)
    }
    {
      using db = await openSearchDatabase(path, 'wal', keys, 'fixture', 'normal')
      expect(rebuildDocumentKeysBatch(db)).toBe(false)
      expect(db.prepare('SELECT rebuild_cursor FROM keys.key_state').get()?.rebuild_cursor).toBeGreaterThan(checkpoint)
      let finished = false
      for (let i = 0; i < 10 && !finished; i++) finished = rebuildDocumentKeysBatch(db)
      expect(finished).toBe(true)
      const indexed = db.prepare('SELECT doc_rowid, session_id, seq FROM keys.persisted_doc_keys ORDER BY doc_rowid').all()
      const expected = db.prepare('SELECT rowid AS doc_rowid, session_id, seq FROM persisted_docs ORDER BY rowid').all()
      expect(indexed).toEqual(expected)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('uses NORMAL only in WAL and applies the policy to both attached files', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-sync-policy-'))
  const path = join(directory, 'derived.db')
  const keys = path + '.keys.db'
  try {
    const sync = new Map<string, unknown[]>()
    for (const [label, journal, synchronous] of [
      ['default', 'wal', undefined], ['wal-normal', 'wal', 'normal'], ['rollback-normal', 'delete', 'normal'],
    ] as const) {
      using db = await openSearchDatabase(path, journal, keys, 'fixture', synchronous)
      sync.set(label, ['main', 'keys'].map(schema => db.prepare(`PRAGMA ${schema}.synchronous`).get()?.synchronous))
    }
    expect(sync.get('rollback-normal')).toEqual(sync.get('default'))
    expect(sync.get('wal-normal')?.[0]).toBe(sync.get('wal-normal')?.[1])
    expect(sync.get('wal-normal')).not.toEqual(sync.get('default'))
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

async function filledIndex(path: string, keys: string): Promise<void> {
  using db = await openSearchDatabase(path, 'wal', keys, 'fixture', 'normal')
  db.exec(`WITH RECURSIVE offsets(seq) AS (
    VALUES (0) UNION ALL SELECT seq + 1 FROM offsets WHERE seq < 3999
  ) INSERT INTO persisted_docs (text, session_id, seq, type, time, surface, codepoint_length)
    SELECT 'needle ' || hex(randomblob(256)), 'session', seq, 'user/message', seq, 'current', 519 FROM offsets`)
  while (!rebuildDocumentKeysBatch(db)) { /* copy every key row */ }
}

it('recreates both files and releases their space when the schema version or fingerprint differs', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-reset-'))
  const path = join(directory, 'derived.db')
  const keys = path + '.keys.db'
  try {
    for (const change of ['version', 'fingerprint'] as const) {
      await filledIndex(path, keys)
      const before = { main: (await stat(path)).size, keys: (await stat(keys)).size }
      if (change === 'version') {
        const raw = new DatabaseSync(path)
        raw.exec(`PRAGMA user_version = ${SESSION_QUERY_SQLITE_SCHEMA_VERSION + 1}`)
        raw.close()
      }
      {
        using db = await openSearchDatabase(path, 'wal', keys, change === 'fingerprint' ? 'changed' : 'fixture', 'normal')
        expect(db.prepare('SELECT count(*) AS n FROM persisted_docs').get()?.n).toBe(0)
        expect(db.prepare('SELECT count(*) AS n FROM keys.persisted_doc_keys').get()?.n).toBe(0)
        expect(db.prepare('SELECT main_generation FROM keys.key_state').get()?.main_generation).toBeNull()
      }
      expect((await stat(path)).size).toBeLessThan(before.main / 10)
      expect((await stat(keys)).size).toBeLessThan(before.keys / 2)
      await rm(path); await rm(keys)
    }
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it.each([9, 10])('rebuilds a v%i index without origins even when the content policy matches', async version => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-origin-reset-'))
  const path = join(directory, 'derived.db')
  const keys = path + '.keys.db'
  try {
    {
      using db = await openSearchDatabase(path, 'wal', keys, 'fixture')
      db.exec(`ALTER TABLE persisted_sessions DROP COLUMN origin;
        PRAGMA user_version = ${version};
        INSERT INTO persisted_sessions (id, version, created_at, revision, generation) VALUES ('original', 4, 100, 'unchanged', 7);
        INSERT INTO persisted_docs (rowid, text, session_id, seq, type, time, surface, codepoint_length)
          VALUES (42, 'needle', 'original', 3, 'user/message', 101, 'current', 6);
        INSERT INTO keys.persisted_doc_keys VALUES (42, 'original', 3)`)
      if (version === 9) db.exec('ALTER TABLE persisted_sessions DROP COLUMN title_json; ALTER TABLE persisted_sessions DROP COLUMN title_known')
    }
    using db = await openSearchDatabase(path, 'wal', keys, 'fixture')
    expect(db.prepare('SELECT origin FROM persisted_sessions').all()).toEqual([])
    expect(db.prepare('SELECT rowid FROM persisted_docs').all()).toEqual([])
    expect(db.prepare('SELECT doc_rowid FROM keys.persisted_doc_keys').all()).toEqual([])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

it('recreates only the sidecar for an unrecognized sidecar version', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-keys-reset-'))
  const path = join(directory, 'derived.db')
  const keys = path + '.keys.db'
  try {
    await filledIndex(path, keys)
    const before = (await stat(keys)).size
    const raw = new DatabaseSync(keys)
    raw.exec(`PRAGMA user_version = ${SESSION_QUERY_SQLITE_KEYS_SCHEMA_VERSION + 1}`)
    raw.close()
    {
      using db = await openSearchDatabase(path, 'wal', keys, 'fixture', 'normal')
      expect(db.prepare('SELECT count(*) AS n FROM persisted_docs').get()?.n).toBe(4000)
      expect(db.prepare('SELECT count(*) AS n FROM keys.persisted_doc_keys').get()?.n).toBe(0)
    }
    expect((await stat(keys)).size).toBeLessThan(before / 2)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
