import { createDetachedSession, prepareStoredSession, createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { ContextFormed } from '@deepseek-ai/dsh-llm'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import { DatabaseSync } from 'node:sqlite'
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { buildSessionHeader, SessionLogOffset, SessionSeq, SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { setTimeout as delay } from 'node:timers/promises'
import { monitorEventLoopDelay } from 'node:perf_hooks'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import type { Session, SessionEvent, SessionHeader, SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import SessionPersistence, {
  SessionPersistenceNotFoundError,
  type SessionPersistenceRevision,
  SessionReadOnlyError,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionAccess,
  SessionHandle,
  SessionHandleReadOptions,
  SessionHandleReadResult,
  SessionPersistenceListOptions,
  SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQueryEngine, {
  SESSION_QUERY_SQLITE_DEFAULT_MAX_INDEXED_SESSION_BYTES,
  SESSION_QUERY_SQLITE_KEYS_APPLICATION_ID,
  SESSION_QUERY_SQLITE_KEYS_SCHEMA_VERSION,
  SESSION_QUERY_SQLITE_SCHEMA_VERSION,
} from '@deepseek-ai/dsh-session-query-sqlite'
import {
  SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY,
  SessionQueryError,
  type SessionSearchCursor,
  type SessionQueryErrorCode,
} from '@deepseek-ai/dsh-session-query'

declare module '@deepseek-ai/dsh-llm' {
  interface MessageSourceMap {
    'test': { kind: 'test' } & ContextFormed
  }
}

import { generationLogPath } from '../../../session/session-persistence-jsonl/src/format.ts'

const contexts = new Set<Context>()
const temporaryDirectories: string[] = []

afterEach(async () => {
  for (const ctx of contexts) await ctx.fiber.dispose()
  contexts.clear()
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

async function temporaryPath(name = 'search.db'): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-search-'))
  temporaryDirectories.push(directory)
  return join(directory, name)
}

function header(id: string, createdAt = 1, extra: Partial<SessionHeader> = {}): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id: brandString<SessionId>(id), createdAt, isSeeded: false, ...extra }
}

function messageEvents(text: string, time = 1): SessionEvent[] {
  return [{
    type: 'user/message',
    seq: SessionSeq(0),
    time,
    data: createUserMessage({
      content: [{ type: 'text', text }], source: { kind: 'user' },
    }),
    surfaceOp: 'append',
  }]
}

function expectCode(code: SessionQueryErrorCode): Error {
  return expect.objectContaining({ code }) as Error
}

class TestHandle implements SessionHandle {
  readonly inheritedEventCount = SessionLogOffset(0)

  constructor(
    readonly id: SessionIdType,
    readonly header: SessionHeader,
    readonly access: SessionAccess,
  ) {}

  async read(_offset = 0, _length?: number, options?: SessionHandleReadOptions): Promise<SessionHandleReadResult> {
    TestPersistence.reads.set(this.id, (TestPersistence.reads.get(this.id) ?? 0) + 1)
    TestPersistence.readSignals.push(options?.signal)
    if (TestPersistence.failure !== undefined) throw TestPersistence.failure
    const entry = TestPersistence.entries.get(this.id)
    if (entry === undefined) throw new SessionPersistenceNotFoundError(this.id)
    await TestPersistence.readEffect?.(entry, options?.signal)
    TestPersistence.readEffect = undefined
    return { eventState: 'detached', events: structuredClone(entry.events) }
  }

  append(events: readonly SessionEvent[]): Promise<void> {
    if (this.access === 'read') return Promise.reject(new SessionReadOnlyError(this.id, 'append'))
    const entry = TestPersistence.entries.get(this.id)
    if (entry === undefined) return Promise.reject(new SessionPersistenceNotFoundError(this.id))
    entry.events.push(...structuredClone(events))
    TestPersistence.revisions.set(this.id, ++TestPersistence.nextRevision)
    return Promise.resolve()
  }

  flush(): Promise<void> {
    if (this.access === 'read') return Promise.reject(new SessionReadOnlyError(this.id, 'flush'))
    return Promise.resolve()
  }

  close(): Promise<void> {
    return Promise.resolve()
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.close()
  }
}

class TestPersistence extends SessionPersistence {
  static entries = new Map<SessionIdType, { meta: SessionHeader; events: SessionEvent[] }>()
  static revisions = new Map<SessionIdType, number>()
  static sizes = new Map<SessionIdType, number>()
  static nextRevision = 0
  static reads = new Map<SessionIdType, number>()
  static readSignals: Array<AbortSignal | undefined> = []
  static listSignals: Array<AbortSignal | undefined> = []
  static readEffect: ((
    entry: { meta: SessionHeader; events: SessionEvent[] },
    signal?: AbortSignal,
  ) => void | Promise<void>) | undefined
  static listGate: Promise<void> | undefined
  static listStarted: (() => void) | undefined
  static listEffect: ((signal?: AbortSignal) => void | Promise<void>) | undefined
  static listOverride: (() => SessionPersistenceSnapshot[]) | undefined
  static failure: unknown

  static reset(entries: readonly { meta: SessionHeader; events: SessionEvent[] }[] = []): void {
    this.entries = new Map()
    this.revisions = new Map()
    this.sizes = new Map()
    this.reads = new Map()
    this.readSignals = []
    this.listSignals = []
    this.readEffect = undefined
    for (const entry of entries) this.set(entry)
    this.listGate = undefined
    this.listStarted = undefined
    this.listEffect = undefined
    this.listOverride = undefined
    this.failure = undefined
  }

  static set(entry: { meta: SessionHeader; events: SessionEvent[] }): void {
    this.entries.set(entry.meta.id, structuredClone(entry))
    this.revisions.set(entry.meta.id, ++this.nextRevision)
  }

  create(header: SessionHeader): Promise<SessionHandle> {
    TestPersistence.set({ meta: header, events: [] })
    return Promise.resolve(new TestHandle(header.id, structuredClone(header), 'write'))
  }

  // Appends are durable on resolution here; nothing buffers, so the service-wide flush is a no-op.
  async flush(): Promise<void> {}

  open(id: SessionIdType, access: SessionAccess): Promise<SessionHandle> {
    const entry = TestPersistence.entries.get(id)
    if (entry === undefined) return Promise.reject(new SessionPersistenceNotFoundError(id))
    return Promise.resolve(new TestHandle(id, structuredClone(entry.meta), access))
  }

  stat(id: SessionIdType): Promise<SessionPersistenceSnapshot | undefined> {
    const entry = TestPersistence.entries.get(id)
    if (entry === undefined) return Promise.resolve(undefined)
    return Promise.resolve({
      header: structuredClone(entry.meta),
      revision: brandString<SessionPersistenceRevision>(`test:${TestPersistence.revisions.get(id)}`),
      ...TestPersistence.sizes.has(id) ? { sizeBytes: TestPersistence.sizes.get(id)! } : {},
    })
  }

  async list(options?: SessionPersistenceListOptions): Promise<readonly SessionPersistenceSnapshot[]> {
    TestPersistence.listSignals.push(options?.signal)
    TestPersistence.listStarted?.()
    await TestPersistence.listGate
    if (TestPersistence.failure !== undefined) throw TestPersistence.failure
    const snapshots = TestPersistence.listOverride?.()
      ?? [...TestPersistence.entries.values()].map((entry) => {
        const sizeBytes = TestPersistence.sizes.get(entry.meta.id)
        return {
          header: structuredClone(entry.meta),
          revision: brandString<SessionPersistenceRevision>(`test:${TestPersistence.revisions.get(entry.meta.id)}`),
          ...sizeBytes === undefined ? {} : { sizeBytes },
        }
      })
    await TestPersistence.listEffect?.(options?.signal)
    return snapshots
  }
}

function toolResult(seq: number, text: string, callId = brandString<ToolCallId>(`result-${seq}`)): SessionEvent<'tool/result'> {
  return {
    type: 'tool/result', seq: SessionSeq(seq), time: seq, surfaceOp: 'append',
    data: { turn: 1, step: 1, message: createToolResultMessage({
      callId, content: [{ type: 'text', text }], isError: false,
    }) },
  }
}

async function liveContext(config: ConstructorParameters<typeof SqliteSessionQueryEngine>[1] = { path: ':memory:' }): Promise<Context> {
  const ctx = new Context()
  contexts.add(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SqliteSessionQueryEngine, config)
  return ctx
}

/**
 * Store a Session through the mounted provider and persistence backend without leaving it live: create the
 * data, prepare the Session so construction appends its `session/end-seed` marker, flush the seed and marker
 * to the backend, and close the write handle.
 * @param ctx - test context with `sessions`, `sessionData`, and `sessionPersistence` mounted.
 * @param header - the stored header.
 * @param seed - replay events copied into the stored log.
 */
async function storeSession(ctx: Context, header: SessionHeader, seed: readonly SessionEvent[]): Promise<void> {
  const data = await ctx.sessionData.create(header, { seed })
  try {
    prepareStoredSession(ctx, data, { mode: 'create' })
    await data.flush()
  } finally {
    await data.close()
  }
}

/**
 * Resume the stored Session `id` through the mounted provider as the agent loop does: open a write handle,
 * prepare the Session in restore mode, flush the resume marker, then enter and announce it. The live log
 * continues the stored one, so every later append is newer than the indexed row. The caller detaches
 * explicitly; the data closes when `ctx` unloads.
 * @param ctx - test context with `sessions`, `sessionData`, and `sessionPersistence` mounted.
 * @param id - the stored Session to attach.
 * @returns the live Session and its detach capability.
 */
async function resumeStoredSession(ctx: Context, id: SessionIdType): Promise<{ session: Session; detach: () => void }> {
  const data = await ctx.sessionData.open(id, { mode: 'write' })
  let session: Session
  try {
    session = prepareStoredSession(ctx, data, { mode: 'restore' })
    await data.flush()
  } catch (error: unknown) {
    await data.close().catch((_closeError: unknown) => {
      // The preparation or flush failure stays primary when releasing the unreleased data also fails.
    })
    throw error
  }
  const detach = ctx.sessions.enter(session)
  ctx.sessions.announce(session)
  ctx.effect(() => () => data.close(), 'sqlite.spec resumeStoredSession()')
  return { session, detach }
}

async function retryWarming<T>(operation: () => Promise<T>): Promise<T> {
  const deadline = performance.now() + 15_000
  for (;;) {
    try { return await operation() } catch (error: unknown) {
      if (!(error instanceof SessionQueryError) || error.code !== 'SESSION_QUERY_INDEX_WARMING' || performance.now() >= deadline) throw error
      await delay(10)
    }
  }
}

function searchSessions(ctx: Context, ...args: Parameters<Context['sessionQuery']['searchSessions']>) {
  return retryWarming(() => ctx.sessionQuery.searchSessions(...args))
}

function sessionIds(...values: SessionId[]) {
  return [{ kind: 'id' as const, values }]
}

function searchEvents(ctx: Context, ...args: Parameters<Context['sessionQuery']['searchEvents']>) {
  return retryWarming(() => ctx.sessionQuery.searchEvents(...args))
}

async function notifyStored(ctx: Context, meta: SessionHeader): Promise<void> {
  // A lifecycle notification neither reads nor mutates the backend under test.
  const source = new Context()
  try {
    await source.plugin(PersistedSessionDataService)
    const session = await createDetachedSession(source, { id: meta.id, header: meta })
    const detach = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    detach()
  } finally {
    await source.fiber.dispose()
  }
}

describe('SQLite session search', () => {
  it('defaults and validates opening policy and persisted inspection concurrency through its Cordis config', async () => {
    const defaultCtx = await liveContext()
    expect((defaultCtx.sessionQuery as SqliteSessionQueryEngine).config.openAt).toBe('startup')
    expect((defaultCtx.sessionQuery as SqliteSessionQueryEngine).config.persistedReadConcurrency)
      .toBe(SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY)

    const configuredValue = 2
    const configured = new SqliteSessionQueryEngine.Config({
      path: ':memory:',
      openAt: 'first-search',
      persistedReadConcurrency: configuredValue,
    })
    expect(configured.openAt).toBe('first-search')
    expect(configured.persistedReadConcurrency).toBe(configuredValue)
    const configuredCtx = await liveContext(configured)
    expect((configuredCtx.sessionQuery as SqliteSessionQueryEngine).config.persistedReadConcurrency)
      .toBe(configuredValue)
    expect((defaultCtx.sessionQuery as SqliteSessionQueryEngine).config.maxIndexedSessionBytes)
      .toBe(SESSION_QUERY_SQLITE_DEFAULT_MAX_INDEXED_SESSION_BYTES)
    expect(new SqliteSessionQueryEngine.Config({ path: ':memory:', maxIndexedSessionBytes: 7 })
      .maxIndexedSessionBytes).toBe(7)
    for (const maxIndexedSessionBytes of [0, -1, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => new SqliteSessionQueryEngine.Config({
        path: ':memory:',
        maxIndexedSessionBytes,
      })).toThrow()
    }

    for (const persistedReadConcurrency of [0, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => new SqliteSessionQueryEngine.Config({
        path: ':memory:',
        persistedReadConcurrency,
      })).toThrow()
    }
    expect(() => new SqliteSessionQueryEngine.Config({
      path: ':memory:',
      openAt: 'later' as never,
    })).toThrow()
    for (const invalid of [0, -1, 0.5, 2 ** 31]) {
      expect(() => new SqliteSessionQueryEngine.Config({ path: ':memory:', flushIntervalMs: invalid })).toThrow()
    }
    for (const invalid of [0, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => new SqliteSessionQueryEngine.Config({ path: ':memory:', batchMaxEvents: invalid })).toThrow()
    }
    for (const warmupWaitMs of [-1, 0.5, 2 ** 31]) {
      expect(() => new SqliteSessionQueryEngine.Config({ path: ':memory:', warmupWaitMs })).toThrow()
    }
  })

  it('mounts and disposes first-search mode without opening its database', async () => {
    const path = await temporaryPath('unopened.db')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const search = await ctx.plugin(SqliteSessionQueryEngine, {
      path,
      openAt: 'first-search',
    })

    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
    await search.dispose()
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })

  it('refuses search in never mode while inherited reads and traces keep working', async () => {
    const path = await temporaryPath('never-mode.db')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const search = await ctx.plugin(SqliteSessionQueryEngine, { path, openAt: 'never' })
    const service = ctx.sessionQuery as SqliteSessionQueryEngine
    expect(service.config.openAt).toBe('never')

    const parent = brandString<SessionId>('never-parent')
    const child = brandString<SessionId>('never-child')
    await createLiveSession(ctx, { id: parent, seed: messageEvents('never opened needle'), meta: { createdAt: 10 } })
    await createLiveSession(ctx, { id: child, meta: { parentSession: parent, createdAt: 20 } })

    await expect(service.searchSessions({ query: 'needle' }))
      .rejects.toThrow(expectCode('SESSION_QUERY_SEARCH_DISABLED'))
    await expect(service.searchEvents({ sessionFilters: sessionIds(parent), query: 'needle' }))
      .rejects.toThrow(expectCode('SESSION_QUERY_SEARCH_DISABLED'))

    expect((await service.listSessions()).map(record => record.header.id).sort())
      .toEqual([child, parent])
    const lineage = await service.traceSession(parent)
    expect(lineage.complete).toBe(true)
    expect(lineage.descendants.map(node => node.session.header.id)).toEqual([child])

    // The disabled index never touches the filesystem, in mount, use, or disposal.
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
    await search.dispose()
    await expect(stat(path)).rejects.toMatchObject({ code: 'ENOENT' })
  })



  it('searches two-character Unicode61 tokens in live-only sessions', async () => {
    const ctx = await liveContext({ path: ':memory:', snippetChars: 20 })
    const session = await createLiveSession(ctx, {
      id: brandString<SessionId>('live'),
      seed: messageEvents('inherited context'),
      inheritedEventCount: SessionLogOffset(1),
      // agentPreset rides along: the index rebuilds the header a caller reads,
      // and a session listed under the wrong composition is a lie about what it
      // ran. The full-header comparison below is what pins every column.
      meta: { cwd: '/work', createdAt: 10, isSeeded: true, delegationDepth: 2, agentPreset: 'minimal' },
    })
    session.append(
      'user/message',
      createUserMessage({
        content: [{ type: 'text', text: 'An AI helper' }], source: { kind: 'user' },
      }),
      { surfaceOp: 'append' },
    )

    await expect(searchEvents(ctx, { sessionFilters: sessionIds(session.id), query: 'AI' }))
      .resolves.toMatchObject({
        items: [{ session: session.header, sessionId: session.id, seq: SessionSeq(2), snippet: 'An AI helper' }],
      })
    await expect(searchSessions(ctx, { query: 'AI' }))
      .resolves.toMatchObject({ items: [{ header: session.header, live: true, persisted: false }] })
  })

  it('excludes assistant reasoning while indexing visible answer text', async () => {
    const ctx = await liveContext()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('reasoning') })
    session.append(
      'assistant/message',
      {
        stream: [],
        turn: 1,
        step: 1,
        message: createAssistantMessage({
          content: [
            { type: 'reasoning', text: 'private-chain-marker' },
            { type: 'text', text: 'visible-answer-marker' },
          ],
          source: { provider: 'mock', model: 'mock' },
        }),
      },
      { surfaceOp: 'append' },
    )

    await expect(searchSessions(ctx, { query: 'private-chain-marker' }))
      .resolves.toEqual({ items: [] })
    await expect(searchSessions(ctx, { query: 'visible-answer-marker' }))
      .resolves.toMatchObject({
        items: [{
          header: { id: session.id },
          bestMatch: { snippet: 'visible-answer-marker' },
        }],
      })
  })

  it('searches all surfaces by default and applies metadata before ranking', async () => {
    const ctx = await liveContext({
      path: ':memory:', defaultLimit: 10, maxLimit: 20, indexedUserMessageSourceKinds: ['user', 'test'],
    })
    const parent = brandString<SessionId>('parent')
    const events: SessionEvent[] = [
      { type: 'user/message', seq: SessionSeq(0), time: 10, data: createUserMessage({
        content: [{ type: 'text', text: 'needle original' }], source: { kind: 'user' },
      }), surfaceOp: 'append' },
      {
        type: 'assistant/attempt',
        seq: SessionSeq(1),
        time: 11,
        data: {
          turn: 1,
          step: 1,
          stream: [{ type: 'text-chunks', time0: 11, index: 0, dt: [], texts: ['needle raw'] }],
        },
      },
      { type: 'user/message', seq: SessionSeq(2), time: 12, data: createUserMessage({
        content: [{ type: 'text', text: 'needle summary' }], source: { kind: 'test' },
      }), surfaceOp: { op: 'replace', startSeq: SessionSeq(0), endSeq: SessionSeq(0) }, sourceEventSeqs: [SessionSeq(0)] },
      { type: 'turn/end', seq: SessionSeq(3), time: 13, data: { turn: 1, reason: { kind: 'error', error: { message: 'needle failure', code: 'UNKNOWN' } } } },
    ]
    await createLiveSession(ctx, { id: brandString<SessionId>('a'), seed: events, meta: { cwd: '/a', parentSession: parent, createdAt: 20 } })
    await createLiveSession(ctx, { id: brandString<SessionId>('b'), seed: messageEvents('needle peer', 12), meta: { createdAt: 20 } })

    const all = await searchEvents(ctx, { sessionFilters: sessionIds(brandString<SessionId>('a')), query: 'needle' })
    expect(new Set(all.items.map(item => item.surface))).toEqual(new Set(['current', 'shadowed', 'log-only']))
    await expect(searchEvents(ctx, {
      sessionFilters: sessionIds(brandString<SessionId>('a')),
      query: 'needle',
      filters: [
        { kind: 'seq', from: 2, to: 2 },
        { kind: 'time', from: 12, to: 12 },
        { kind: 'type', values: ['user/message'] },
        { kind: 'surface', values: ['current'] },
      ],
    })).resolves.toMatchObject({ items: [{ seq: SessionSeq(2), surface: 'current' }] })

    const grouped = await searchSessions(ctx, {
      query: 'needle',
      sessionFilters: [
        { kind: 'id', values: [brandString<SessionId>('a')] },
        { kind: 'cwd', values: ['/a'] },
        { kind: 'created-at', from: 20, to: 20 },
        { kind: 'parent', values: [parent] },
        { kind: 'availability', values: ['live'] },
      ],
      eventFilters: [{ kind: 'surface', values: ['shadowed'] }],
    })
    expect(grouped.items).toHaveLength(1)
    expect(grouped.items[0]).toMatchObject({
      header: { id: brandString<SessionId>('a'), cwd: '/a', parentSession: parent },
      live: true,
      persisted: false,
      bestMatch: { seq: SessionSeq(0), surface: 'shadowed' },
    })
  })

  it('searches at the supported FTS5 outer-predicate boundary in both scopes', async () => {
    const ctx = await liveContext()
    const session = await createLiveSession(ctx, {
      id: brandString<SessionId>('predicate-boundary'),
      seed: messageEvents('needle'),
      meta: { cwd: '/work' },
    })
    const sessionFilters = Array.from(
      { length: 14 },
      () => ({ kind: 'cwd' as const, values: ['/work', null] }),
    )
    const eventFilters = Array.from(
      { length: 13 },
      () => ({ kind: 'type' as const, values: ['user/message' as const] }),
    )

    await expect(searchSessions(ctx, { query: 'needle', sessionFilters }))
      .resolves.toMatchObject({ items: [{ header: { id: session.id } }] })
    await expect(searchEvents(ctx, {
      sessionFilters: sessionIds(session.id),
      query: 'needle',
      filters: eventFilters,
    })).resolves.toMatchObject({ items: [{ sessionId: session.id, seq: SessionSeq(0) }] })
  })

  it('rejects unsupported FTS5 outer-predicate counts with typed errors', async () => {
    const ctx = await liveContext()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('predicate-limit'), seed: messageEvents('needle') })
    const sessionFilters = Array.from(
      { length: 1_100 },
      () => ({ kind: 'id' as const, values: [session.id] }),
    )
    const eventFilters = Array.from(
      { length: 1_100 },
      () => ({ kind: 'type' as const, values: ['user/message' as const] }),
    )

    await expect(searchSessions(ctx, { query: 'needle', sessionFilters }))
      .rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    await expect(searchEvents(ctx, {
      sessionFilters: sessionIds(session.id),
      query: 'needle',
      filters: eventFilters,
    })).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    await expect(searchSessions(ctx, {
      query: 'needle',
      sessionFilters: sessionFilters.slice(0, 7),
      eventFilters: eventFilters.slice(0, 8),
    })).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    await expect(searchEvents(ctx, {
      sessionFilters: sessionIds(session.id),
      query: 'needle',
      filters: eventFilters.slice(0, 14),
    })).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
  })

  it('uses literal phrase tokens, stable ties, and bounded Unicode snippets', async () => {
    const ctx = await liveContext({ path: ':memory:', defaultLimit: 10, maxLimit: 10, snippetChars: 5 })
    await createLiveSession(ctx, { id: brandString<SessionId>('a'), seed: messageEvents('😀😀 alpha beta BRAID 😀😀', 10), meta: { createdAt: 1 } })
    await createLiveSession(ctx, { id: brandString<SessionId>('b'), seed: messageEvents('alpha beta', 10), meta: { createdAt: 1 } })
    await createLiveSession(ctx, { id: brandString<SessionId>('c'), seed: messageEvents('alpha middle beta', 10), meta: { createdAt: 1 } })
    await createLiveSession(ctx, { id: brandString<SessionId>('d'), seed: messageEvents('alpha beta', 10), meta: { createdAt: 1 } })
    await createLiveSession(ctx, { id: brandString<SessionId>('operator'), seed: messageEvents('needle OR absent', 10), meta: { createdAt: 1 } })
    await createLiveSession(ctx, { id: brandString<SessionId>('only'), seed: messageEvents('needle only', 10), meta: { createdAt: 1 } })
    await createLiveSession(ctx, { id: brandString<SessionId>('quote'), seed: messageEvents('say "needle" exactly', 10), meta: { createdAt: 1 } })

    const phrase = await searchSessions(ctx, { query: '"alpha beta"' })
    expect(phrase.items.map(item => item.header.id)).toEqual([brandString<SessionId>('b'), brandString<SessionId>('d'), brandString<SessionId>('a')])
    expect(phrase.items.every(item => Array.from(item.bestMatch.snippet).length <= 5)).toBe(true)
    await expect(searchSessions(ctx, { query: 'AI' })).resolves.toEqual({ items: [] })
    await expect(searchSessions(ctx, { query: '"needle OR absent"' }))
      .resolves.toMatchObject({ items: [{ header: { id: brandString<SessionId>('operator') } }] })
    await expect(searchSessions(ctx, { query: 'say "needle"' }))
      .resolves.toMatchObject({ items: [{ header: { id: brandString<SessionId>('quote') } }] })
    await expect(searchSessions(ctx, { query: '*' })).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_QUERY'))
  })

  it('matches nonadjacent terms in the same event, honors OR, and excludes phrase and group matches', async () => {
    const ctx = await liveContext()
    const a = await createLiveSession(ctx, { id: brandString<SessionId>('and-alpha'), seed: messageEvents('beta middle alpha', 20) })
    const b = await createLiveSession(ctx, { id: brandString<SessionId>('and-beta'), seed: messageEvents('alpha gamma red blue', 20) })
    await createLiveSession(ctx, { id: brandString<SessionId>('or-only'), seed: messageEvents('gamma only', 20) })
    await createLiveSession(ctx, { id: brandString<SessionId>('split'), seed: [
      ...messageEvents('alpha only', 10),
      { ...messageEvents('beta only', 20)[0]!, seq: SessionSeq(1) },
    ] })
    const query = 'alpha beta OR gamma'
    const matched = await searchEvents(ctx, { query })
    expect(new Set(matched.items.map(hit => hit.sessionId))).toEqual(new Set([a.id, b.id]))
    expect(matched.items.find(hit => hit.sessionId === a.id)?.snippet).toBe('beta middle alpha')
    for (const exclusion of ['-"red blue"', '-(red blue)']) {
      const page = await searchSessions(ctx, { query: query + ' ' + exclusion })
      expect(page.items.map(hit => hit.header.id)).toEqual([a.id])
    }
  })

  it('refreshes each selected session and all remaining dirty sessions for corpus event searches', async () => {
    const ctx = await liveContext()
    const create = (id: string, cwd: string) => createLiveSession(ctx, { id: brandString<SessionId>(id),
      seed: messageEvents('initial'), meta: { cwd },
    })
    const one = await create('multi-one', '/work')
    const two = await create('multi-two', '/work')
    const outside = await create('multi-outside', '/elsewhere')
    const query = 'alpha beta'
    expect((await searchEvents(ctx, { query })).items).toEqual([])
    for (const session of [one, two, outside]) session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'alpha bridge beta' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    const narrowed = await searchEvents(ctx, { query, sessionFilters: sessionIds(two.id, one.id, brandString<SessionId>('absent')) })
    expect(new Set(narrowed.items.map(hit => hit.session))).toEqual(new Set([one.header, two.header]))
    const all = await searchEvents(ctx, { query })
    expect(new Set(all.items.map(hit => hit.sessionId))).toEqual(new Set([one.id, two.id, outside.id]))
    const intersection = await searchEvents(ctx, { query, sessionFilters: [
      ...sessionIds(two.id, outside.id), { kind: 'cwd', values: ['/work'] },
    ] })
    expect(intersection.items.map(hit => hit.sessionId)).toEqual([two.id])
  })

  it('counts overlapping phrase occurrences for BM25 while preserving sanitized snippets', async () => {
    const persisted = header('disjoint')
    TestPersistence.reset([{ meta: persisted, events: messageEvents('alpha alpha gap alpha alpha', 10) }])
    const ctx = await liveContext({ path: ':memory:', snippetChars: 100 })
    await ctx.plugin(TestPersistence)
    await createLiveSession(ctx, { id: brandString<SessionId>('overlap'),
      seed: messageEvents('alpha alpha alpha', 10),
    })
    await createLiveSession(ctx, { id: brandString<SessionId>('markers'),
      seed: messageEvents('alpha alpha ﷐﷑', 10),
    })
    const page = await searchSessions(ctx, { query: '"alpha alpha"' })
    expect(page.items.map(item => [item.header.id, item.bestMatch.snippet])).toEqual([
      [brandString<SessionId>('overlap'), 'alpha alpha alpha'],
      [persisted.id, 'alpha alpha gap alpha alpha'],
      [brandString<SessionId>('markers'), 'alpha alpha ��'],
    ])
    const events = await searchEvents(ctx, { sessionFilters: sessionIds(brandString<SessionId>('overlap')), query: '"alpha alpha"' })
    expect(events.items[0]?.snippet).toBe('alpha alpha alpha')
  })

  it('ranks live and persisted matches on one source-comparable contract', async () => {
    const persisted = header('z-persisted')
    TestPersistence.reset([
      { meta: persisted, events: messageEvents('needle needle', 10) },
      ...Array.from({ length: 12 }, (_, index) => ({
        meta: header(`filler-${index}`),
        events: messageEvents('needle', 10),
      })),
    ])
    const ctx = await liveContext()
    const persistence = await ctx.plugin(TestPersistence)
    await createLiveSession(ctx, {
      id: brandString<SessionId>('a-live'),
      seed: messageEvents('needle needle', 10),
      meta: { createdAt: persisted.createdAt },
    })

    const result = await searchSessions(ctx, {
      query: 'needle',
      sessionFilters: [{ kind: 'id', values: [brandString<SessionId>('a-live'), persisted.id] }],
    })
    expect(result.items.map(item => item.header.id)).toEqual([brandString<SessionId>('a-live'), persisted.id])
    await persistence.dispose()
  })

  it('positions snippets from FTS5 matches across diacritics and punctuation', async () => {
    const ctx = await liveContext({ path: ':memory:', snippetChars: 14 })
    const session = await createLiveSession(ctx, {
      id: brandString<SessionId>('snippet'),
      seed: messageEvents('long long long—café,\nnext value', 10),
    })

    const page = await searchEvents(ctx, { sessionFilters: sessionIds(session.id), query: 'CAFE' })
    expect(page.items).toHaveLength(1)
    expect(page.items[0]!.snippet).toContain('café')
    expect(page.items[0]!.snippet).toContain('—')
    expect(page.items[0]!.snippet).not.toContain('\n')
    expect(Array.from(page.items[0]!.snippet).length).toBeLessThanOrEqual(14)
  })

  it('continues both searches after live corpus changes and uses the newly ranked offset', async () => {
    const ctx = await liveContext({ path: ':memory:', defaultLimit: 1, maxLimit: 5 })
    const target = await createLiveSession(ctx, {
      id: brandString<SessionId>('target'),
      seed: [
        ...messageEvents('needle one', 10),
        { ...messageEvents('needle two', 11)[0]!, seq: SessionSeq(1) },
        { ...messageEvents('needle three', 12)[0]!, seq: SessionSeq(2) },
      ],
    })
    const other = await createLiveSession(ctx, { id: brandString<SessionId>('other'), seed: messageEvents('needle other', 10) })
    const sessions = { query: 'needle', limit: 1 }
    const events = { sessionFilters: sessionIds(target.id), ...sessions }
    const sessionPage = await searchSessions(ctx, sessions)
    const eventPage = await searchEvents(ctx, events)
    expect(sessionPage.items.map(item => item.header.id)).toEqual([target.id])
    expect(eventPage.items.map(item => item.seq)).toEqual([2])
    expect(sessionPage.nextCursor).toBeDefined()
    expect(eventPage.nextCursor).toBeDefined()

    other.append('turn/start', { turn: 1 })
    await expect(searchSessions(ctx, { ...sessions, cursor: sessionPage.nextCursor! }))
      .resolves.toMatchObject({ items: [{ header: { id: other.id } }] })

    const newest = await createLiveSession(ctx, { id: brandString<SessionId>('new-match'), seed: messageEvents('needle newest', 20) })
    expect((await searchSessions(ctx, sessions)).items.map(item => item.header.id)).toEqual([newest.id])
    await expect(searchSessions(ctx, { ...sessions, cursor: sessionPage.nextCursor! }))
      .resolves.toMatchObject({ items: [{ header: { id: target.id } }] })
    await expect(searchEvents(ctx, { ...events, cursor: eventPage.nextCursor! }))
      .resolves.toMatchObject({ items: [{ seq: 1 }] })

    const appended = target.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'needle four' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    expect((await searchEvents(ctx, events)).items[0]?.seq).toBe(appended.seq)
    await expect(searchEvents(ctx, { ...events, cursor: eventPage.nextCursor! }))
      .resolves.toMatchObject({ items: [{ seq: 2 }] })
  })

  it('searches at the parenthesis limit and rejects deeper queries before FTS5', async () => {
    const ctx = await liveContext()
    try {
      const session = await createLiveSession(ctx, { id: brandString<SessionId>('nested-query'), seed: messageEvents('alpha') })
      const alternating = Array.from({ length: 16 }).reduceRight<string>((rest, _, index) =>
        `alpha ${index % 2 === 0 ? 'AND' : 'OR'} (${rest})`, 'alpha AND alpha')
      const mixed = 'alpha missing OR ('.repeat(16) + 'alpha' + ') -excluded'.repeat(16)
      for (const query of [alternating, mixed]) {
        await expect(searchSessions(ctx, { query }))
          .resolves.toMatchObject({ items: [{ header: { id: session.id } }] })
      }
      for (const depth of [17, 40]) {
        await expect(searchSessions(ctx, { query: 'alpha ('.repeat(depth) + 'alpha' + ')'.repeat(depth) }))
          .rejects.toThrow(expectCode('SESSION_QUERY_INVALID_QUERY'))
      }
    } finally { await (ctx.sessionQuery as SqliteSessionQueryEngine).close() }
  })

  it('continues a compound event search across session ids and a dirty session', async () => {
    const ctx = await liveContext()
    try {
      const one = await createLiveSession(ctx, { id: brandString<SessionId>('compound-one'), seed: [
        ...messageEvents('alpha beta', 40),
        { ...messageEvents('alpha gamma', 20)[0]!, seq: SessionSeq(1) },
      ] })
      const two = await createLiveSession(ctx, { id: brandString<SessionId>('compound-two'), seed: [
        ...messageEvents('alpha gamma', 30),
        { ...messageEvents('alpha beta', 10)[0]!, seq: SessionSeq(1) },
      ] })
      await createLiveSession(ctx, { id: brandString<SessionId>('compound-excluded'), seed: messageEvents('alpha beta gamma', 100) })
      const request = { query: 'alpha beta OR gamma', sessionFilters: sessionIds(one.id, two.id) }
      const first = await searchEvents(ctx, { ...request, limit: 1 })
      const expected = [[one.id, 0], [two.id, 0], [one.id, 1], [two.id, 1]]
      const identity = (hit: { sessionId: SessionId; seq: number }) => [hit.sessionId, Number(hit.seq)]
      const collect = async (count: number) => {
        const hits = first.items.map(identity)
        let cursor = first.nextCursor
        for (let i = 1; i < count; i++) {
          expect(cursor).toBeDefined()
          const page = await searchEvents(ctx, { ...request, limit: 1, cursor: cursor! })
          expect(page.items).toHaveLength(1)
          hits.push(...page.items.map(identity))
          cursor = page.nextCursor
        }
        expect(cursor).toBeUndefined()
        return hits
      }
      expect(await collect(expected.length)).toEqual(expected)
      const appended = two.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'alpha gamma ' + 'filler '.repeat(20) }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
      expect(await collect(expected.length + 1)).toEqual([...expected, [two.id, appended.seq]])
    } finally { await (ctx.sessionQuery as SqliteSessionQueryEngine).close() }
  })

  it('rejects a v2 cursor bound to the same compound event request', async () => {
    const ctx = await liveContext()
    try {
      const session = await createLiveSession(ctx, { id: brandString<SessionId>('compound-legacy-cursor'), seed: [
        ...messageEvents('one two', 10),
        { ...messageEvents('one two', 20)[0]!, seq: SessionSeq(1) },
      ] })
      const request = { query: 'one two', limit: 1, sessionFilters: sessionIds(session.id) }
      const first = await searchEvents(ctx, request)
      expect(first.nextCursor).toBeDefined()
      const legacyCursor = brandString<SessionSearchCursor>(first.nextCursor!.replace(/^[^.]+/u, 'v2'))
      await expect(searchEvents(ctx, { ...request, cursor: legacyCursor }))
        .rejects.toThrow(expectCode('SESSION_QUERY_INVALID_CURSOR'))
    } finally { await (ctx.sessionQuery as SqliteSessionQueryEngine).close() }
  })

  it('binds compact cursors to the normalized request, not the query length', async () => {
    const ctx = await liveContext()
    const longPhrase = 'long '.repeat(100).trim()
    const seed = [
      ...messageEvents('short ' + longPhrase, 10),
      { ...messageEvents('short ' + longPhrase, 12)[0]!, seq: SessionSeq(1) },
    ]
    const target = await createLiveSession(ctx, { id: brandString<SessionId>('target'), seed })
    const other = await createLiveSession(ctx, { id: brandString<SessionId>('other'), seed })
    const short = { query: 'short', limit: 1 }
    const long = { ...short, query: longPhrase }
    const sessionPage = await searchSessions(ctx, short)
    const longSessionPage = await searchSessions(ctx, long)
    const eventPage = await searchEvents(ctx, { ...short, sessionFilters: sessionIds(target.id) })
    const longEventPage = await searchEvents(ctx, { ...long, sessionFilters: sessionIds(target.id) })
    const sessionCursor = sessionPage.nextCursor!
    const eventCursor = eventPage.nextCursor!
    expect(sessionCursor.length).toBeLessThan(40)
    expect(longSessionPage.nextCursor).toHaveLength(sessionCursor.length)
    expect(longEventPage.nextCursor).toHaveLength(eventCursor.length)
    await expect(searchSessions(ctx, { ...short, query: '  short  ', cursor: sessionCursor }))
      .resolves.toMatchObject({ items: [{ header: { id: target.id } }] })

    const v1 = brandString<SessionSearchCursor>(Buffer.from(JSON.stringify({ version: 1 })).toString('base64url'))
    const unsafeOffset = brandString<SessionSearchCursor>(eventCursor.replace(/\.[^.]+$/u, '.9007199254740992'))
    for (const request of [
      { ...long, cursor: sessionCursor },
      { ...short, cursor: sessionCursor, limit: 2 },
      { ...short, cursor: sessionCursor, sessionFilters: [{ kind: 'exclude-ids', values: [other.id] }] } as const,
      { ...short, cursor: v1 },
    ]) {
      await expect(searchSessions(ctx, request)).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_CURSOR'))
    }
    for (const request of [
      { ...short, sessionFilters: sessionIds(other.id), cursor: eventCursor },
      { ...short, sessionFilters: sessionIds(target.id), cursor: sessionCursor },
      { ...short, sessionFilters: sessionIds(target.id), cursor: unsafeOffset },
      { ...short, sessionFilters: sessionIds(target.id), cursor: eventCursor, filters: [{ kind: 'time', from: 12 }] } as const,
    ]) {
      await expect(searchEvents(ctx, request)).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_CURSOR'))
    }
  })

  it('continues session paging after a persistence source is mounted and removed', async () => {
    TestPersistence.reset()
    const ctx = await liveContext({ path: ':memory:', defaultLimit: 1, maxLimit: 5 })
    await createLiveSession(ctx, { id: brandString<SessionId>('first'), seed: messageEvents('needle first', 2) })
    const second = await createLiveSession(ctx, { id: brandString<SessionId>('second'), seed: messageEvents('needle second') })
    const page = await searchSessions(ctx, { query: 'needle', limit: 1 })
    expect(page.nextCursor).toBeDefined()

    const persistence = await ctx.plugin(TestPersistence)
    await persistence.dispose()

    await expect(searchSessions(ctx, { query: 'needle', limit: 1, cursor: page.nextCursor! }))
      .resolves.toMatchObject({ items: [{ header: { id: second.id } }] })
  })

  it('preserves session origins across historical and live search hits', async () => {
    const parentSession = brandString<SessionId>('root')
    const stored = [header('worker', 1, { parentSession, origin: 'subagent' }), header('retry', 2, { parentSession, origin: 'rewind' })]
    const text = 'origin needle'
    TestPersistence.reset(stored.map(meta => ({ meta, events: messageEvents(text) })))
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    const live = await createLiveSession(ctx, {
      id: brandString<SessionId>('aside'), seed: messageEvents(text), meta: { parentSession, origin: 'side' },
    })
    const expected = new Set([...stored, live.header])
    for (const query of ['needle', text]) {
      const sessions = await searchSessions(ctx, { query })
      const events = await searchEvents(ctx, { query })
      expect(new Set(sessions.items.map(hit => hit.header))).toEqual(expected)
      expect(new Set(events.items.map(hit => hit.session))).toEqual(expected)
    }
  })

  it('excludes matching ids before ranking and paging across live and stored results', async () => {
    const stored = header('excluded-stored')
    TestPersistence.reset([{ meta: stored, events: messageEvents('needle needle needle', 20) }])
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    const live = await createLiveSession(ctx, { id: brandString<SessionId>('excluded-live'), seed: messageEvents('needle needle', 20) })
    const first = await createLiveSession(ctx, { id: brandString<SessionId>('first'), seed: messageEvents('needle remaining', 12) })
    const second = await createLiveSession(ctx, { id: brandString<SessionId>('second'), seed: messageEvents('needle remaining', 11) })
    const excluded = { kind: 'exclude-ids', values: [stored.id, live.id] } as const
    const unfiltered = await searchSessions(ctx, { query: 'needle', limit: 1, sessionFilters: [{ kind: 'exclude-ids', values: [] }] })
    expect(unfiltered.items[0]?.header.id).toBe(stored.id)

    const request = { query: 'needle', limit: 1, sessionFilters: [excluded] }
    const page = await searchSessions(ctx, request)
    expect(page.items.map(item => item.header.id)).toEqual([first.id])
    expect(page.nextCursor).toBeDefined()
    await expect(searchSessions(ctx, { ...request, cursor: page.nextCursor! }))
      .resolves.toEqual(expect.objectContaining({ items: [expect.objectContaining({ header: second.header })] }))
    const filtered = await ctx.sessionQuery.filterSessions([excluded])
    expect(new Set(filtered.map(item => item.header.id))).toEqual(new Set([first.id, second.id]))
  })

  it('rejects invalid requests, filters, cursors, and direct config', async () => {
    const ctx = await liveContext({ path: ':memory:', defaultLimit: 2, maxLimit: 3 })
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('valid'), seed: messageEvents('needle') })
    for (const request of [
      { sessionFilters: sessionIds(session.id), query: '' },
      { sessionFilters: sessionIds(session.id), query: 'needle', limit: 0 },
      { sessionFilters: sessionIds(session.id), query: 'needle', limit: 4 },
      { sessionFilters: sessionIds(session.id), query: 'needle', filters: [{ kind: 'seq', from: 2, to: 1 }] },
      { sessionFilters: sessionIds(session.id), query: 'needle', filters: [{ kind: 'surface', values: ['future'] }] },
      { sessionFilters: sessionIds(session.id), query: 'bad\0query' },
    ] as const) {
      await expect(searchEvents(ctx, request as never)).rejects.toBeInstanceOf(Error)
    }
    await expect(searchSessions(ctx, {
      query: 'needle',
      sessionFilters: [{ kind: 'availability', values: ['remote' as never] }],
    })).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    await expect(searchSessions(ctx, {
      query: 'needle',
      sessionFilters: [{ kind: 'future' } as never],
    })).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    await expect(searchSessions(ctx, {
      query: 'needle',
      eventFilters: [{ kind: 'future' } as never],
    })).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    await expect(searchEvents(ctx, {
      sessionFilters: sessionIds(session.id),
      query: 'needle',
      filters: [{ kind: 'future' } as never],
    })).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    await expect(searchEvents(ctx, {
      sessionFilters: sessionIds(session.id),
      query: 'needle',
      cursor: brandString<SessionSearchCursor>('not-json'),
    }))
      .rejects.toThrow(expectCode('SESSION_QUERY_INVALID_CURSOR'))
    await expect(searchEvents(ctx, { sessionFilters: sessionIds(brandString<SessionId>('absent')), query: 'needle' }))
      .resolves.toEqual({ items: [] })

    for (const config of [
      { path: '' },
      { path: ':memory:', defaultLimit: 0 },
      { path: ':memory:', maxLimit: 0 },
      { path: ':memory:', defaultLimit: 1e100 },
      { path: ':memory:', maxLimit: 1e100 },
      { path: ':memory:', snippetChars: 0 },
      { path: ':memory:', readWindowMax: -1 },
      { path: ':memory:', persistedReadConcurrency: 0 },
      { path: ':memory:', persistedReadConcurrency: Number.MAX_SAFE_INTEGER + 1 },
      { path: ':memory:', preparedSessionCacheSize: 0 },
      { path: ':memory:', preparedSessionCacheSize: Number.MAX_SAFE_INTEGER + 1 },
      { path: ':memory:', maxIndexedSessionBytes: 0 },
      { path: ':memory:', maxIndexedSessionBytes: Number.MAX_SAFE_INTEGER + 1 },
      { path: ':memory:', defaultLimit: 3, maxLimit: 2 },
      { path: ':memory:', openAt: 'later' },
      { path: ':memory:', journalMode: 'memory' },
    ]) {
      const direct = new Context()
      await direct.plugin(SessionStore)
      await direct.plugin(PersistedSessionDataService)
      await direct.plugin(SessionProjectionRegistry)
      expect(() => new SqliteSessionQueryEngine(direct, config as never))
        .toThrow(expectCode('SESSION_QUERY_INVALID_CONFIG'))
      expect(direct.sessionQuery).toBeUndefined()
    }
  })

  it('rejects aggregate filter bindings above SQLite\'s portable variable limit', async () => {
    const ctx = await liveContext()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('binding-limit'), seed: messageEvents('needle') })
    // Each clause is below the ceiling; combined with its sibling and fixed
    // query bindings, the complete statement is not portable.
    const halfPortableLimit = 16_383
    const ids = Array.from(
      { length: halfPortableLimit },
      (_, index) => brandString<SessionId>(`binding-${index}`),
    )
    const types = Array.from({ length: halfPortableLimit }, () => 'user/message' as const)
    const surfaces = Array.from({ length: halfPortableLimit }, () => 'current' as const)

    await expect(searchSessions(ctx, {
      query: 'needle',
      sessionFilters: [{ kind: 'id', values: ids }],
      eventFilters: [{ kind: 'type', values: types }],
    })).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
    await expect(searchEvents(ctx, {
      sessionFilters: sessionIds(session.id),
      query: 'needle',
      filters: [
        { kind: 'type', values: types },
        { kind: 'surface', values: surfaces },
      ],
    })).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
  })

  it('rejects one 125,000-value filter list with a typed error', async () => {
    const ctx = await liveContext()
    const ids = Array.from(
      { length: 125_000 },
      (_, index) => brandString<SessionId>(`oversized-binding-${index}`),
    )

    await expect(searchSessions(ctx, {
      query: 'needle',
      sessionFilters: [{ kind: 'id', values: ids }],
    })).rejects.toThrow(expectCode('SESSION_QUERY_INVALID_FILTER'))
  })
})

