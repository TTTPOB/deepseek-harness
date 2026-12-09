import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import {
  openSearchDatabase, rebuildDocumentKeysBatch,
  SESSION_QUERY_SQLITE_APPLICATION_ID, SESSION_QUERY_SQLITE_KEYS_APPLICATION_ID,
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

it('migrates a v9 index without resetting its FTS rows, generation, or sidecar', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-title-migration-'))
  const path = join(directory, 'derived.db')
  const keys = path + '.keys.db'
  try {
    {
      using db = new DatabaseSync(path)
      db.prepare('ATTACH DATABASE ? AS keys').run(keys)
      db.exec(`
        PRAGMA application_id = ${SESSION_QUERY_SQLITE_APPLICATION_ID};
        PRAGMA user_version = 9;
        PRAGMA keys.application_id = ${SESSION_QUERY_SQLITE_KEYS_APPLICATION_ID};
        PRAGMA keys.user_version = 2;
        CREATE TABLE search_state (
          singleton INTEGER PRIMARY KEY CHECK (singleton = 1), global_generation INTEGER NOT NULL, content_fingerprint TEXT NOT NULL
        ) STRICT;
        CREATE TABLE persisted_sessions (
          id TEXT PRIMARY KEY, version INTEGER NOT NULL, created_at INTEGER NOT NULL, cwd TEXT, parent_session TEXT,
          seed_length INTEGER, delegation_depth INTEGER, agent_preset TEXT, revision TEXT NOT NULL, generation INTEGER NOT NULL
        ) STRICT;
        CREATE VIRTUAL TABLE persisted_docs USING fts5(text, session_id UNINDEXED, seq UNINDEXED, type UNINDEXED,
          time UNINDEXED, surface UNINDEXED, codepoint_length UNINDEXED, tokenize = 'unicode61');
        CREATE TABLE keys.persisted_doc_keys (doc_rowid INTEGER PRIMARY KEY, session_id TEXT NOT NULL, seq INTEGER NOT NULL) STRICT;
        CREATE INDEX keys.persisted_doc_keys_session ON persisted_doc_keys(session_id);
        CREATE TABLE keys.key_state (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), main_generation INTEGER,
          rebuild_generation INTEGER, rebuild_cursor INTEGER) STRICT;
        INSERT INTO search_state VALUES (1, 8, 'fixture');
        INSERT INTO persisted_sessions (id, version, created_at, cwd, revision, generation)
          VALUES ('original', 5, 100, '/example', 'revision9', 7);
        INSERT INTO persisted_docs (rowid, text, session_id, seq, type, time, surface, codepoint_length)
          VALUES (42, 'needle', 'original', 3, 'user/message', 101, 'current', 6);
        INSERT INTO keys.persisted_doc_keys VALUES (42, 'original', 3);
        INSERT INTO keys.key_state VALUES (1, 8, NULL, NULL);
      `)
    }
    const before = await Promise.all([stat(path), stat(keys)])
    using db = await openSearchDatabase(path, 'wal', keys, 'fixture')
    expect(db.prepare('PRAGMA user_version').get()).toEqual({ user_version: 10 })
    expect(db.prepare('SELECT * FROM search_state').get()).toEqual({ singleton: 1, global_generation: 8, content_fingerprint: 'fixture' })
    expect(db.prepare('SELECT id, cwd, revision, generation, title_json, title_known FROM persisted_sessions').get()).toEqual({
      id: 'original', cwd: '/example', revision: 'revision9', generation: 7, title_json: null, title_known: 0,
    })
    expect(db.prepare("SELECT rowid, text FROM persisted_docs WHERE persisted_docs MATCH 'needle'").get()).toEqual({ rowid: 42, text: 'needle' })
    expect(db.prepare('SELECT * FROM keys.persisted_doc_keys').all()).toEqual([{ doc_rowid: 42, session_id: 'original', seq: 3 }])
    expect(db.prepare('SELECT main_generation FROM keys.key_state').get()).toEqual({ main_generation: 8 })
    expect(rebuildDocumentKeysBatch(db)).toBe(true)
    const after = await Promise.all([stat(path), stat(keys)])
    expect(after.map(file => file.ino)).toEqual(before.map(file => file.ino))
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