describe('service-owned worker warmup', () => {
  it('starts listing history on activation without a search request', async () => {
    const listed = Promise.withResolvers<undefined>()
    TestPersistence.reset()
    TestPersistence.listStarted = () => { listed.resolve(undefined) }
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TestPersistence)
    const query = await ctx.plugin(SqliteSessionQueryEngine, { path: ':memory:' })
    try {
      await Promise.race([listed.promise, delay(2000).then(() => { throw new Error('startup did not start warmup') })])
    } finally {
      await query.dispose()
    }
  })

  it('allows immediate warming responses without blocking point search', { timeout: 20_000 }, async () => {
    const target = header('point-target')
    TestPersistence.reset([{ meta: target, events: messageEvents('target needle') }])
    const gate = Promise.withResolvers<undefined>()
    const listed = Promise.withResolvers<undefined>()
    TestPersistence.listGate = gate.promise
    TestPersistence.listStarted = () => listed.resolve(undefined)
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const persistence = await ctx.plugin(TestPersistence)
    const query = await ctx.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'first-search', warmupWaitMs: 0 })
    const req = { query: 'target needle' }
    const controller = new AbortController()
    try {
      await expect(ctx.sessionQuery.searchSessions(req)).rejects.toMatchObject({ code: 'SESSION_QUERY_INDEX_WARMING' })
      await listed.promise
      const canceled = ctx.sessionQuery.searchEvents({ ...req, sessionFilters: sessionIds(target.id) }, { signal: controller.signal })
      const point = ctx.sessionQuery.searchEvents({ ...req, sessionFilters: sessionIds(target.id) })
      controller.abort()
      await expect(canceled).rejects.toMatchObject({ code: 'SESSION_QUERY_ABORTED' })
      await expect(point).resolves.toMatchObject({ items: [{ session: { id: target.id }, sessionId: target.id }] })
      await expect(ctx.sessionQuery.searchSessions(req)).rejects.toMatchObject({ code: 'SESSION_QUERY_INDEX_WARMING' })
      expect(TestPersistence.listSignals).toHaveLength(1)
      expect(TestPersistence.listSignals[0]?.aborted).toBe(false)
      gate.resolve(undefined)
      await expect(searchSessions(ctx, req)).resolves.toMatchObject({ items: [{ header: { id: target.id } }] })
      expect(TestPersistence.listSignals).toHaveLength(1)
      expect(TestPersistence.reads.get(target.id)).toBe(1)
    } finally {
      gate.resolve(undefined)
      await query.dispose()
      await persistence.dispose()
    }
  })

  it('waits for shared warmup on first search without letting one caller cancel the scan', async () => {
    const target = header('waited-target')
    TestPersistence.reset([{ meta: target, events: messageEvents('target needle') }])
    const gate = Promise.withResolvers<undefined>()
    const listed = Promise.withResolvers<undefined>()
    TestPersistence.listGate = gate.promise
    TestPersistence.listStarted = () => listed.resolve(undefined)
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const persistence = await ctx.plugin(TestPersistence)
    const query = await ctx.plugin(SqliteSessionQueryEngine, { path: ':memory:', openAt: 'first-search' })
    const controller = new AbortController()
    const req = { query: 'target needle' }
    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const result = ctx.sessionQuery.searchSessions(req).then(page => ({ page }), error => ({ error }))
      await listed.promise
      const settled = vi.fn()
      const canceled = ctx.sessionQuery.searchSessions(req, { signal: controller.signal }).then(settled, settled)
      controller.abort()
      await vi.advanceTimersByTimeAsync(0)
      expect(settled).toHaveBeenCalledWith(expectCode('SESSION_QUERY_ABORTED'))
      await canceled
      expect(TestPersistence.listSignals).toHaveLength(1)
      expect(TestPersistence.listSignals[0]?.aborted).toBe(false)
      gate.resolve(undefined)
      await expect(result).resolves.toMatchObject({ page: { items: [{ header: target }] } })
      expect(TestPersistence.listSignals).toHaveLength(1)
    } finally {
      vi.useRealTimers()
      gate.resolve(undefined)
      await query.dispose()
      await persistence.dispose()
    }
  })

  it('returns warming when the wait budget expires while the same scan keeps working', async () => {
    const target = header('timed-out-target')
    TestPersistence.reset([{ meta: target, events: messageEvents('target needle') }])
    const gate = Promise.withResolvers<undefined>()
    const listed = Promise.withResolvers<undefined>()
    TestPersistence.listGate = gate.promise
    TestPersistence.listStarted = () => listed.resolve(undefined)
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const persistence = await ctx.plugin(TestPersistence)
    const waitMs = 40
    const query = await ctx.plugin(SqliteSessionQueryEngine, { path: ':memory:', warmupWaitMs: waitMs })
    const req = { query: 'target needle' }
    try {
      await listed.promise
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      const settled = vi.fn()
      const result = ctx.sessionQuery.searchSessions(req).then(settled, settled)
      await vi.advanceTimersByTimeAsync(waitMs - 1)
      expect(settled).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(1)
      await result
      expect(settled).toHaveBeenCalledWith(expectCode('SESSION_QUERY_INDEX_WARMING'))
      expect(TestPersistence.listSignals).toHaveLength(1)
      expect(TestPersistence.listSignals[0]?.aborted).toBe(false)
      vi.useRealTimers()
      gate.resolve(undefined)
      await expect(searchSessions(ctx, req)).resolves.toMatchObject({ items: [{ header: target }] })
      expect(TestPersistence.listSignals).toHaveLength(1)
    } finally {
      vi.useRealTimers()
      gate.resolve(undefined)
      await query.dispose()
      await persistence.dispose()
    }
  })

  it('propagates the original warmup failure to all active callers', async () => {
    const target = header('failed-warmup-target')
    TestPersistence.reset([{ meta: target, events: messageEvents('target needle') }])
    const gate = Promise.withResolvers<undefined>()
    const listed = Promise.withResolvers<undefined>()
    TestPersistence.listGate = gate.promise
    TestPersistence.listStarted = () => listed.resolve(undefined)
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const persistence = await ctx.plugin(TestPersistence)
    const query = await ctx.plugin(SqliteSessionQueryEngine, { path: ':memory:' })
    const req = { query: 'target needle' }
    try {
      await listed.promise
      const failure = new SessionQueryError('persistence list failure', 'SESSION_QUERY_PERSISTENCE_FAILED')
      const waiting = [ctx.sessionQuery.searchSessions(req), ctx.sessionQuery.searchSessions(req)]
      TestPersistence.failure = failure
      gate.resolve(undefined)
      await expect(Promise.allSettled(waiting)).resolves.toEqual([
        { status: 'rejected', reason: failure },
        { status: 'rejected', reason: failure },
      ])
      TestPersistence.failure = undefined
      await expect(ctx.sessionQuery.searchSessions(req)).resolves.toMatchObject({ items: [{ header: target }] })
    } finally {
      gate.resolve(undefined)
      await query.dispose()
      await persistence.dispose()
    }
  })

  it('reopens after mid-scan disposal and reads only revisions that were not committed', { timeout: 20_000 }, async () => {
    const path = await temporaryPath()
    const first = header('warm-first')
    const second = header('warm-second')
    TestPersistence.reset([first, second].map(meta => ({ meta, events: messageEvents('resume needle') })))
    const reached = Promise.withResolvers<undefined>()
    const gate = Promise.withResolvers<undefined>()
    TestPersistence.readEffect = async (entry) => {
      if (entry.meta.id !== second.id) {
        // The fixture's read hook is one-shot; observe the durable checkpoint below instead.
        return
      }
      reached.resolve(undefined)
      await gate.promise
    }
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TestPersistence)
    const query = await ctx.plugin(SqliteSessionQueryEngine, { path, openAt: 'first-search' })
    try {
      // Trigger a point commit first, then interrupt the bulk scan while its only missing revision is blocked.
      TestPersistence.listGate = reached.promise
      TestPersistence.readEffect = undefined
      await expect(searchEvents(ctx, { query: 'resume needle', sessionFilters: sessionIds(first.id) })).resolves.toMatchObject({ items: [{ session: { id: first.id } }] })
      TestPersistence.readEffect = async (entry) => {
        if (entry.meta.id === second.id) await gate.promise
      }
      reached.resolve(undefined)
      await vi.waitFor(() => expect(TestPersistence.reads.get(second.id)).toBe(1))
      await query.dispose()
      gate.resolve(undefined)
      await vi.waitFor(() => expect(TestPersistence.readEffect).toBeUndefined())
      const reopened = await ctx.plugin(SqliteSessionQueryEngine, { path })
      try {
        await expect(searchSessions(ctx, { query: 'resume needle' })).resolves.toMatchObject({ items: [{}, {}] })
        expect(TestPersistence.reads.get(first.id)).toBe(1)
        expect(TestPersistence.reads.get(second.id)).toBe(2)
      } finally { await reopened.dispose() }
    } finally {
      reached.resolve(undefined)
      gate.resolve(undefined)
      await query.dispose()
    }
  })

  it('keeps the Host event loop responsive through a real compressed JSONL backlog', { timeout: 45_000 }, async () => {
    const path = await temporaryPath()
    const root = await temporaryPath('logs')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const persistence = await ctx.plugin(JsonlSessionPersistence, { root, compression: 'zstd' })
    const count = 80
    for (let session = 0; session < count; session++) {
      const writer = await ctx.sessionPersistence.create(header('backlog-' + session))
      const repeated = 'responsiveness needle with indexable terms '.repeat(36)
      const event = messageEvents(repeated)[0]!
      await writer.append(Array.from({ length: 160 }, (_, seq) => ({ ...event, seq: SessionSeq(seq) })))
      await writer.close()
    }
    const hostReads = vi.spyOn(ctx.sessionPersistence, 'open')
    const query = await ctx.plugin(SqliteSessionQueryEngine, { path, openAt: 'first-search', synchronous: 'normal' })
    const lag = monitorEventLoopDelay({ resolution: 10 })
    lag.enable()
    try {
      await delay(20)
      const result = await searchSessions(ctx, { query: 'responsiveness needle', limit: count })
      expect(result.items).toHaveLength(count)
      const maxMs = lag.max / 1e6
      console.info('JSONL cold warmup max Host event-loop delay:', maxMs.toFixed(1), 'ms')
      expect(maxMs).toBeLessThan(200)
      expect(hostReads).not.toHaveBeenCalled()
    } finally {
      lag.disable()
      hostReads.mockRestore()
      await query.dispose()
      await persistence.dispose()
    }
  })
})

describe('SQLite reconciliation and source lifecycle', () => {
  it('mounts persistence dynamically, shadows with TEMP live rows, reveals, and hides on unmount', async () => {
    const shared = header('shared', 10, { cwd: '/work' })
    const durable = header('durable', 5)
    TestPersistence.reset([{ meta: durable, events: messageEvents('durable needle') }])
    const ctx = await liveContext()
    await expect(searchSessions(ctx, { query: 'durable' })).resolves.toEqual({ items: [] })
    const persistenceFiber = await ctx.plugin(TestPersistence)
    await storeSession(ctx, shared, messageEvents('persisted needle'))

    await expect(searchSessions(ctx, { query: 'durable' }))
      .resolves.toMatchObject({ items: [{ header: durable, live: false, persisted: true }] })
    await expect(ctx.sessionQuery.searchSessions({ query: 'persisted' }))
      .resolves.toMatchObject({ items: [{ header: shared, live: false, persisted: true }] })
    // The resumed live log continues the indexed row; the append below stays ahead of that row.
    const { session: live, detach } = await resumeStoredSession(ctx, shared.id)
    live.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'live needle' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })

    await expect(searchSessions(ctx, { query: 'live' }))
      .resolves.toMatchObject({ items: [{ header: shared, live: true, persisted: true }] })
    // The stored row is shadowed: the shared prefix is reported once, from the live rows, never beside its stored copy.
    await expect(ctx.sessionQuery.searchSessions({ query: 'persisted' }))
      .resolves.toMatchObject({ items: [{ header: shared, live: true, persisted: true }] })
    await expect(ctx.sessionQuery.searchEvents({ sessionFilters: sessionIds(shared.id), query: 'persisted' }))
      .resolves.toMatchObject({ items: [{ sessionId: shared.id, seq: 0 }] })
    detach()
    await expect(searchSessions(ctx, { query: 'persisted' }))
      .resolves.toMatchObject({ items: [{ header: shared, live: false, persisted: true }] })

    await persistenceFiber.dispose()
    await expect(searchSessions(ctx, { query: 'durable' })).resolves.toEqual({ items: [] })
    await expect(searchEvents(ctx, { sessionFilters: sessionIds(durable.id), query: 'needle' }))
      .resolves.toEqual({ items: [] })
  })

  it('does not load a persisted log while the same session is live', async () => {
    const shared = header('checkpointed-live', 10)
    TestPersistence.reset([{ meta: shared, events: messageEvents('persisted needle') }])
    const ctx = await liveContext()
    const data = await ctx.sessionData.create(
      buildSessionHeader(shared.id, { createdAt: shared.createdAt }),
      { seed: messageEvents('live needle') },
    )
    let live: Session
    try {
      live = prepareStoredSession(ctx, data, { mode: 'create' })
      await data.flush()
    } catch (error: unknown) {
      await data.close().catch((_closeError: unknown) => {
        // The preparation or flush failure stays primary when releasing the unreleased data also fails.
      })
      throw error
    }
    const detach = ctx.sessions.enter(live)
    ctx.sessions.announce(live)
    const persistence = await ctx.plugin(TestPersistence)

    await expect(searchSessions(ctx, {
      query: 'live',
      sessionFilters: [{ kind: 'availability', values: ['persisted'] }],
    })).resolves.toMatchObject({
      items: [{ header: shared, live: true, persisted: true }],
    })
    expect(TestPersistence.reads.get(shared.id)).toBeUndefined()

    detach()
    await expect(searchSessions(ctx, { query: 'persisted' }))
      .resolves.toMatchObject({ items: [{ header: shared, live: false, persisted: true }] })
    expect(TestPersistence.reads.get(shared.id)).toBe(1)
    await persistence.dispose()
  })

  it('retries when a live owner attaches during persistence observation', async () => {
    TestPersistence.reset()
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    TestPersistence.listEffect = async () => {
      TestPersistence.listEffect = undefined
      await createLiveSession(ctx, { id: brandString<SessionId>('attached'), seed: messageEvents('attached needle') })
    }

    await expect(searchSessions(ctx, { query: 'attached' }))
      .resolves.toMatchObject({ items: [{ header: { id: brandString<SessionId>('attached') } }] })
  })

  it('prefers a live owner that attaches during a persisted read and never mutates the store', async () => {
    const shared = header('attach-during-read', 10)
    TestPersistence.reset()
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    await storeSession(ctx, shared, messageEvents('persisted needle'))
    const persistedEvents = structuredClone(TestPersistence.entries.get(shared.id)?.events)
    // The owner attaching mid-read resumes the stored Session; the hook clears itself before the resume's own read.
    TestPersistence.readEffect = async () => {
      TestPersistence.readEffect = undefined
      const { session } = await resumeStoredSession(ctx, shared.id)
      session.append('user/message', createUserMessage({
        content: [{ type: 'text', text: 'live needle' }], source: { kind: 'user' },
      }), { surfaceOp: 'append' })
    }

    await expect(searchSessions(ctx, { query: 'live' }))
      .resolves.toMatchObject({ items: [{ header: shared, live: true, persisted: true }] })
    // The cold read is observation-only: the stored log is unchanged, and the live append was never flushed.
    expect(TestPersistence.entries.get(shared.id)?.events).toEqual(persistedEvents)
  })

  it('retries when one live owner replaces another during persistence observation', async () => {
    TestPersistence.reset()
    const ctx = await liveContext()
    const data = await ctx.sessionData.create(
      buildSessionHeader(brandString<SessionId>('first')),
      { seed: messageEvents('first needle') },
    )
    let first: Session
    try {
      first = prepareStoredSession(ctx, data, { mode: 'create' })
      await data.flush()
    } catch (error: unknown) {
      await data.close().catch((_closeError: unknown) => {
        // The preparation or flush failure stays primary when releasing the unreleased data also fails.
      })
      throw error
    }
    const detachFirst = ctx.sessions.enter(first)
    ctx.sessions.announce(first)
    expect(ctx.sessions.list().map(session => session.id)).toEqual([brandString<SessionId>('first')])
    await ctx.plugin(TestPersistence)
    // Isolate the live-membership retry: the persisted listing stays unchanged when the replacement is announced.
    TestPersistence.listOverride = () => []
    let replaced = false
    TestPersistence.listEffect = async () => {
      TestPersistence.listEffect = undefined
      detachFirst()
      expect(ctx.sessions.get(first.id)).toBeUndefined()
      await createLiveSession(ctx, { id: brandString<SessionId>('second'), seed: messageEvents('second needle') })
      expect(ctx.sessions.list().map(session => session.id)).toEqual([brandString<SessionId>('second')])
      replaced = true
    }

    await expect(searchSessions(ctx, { query: 'second' }))
      .resolves.toMatchObject({ items: [{ header: { id: brandString<SessionId>('second') } }] })
    expect(replaced).toBe(true)
  })

  it('discards a stale list rejection when persistence unmounts during observation', async () => {
    const durable = header('racing')
    TestPersistence.reset([{ meta: durable, events: messageEvents('durable needle') }])
    const ctx = await liveContext()
    const persistenceFiber = await ctx.plugin(TestPersistence)
    let release!: () => void
    TestPersistence.listGate = new Promise<void>((resolve) => { release = resolve })
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    TestPersistence.listStarted = () => {
      TestPersistence.listStarted = undefined
      markStarted()
    }

    const search = searchSessions(ctx, { query: 'needle' })
    await started
    await persistenceFiber.dispose()
    TestPersistence.failure = new Error('stale backend rejection')
    release()
    await expect(search).resolves.toEqual({ items: [] })
  })

  it('retries against a replacement after the prior binding rejects', async () => {
    const durable = header('replacement')
    TestPersistence.reset([{ meta: durable, events: messageEvents('durable needle') }])
    const ctx = await liveContext()
    const prior = await ctx.plugin(TestPersistence)
    let rejectPrior!: (reason: unknown) => void
    TestPersistence.listGate = new Promise<void>((_resolve, reject) => { rejectPrior = reject })
    let markStarted!: () => void
    const started = new Promise<void>((resolve) => { markStarted = resolve })
    TestPersistence.listStarted = () => {
      TestPersistence.listStarted = undefined
      markStarted()
    }

    const search = searchSessions(ctx, { query: 'needle' })
    await started
    await prior.dispose()
    TestPersistence.listGate = undefined
    const replacement = await ctx.plugin(TestPersistence)
    rejectPrior(new Error('stale prior binding'))
    await expect(search).resolves.toMatchObject({ items: [{ header: durable }] })
    await replacement.dispose()
  })

  it('reloads a replacement source even when its opaque revisions collide', async () => {
    const durable = header('colliding-replacement')
    TestPersistence.reset([{ meta: durable, events: messageEvents('old content') }])
    const revision = TestPersistence.revisions.get(durable.id)!
    const ctx = await liveContext()
    const prior = await ctx.plugin(TestPersistence)
    await expect(searchSessions(ctx, { query: 'old' }))
      .resolves.toMatchObject({ items: [{ header: durable }] })
    await prior.dispose()

    TestPersistence.set({ meta: durable, events: messageEvents('new needle') })
    TestPersistence.revisions.set(durable.id, revision)
    const replacement = await ctx.plugin(TestPersistence)
    const page = await searchSessions(ctx, { query: 'new needle' })
    expect(TestPersistence.reads.get(durable.id)).toBe(2)
    expect(page).toMatchObject({ items: [{ header: durable }] })
    await expect(searchSessions(ctx, { query: 'old' })).resolves.toEqual({ items: [] })
    expect(TestPersistence.reads.get(durable.id)).toBe(2)
    await replacement.dispose()
  })

  it('retries when a successful observation belongs to a source unmounted during listing', async () => {
    const durable = header('successful-unmount')
    TestPersistence.reset([{ meta: durable, events: messageEvents('durable needle') }])
    const ctx = await liveContext()
    const persistence = await ctx.plugin(TestPersistence)
    let lists = 0
    TestPersistence.listEffect = async () => {
      lists += 1
      if (lists === 1) await persistence.dispose()
    }

    await expect(searchSessions(ctx, { query: 'needle' })).resolves.toEqual({ items: [] })
    expect(lists).toBe(1)
  })

  it('discovers new stored membership through lifecycle notifications after startup', async () => {
    const first = header('first')
    const added = header('added-during-list')
    TestPersistence.reset([{ meta: first, events: messageEvents('first needle') }])
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    TestPersistence.listEffect = () => {
      TestPersistence.listEffect = undefined
      TestPersistence.set({ meta: added, events: messageEvents('added needle') })
      return notifyStored(ctx, added)
    }

    const page = await searchSessions(ctx, { query: 'needle' })
    expect(page.items.map(item => item.header.id).sort()).toEqual([added.id, first.id].sort())
    expect(TestPersistence.reads.get(first.id)).toBe(1)
    expect(TestPersistence.reads.get(added.id)).toBe(1)
  })

  it('does not repeatedly list external snapshot changes during search', async () => {
    const durable = header('continuous-mutation')
    TestPersistence.reset([{ meta: durable, events: messageEvents('durable needle') }])
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    let lists = 0
    TestPersistence.listEffect = () => {
      lists += 1
      TestPersistence.set({ meta: durable, events: messageEvents(`durable needle ${lists}`) })
    }

    await expect(searchSessions(ctx, { query: 'needle' }))
      .resolves.toMatchObject({ items: [{ header: durable }] })
    await expect(searchSessions(ctx, { query: 'needle' }))
      .resolves.toMatchObject({ items: [{ header: durable }] })
    expect(lists).toBe(1)
  })


  it('rejects malformed snapshots and preserves typed persistence failures', async () => {
    const durable = header('invalid-snapshot')
    TestPersistence.reset([{ meta: durable, events: messageEvents('durable needle') }])
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)

    TestPersistence.listOverride = () => 'not-an-array' as never
    await expect(searchSessions(ctx, { query: 'needle' }))
      .rejects.toThrow(expectCode('SESSION_QUERY_PERSISTENCE_FAILED'))
    TestPersistence.listOverride = () => [{ header: durable, revision: 1 as never }]
    await expect(searchSessions(ctx, { query: 'needle' }))



      .rejects.toThrow(expectCode('SESSION_QUERY_PERSISTENCE_FAILED'))
    TestPersistence.listOverride = () => [
      { header: durable, revision: brandString<SessionPersistenceRevision>('duplicate:1') },
      { header: durable, revision: brandString<SessionPersistenceRevision>('duplicate:2') },
    ]
    await expect(searchSessions(ctx, { query: 'needle' }))
      .rejects.toThrow(expectCode('SESSION_QUERY_PERSISTENCE_FAILED'))

    TestPersistence.listOverride = undefined
    const typed = new SessionQueryError('typed persistence failure', 'SESSION_QUERY_PERSISTENCE_FAILED')
    TestPersistence.failure = typed
    await expect(searchSessions(ctx, { query: 'needle' })).rejects.toBe(typed)
  })

  it('rejects immutable header conflicts between live and persisted sources', async () => {
    const shared = header('conflict', 10, { delegationDepth: 1 })
    TestPersistence.reset()
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    await createLiveSession(ctx, {
      id: shared.id,
      seed: messageEvents('live needle'),
      meta: { createdAt: 10, delegationDepth: 2 },
    })
    // A foreign writer replaces the stored row under the live owner with a header that disagrees on an immutable field.
    TestPersistence.set({ meta: shared, events: messageEvents('persisted needle') })

    await expect(searchSessions(ctx, { query: 'needle' }))
      .rejects.toThrow(expectCode('SESSION_QUERY_SOURCE_CONFLICT'))
  })

  it('preserves unchanged persisted generations while reconciling new, changed, and deleted rows', { timeout: 20_000 }, async () => {
    const path = await temporaryPath()
    const unchanged = header('unchanged')
    const changed = header('changed')
    const deleted = header('deleted')
    TestPersistence.reset([
      { meta: unchanged, events: messageEvents('unchanged needle') },
      { meta: changed, events: messageEvents('old needle') },
      { meta: deleted, events: messageEvents('deleted needle') },
    ])
    const first = new Context()
    await first.plugin(SessionStore)
    await first.plugin(PersistedSessionDataService)
    await first.plugin(SessionProjectionRegistry)
    const firstPersistence = await first.plugin(TestPersistence)
    const firstSearch = await first.plugin(SqliteSessionQueryEngine, { path })
    await searchSessions(first, { query: 'needle' })
    expect(Object.fromEntries(TestPersistence.reads)).toEqual({ unchanged: 1, changed: 1, deleted: 1 })
    await searchSessions(first, { query: 'needle' })
    expect(Object.fromEntries(TestPersistence.reads)).toEqual({ unchanged: 1, changed: 1, deleted: 1 })
    await firstSearch.dispose()
    await firstPersistence.dispose()

    const beforeDb = new DatabaseSync(path)
    const beforeRows = beforeDb.prepare('SELECT id, generation FROM persisted_sessions ORDER BY id').all() as Array<{ id: string; generation: number }>
    beforeDb.close()
    const before = new Map(beforeRows.map(row => [row.id, row.generation]))

    const added = header('added')
    TestPersistence.entries.delete(deleted.id)
    TestPersistence.set({ meta: changed, events: messageEvents('changed needle') })
    TestPersistence.set({ meta: added, events: messageEvents('added needle') })
    const second = new Context()
    await second.plugin(SessionStore)
    await second.plugin(PersistedSessionDataService)
    await second.plugin(SessionProjectionRegistry)
    const secondPersistence = await second.plugin(TestPersistence)
    const secondSearch = await second.plugin(SqliteSessionQueryEngine, { path })
    const result = await searchSessions(second, { query: 'needle' })
    expect(result.items.map(item => item.header.id).sort()).toEqual([added.id, changed.id, unchanged.id].sort())
    expect(Object.fromEntries(TestPersistence.reads)).toEqual({
      unchanged: 1,
      changed: 2,
      deleted: 1,
      added: 1,
    })
    await secondSearch.dispose()
    await secondPersistence.dispose()

    const afterDb = new DatabaseSync(path)
    const afterRows = afterDb.prepare('SELECT id, generation FROM persisted_sessions ORDER BY id').all() as Array<{ id: string; generation: number }>
    afterDb.close()
    const after = new Map(afterRows.map(row => [row.id, row.generation]))
    expect(after.get(unchanged.id)).toBe(before.get(unchanged.id))
    expect(after.get(changed.id)).toBeGreaterThan(before.get(changed.id)!)
    expect(after.has(deleted.id)).toBe(false)
    expect(after.has(added.id)).toBe(true)
  })

  it('drops connection-local live overlays on reopen and retains persistent bases', async () => {
    const path = await temporaryPath()
    const shared = header('shared', 10)
    TestPersistence.reset()
    const first = new Context()
    await first.plugin(SessionStore)
    await first.plugin(PersistedSessionDataService)
    await first.plugin(SessionProjectionRegistry)
    const persistence = await first.plugin(TestPersistence)
    await storeSession(first, shared, messageEvents('persisted needle'))
    // The resumed owner's append lives only in this connection's overlay: the double routes no live events to storage.
    const { session: live } = await resumeStoredSession(first, shared.id)
    live.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'live needle' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const search = await first.plugin(SqliteSessionQueryEngine, { path })
    await expect(searchEvents(first, { sessionFilters: sessionIds(live.id), query: 'live' })).resolves.toMatchObject({ items: [{}] })
    await search.dispose()
    await persistence.dispose()
    // The resume's write handle read the stored log once; no cold read happened while the owner was live.
    expect(TestPersistence.reads.get(shared.id)).toBe(1)

    const second = new Context()
    await second.plugin(SessionStore)
    await second.plugin(PersistedSessionDataService)
    await second.plugin(SessionProjectionRegistry)
    const persistenceAgain = await second.plugin(TestPersistence)
    const searchAgain = await second.plugin(SqliteSessionQueryEngine, { path })
    await expect(searchSessions(second, { query: 'live' })).resolves.toEqual({ items: [] })
    await expect(searchSessions(second, { query: 'persisted' }))
      .resolves.toMatchObject({ items: [{ header: shared, live: false, persisted: true }] })
    // One cold read serves both searches on the reopened index.
    expect(TestPersistence.reads.get(shared.id)).toBe(2)
    await searchAgain.dispose()
    await persistenceAgain.dispose()
  })

  it('keeps external writes unseen until a lifecycle notification, then reuses the revision', async () => {
    const durable = header('repair')
    TestPersistence.reset([{ meta: durable, events: messageEvents('before repair') }])
    const ctx = await liveContext()
    const persistence = await ctx.plugin(TestPersistence)
    await expect(searchSessions(ctx, { query: 'before' }))
      .resolves.toMatchObject({ items: [{ header: durable }] })
    // An external writer (resume-time torn-tail repair, or another append)
    // replaces the stored log and moves its revision.
    TestPersistence.set({ meta: durable, events: messageEvents('repaired needle') })
    await expect(searchSessions(ctx, { query: 'repaired' })).resolves.toEqual({ items: [] })
    await notifyStored(ctx, durable)

    await expect(searchSessions(ctx, { query: 'repaired' }))
      .resolves.toMatchObject({ items: [{ header: durable }] })
    expect(TestPersistence.reads.get(durable.id)).toBe(2)
    await searchSessions(ctx, { query: 'repaired' })
    expect(TestPersistence.reads.get(durable.id)).toBe(2)
    await persistence.dispose()
  })

  it('recovers on the next search after a persistence failure', async () => {
    TestPersistence.reset([{ meta: header('durable'), events: messageEvents('durable needle') }])
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    TestPersistence.failure = 'offline'
    await expect(searchSessions(ctx, { query: 'needle' }))
      .rejects.toThrow(expectCode('SESSION_QUERY_PERSISTENCE_FAILED'))
    const signal = new AbortController().signal
    await expect(searchSessions(ctx, { query: 'needle' }, { signal }))
      .rejects.toThrow(expectCode('SESSION_QUERY_PERSISTENCE_FAILED'))
    TestPersistence.failure = new Error('still offline')
    await expect(searchSessions(ctx, { query: 'needle' }, { signal }))
      .rejects.toThrow(expectCode('SESSION_QUERY_PERSISTENCE_FAILED'))
    TestPersistence.failure = undefined
    await expect(searchSessions(ctx, { query: 'needle' })).resolves.toMatchObject({ items: [{}] })

  })
})

describe('SQLite schema, cancellation, and real persistence integration', () => {
  it('creates a new database and WAL sidecars owner-only without changing its parent mode', async () => {
    if (process.platform === 'win32') return
    const path = await temporaryPath()
    const directory = dirname(path)
    await chmod(directory, 0o755)

    const ctx = await liveContext({ path })
    await searchSessions(ctx, { query: 'needle' })

    expect((await stat(directory)).mode & 0o777).toBe(0o755)
    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await stat(`${path}-wal`)).mode & 0o777).toBe(0o600)
    expect((await stat(`${path}-shm`)).mode & 0o777).toBe(0o600)
    await (ctx.sessionQuery as SqliteSessionQueryEngine).close()
  })

  it('creates a persistent rollback journal owner-only', async () => {
    if (process.platform === 'win32') return
    const path = await temporaryPath()
    const ctx = await liveContext({ path, journalMode: 'persist' })
    await searchSessions(ctx, { query: 'needle' })

    expect((await stat(path)).mode & 0o777).toBe(0o600)
    expect((await stat(`${path}-journal`)).mode & 0o777).toBe(0o600)
    await (ctx.sessionQuery as SqliteSessionQueryEngine).close()
  })

  it('preserves the mode of an existing database file', async () => {
    if (process.platform === 'win32') return
    const path = await temporaryPath()
    await writeFile(path, '', { mode: 0o644 })
    await chmod(path, 0o644)

    const ctx = await liveContext({ path, journalMode: 'delete' })
    await searchSessions(ctx, { query: 'needle' })

    expect((await stat(path)).mode & 0o777).toBe(0o644)
    await (ctx.sessionQuery as SqliteSessionQueryEngine).close()
  })

  it('surfaces filesystem failures while pre-creating the database', async () => {
    const path = `${await temporaryPath()}\0`
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)

    await expect(ctx.plugin(SqliteSessionQueryEngine, { path })).rejects.toMatchObject({
      code: 'SESSION_QUERY_INDEX_FAILED',

    })
    expect(ctx.sessionQuery).toBeUndefined()
  })

  it('resets a recognized incompatible schema but refuses unknown or foreign tables', { timeout: 20_000 }, async () => {
    const stalePath = await temporaryPath('stale.db')
    const staleOwner = await liveContext({ path: stalePath })
    await (staleOwner.sessionQuery as SqliteSessionQueryEngine).close()
    const stale = new DatabaseSync(stalePath)
    stale.exec(`PRAGMA user_version = ${SESSION_QUERY_SQLITE_SCHEMA_VERSION + 1}`)
    stale.close()
    const staleCtx = await liveContext({ path: stalePath })
    await createLiveSession(staleCtx, { id: brandString<SessionId>('live'), seed: messageEvents('needle') })
    await searchSessions(staleCtx, { query: 'needle' })
    await (staleCtx.sessionQuery as SqliteSessionQueryEngine).close()
    const rebuilt = new DatabaseSync(stalePath)
    expect((rebuilt.prepare('PRAGMA user_version').get() as { user_version: number }).user_version)
      .toBe(SESSION_QUERY_SQLITE_SCHEMA_VERSION)
    rebuilt.close()

    const augmentedPath = await temporaryPath('augmented.db')
    const augmentedOwner = await liveContext({ path: augmentedPath })
    await (augmentedOwner.sessionQuery as SqliteSessionQueryEngine).close()
    const augmented = new DatabaseSync(augmentedPath)
    augmented.exec('CREATE TABLE unrelated(value TEXT)')
    augmented.exec("INSERT INTO unrelated VALUES ('safe')")
    augmented.exec('PRAGMA user_version = 999')
    augmented.close()
    const augmentedCtx = new Context()
    await augmentedCtx.plugin(SessionStore)
    await augmentedCtx.plugin(PersistedSessionDataService)
    await augmentedCtx.plugin(SessionProjectionRegistry)
    await expect(augmentedCtx.plugin(SqliteSessionQueryEngine, { path: augmentedPath }))
      .rejects.toThrow(expectCode('SESSION_QUERY_INDEX_FAILED'))
    expect(augmentedCtx.sessionQuery).toBeUndefined()
    const stillAugmented = new DatabaseSync(augmentedPath)
    expect(stillAugmented.prepare('SELECT value FROM unrelated').get()).toEqual({ value: 'safe' })
    expect(stillAugmented.prepare('PRAGMA user_version').get()).toEqual({ user_version: 999 })
    stillAugmented.close()

    const currentAugmentedPath = await temporaryPath('current-augmented.db')
    const currentAugmentedOwner = await liveContext({ path: currentAugmentedPath })
    await (currentAugmentedOwner.sessionQuery as SqliteSessionQueryEngine).close()
    const currentAugmented = new DatabaseSync(currentAugmentedPath)
    currentAugmented.exec('CREATE TABLE unrelated(value TEXT)')
    currentAugmented.exec("INSERT INTO unrelated VALUES ('safe')")
    currentAugmented.close()
    const currentAugmentedCtx = new Context()
    await currentAugmentedCtx.plugin(SessionStore)
    await currentAugmentedCtx.plugin(PersistedSessionDataService)
    await currentAugmentedCtx.plugin(SessionProjectionRegistry)
    await expect(currentAugmentedCtx.plugin(SqliteSessionQueryEngine, {
      path: currentAugmentedPath,
      journalMode: 'delete',
    })).rejects.toThrow(expectCode('SESSION_QUERY_INDEX_FAILED'))
    expect(currentAugmentedCtx.sessionQuery).toBeUndefined()
    const stillCurrentAugmented = new DatabaseSync(currentAugmentedPath)
    expect(stillCurrentAugmented.prepare('SELECT value FROM unrelated').get()).toEqual({ value: 'safe' })
    expect(stillCurrentAugmented.prepare('PRAGMA user_version').get())
      .toEqual({ user_version: SESSION_QUERY_SQLITE_SCHEMA_VERSION })
    expect(stillCurrentAugmented.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    stillCurrentAugmented.close()

    const foreignPath = await temporaryPath('foreign.db')
    const foreign = new DatabaseSync(foreignPath)
    foreign.exec('PRAGMA journal_mode = WAL')
    foreign.exec('CREATE TABLE canonical(value TEXT)')
    foreign.exec("INSERT INTO canonical VALUES ('safe')")
    foreign.close()
    const foreignCtx = new Context()
    await foreignCtx.plugin(SessionStore)
    await foreignCtx.plugin(PersistedSessionDataService)
    await foreignCtx.plugin(SessionProjectionRegistry)
    await expect(foreignCtx.plugin(SqliteSessionQueryEngine, { path: foreignPath, journalMode: 'delete' }))
      .rejects.toThrow(expectCode('SESSION_QUERY_INDEX_FAILED'))
    expect(foreignCtx.sessionQuery).toBeUndefined()
    const stillForeign = new DatabaseSync(foreignPath)
    expect(stillForeign.prepare('SELECT value FROM canonical').get()).toEqual({ value: 'safe' })
    expect(stillForeign.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    stillForeign.close()

    const wildcardPath = await temporaryPath('sqlite-wildcard.db')
    const wildcard = new DatabaseSync(wildcardPath)
    wildcard.exec('PRAGMA journal_mode = WAL')
    wildcard.exec('CREATE TABLE sqliteX(value TEXT)')
    wildcard.exec("INSERT INTO sqliteX VALUES ('safe')")
    wildcard.close()
    const wildcardCtx = new Context()
    await wildcardCtx.plugin(SessionStore)
    await wildcardCtx.plugin(PersistedSessionDataService)
    await wildcardCtx.plugin(SessionProjectionRegistry)
    await expect(wildcardCtx.plugin(SqliteSessionQueryEngine, {
      path: wildcardPath,
      journalMode: 'delete',
    })).rejects.toThrow(expectCode('SESSION_QUERY_INDEX_FAILED'))
    expect(wildcardCtx.sessionQuery).toBeUndefined()
    const stillWildcard = new DatabaseSync(wildcardPath)
    expect(stillWildcard.prepare('SELECT value FROM sqliteX').get()).toEqual({ value: 'safe' })
    expect(stillWildcard.prepare('PRAGMA application_id').get()).toEqual({ application_id: 0 })
    expect(stillWildcard.prepare('PRAGMA user_version').get()).toEqual({ user_version: 0 })
    expect(stillWildcard.prepare('PRAGMA journal_mode').get()).toEqual({ journal_mode: 'wal' })
    stillWildcard.close()

    const otherAppPath = await temporaryPath('other-app.db')
    const otherApp = new DatabaseSync(otherAppPath)
    otherApp.exec('PRAGMA application_id = 123')
    otherApp.close()
    const otherAppCtx = new Context()
    await otherAppCtx.plugin(SessionStore)
    await otherAppCtx.plugin(PersistedSessionDataService)
    await otherAppCtx.plugin(SessionProjectionRegistry)
    await expect(otherAppCtx.plugin(SqliteSessionQueryEngine, { path: otherAppPath }))
      .rejects.toThrow(expectCode('SESSION_QUERY_INDEX_FAILED'))
    expect(otherAppCtx.sessionQuery).toBeUndefined()
  })

  it('fails plugin initialization without an unhandled rejection or partial service', async () => {
    const path = await temporaryPath('never-queried.db')
    const foreign = new DatabaseSync(path)
    foreign.exec('CREATE TABLE canonical(value TEXT)')
    foreign.close()
    const unhandled: unknown[] = []
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) }
    process.on('unhandledRejection', onUnhandled)
    try {
      const ctx = new Context()
      await ctx.plugin(SessionStore)
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await expect(ctx.plugin(SqliteSessionQueryEngine, { path }))
        .rejects.toThrow(expectCode('SESSION_QUERY_INDEX_FAILED'))
      await new Promise<void>((resolve) => { setImmediate(resolve) })
      expect(unhandled).toEqual([])
      expect(ctx.sessionQuery).toBeUndefined()
    } finally {
      process.off('unhandledRejection', onUnhandled)
    }
  })

  it('reads stored list titles after the optional index fails to open', async () => {
    const path = await temporaryPath('title-invalid-index.db')
    {
      using foreign = new DatabaseSync(path)
      foreign.exec('CREATE TABLE canonical(value TEXT)')
    }
    const meta = header('title-without-index')
    const title: SessionEvent<'session/title'> = {
      type: 'session/title', seq: SessionSeq(0), time: 100,
      data: { title: 'Stored title', messageSeqs: [], source: { kind: 'user' } },
    }
    TestPersistence.reset([{ meta, events: [title] }])
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const persistence = await ctx.plugin(TestPersistence)
    const search = await ctx.plugin(SqliteSessionQueryEngine, { path, openAt: 'first-search' })
    try {
      await expect(searchSessions(ctx, { query: 'needle' }))
        .rejects.toThrow(expectCode('SESSION_QUERY_INDEX_FAILED'))
      const page = await ctx.sessionQuery.pageSessions({ limit: 10 })
      await expect(ctx.sessionQuery.readTitleSnapshots(page.items.map(item => item.header.id)))
        .resolves.toMatchObject([{ sessionId: meta.id, status: 'fulfilled', value: { title: { title: title.data.title } } }])
    } finally {
      await search.dispose()
      await persistence.dispose()
    }
  })

  it('defers an invalid database failure only in first-search mode', async () => {
    const path = await temporaryPath('lazy-invalid.db')
    const foreign = new DatabaseSync(path)
    foreign.exec('CREATE TABLE canonical(value TEXT)')
    foreign.close()

    const lazyCtx = new Context()
    await lazyCtx.plugin(SessionStore)
    await lazyCtx.plugin(PersistedSessionDataService)
    await lazyCtx.plugin(SessionProjectionRegistry)
    const lazy = await lazyCtx.plugin(SqliteSessionQueryEngine, {
      path,
      openAt: 'first-search',
    })
    expect(lazyCtx.sessionQuery).toBeInstanceOf(SqliteSessionQueryEngine)
    await expect(searchSessions(lazyCtx, { query: 'needle' }))
      .rejects.toThrow(expectCode('SESSION_QUERY_INDEX_FAILED'))
    await lazy.dispose()

    const eagerCtx = new Context()
    await eagerCtx.plugin(SessionStore)
    await eagerCtx.plugin(PersistedSessionDataService)
    await eagerCtx.plugin(SessionProjectionRegistry)
    await expect(eagerCtx.plugin(SqliteSessionQueryEngine, { path }))
      .rejects.toThrow(expectCode('SESSION_QUERY_INDEX_FAILED'))
    expect(eagerCtx.sessionQuery).toBeUndefined()
  })


  it.each(['sessions', 'events'] as const)(
    'starts no persistence observation for a pre-aborted %s search',
    async (scope) => {
      const durable = header(`pre-aborted-${scope}`)
      TestPersistence.reset([{ meta: durable, events: messageEvents('needle') }])
      const ctx = await liveContext({ path: ':memory:', openAt: 'first-search' })
      await ctx.plugin(TestPersistence)
      const controller = new AbortController()
      controller.abort(new Error(`pre-aborted ${scope}`))

      const pending = scope === 'sessions'
        ? searchSessions(ctx, { query: 'needle' }, { signal: controller.signal })
        : searchEvents(ctx,
          { sessionFilters: sessionIds(durable.id), query: 'needle' },
          { signal: controller.signal },
        )

      await expect(pending).rejects.toThrow(expectCode('SESSION_QUERY_ABORTED'))
      expect(TestPersistence.listSignals).toEqual([])
      expect(TestPersistence.readSignals).toEqual([])
    },
  )


  it('awaits optional-persistence child-fiber quiescence on disposal', async () => {
    TestPersistence.reset()
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const search = await ctx.plugin(SqliteSessionQueryEngine, { path: ':memory:' })
    const persistence = await ctx.plugin(TestPersistence)
    const optional = (ctx.sessionQuery as unknown as {
      optionalPersistenceFiber: Fiber
    }).optionalPersistenceFiber
    let release!: () => void
    const cleanup = new Promise<void>((resolve) => { release = resolve })
    optional.ctx.effect(() => () => cleanup)

    let settled = false
    const disposing = search.dispose().then(() => { settled = true })
    await Promise.resolve()
    expect(settled).toBe(false)
    release()
    await disposing
    await persistence.dispose()
  })

  it('combines the real JSONL persistence backend with the real search service keylessly', async () => {
    const persistenceRoot = await temporaryPath('sessions')
    const searchPath = await temporaryPath('derived.db')
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const persistence = await ctx.plugin(JsonlSessionPersistence, { root: persistenceRoot, compression: 'none' })
    const search = await ctx.plugin(SqliteSessionQueryEngine, { path: searchPath, openAt: 'first-search' })
    const meta = header('real', 10, { cwd: '/work' })
    const writer = await ctx.sessionPersistence.create(meta)
    await writer.append(messageEvents('real JSONL needle'))
    await writer.close()

    await expect(searchSessions(ctx, { query: 'JSONL needle' }))
      .resolves.toMatchObject({ items: [{ header: meta, persisted: true, live: false }] })
    await expect(searchEvents(ctx, { sessionFilters: sessionIds(meta.id), query: 'JSONL needle' }))
      .resolves.toMatchObject({ items: [{ session: meta, sessionId: meta.id, seq: SessionSeq(0) }] })
    await expect(searchEvents(ctx, { sessionFilters: sessionIds(brandString<SessionId>('absent')), query: 'needle' }))
      .resolves.toEqual({ items: [] })
    await search.dispose()
    const reader = await ctx.sessionPersistence.open(meta.id, 'read')
    expect(reader.header).toMatchObject(meta)
    await expect(reader.read()).resolves.toMatchObject({ events: [{ seq: SessionSeq(0) }] })
    await reader.close()
    await persistence.dispose()
  })

  it('reconciles a reopened derived index: unchanged revisions skip reads, another store reloads', async () => {
    const persistenceRootA = await temporaryPath('sessions-a')
    const persistenceRootB = await temporaryPath('sessions-b')
    const searchPath = await temporaryPath('derived-collision.db')
    const shared = header('same-id', 10)
    const storeSession = async (ctx: Context, events: SessionEvent[]): Promise<void> => {
      const writer = await ctx.sessionPersistence.create(shared)
      await writer.append(events)
      await writer.close()
    }

    const first = new Context()
    await first.plugin(SessionStore)
    await first.plugin(PersistedSessionDataService)
    await first.plugin(SessionProjectionRegistry)
    const persistenceA = await first.plugin(JsonlSessionPersistence, { root: persistenceRootA, compression: 'none' })
    await storeSession(first, messageEvents('alpha source'))
    const openA = vi.spyOn(first.sessionPersistence, 'open')
    const searchA = await first.plugin(SqliteSessionQueryEngine, { path: searchPath })
    await expect(searchSessions(first, { query: 'alpha' }))
      .resolves.toMatchObject({ items: [{ header: shared }] })
    expect(openA).not.toHaveBeenCalled()
    await searchA.dispose()
    await persistenceA.dispose()

    const reopened = new Context()
    await reopened.plugin(SessionStore)
    await reopened.plugin(PersistedSessionDataService)
    await reopened.plugin(SessionProjectionRegistry)
    const persistenceAAgain = await reopened.plugin(JsonlSessionPersistence, { root: persistenceRootA, compression: 'none' })
    const reopenedOpen = vi.spyOn(reopened.sessionPersistence, 'open')
    const searchAAgain = await reopened.plugin(SqliteSessionQueryEngine, { path: searchPath })
    await expect(searchSessions(reopened, { query: 'alpha' }))
      .resolves.toMatchObject({ items: [{ header: shared }] })
    expect(reopenedOpen).not.toHaveBeenCalled()
    await searchAAgain.dispose()
    await persistenceAAgain.dispose()

    const second = new Context()
    await second.plugin(SessionStore)
    await second.plugin(PersistedSessionDataService)
    await second.plugin(SessionProjectionRegistry)
    const persistenceB = await second.plugin(JsonlSessionPersistence, { root: persistenceRootB, compression: 'none' })
    await storeSession(second, messageEvents('bravo source'))
    const openB = vi.spyOn(second.sessionPersistence, 'open')
    const searchB = await second.plugin(SqliteSessionQueryEngine, { path: searchPath })
    await expect(searchSessions(second, { query: 'bravo' }))
      .resolves.toMatchObject({ items: [{ header: shared }] })
    await expect(searchSessions(second, { query: 'alpha' })).resolves.toEqual({ items: [] })
    expect(openB).not.toHaveBeenCalled()
    await searchB.dispose()
    await persistenceB.dispose()
  })
})

function appendText(session: Session, text: string) {
  return session.append('user/message', createUserMessage({
    content: [{ type: 'text', text }], source: { kind: 'user' },
  }), { surfaceOp: 'append' })
}

describe('background indexing and search barriers', () => {
  it.each(['timer', 'count'] as const)('drains on %s without any search and reads only new positions', async (trigger) => {
    const ctx = await liveContext({ path: ':memory:', flushIntervalMs: trigger === 'timer' ? 40 : 60_000, batchMaxEvents: 2 })
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('background') })
    await searchSessions(ctx, { query: 'needle' })
    const prefix = session.seq
    const reads = vi.spyOn(session, 'readEvents')
    appendText(session, 'needle one')
    if (trigger === 'count') {
      await delay(15)
      expect(reads).not.toHaveBeenCalled()
      appendText(session, 'needle two')
    }
    await vi.waitFor(() => { expect(reads).toHaveBeenCalledWith(prefix, session.seq) })
    expect((await searchEvents(ctx, { query: 'needle' })).items).toHaveLength(trigger === 'count' ? 2 : 1)
    expect(reads).toHaveBeenCalledTimes(1)
    reads.mockRestore()
  })

  it('queues a global barrier between two live cuts even with an in-flight batch and a continuously active child', async () => {
    const ctx = await liveContext({ path: ':memory:', batchMaxEvents: 2 })
    const parent = await createLiveSession(ctx, { id: brandString<SessionId>('parent') })
    const child = await createLiveSession(ctx, { id: brandString<SessionId>('child'),
      meta: { parentSession: parent.id, origin: 'subagent', delegationDepth: 1 } })
    const other = await createLiveSession(ctx, { id: brandString<SessionId>('unrelated') })
    await searchSessions(ctx, { query: 'needle' })
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    const read = child.readEvents.bind(child)
    const spy = vi.spyOn(child, 'readEvents').mockImplementationOnce(async (from, to) => {
      started.resolve(undefined)
      await release.promise
      return read(from, to)
    })
    const otherReads = vi.spyOn(other, 'readEvents')
    try {
      appendText(child, 'needle first')
      appendText(child, 'needle second')
      await started.promise
      appendText(child, 'needle third')
      appendText(other, 'unrelated')
      const request = { query: 'needle', sessionFilters: sessionIds(child.id) }
      const barrier = ctx.sessionQuery.searchEvents(request)
      appendText(child, 'needle later')
      release.resolve(undefined)
      const hits = await barrier
      expect(hits.items.map(x => x.snippet).sort()).toEqual(['needle first', 'needle second', 'needle third'])
      expect(otherReads).toHaveBeenCalled()
      expect((await ctx.sessionQuery.searchEvents(request)).items).toHaveLength(4)
    } finally {
      release.resolve(undefined)
      spy.mockRestore()
      otherReads.mockRestore()
    }
  })

  it('shadows previous documents without re-reading the prefix and keeps extra source references current', async () => {
    const ctx = await liveContext()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('replacement') })
    const first = appendText(session, 'needle original')
    const keep = appendText(session, 'needle retained')
    await searchSessions(ctx, { query: 'needle' })
    const from = session.seq
    const reads = vi.spyOn(session, 'readEvents')
    session.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'needle summary' }], source: { kind: 'user' } }), {
      surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq }, sourceEventSeqs: [first.seq, keep.seq],
    })
    const page = await ctx.sessionQuery.searchEvents({ query: 'needle' })
    expect(page.items.map(x => [x.snippet, x.surface]).sort()).toEqual([
      ['needle original', 'shadowed'], ['needle retained', 'current'], ['needle summary', 'current'],
    ])
    expect(reads).toHaveBeenCalledWith(from, session.seq)
    reads.mockRestore()
  })

  it('keeps failed ranges pending and does not report stale hits after a failed barrier', async () => {
    const ctx = await liveContext()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('retry') })
    await searchSessions(ctx, { query: 'needle' })
    const read = vi.spyOn(session, 'readEvents').mockRejectedValueOnce(new Error('failed range'))
    appendText(session, 'needle')
    await expect(ctx.sessionQuery.searchSessions({ query: 'needle' })).rejects.toThrow('failed range')
    expect((await ctx.sessionQuery.searchSessions({ query: 'needle' })).items).toHaveLength(1)
    read.mockRestore()
  })

  it('indexes persisted live rows during normal shutdown without a preceding search', async () => {
    const root = await temporaryPath('sessions')
    const path = await temporaryPath()
    const ctx = new Context()
    contexts.add(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(JsonlSessionPersistence, { root })
    const engine = await ctx.plugin(SqliteSessionQueryEngine, { path })
    await searchSessions(ctx, { query: 'warmup' })
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('shutdown') })
    appendText(session, 'needle before shutdown')
    await ctx.sessions.flush(session)
    await engine.dispose()
    using db = new DatabaseSync(path, { readOnly: true })
    expect(db.prepare('SELECT seq FROM persisted_docs WHERE text MATCH ?').all('needle')).toHaveLength(1)
    expect(db.prepare('SELECT revision FROM persisted_sessions WHERE id = ?').get(session.id)?.revision).toBeDefined()
  })
})

describe('SQLite dirty reconciliation', () => {
  it('does no listing, cold reading, or live projection on unchanged searches', async () => {
    const stored = header('quiet-stored')
    TestPersistence.reset([{ meta: stored, events: messageEvents('stored needle') }])
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    const live = await createLiveSession(ctx, { id: brandString<SessionId>('quiet-live'), seed: messageEvents('live needle') })
    const snapshot = vi.spyOn(live, 'snapshotEvents')
    const stat = vi.spyOn(ctx.sessionPersistence, 'stat')
    await searchSessions(ctx, { query: 'needle' })
    stat.mockClear()
    const projections = snapshot.mock.calls.length
    const lists = TestPersistence.listSignals.length
    await searchSessions(ctx, { query: 'needle' })
    await searchEvents(ctx, { sessionFilters: sessionIds(stored.id), query: 'needle' })
    expect(snapshot).toHaveBeenCalledTimes(projections)
    expect(stat).not.toHaveBeenCalled()
    expect(TestPersistence.listSignals).toHaveLength(lists)
    expect(TestPersistence.reads.get(stored.id)).toBe(1)
    snapshot.mockRestore()
    stat.mockRestore()
  })

  it('upserts document additions, edits, and removals without rewriting unchanged FTS rows', async () => {
    const stored = header('document-delta')
    TestPersistence.reset([{ meta: stored, events: messageEvents('alpha needle') }])
    const path = await temporaryPath()
    const ctx = await liveContext({ path })
    await ctx.plugin(TestPersistence)
    await searchSessions(ctx, { query: 'needle' })
    using db = new DatabaseSync(path, { readOnly: true })
    const docs = () => db.prepare('SELECT rowid, seq, text FROM persisted_docs ORDER BY seq').all()
    const original = docs()[0]
    const extra = { ...messageEvents('beta needle')[0]!, seq: SessionSeq(1) }
    TestPersistence.set({ meta: stored, events: [...messageEvents('alpha needle'), extra] })
    await notifyStored(ctx, stored)
    await searchSessions(ctx, { query: 'needle' })
    expect(docs()).toHaveLength(2)
    expect(docs()[0]).toEqual(original)
    const before = docs()
    TestPersistence.set({ meta: stored, events: [...messageEvents('alpha needle'), extra] })
    await notifyStored(ctx, stored)
    await searchSessions(ctx, { query: 'needle' })
    expect(docs()).toEqual(before)
    TestPersistence.set({ meta: stored, events: messageEvents('edited needle') })
    await notifyStored(ctx, stored)
    await searchSessions(ctx, { query: 'edited' })
    expect(docs()).toMatchObject([{ rowid: original?.['rowid'], seq: 0, text: 'edited needle' }])
    await expect(searchSessions(ctx, { query: 'beta' })).resolves.toEqual({ items: [] })
  })

  it('flushes the real closing writer before retiring its live tail', async () => {
    const ctx = await liveContext()
    const persistence = await ctx.plugin(JsonlSessionPersistence, {
      root: await temporaryPath('closing-sessions'), compression: 'none',
    })
    const writer = await ctx.sessionData.create(brandString<SessionId>('closing-tail'), { createdAt: 10 })
    const session = ctx.sessions.prepare(writer, { mode: 'create' })
    const detach = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'first needle' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    await searchSessions(ctx, { query: 'first' })
    session.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'final tail needle' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    detach()
    await expect(searchSessions(ctx, { query: 'final tail' }))
      .resolves.toMatchObject({ items: [{ header: { id: session.id }, live: false, persisted: true }] })
    await writer.close()
    await persistence.dispose()
  })

  it('refreshes a historical parent only for real related-child notifications', async () => {
    const root = await temporaryPath('related-sessions')
    const path = await temporaryPath()
    const ctx = await liveContext({ path })
    const persistence = await ctx.plugin(JsonlSessionPersistence, { root, compression: 'none' })
    const parent = brandString<SessionId>('historical-parent')
    const child = brandString<SessionId>('historical-child')
    const parentMeta = { type: 'session', version: 3, id: parent, createdAt: 1,
      isSeeded: false, delegationDepth: 0 }
    const store = async (id: SessionIdType, childLabel?: string): Promise<void> => {
      const path = generationLogPath(root, undefined, id, 3, 'none')
      await mkdir(dirname(path), { recursive: true })
      const meta = childLabel === undefined ? { ...parentMeta, id } : {
        ...parentMeta, id, createdAt: 2, origin: 'subagent', parentSession: parent, delegationDepth: 1,
      }
      const event = { type: 'subagent/descriptor', seq: 0, time: 2,
        data: { version: 3, mode: 'continuable', provider: 'spawn', label: childLabel } }
      await writeFile(path, JSON.stringify(meta) + '\n'
        + (childLabel === undefined ? '' : JSON.stringify(event) + '\n'))
    }
    await store(parent)
    await store(child, 'old label')
    const open = vi.spyOn(ctx.sessionPersistence, 'open')
    await expect(searchEvents(ctx, { sessionFilters: sessionIds(parent), query: 'needle' }))
      .resolves.toMatchObject({ items: [] })
    using db = new DatabaseSync(path, { readOnly: true })
    const revision = () => db.prepare('SELECT revision FROM persisted_sessions WHERE id=?').get(parent)
    const previousRevision = revision()
    const unrelated = await createLiveSession(ctx, { id: brandString<SessionId>('unrelated-live'), seed: messageEvents('other needle') })
    unrelated.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'unrelated' }],
      source: { kind: 'user' } }), { surfaceOp: 'append' })
    await searchSessions(ctx, { query: 'old label' })
    await store(child, 'new label')
    await notifyStored(ctx, header(child, 2, { origin: 'subagent', parentSession: parent, delegationDepth: 1 }))
    await searchEvents(ctx, { sessionFilters: sessionIds(parent), query: 'needle' })
    expect(revision()).not.toEqual(previousRevision)
    const reader = await ctx.sessionPersistence.open(parent, 'read')
    expect((await reader.read()).events).toMatchObject([{ type: 'subagent/catalog', data: { label: 'new label' } }])
    await reader.close()
    open.mockRestore()
    await persistence.dispose()
  })
})

describe('SQLite index content', () => {
  it('matches adjacent CJK characters and mixed scripts in live and stored documents', async () => {
    const body = '导言：日本文章的结构。prefix日本language，振り返るカタカナと한국어문장。𠮷野家。'
    const live = brandString<SessionId>('live-cjk')
    const stored = header('stored-cjk')
    TestPersistence.reset([{ meta: stored, events: messageEvents(body) }])
    const ctx = await liveContext()
    const persistence = await ctx.plugin(TestPersistence)
    try {
      await createLiveSession(ctx, { id: live, seed: messageEvents(body) })
      for (const query of ['本文章', '"日本文章"', '日本 结构', 'prefix日本language', 'り返るカタ', '국어문', '的', '𠮷野']) {
        const page = await searchEvents(ctx, { query })
        expect(page.items.map(item => item.sessionId).sort(), query).toEqual([live, stored.id])
        for (const item of page.items) expect(item.snippet, query).toBe(body)
      }
      for (const query of ['"文章 结构"', '日本结构', '카나']) {
        await expect(searchEvents(ctx, { query })).resolves.toEqual({ items: [] })
      }
    } finally {
      await (ctx.sessionQuery as SqliteSessionQueryEngine).close()
      await persistence.dispose()
    }
  })

  it.each(['live', 'JSONL'] as const)('filters %s search without hiding original events', async (source) => {
    const exact = 'bounded 🚀🚀'
    const oversized = 'omitted 🚀🚀!'
    const meta = header('content-rules')
    const small = { id: brandString<ToolCallId>('small'), name: 'examine', arguments: '{"key":"duplicatecandidate"}' }
    const large = { id: brandString<ToolCallId>('large'), name: 'examine', arguments: '{}' }
    const coordinates = { turn: 1, step: 1 }
    const userEvent = (seq: number, text: string, source: SessionEvent<'user/message'>['data']['source']): SessionEvent => ({
      type: 'user/message', seq: SessionSeq(seq), time: seq, surfaceOp: 'append',
      data: createUserMessage({ source, content: [{ type: 'text', text }] }),
    })
    const events: SessionEvent[] = [
      userEvent(0, 'humaninput', { kind: 'user' }),
      userEvent(1, 'jobcompletion', { kind: 'tool-jobs', form: 'notice', summary: 'Job finished' }),
      userEvent(2, 'systemreminder', { kind: 'runtime-context' }),
      userEvent(3, 'thirdpartykind', { kind: 'test' }),
      { type: 'turn/start', seq: SessionSeq(4), time: 4, data: { turn: 1 } },
      { type: 'step/start', seq: SessionSeq(5), time: 5, data: coordinates },
      { type: 'assistant/message', seq: SessionSeq(6), time: 6, surfaceOp: 'append', data: {
        ...coordinates, stream: [], message: createAssistantMessage({ source: { provider: 'mock', model: 'mock' },
          content: [{ type: 'tool-call', ...small }, { type: 'tool-call', ...large }],
        }),
      } },
      { type: 'tool/call', seq: SessionSeq(7), time: 7,
        data: { ...coordinates, callId: small.id, name: small.name, arguments: small.arguments } },
      toolResult(8, '  ' + exact + '\n', small.id),
      { type: 'tool/call', seq: SessionSeq(9), time: 9,
        data: { ...coordinates, callId: large.id, name: large.name, arguments: large.arguments } },
      toolResult(10, oversized, large.id),
      { type: 'step/end', seq: SessionSeq(11), time: 11, data: coordinates },
      { type: 'turn/end', seq: SessionSeq(12), time: 12, data: { turn: 1, reason: { kind: 'completed' } } },
    ]
    const config = new SqliteSessionQueryEngine.Config({ path: ':memory:', openAt: 'first-search', maxIndexedToolResultCodePoints: [...exact].length })
    const ctx = await liveContext(config)
    const persistence = source === 'JSONL' ? await ctx.plugin(JsonlSessionPersistence, {
      root: await temporaryPath('sessions'), compression: 'none',
    }) : undefined
    try {
      if (persistence === undefined) await createLiveSession(ctx, { id: meta.id, seed: events })
      else {
        await using writer = await ctx.sessionPersistence.create(meta)
        await writer.append(events)
      }
      const match = (query: string) => searchEvents(ctx, { query, sessionFilters: sessionIds(meta.id) })
      for (const query of ['humaninput', 'jobcompletion', 'bounded']) {
        await expect(match(query)).resolves.toMatchObject({ items: [{ sessionId: meta.id, snippet: expect.stringContaining(query) }] })
      }
      await expect(match('duplicatecandidate')).resolves.toMatchObject({ items: [{ type: 'assistant/message' }] })
      for (const query of ['systemreminder', 'thirdpartykind', 'omitted']) {
        await expect(match(query)).resolves.toEqual({ items: [] })
      }
      using observation = await ctx.sessionQuery.observeSession(meta.id, { projectionMode: 'none' })
      expect(observation.readEvents(SessionLogOffset(0), SessionLogOffset(events.length))).toEqual(events)
    } finally {
      await (ctx.sessionQuery as SqliteSessionQueryEngine).close()
      await persistence?.dispose()
    }
  })

  it('reuses revisions for equivalent content policy and rebuilds on allowlist or result limit changes', async () => {
    const path = await temporaryPath()
    const stored = header('content-fingerprint')
    const title = 'storytoken'
    const output = 'resulttoken'
    TestPersistence.reset([{ meta: stored, events: [...messageEvents(title), toolResult(1, output)] }])
    const run = async (settings: Omit<ConstructorParameters<typeof SqliteSessionQueryEngine>[1], 'path'>) => {
      const ctx = await liveContext(new SqliteSessionQueryEngine.Config({ path, ...settings }))
      const persistence = await ctx.plugin(TestPersistence)
      try {
        const hits = await searchEvents(ctx, { query: title + ' OR ' + output })
        return hits.items.map(item => item.snippet).sort()
      } finally {
        await (ctx.sessionQuery as SqliteSessionQueryEngine).close()
        await persistence.dispose()
      }
    }
    const initial = { indexedUserMessageSourceKinds: ['user', 'test'], maxIndexedToolResultCodePoints: output.length }
    expect(await run(initial)).toEqual([output, title])
    expect(TestPersistence.reads.get(stored.id)).toBe(1)
    expect(await run({ ...initial, indexedUserMessageSourceKinds: ['test', 'user', 'test'], snippetChars: 72 }))
      .toEqual([output, title])
    expect(TestPersistence.reads.get(stored.id)).toBe(1)
    const shorterResults = { ...initial, maxIndexedToolResultCodePoints: output.length - 1 }
    expect(await run(shorterResults)).toEqual([title])
    expect(await run({ ...shorterResults, indexedUserMessageSourceKinds: [] })).toEqual([])
    expect(TestPersistence.reads.get(stored.id)).toBe(3)
  })
})

describe('SQLite bounded index build', () => {
  it('skips a persisted session above maxIndexedSessionBytes, warns once, and indexes the rest', async () => {
    const oversized = header('oversized-session')
    const indexed = header('indexed-session')
    TestPersistence.reset([
      { meta: oversized, events: messageEvents('oversized needle') },
      { meta: indexed, events: messageEvents('indexed needle') },
    ])
    TestPersistence.sizes.set(oversized.id, 4096)
    TestPersistence.sizes.set(indexed.id, 16)
    const ctx = await liveContext({ path: ':memory:', maxIndexedSessionBytes: 64 })
    await ctx.plugin(TestPersistence)
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})

    const first = await searchSessions(ctx, { query: 'needle' })
    expect(first.items.map(item => item.header.id)).toEqual([indexed.id])
    expect(TestPersistence.reads.get(oversized.id)).toBeUndefined()
    expect(TestPersistence.reads.get(indexed.id)).toBe(1)
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0]?.[0])).toContain(oversized.id)
    expect(String(warn.mock.calls[0]?.[0])).toContain('maxIndexedSessionBytes')

    await searchSessions(ctx, { query: 'needle' })
    expect(warn).toHaveBeenCalledTimes(1)
    expect(TestPersistence.reads.get(oversized.id)).toBeUndefined()
    expect(TestPersistence.reads.get(indexed.id)).toBe(1)
    warn.mockRestore()
  })

  it('keeps the sessions committed before a later observation failure', async () => {
    const committed = header('committed-session')
    const failing = header('failing-session')
    TestPersistence.reset([
      { meta: committed, events: messageEvents('committed needle') },
      { meta: failing, events: messageEvents('failing needle') },
    ])
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    TestPersistence.readEffect = (entry) => {
      if (entry.meta.id === committed.id) TestPersistence.failure = new Error('second read failed')
    }

    await expect(searchSessions(ctx, { query: 'needle' }))
      .rejects.toThrow(expectCode('SESSION_QUERY_PERSISTENCE_FAILED'))
    expect(TestPersistence.reads.get(committed.id)).toBe(1)
    expect(TestPersistence.reads.get(failing.id)).toBe(1)

    TestPersistence.failure = undefined
    const page = await searchSessions(ctx, { query: 'needle' })
    expect([...page.items.map(item => item.header.id)].sort()).toEqual([committed.id, failing.id].sort())
    // The committed row was not read again; only the session that failed before was.
    expect(TestPersistence.reads.get(committed.id)).toBe(1)
    expect(TestPersistence.reads.get(failing.id)).toBe(2)
  })

  it('reports a failed persisted commit and retries the same revision', async () => {
    const path = await temporaryPath()
    const stored = header('commit-failure')
    TestPersistence.reset([{ meta: stored, events: messageEvents('commit needle') }])
    const gate = Promise.withResolvers<undefined>()
    TestPersistence.listGate = gate.promise
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(TestPersistence)
    const query = await ctx.plugin(SqliteSessionQueryEngine, { path })
    using db = new DatabaseSync(path)
    try {
      db.exec("CREATE TRIGGER refuse_insert BEFORE INSERT ON persisted_sessions BEGIN SELECT RAISE(ABORT, 'fixture refused write'); END")
      gate.resolve(undefined)
      await expect(searchSessions(ctx, { query: 'needle' })).rejects.toMatchObject({ code: 'SESSION_QUERY_INDEX_FAILED' })
      expect(db.prepare('SELECT id FROM persisted_sessions').all()).toEqual([])
      db.exec('DROP TRIGGER refuse_insert')
      await expect(searchSessions(ctx, { query: 'needle' })).resolves.toMatchObject({ items: [{ header: { id: stored.id } }] })
    } finally {
      gate.resolve(undefined)
      await query.dispose()
    }
  })

  it('reuses one live index row while a live session is unchanged and refreshes it after an append', async () => {
    TestPersistence.reset()
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    const live = await createLiveSession(ctx, { id: brandString<SessionId>('live-fingerprint'), seed: messageEvents('alpha needle') })
    await expect(searchEvents(ctx, { sessionFilters: sessionIds(live.id), query: 'needle' })).resolves.toMatchObject({ items: [{ session: { id: live.id } }] })
    await expect(searchEvents(ctx, { sessionFilters: sessionIds(live.id), query: 'needle' })).resolves.toMatchObject({ items: [{ session: { id: live.id } }] })

    live.append('user/message', createUserMessage({
      content: [{ type: 'text', text: 'beta needle' }], source: { kind: 'user' },
    }), { surfaceOp: 'append' })
    const refreshed = await searchEvents(ctx, { sessionFilters: sessionIds(live.id), query: 'needle' })
    expect(refreshed.items.map(hit => hit.snippet).sort()).toEqual(['alpha needle', 'beta needle'])
  })

  it('evicts a previously indexed session whose stored log crosses the bound, then rebuilds it', async () => {
    const growing = header('growing-session')
    const stable = header('stable-session')
    TestPersistence.reset([
      { meta: growing, events: messageEvents('grow needle') },
      { meta: stable, events: messageEvents('stable needle') },
    ])
    TestPersistence.sizes.set(growing.id, 16)
    TestPersistence.sizes.set(stable.id, 16)
    const path = await temporaryPath()
    const ctx = await liveContext({ path, maxIndexedSessionBytes: 64 })
    await ctx.plugin(TestPersistence)
    using db = new DatabaseSync(path, { readOnly: true })
    const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const indexedIds = (): string[] =>
      (db.prepare('SELECT id FROM persisted_sessions ORDER BY id').all() as Array<{ id: string }>)
        .map(row => row.id)
    const generation = (): number => (
      db.prepare('SELECT global_generation FROM search_state WHERE singleton = 1').get() as { global_generation: number }
    ).global_generation

    const first = await searchSessions(ctx, { query: 'needle', limit: 1 })
    expect(first.items).toHaveLength(1)
    const cursor = first.nextCursor
    if (cursor === undefined) throw new Error('expected a cursor')
    expect(indexedIds()).toEqual([growing.id, stable.id])
    const generationBefore = generation()

    // The stored artifact crosses the bound and the stored revision keeps moving.
    TestPersistence.sizes.set(growing.id, 4096)
    TestPersistence.set({ meta: growing, events: messageEvents('grow needle') })
    await notifyStored(ctx, growing)

    const evicted = await searchSessions(ctx, { query: 'needle' })
    expect(evicted.items.map(item => item.header.id)).toEqual([stable.id])
    expect(indexedIds()).toEqual([stable.id])
    expect(generation()).toBeGreaterThan(generationBefore)
    // The oversized log is never read, and its stale row can no longer answer pages.
    expect(TestPersistence.reads.get(growing.id)).toBe(1)
    await expect(searchSessions(ctx, { query: 'needle', limit: 1, cursor }))
      .resolves.toEqual({ items: [] })
    expect(warn).toHaveBeenCalledTimes(1)

    // Dropping back under the bound indexes it again.
    TestPersistence.sizes.set(growing.id, 16)
    await notifyStored(ctx, growing)
    const rebuilt = await searchSessions(ctx, { query: 'needle' })
    expect([...rebuilt.items.map(item => item.header.id)].sort()).toEqual([growing.id, stable.id].sort())
    expect(indexedIds()).toEqual([growing.id, stable.id])
    warn.mockRestore()
  })

  it('removes a previously observed session after its lifecycle marks storage dirty', async () => {
    const vanishing = header('vanishing-session')
    TestPersistence.reset([{ meta: vanishing, events: messageEvents('vanish needle') }])
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    await searchSessions(ctx, { query: 'needle' })
    TestPersistence.entries.delete(vanishing.id)
    await notifyStored(ctx, vanishing)

    const page = await searchSessions(ctx, { query: 'needle' })
    expect(page.items).toEqual([])
  })

  it('builds a live fingerprint without serializing the whole session log into one string', async () => {
    TestPersistence.reset([{ meta: header('persisted-serialization'), events: messageEvents('persisted needle') }])
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    await createLiveSession(ctx, { id: brandString<SessionId>('live-serialization'), seed: messageEvents('live needle') })
    const stringify = vi.spyOn(JSON, 'stringify')
    try {
      await searchSessions(ctx, { query: 'needle' })
    } finally {
      stringify.mockRestore()
    }
    const wholeLogCalls = stringify.mock.calls.filter(([value]) => {
      if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
      const record = value as Record<string, unknown>
      return 'header' in record && Array.isArray(record.events)
    })
    expect(wholeLogCalls).toEqual([])
  })
})

describe('shared historical BM25', () => {
  it('matches native historical session-best and complete pages after moving identical bodies into live', async () => {
    const entries = Array.from({ length: 24 }, (_, i) => ({
      meta: header(`bm25-${String(i).padStart(2, '0')}`),
      events: [
        ...messageEvents(`${'alpha '.repeat(1 + i % 5)}${'filler '.repeat(i * 3)}`, 10),
        { ...messageEvents(`alpha alpha alpha ${'other '.repeat(i * 7)}`, 20)[0]!, seq: SessionSeq(1) },
      ],
    }))
    TestPersistence.reset(entries)
    const path = await temporaryPath()
    const ctx = await liveContext({ path, defaultLimit: 5, maxLimit: 50 })
    await ctx.plugin(TestPersistence)
    const collect = async () => {
      const hits: string[] = []
      let cursor: ReturnType<typeof SessionSearchCursor> | undefined
      do {
        const page = await searchSessions(ctx, { query: 'alpha', limit: 5, ...cursor === undefined ? {} : { cursor } })
        hits.push(...page.items.map(item => `${item.header.id}:${item.bestMatch.seq}`))
        cursor = page.nextCursor
      } while (cursor !== undefined)
      return hits
    }
    const historical = await collect()
    for (const entry of entries.filter((_, i) => i % 3 === 0)) {
      await createLiveSession(ctx, { id: entry.meta.id, seed: entry.events, meta: { createdAt: 1 } })
    }
    expect(await collect()).toEqual(historical)
    await createLiveSession(ctx, { id: brandString<SessionId>('irrelevant-long-live'), seed: messageEvents('filler '.repeat(2000)) })
    expect(await collect()).toEqual(historical)
    using db = new DatabaseSync(path, { readOnly: true })
    const gold = db.prepare(`WITH hits AS MATERIALIZED (
      SELECT session_id,CAST(seq AS INTEGER) seq,CAST(time AS INTEGER) time,bm25(persisted_docs) score
      FROM persisted_docs WHERE persisted_docs MATCH '"alpha"'
    ), ranked AS (SELECT *,ROW_NUMBER() OVER(PARTITION BY session_id ORDER BY score,time DESC,seq DESC) n FROM hits)
    SELECT session_id,seq FROM ranked WHERE n=1 ORDER BY score,time DESC,session_id,seq DESC`).all()
    expect(historical).toEqual(gold.map(row => `${String(row['session_id'])}:${String(row['seq'])}`))
    await (ctx.sessionQuery as SqliteSessionQueryEngine).close()
  })

  it('reranks continued event pages when another historical revision changes', async () => {
    const background = header('background')
    TestPersistence.reset([{ meta: background, events: messageEvents('anchor') }])
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    const target = await createLiveSession(ctx, { id: brandString<SessionId>('bm25-target'), seed: [
      ...messageEvents('novel novel ' + 'filler '.repeat(30)),
      { ...messageEvents('novel', 2)[0]!, seq: SessionSeq(1) },
    ] })
    await searchSessions(ctx, { query: 'novel' })
    const initial = await searchEvents(ctx, { sessionFilters: sessionIds(target.id), query: 'novel', limit: 1 })
    expect(initial.items[0]?.seq).toBe(1)
    await createLiveSession(ctx, { id: brandString<SessionId>('unrelated-live'), seed: messageEvents('unrelated') })
    await expect(searchEvents(ctx, { sessionFilters: sessionIds(target.id), query: 'novel', limit: 1, cursor: initial.nextCursor! }))
      .resolves.toMatchObject({ items: [{ seq: 0 }] })
    TestPersistence.set({ meta: background, events: messageEvents('anchor '.repeat(1000)) })
    await notifyStored(ctx, background)
    await searchSessions(ctx, { query: 'anchor' })
    await expect(searchEvents(ctx, { sessionFilters: sessionIds(target.id), query: 'novel', limit: 1, cursor: initial.nextCursor! }))
      .resolves.toMatchObject({ items: [{ seq: 1 }] })
    const revised = await searchEvents(ctx, { sessionFilters: sessionIds(target.id), query: 'novel', limit: 1 })
    expect(revised.items[0]?.seq).toBe(0)
    await (ctx.sessionQuery as SqliteSessionQueryEngine).close()
  })

  it('ranks with a live background for tokenless history and tracks appended token lengths', async () => {
    TestPersistence.reset([{ meta: header('no-tokens'), events: messageEvents('😀 !!!') }])
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    const target = await createLiveSession(ctx, { id: brandString<SessionId>('live-lengths'), seed: [
      ...messageEvents('alpha alpha alpha'),
      { ...messageEvents('alpha ' + 'filler '.repeat(20), 2)[0]!, seq: SessionSeq(1) },
    ] })
    const first = await searchEvents(ctx, { sessionFilters: sessionIds(target.id), query: 'alpha', limit: 1 })
    expect(first.items[0]?.seq).toBe(0)
    target.append('user/message', createUserMessage({ content: [{ type: 'text', text: 'alpha alpha alpha alpha' }], source: { kind: 'user' } }), { surfaceOp: 'append' })
    await searchEvents(ctx, { sessionFilters: sessionIds(target.id), query: 'alpha' })
    await expect(searchEvents(ctx, { sessionFilters: sessionIds(target.id), query: 'alpha', limit: 1, cursor: first.nextCursor! }))
      .resolves.toMatchObject({ items: [{ seq: 0 }] })
    await (ctx.sessionQuery as SqliteSessionQueryEngine).close()
  })
})

describe('BM25 source-independent ties', () => {
  it.each([1, 7, 31, 100, 1000])('uses metadata ties for identical bodies with historical length %i', async (length) => {
    const stored = header('z-identical')
    const body = 'alpha alpha alpha ' + 'filler '.repeat(13)
    TestPersistence.reset([
      { meta: stored, events: messageEvents(body, 10) },
      { meta: header('tie-background'), events: messageEvents('background '.repeat(length)) },
    ])
    const ctx = await liveContext()
    await ctx.plugin(TestPersistence)
    await createLiveSession(ctx, { id: brandString<SessionId>('a-identical'), seed: messageEvents(body, 10), meta: { createdAt: 1 } })
    const page = await searchSessions(ctx, { query: 'alpha' })
    expect(page.items.map(item => item.header.id)).toEqual([brandString<SessionId>('a-identical'), stored.id])
    await (ctx.sessionQuery as SqliteSessionQueryEngine).close()
  })
})

describe('SQLite document-key sidecar', () => {
  const upstreamTables = [
    'persisted_docs', 'persisted_docs_config', 'persisted_docs_content', 'persisted_docs_data',
    'persisted_docs_docsize', 'persisted_docs_idx', 'persisted_sessions', 'search_state',
  ]

  async function persistedOwner(
    config: ConstructorParameters<typeof SqliteSessionQueryEngine>[1],
  ): Promise<{ ctx: Context; close: () => Promise<void> }> {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const persistence = await ctx.plugin(TestPersistence)
    const search = await ctx.plugin(SqliteSessionQueryEngine, config)
    return { ctx, close: async () => { await search.dispose(); await persistence.dispose() } }
  }

  function userTables(path: string): string[] {
    const db = new DatabaseSync(path)
    const rows = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' ORDER BY name").all() as Array<{ name: string }>
    db.close()
    return rows.map(row => row.name)
  }

  it('reopens on the same revision and reads indexed title presence and absence without reading logs', async () => {
    const path = await temporaryPath()
    const named = header('indexed-title')
    const unnamed = header('indexed-no-title')
    const latest: SessionEvent<'session/title'> = {
      type: 'session/title', seq: SessionSeq(2), time: 101,
      data: { title: 'Indexed title', source: { kind: 'user' }, messageSeqs: [] },
    }
    TestPersistence.reset([
      { meta: named, events: [...messageEvents('needle'), { ...latest, seq: SessionSeq(1), time: 100,
        data: { ...latest.data, title: 'Earlier title' } }, latest] },
      { meta: unnamed, events: messageEvents('needle') },
    ])
    const first = await persistedOwner({ path })
    try {
      expect((await searchSessions(first.ctx, { query: 'needle' })).items).toHaveLength(2)
    } finally {
      await first.close()
    }
    TestPersistence.reads.clear()
    const reopened = await persistedOwner({ path })
    try {
      expect(await reopened.ctx.sessionQuery.readTitle(named.id)).toEqual({
        ...latest.data, eventSeq: latest.seq, updatedAt: latest.time,
      })
      expect(await reopened.ctx.sessionQuery.readTitle(unnamed.id)).toBeUndefined()
      expect(TestPersistence.reads.size).toBe(0)
    } finally {
      await reopened.close()
    }
  })

  it('cold-reads a changed revision and does not backfill a stale index row', async () => {
    const path = await temporaryPath()
    const meta = header('changed-title')
    const title: SessionEvent<'session/title'> = {
      type: 'session/title', seq: SessionSeq(1), time: 100,
      data: { title: 'Previous title', source: { kind: 'user' }, messageSeqs: [] },
    }
    TestPersistence.reset([{ meta, events: [...messageEvents('needle'), title] }])
    const first = await persistedOwner({ path })
    let priorRevision: SessionPersistenceRevision | undefined
    try {
      expect((await searchSessions(first.ctx, { query: 'needle' })).items).toHaveLength(1)
      priorRevision = (await first.ctx.sessionPersistence.stat(meta.id))?.revision
    } finally {
      await first.close()
    }
    TestPersistence.set({ meta, events: [...messageEvents('needle'), { ...title, time: 110,
      data: { ...title.data, title: 'Current title' } }] })
    TestPersistence.reads.clear()
    const warmup = Promise.withResolvers<undefined>()
    TestPersistence.listGate = warmup.promise
    let close: (() => Promise<void>) | undefined
    try {
      const reopened = await persistedOwner({ path })
      close = reopened.close
      expect(await reopened.ctx.sessionQuery.readTitle(meta.id)).toEqual({
        title: 'Current title', source: { kind: 'user' }, messageSeqs: [], eventSeq: title.seq, updatedAt: 110,
      })
      expect(TestPersistence.reads.get(meta.id)).toBe(1)
      using db = new DatabaseSync(path, { readOnly: true })
      const row = db.prepare('SELECT revision, title_json FROM persisted_sessions WHERE id = ?').get(meta.id)
      expect(row?.revision).toBe(priorRevision)
      expect(JSON.parse(String(row?.title_json))).toEqual({ ...title.data, eventSeq: title.seq, updatedAt: title.time })
    } finally {
      try { await close?.() } finally { warmup.resolve(undefined) }
    }
  })

  it('backfills an unknown title of the indexed revision without changing generations', async () => {
    const path = await temporaryPath()
    const meta = header('backfill-title')
    const title: SessionEvent<'session/title'> = {
      type: 'session/title', seq: SessionSeq(1), time: 100,
      data: { title: 'Observed title', source: { kind: 'user' }, messageSeqs: [] },
    }
    TestPersistence.reset([{ meta, events: [...messageEvents('needle'), title] }])
    const first = await persistedOwner({ path })
    try {
      expect((await searchSessions(first.ctx, { query: 'needle' })).items).toHaveLength(1)
    } finally {
      await first.close()
    }
    {
      using db = new DatabaseSync(path)
      db.exec('UPDATE persisted_sessions SET title_json = NULL, title_known = 0')
    }
    TestPersistence.reads.clear()
    const reopened = await persistedOwner({ path })
    try {
      const snapshot = { ...title.data, eventSeq: title.seq, updatedAt: title.time }
      expect(await reopened.ctx.sessionQuery.readTitle(meta.id)).toEqual(snapshot)
      expect(TestPersistence.reads.get(meta.id)).toBe(1)
      using db = new DatabaseSync(path, { readOnly: true })
      db.prepare('ATTACH DATABASE ? AS keys').run(path + '.keys.db')
      const row = db.prepare('SELECT title_json, title_known, generation FROM persisted_sessions').get()
      expect(row).toMatchObject({ title_known: 1, generation: 1 })
      expect(JSON.parse(String(row?.title_json))).toEqual(snapshot)
      expect(db.prepare('SELECT global_generation FROM search_state').get()).toEqual({ global_generation: 1 })
      expect(db.prepare('SELECT main_generation FROM keys.key_state').get()).toEqual({ main_generation: 1 })
    } finally {
      await reopened.close()
    }
  })

  it('keeps the document-key table in the sidecar and uses its index for document lookups', async () => {
    const path = await temporaryPath()
    TestPersistence.reset([
      { meta: header('first'), events: messageEvents('first needle') },
      { meta: header('second'), events: messageEvents('second needle') },
    ])
    const owner = await persistedOwner({ path })
    await createLiveSession(owner.ctx, { id: brandString<SessionId>('live'), seed: messageEvents('live needle') })
    await searchSessions(owner.ctx, { query: 'needle' })
    using db = new DatabaseSync(path, { readOnly: true })
    db.prepare('ATTACH DATABASE ? AS keys').run(path + '.keys.db')
    const plan = db.prepare(`EXPLAIN QUERY PLAN SELECT d.rowid FROM keys.persisted_doc_keys k
      CROSS JOIN persisted_docs d ON d.rowid = k.doc_rowid WHERE k.session_id = ?`).all('first') as Array<{ detail: string }>
    expect(plan[0]?.detail).toContain('USING COVERING INDEX persisted_doc_keys_session')
    await owner.close()

    expect(userTables(path)).toEqual(upstreamTables)
    const main = new DatabaseSync(path)
    expect(main.prepare('PRAGMA user_version').get()).toEqual({ user_version: SESSION_QUERY_SQLITE_SCHEMA_VERSION })
    const generation = main.prepare('SELECT global_generation FROM search_state').get() as { global_generation: number }
    const documents = main.prepare('SELECT rowid AS doc_rowid, session_id, CAST(seq AS INTEGER) AS seq FROM persisted_docs ORDER BY rowid').all()
    main.close()
    const keys = new DatabaseSync(`${path}.keys.db`)
    expect(keys.prepare('PRAGMA application_id').get()).toEqual({ application_id: SESSION_QUERY_SQLITE_KEYS_APPLICATION_ID })
    expect(keys.prepare('PRAGMA user_version').get()).toEqual({ user_version: SESSION_QUERY_SQLITE_KEYS_SCHEMA_VERSION })
    expect(keys.prepare('SELECT doc_rowid, session_id, seq FROM persisted_doc_keys ORDER BY doc_rowid').all()).toEqual(documents)
    expect(documents).toHaveLength(2)
    expect(keys.prepare('SELECT main_generation FROM key_state').get()).toEqual({ main_generation: generation.global_generation })
    keys.close()
  })

  it('rebuilds a missing or stale sidecar from the main index without rereading unchanged logs', { timeout: 20_000 }, async () => {
    const path = await temporaryPath()
    const keysPath = `${path}.keys.db`
    const changed = header('changed')
    TestPersistence.reset([
      { meta: header('unchanged'), events: messageEvents('unchanged needle') },
      { meta: changed, events: messageEvents('old needle') },
    ])
    const first = await persistedOwner({ path })
    await searchSessions(first.ctx, { query: 'needle' })
    await first.close()

    const replaceAndSearch = async (text: string) => {
      TestPersistence.set({ meta: changed, events: messageEvents(`${text} needle`) })
      const owner = await persistedOwner({ path })
      await searchSessions(owner.ctx, { query: 'needle' })
      using db = new DatabaseSync(path, { readOnly: true })
      const rows = db.prepare("SELECT text FROM persisted_docs WHERE session_id = 'changed'").all()
      await owner.close()
      return rows
    }

    await rm(keysPath)
    expect(await replaceAndSearch('missing')).toEqual([{ text: 'missing needle' }])

    // Another index owner writes only the main file and advances its generation.
    const keys = new DatabaseSync(keysPath)
    keys.exec('DELETE FROM persisted_doc_keys')
    keys.close()
    const main = new DatabaseSync(path)
    main.exec('UPDATE search_state SET global_generation = global_generation + 1')
    main.close()
    expect(await replaceAndSearch('stale')).toEqual([{ text: 'stale needle' }])
    expect(Object.fromEntries(TestPersistence.reads)).toEqual({ unchanged: 1, changed: 3 })
  })

  it('honors an explicit keysPath and refuses an unusable sidecar', async () => {
    const path = await temporaryPath()
    const keysPath = join(dirname(path), 'nested', 'custom.keys.db')
    const owner = await liveContext({ path, keysPath })
    await searchSessions(owner, { query: 'needle' })
    await (owner.sessionQuery as SqliteSessionQueryEngine).close()
    expect(userTables(keysPath)).toEqual(['key_state', 'persisted_doc_keys'])
    await expect(stat(`${path}.keys.db`)).rejects.toMatchObject({ code: 'ENOENT' })

    const outdated = new DatabaseSync(keysPath)
    outdated.exec(`PRAGMA user_version = ${SESSION_QUERY_SQLITE_KEYS_SCHEMA_VERSION + 1}`)
    outdated.close()
    const reset = await liveContext({ path, keysPath })
    await searchSessions(reset, { query: 'needle' })
    await (reset.sessionQuery as SqliteSessionQueryEngine).close()
    const resetKeys = new DatabaseSync(keysPath)
    expect(resetKeys.prepare('PRAGMA user_version').get()).toEqual({ user_version: SESSION_QUERY_SQLITE_KEYS_SCHEMA_VERSION })
    resetKeys.close()

    await expect(liveContext({ path, keysPath: path })).rejects.toThrow(expectCode('SESSION_QUERY_INDEX_FAILED'))
    const foreignPath = await temporaryPath('foreign.keys.db')
    const foreign = new DatabaseSync(foreignPath)
    foreign.exec('PRAGMA application_id = 123')
    foreign.close()
    await expect(liveContext({ path, keysPath: foreignPath })).rejects.toThrow(expectCode('SESSION_QUERY_INDEX_FAILED'))
    const augmented = new DatabaseSync(keysPath)
    augmented.exec('CREATE TABLE unrelated(value TEXT)')
    augmented.close()
    await expect(liveContext({ path, keysPath })).rejects.toThrow(expectCode('SESSION_QUERY_INDEX_FAILED'))
    const canonicalPath = await temporaryPath('canonical.keys.db')
    const canonical = new DatabaseSync(canonicalPath)
    canonical.exec('CREATE TABLE canonical(value TEXT)')
    canonical.close()
    await expect(liveContext({ path, keysPath: canonicalPath })).rejects.toThrow(expectCode('SESSION_QUERY_INDEX_FAILED'))
    expect(() => new SqliteSessionQueryEngine(new Context(), { path, keysPath: ' ' }))
      .toThrow(expectCode('SESSION_QUERY_INVALID_CONFIG'))
  })
})
