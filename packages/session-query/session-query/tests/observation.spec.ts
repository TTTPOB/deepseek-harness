import { z } from 'zod'
import { brandString } from '@deepseek-ai/dsh-brand'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createToolResultMessage, createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionLogOffset, SessionSeq, SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionHeader, SessionId as SessionIdType } from '@deepseek-ai/dsh-session'
import type { SessionStateDefinition } from '@deepseek-ai/dsh-session-data'
import SessionStore from '@deepseek-ai/dsh-session-store'
import SessionPersistence, {
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
  type SessionPersistenceRevision,
  SessionReadOnlyError,
} from '@deepseek-ai/dsh-session-persistence'
import type {
  SessionAccess,
  SessionHandle,
  SessionHandleReadOptions,
  SessionHandleReadResult,
  SessionPersistenceSnapshot,
  SessionPersistenceStatOptions,
} from '@deepseek-ai/dsh-session-persistence'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { createDetachedSession, createLiveSession, prepareStoredSession } from '@deepseek-ai/dsh-agent-loop-testkit'
import { describe, expect, it, vi } from 'vitest'
import { SessionObservationReader, analyzeObservation } from '../src/observation.ts'
import { EventLogAnalysis } from '../src/tracing.ts'
import { currentSessionMessageProjections } from '@deepseek-ai/dsh-session-format-catalog/message-projections'
import { TestSessionQueryEngine } from './test-service.ts'
import TokenMeter from '@deepseek-ai/dsh-token-meter'
import type { SessionCaptureReader, SessionObservation } from '../src/index.ts'

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    testColdEarlyMessages: number
    testColdLateMessages: number
    testObservedEvents: number
    testStoppedUnit: number
  }
}

/** Counts user-message events from the transition state. */
type MessageCountTransition = (state: number, event: SessionEvent) => number

function header(id: string): SessionHeader {
  return { version: SESSION_FORMAT_VERSION, id: brandString<SessionId>(id), createdAt: 1, isSeeded: false, cwd: '/workspace' }
}

function messageEvent(seq: number, text: string): SessionEvent<'user/message'> {
  return {
    type: 'user/message',
    seq: SessionSeq(seq),
    time: seq + 1,
    data: createUserMessage({
      content: [{ type: 'text', text }], source: { kind: 'user' },
    }),
    surfaceOp: 'append',
  }
}

/** A log whose writer crashed mid-turn: read-only viewing must balance it in memory. */
function interruptedLog(text: string): SessionEvent[] {
  return [
    { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
    messageEvent(1, text),
  ]
}

interface StoredEntry {
  header: SessionHeader
  events: SessionEvent[]
  revision: string
}

interface StubCounters {
  stat: number
  open: number
  read: number
}

interface StubHooks {
  /** Runs inside `stat` before it resolves. */
  onStat?: () => void | Promise<void>
  /** Runs inside `read` before it resolves. */
  onRead?: () => void | Promise<void>
  /** Observes the detached values returned by `read`. */
  onReadResult?: (events: SessionEvent[]) => void
  /** Replaces the read result for every open handle. */
  readFailure?: unknown
  /** Replaces the stat result. */
  statFailure?: unknown
}

/** Object-stub persistence: the members the observation reader touches, plus `create` and write handles for the mounted provider. */
function stubPersistence(
  store: Map<SessionIdType, StoredEntry>,
  counters: StubCounters,
  hooks: StubHooks = {},
): SessionPersistence {
  const stat = async (
    id: SessionIdType,
    options?: SessionPersistenceStatOptions,
  ): Promise<SessionPersistenceSnapshot | undefined> => {
    counters.stat += 1
    void options
    const entry = store.get(id)
    await hooks.onStat?.()
    if (hooks.statFailure !== undefined) {
      // Exercise containment of a backend violating the Error rejection convention.
      // oxlint-disable-next-line typescript/prefer-promise-reject-errors
      return Promise.reject(hooks.statFailure)
    }
    if (entry === undefined) return Promise.resolve(undefined)
    return Promise.resolve({
      header: structuredClone(entry.header),
      revision: brandString<SessionPersistenceRevision>(entry.revision),
    })
  }
  const open = (id: SessionIdType, access: SessionAccess): Promise<SessionHandle> => {
    counters.open += 1
    const entry = store.get(id)
    if (entry === undefined) return Promise.reject(new SessionPersistenceNotFoundError(id))
    const handle: SessionHandle = {
      id,
      header: structuredClone(entry.header),
      inheritedEventCount: SessionLogOffset(0),
      access,
      read: async (
        _offset?: number,
        _length?: number,
        options?: SessionHandleReadOptions,
      ): Promise<SessionHandleReadResult> => {
        counters.read += 1
        void options
        await hooks.onRead?.()
        if (hooks.readFailure !== undefined) {
          // oxlint-disable-next-line typescript/prefer-promise-reject-errors
          return Promise.reject(hooks.readFailure)
        }
        const events = structuredClone(entry.events)
        hooks.onReadResult?.(events)
        return Promise.resolve({ eventState: 'detached', events })
      },
      append: (events) => {
        if (access !== 'write') return Promise.reject(new SessionReadOnlyError(id, 'append'))
        entry.events.push(...structuredClone(events))
        return Promise.resolve()
      },
      flush: () => access === 'write' ? Promise.resolve() : Promise.reject(new SessionReadOnlyError(id, 'flush')),
      close: () => Promise.resolve(),
      [Symbol.asyncDispose]: () => Promise.resolve(),
    }
    return Promise.resolve(handle)
  }
  const create = (header: SessionHeader): Promise<SessionHandle> => {
    store.set(header.id, { header: structuredClone(header), events: [], revision: `created:${header.id}` })
    return open(header.id, 'write')
  }
  return { stat, open, create } as never
}

/**
 * Resume the stored Session `id` through the mounted provider while a cold
 * read of it is in flight, as a concurrent resume does: the provider opens a
 * write handle on the same stub, the Store prepares the Session in restore
 * mode, and the calling fiber enters and announces it. Runs once per stub
 * hook; the resume's own read of the stub re-enters the hook and returns.
 * @param ctx - test context with the stub mounted as `sessionPersistence`.
 * @param id - stored Session to attach.
 * @returns a hook body that attaches the Session once.
 */
function attachOnce(ctx: Context, id: SessionIdType): () => Promise<void> {
  let attaching = false
  return async () => {
    if (attaching) return
    attaching = true
    const data = await ctx.sessionData.open(id, { mode: 'write' })
    const session = prepareStoredSession(ctx, data, { mode: 'restore' })
    await data.flush()
    ctx.effect(function* () {
      yield ctx.sessions.enter(session)
      ctx.sessions.announce(session)
      yield () => data.close()
    }, 'observation.spec attachOnce()')
  }
}

/** A context with the Session store, the projection registry, and the persisted SessionData service that requires it. */
async function readerContext(): Promise<Context> {
  const ctx = new Context()
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  return ctx
}

/** Private consumer adapter: capture always supplies the original complete Session. */
function measureCaptured(meter: TokenMeter, reader: SessionCaptureReader) {
  return meter.measure(reader as Session)
}

function captureNodes(reader: SessionCaptureReader, observation: SessionObservation) {
  return reader.surface.nodes.map((seq) => {
    const event = observation.readEvents(SessionLogOffset(seq), SessionLogOffset(seq + 1))[0]!
    return { seq, message: structuredClone(reader.deriveEventMessage(event)) }
  })
}

describe('captureSession synchronous store sampling', () => {
  it('passes the original live Session and fixes nodes, messages, routing, and meter output before yielding', async () => {
    const ctx = await readerContext()
    await ctx.plugin(TokenMeter)
    await ctx.plugin(TestSessionQueryEngine)
    const live = await createLiveSession(ctx, { id: brandString<SessionId>('capture-live') })
    live.append('request/header', { reason: 'initial', header: { config: { provider: 'mock', model: 'first' } } })
    live.append('request/context', { provider: 'mock', model: 'first', contextWindow: 1000 })
    live.append('step/start', { turn: 1, step: 1 })
    const original = live.append('user/message', messageEvent(0, 'original').data, { surfaceOp: 'append' })
    live.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
      source: { provider: 'mock', model: 'first' }, content: [],
    }) }, { surfaceOp: 'append' })
    let called = false
    let borrowed: SessionObservation | undefined
    const pending = ctx.sessionQuery.captureSession(live.id, (reader, observation) => {
      called = true
      borrowed = observation
      expect(reader).toBe(live)
      return {
        nodes: captureNodes(reader, observation), cut: observation.cursor,
        header: structuredClone(reader.requestHeader()), context: structuredClone(reader.requestContext()),
        replaceGeneration: reader.surface.replaceGeneration, contentGeneration: reader.surface.contentGeneration,
        measured: measureCaptured(ctx.tokenMeter, reader),
      }
    }, { projectionMode: 'none' })
    expect(called).toBe(true)
    expect(() => borrowed!.retain()).toThrow('is disposed')
    live.append('user/message', messageEvent(0, 'replacement').data, {
      surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq }, sourceEventSeqs: [original.seq],
    })
    live.append('request/context', { provider: 'mock', model: 'later' })
    const captured = await pending
    expect(captured.nodes.map(node => node.seq)).toEqual([3, 4])
    expect(captured.nodes[0]?.message).toMatchObject({ content: [{ text: 'original' }] })
    expect(captured.nodes[1]?.message).toBeNull()
    expect(captured.measured.nodes.map(node => node.seq)).toEqual([3, 4])
    expect(captured.measured.nodes[1]?.tokens).toBe(0)
    expect(captured.measured.logRevision).toBe(5)
    expect(captured).toMatchObject({ cut: 4, context: { model: 'first' }, replaceGeneration: 0, contentGeneration: 0 })
    expect(ctx.tokenMeter['states'].has(live)).toBe(true)
    expect(ctx.get('agents')).toBeUndefined()
    await ctx.fiber.dispose()
  })

  it('reuses store preparations, keeps source cuts separate from markers, and leaves original read leases owned by callers', async () => {
    const ctx = await readerContext()
    await ctx.plugin(TokenMeter)
    await ctx.plugin(TestSessionQueryEngine)
    const meta = header('capture-cold')
    const stored = { header: meta, events: interruptedLog('cold'), revision: 'r1' }
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(new Map([[meta.id, stored]]), counters))
    const prepare = vi.spyOn(ctx.sessions, 'prepare')
    const enter = vi.spyOn(ctx.sessions, 'enter')
    const announce = vi.spyOn(ctx.sessions, 'announce')
    const owner = ctx.sessionQuery['_observations']
    let projectionsExpected = false
    const sample = (reader: SessionCaptureReader, observation: SessionObservation) => {
      expect(observation.projections !== undefined).toBe(projectionsExpected)
      expect(reader).toBe(prepare.mock.results.at(-1)?.value)
      expect(owner['cache'].get(meta.id)?.refs).toBeGreaterThan(0)
      expect(reader).toBe(owner['cache'].get(meta.id)?.captured)
      return { nodes: captureNodes(reader, observation), cut: observation.cursor,
        events: observation.events.map(event => event.type), measured: measureCaptured(ctx.tokenMeter, reader) }
    }
    const first = await ctx.sessionQuery.captureSession(meta.id, sample, { projectionMode: 'none' })
    expect(first.events).toEqual(['turn/start', 'user/message', 'turn/end'])
    expect(first.cut).toBe(2)
    expect(first.measured.logRevision).toBe(4)
    expect(owner['cache'].get(meta.id)?.refs).toBe(0)
    const session = prepare.mock.results[0]?.value as Session
    expect(session.eventAt(SessionSeq(3))?.type).toBe('session/end-seed')
    expect(ctx.tokenMeter['states'].has(session)).toBe(true)
    const original = await ctx.sessionQuery.observeSession(meta.id, { projectionMode: 'none' })
    projectionsExpected = true
    const next = await ctx.sessionQuery.captureSession(meta.id, sample, { projectionMode: 'all' })
    expect(next).toEqual(first)
    expect(counters.read).toBe(1)
    expect(prepare).toHaveBeenCalledOnce()
    expect(owner['cache'].get(meta.id)?.refs).toBe(1)
    const retained = original.retain()
    original[Symbol.dispose]()
    retained[Symbol.dispose]()
    expect(owner['cache'].get(meta.id)?.refs).toBe(0)
    expect(enter).not.toHaveBeenCalled()
    expect(announce).not.toHaveBeenCalled()
    expect(ctx.sessions.get(meta.id)).toBeUndefined()
    expect(ctx.get('agents')).toBeUndefined()
    expect(stored.events).toHaveLength(2)
    await ctx.fiber.dispose()
  })

  it('uses store interpreters while unchanged meter independently folds image offload', async () => {
    const ctx = await readerContext()
    await ctx.plugin(TokenMeter)
    await ctx.plugin(TestSessionQueryEngine)
    const meta = header('capture-definitions')
    const image = { ...messageEvent(0, ''), data: createUserMessage({ source: { kind: 'user' }, content: [{
      type: 'image', attachment: {
        attachmentId: 'sha256:' + 'a'.repeat(64) as never, mediaType: 'image/png', bytes: 1, width: 1, height: 1,
      },
    }] }) }
    const offload: SessionEvent<'image/offload'> = {
      type: 'image/offload', seq: SessionSeq(1), time: 2,
      data: { targets: [{ seq: SessionSeq(0), imageIndexes: [0] }] },
    }
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(new Map([[meta.id, {
      header: meta, events: [image, offload], revision: 'r1',
    }]]), counters))
    await ctx.sessionQuery.readSurface(meta.id)
    await expect(ctx.sessionQuery.captureSession(meta.id, () => undefined, { projectionMode: 'none' }))
      .rejects.toMatchObject({ code: 'SESSION_QUERY_CORRUPT_SESSION' })
    const remove = ctx.sessions.registerMessageProjection({ type: 'image/offload', project: () => new Map() })
    const captured = await ctx.sessionQuery.captureSession(meta.id, (reader, observation) => ({
      nodes: captureNodes(reader, observation), measured: measureCaptured(ctx.tokenMeter, reader),
    }), { projectionMode: 'none' })
    expect(captured.nodes[0]?.message?.content[0]?.type).toBe('image')
    expect(captured.measured.nodes.map(node => node.seq)).toEqual([0])
    expect(captured.measured.surfaceTokens).toBe(ctx.tokenMeter.estimateMessage(image.data))
    const prepared = ctx.sessionQuery['_observations']['cache'].get(meta.id)!.captured!
    expect(ctx.tokenMeter['states'].get(prepared)?.surface[0]?.images[0]?.offloaded).toBe(true)
    await ctx.sessionQuery.captureSession(meta.id, () => undefined, { projectionMode: 'none' })
    expect(counters.read).toBe(3)
    await ctx.sessionQuery.readSurface(meta.id)
    await ctx.sessionQuery.captureSession(meta.id, () => undefined, { projectionMode: 'none' })
    expect(counters.read).toBe(5)
    await remove()
    await ctx.fiber.dispose()
  })

  it('releases a failed callback lease and permits eviction without wrapping the callback error', async () => {
    const ctx = await readerContext()
    await ctx.plugin(TestSessionQueryEngine, { preparedSessionCacheSize: 1 })
    const a = header('capture-failure-a')
    const b = header('capture-failure-b')
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(new Map([a, b].map(meta => [meta.id, {
      header: meta, events: [messageEvent(0, 'cold')], revision: 'r1',
    }])), counters))
    const failed = new Error('capture failed')
    let borrowed: SessionObservation | undefined
    await expect(ctx.sessionQuery.captureSession(a.id, (_reader, observation) => {
      borrowed = observation
      throw failed
    }, { projectionMode: 'none' })).rejects.toBe(failed)
    expect(() => borrowed!.retain()).toThrow('is disposed')
    expect(ctx.sessionQuery['_observations']['cache'].get(a.id)?.refs).toBe(0)
    await ctx.sessionQuery.captureSession(b.id, () => undefined, { projectionMode: 'none' })
    await ctx.sessionQuery.captureSession(a.id, () => undefined, { projectionMode: 'none' })
    expect(counters.read).toBe(3)
    await ctx.fiber.dispose()
  })

  it('never invokes capture after cancellation or service disposal during cold resolution', async () => {
    for (const phase of ['stat', 'read'] as const) {
      for (const stop of ['abort', 'dispose'] as const) {
        const ctx = await readerContext()
        await ctx.plugin(TestSessionQueryEngine)
        const meta = header('capture-' + phase + '-' + stop)
        const started = Promise.withResolvers<undefined>()
        const release = Promise.withResolvers<undefined>()
        const counters = { stat: 0, open: 0, read: 0 }
        ctx.provide('sessionPersistence', stubPersistence(new Map([[meta.id, {
          header: meta, events: interruptedLog('cold'), revision: 'r1',
        }]]), counters, { [phase === 'stat' ? 'onStat' : 'onRead']: () => { started.resolve(undefined); return release.promise } }))
        const abort = new AbortController()
        const capture = vi.fn(() => 1)
        const owner = ctx.sessionQuery['_observations']
        const pending = ctx.sessionQuery.captureSession(meta.id, capture, { signal: abort.signal, projectionMode: 'none' })
        const rejected = stop === 'abort'
          ? expect(pending).rejects.toMatchObject({ code: 'SESSION_QUERY_ABORTED' })
          : expect(pending).rejects.toThrow('reader is disposed')
        await started.promise
        if (stop === 'abort') abort.abort(new Error('cancelled'))
        else await ctx.fiber.dispose()
        release.resolve(undefined)
        await rejected
        expect(capture).not.toHaveBeenCalled()
        expect(owner['cache'].size).toBe(0)
        if (stop === 'abort') await ctx.fiber.dispose()
      }
    }
  })

  it('selects an attaching live Session and samples before later promise continuations mutate it', async () => {
    const ctx = await readerContext()
    await ctx.plugin(TestSessionQueryEngine)
    const meta = header('capture-attaching')
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    ctx.provide('sessionPersistence', stubPersistence(new Map([[meta.id, {
      header: meta, events: [messageEvent(0, 'cold')], revision: 'r1',
    }]]), { stat: 0, open: 0, read: 0 }, { onRead: () => { started.resolve(undefined); return release.promise } }))
    const pending = ctx.sessionQuery.captureSession(meta.id, (reader, observation) => {
      expect(reader).toBe(live)
      return { nodes: captureNodes(reader, observation), cut: observation.cursor }
    }, { projectionMode: 'none' })
    await started.promise
    const live = await createLiveSession(ctx, { id: meta.id })
    live.append('user/message', messageEvent(0, 'live').data, { surfaceOp: 'append' })
    release.resolve(undefined)
    const appended = pending.then(() => { live.append('user/message', messageEvent(0, 'later').data, { surfaceOp: 'append' }) })
    const captured = await pending
    await appended
    expect(captured).toMatchObject({ cut: 0, nodes: [{ seq: 0, message: { content: [{ text: 'live' }] } }] })
    expect(live.seq).toBe(2)
    await ctx.fiber.dispose()
  })
})

describe('SessionObservationReader live path', () => {
  it('creates independent live leases and rejects retention after disposal', async () => {
    const ctx = await readerContext()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('live-leases'), meta: { cwd: '/workspace' } })
    const reader = new SessionObservationReader(ctx)
    const observed = await reader.read(session.id, { projectionMode: 'none' })
    const retained = observed.retain()

    observed[Symbol.dispose]()
    expect(() => observed.retain()).toThrow('is disposed')
    expect(retained.source).toBe('live')
    retained[Symbol.dispose]()
    await ctx.fiber.dispose()
  })

  it('computes live projections and wraps projection failures as corrupt-session errors', async () => {
    const ctx = await readerContext()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('live-projections') })
    const reader = new SessionObservationReader(ctx)

    using observed = await reader.read(session.id)
    expect(observed.projections).toBeDefined()

    const failure = new Error('projection failed')
    vi.spyOn(ctx.sessionProjections, 'getProjections').mockImplementation(() => { throw failure })
    await expect(reader.read(session.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_CORRUPT_SESSION',
      message: `failed to project session "${session.id}": projection failed`,
      cause: failure,
    })
    await ctx.fiber.dispose()
  })

  it('classifies a live unit stopped by a failed transition as a corrupt-session error', async () => {
    const ctx = await readerContext()
    vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
    const failure = new Error('transition failed')
    await ctx.sessionProjections.register({
      key: 'testStoppedUnit', stateVersion: 1, stateSchema: z.number(), init: () => 0,
      apply: (state: number, event: SessionEvent) => { if (event.type === 'turn/start') throw failure; return state },
      wire: { viewSchema: z.number(), view: (state: number) => state },
    })
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('live-stopped-unit') })
    const reader = new SessionObservationReader(ctx)
    {
      using observed = await reader.read(session.id)
      expect(observed.projections?.error).toBeUndefined()
    }
    session.append('turn/start', { turn: 1 })
    // The stopped unit's thrown value is the cause: the read fails as the fold would have.
    await expect(reader.read(session.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_CORRUPT_SESSION',
      message: `failed to project session "${session.id}": transition failed`,
      cause: failure,
    })
    await ctx.fiber.dispose()
  })

  it('materializes live events only on first read and shares them across leases', async () => {
    const ctx = await readerContext()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('live-lazy-events') })
    session.append('turn/start', { turn: 1 })
    const snapshotEvents = vi.spyOn(session, 'snapshotEvents')
    const reader = new SessionObservationReader(ctx)

    using observed = await reader.read(session.id, { projectionMode: 'none' })
    using retained = observed.retain()
    expect(observed.cursor).toBe(0)
    expect(snapshotEvents).not.toHaveBeenCalled()

    expect(retained.events).toBe(observed.events)
    expect(observed.events.map(event => event.type)).toEqual(['turn/start'])
    expect(snapshotEvents).toHaveBeenCalledOnce()
    await ctx.fiber.dispose()
  })

  it('keeps a live cut fixed when the log grows before events are first read', async () => {
    const ctx = await readerContext()
    const session = await createLiveSession(ctx, { id: brandString<SessionId>('live-fixed-cut') })
    session.append('turn/start', { turn: 1 })
    const reader = new SessionObservationReader(ctx)

    using observed = await reader.read(session.id, { projectionMode: 'none' })
    session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    using later = await reader.read(session.id, { projectionMode: 'none' })

    expect(observed.cursor).toBe(0)
    expect(observed.events.map(event => event.type)).toEqual(['turn/start'])
    expect(later.cursor).toBe(1)
    expect(later.events.map(event => event.type)).toEqual(['turn/start', 'turn/end'])
    await ctx.fiber.dispose()
  })

  it('reports a missing session when no persistence service is mounted', async () => {
    const ctx = await readerContext()
    await expect(new SessionObservationReader(ctx).read(brandString<SessionId>('absent'))).rejects.toMatchObject({
      code: 'SESSION_QUERY_SESSION_NOT_FOUND',
    })
    await ctx.fiber.dispose()
  })
})

describe('SessionObservationReader cold path', () => {
  it('balances an interrupted stored turn in memory and exposes the durable revision', async () => {
    const ctx = await readerContext()
    const meta = header('interrupted-cold')
    const store = new Map([[meta.id, { header: meta, events: interruptedLog('crashed'), revision: 'r1' }]])
    const counters = { stat: 0, open: 0, read: 0 }
    let restoredSource: SessionEvent[] | undefined
    ctx.provide('sessionPersistence', stubPersistence(store, counters, {
      onReadResult: (events) => { restoredSource = events },
    }))
    const reader = new SessionObservationReader(ctx)

    using observed = await reader.read(meta.id)

    expect(observed.source).toBe('prepared')
    expect(observed.header).toMatchObject({ id: meta.id, cwd: '/workspace' })
    expect(observed.revision).toBe(brandString<SessionPersistenceRevision>('r1'))
    expect(observed.persistedEventCount).toBe(2)
    expect(observed.events.map(event => event.type)).toEqual(['turn/start', 'user/message', 'turn/end'])
    expect(observed.events[0]).toBe(restoredSource?.[0])
    expect(Object.isFrozen(restoredSource?.[0]?.data)).toBe(false)
    expect(observed.cursor).toBe(2)
    // No client-visible projection is registered, so the cut at the in-memory closer carries no values.
    expect(observed.projections).toEqual({ asOfSeq: 2, values: {}, meta: {} })
    // Balancing is in-memory only: nothing was written back to the store.
    expect(store.get(meta.id)?.events).toHaveLength(2)
    await ctx.fiber.dispose()
  })

  it('observes an empty stored log with a -1 cursor', async () => {
    const ctx = await readerContext()
    const meta = header('empty-cold')
    const store = new Map([[meta.id, { header: meta, events: [], revision: 'r1' }]])
    ctx.provide('sessionPersistence', stubPersistence(store, { stat: 0, open: 0, read: 0 }))

    using observed = await new SessionObservationReader(ctx).read(meta.id, { projectionMode: 'none' })

    expect(observed.events).toEqual([])
    expect(observed.persistedEventCount).toBe(0)
    expect(observed.cursor).toBe(-1)
    await ctx.fiber.dispose()
  })

  it('reference-counts prepared leases and rejects retention after disposal', async () => {
    const ctx = await readerContext()
    const meta = header('prepared-leases')
    const store = new Map([[meta.id, { header: meta, events: [messageEvent(0, 'kept')], revision: 'r1' }]])
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(store, counters))
    const reader = new SessionObservationReader(ctx)
    const observed = await reader.read(meta.id, { projectionMode: 'none' })
    const retained = observed.retain()

    observed[Symbol.dispose]()
    observed[Symbol.dispose]()
    expect(() => observed.retain()).toThrow('is disposed')
    retained[Symbol.dispose]()
    await ctx.fiber.dispose()
  })

  it('serves an unchanged revision from its cache without re-reading the log', async () => {
    const ctx = await readerContext()
    const meta = header('cache-hit')
    const store = new Map([[meta.id, { header: meta, events: [messageEvent(0, 'stable')], revision: 'r1' }]])
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(store, counters))
    const reader = new SessionObservationReader(ctx)

    using first = await reader.read(meta.id, { projectionMode: 'none' })
    using second = await reader.read(meta.id, { projectionMode: 'none' })

    expect(counters).toEqual({ stat: 2, open: 1, read: 1 })
    expect(second.events).toBe(first.events)
    await ctx.fiber.dispose()
  })

  it('reloads when the durable revision changes', async () => {
    const ctx = await readerContext()
    const meta = header('cache-stale')
    const entry = { header: meta, events: [messageEvent(0, 'old')], revision: 'r1' }
    const store = new Map([[meta.id, entry]])
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(store, counters))
    const reader = new SessionObservationReader(ctx)

    using first = await reader.read(meta.id, { projectionMode: 'none' })
    entry.events = [messageEvent(0, 'old'), messageEvent(1, 'new')]
    entry.revision = 'r2'
    using second = await reader.read(meta.id, { projectionMode: 'none' })

    expect(counters).toEqual({ stat: 2, open: 2, read: 2 })
    expect(first.cursor).toBe(0)
    expect(second.cursor).toBe(1)
    expect(second.revision).toBe(brandString<SessionPersistenceRevision>('r2'))
    await ctx.fiber.dispose()
  })

  it('keeps pinned entries cached past the capacity and never evicts them', async () => {
    const ctx = await readerContext()
    const a = header('pinned-a')
    const b = header('pinned-b')
    const store = new Map([
      [a.id, { header: a, events: [messageEvent(0, 'a')], revision: 'ra' }],
      [b.id, { header: b, events: [messageEvent(0, 'b')], revision: 'rb' }],
    ])
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(store, counters))
    const reader = new SessionObservationReader(ctx, 1)

    const pinnedA = await reader.read(a.id, { projectionMode: 'none' })
    using pinnedB = await reader.read(b.id, { projectionMode: 'none' })
    // Both entries are pinned by live leases, so both stay cached over capacity.
    using hitA = await reader.read(a.id, { projectionMode: 'none' })
    using hitB = await reader.read(b.id, { projectionMode: 'none' })

    expect(counters.read).toBe(2)
    expect(hitA.events).toBe(pinnedA.events)
    expect(hitB.events).toBe(pinnedB.events)
    pinnedA[Symbol.dispose]()
    await ctx.fiber.dispose()
  })

  it('continues evicting past pinned entries until the cache reaches its bound', async () => {
    const ctx = await readerContext()
    const a = header('sweep-a')
    const b = header('sweep-b')
    const c = header('sweep-c')
    const store = new Map([
      [a.id, { header: a, events: [messageEvent(0, 'a')], revision: 'ra' }],
      [b.id, { header: b, events: [messageEvent(0, 'b')], revision: 'rb' }],
      [c.id, { header: c, events: [messageEvent(0, 'c')], revision: 'rc' }],
    ])
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(store, counters))
    const reader = new SessionObservationReader(ctx, 1)

    using pinnedA = await reader.read(a.id, { projectionMode: 'none' })
    void pinnedA
    {
      using observedB = await reader.read(b.id, { projectionMode: 'none' })
      void observedB
    }
    {
      // Storing C sweeps past pinned A and evicts unpinned B, and the cache
      // stays over its bound because the remaining entries are protected.
      using observedC = await reader.read(c.id, { projectionMode: 'none' })
      void observedC
    }
    expect(counters.read).toBe(3)
    using hitA = await reader.read(a.id, { projectionMode: 'none' })
    void hitA
    expect(counters.read).toBe(3)
    using rereadB = await reader.read(b.id, { projectionMode: 'none' })
    void rereadB
    expect(counters.read).toBe(4)
    await ctx.fiber.dispose()
  })

  it('evicts on lease release when pins forced the cache over its bound', async () => {
    const ctx = await readerContext()
    const a = header('release-a')
    const b = header('release-b')
    const store = new Map([
      [a.id, { header: a, events: [messageEvent(0, 'a')], revision: 'ra' }],
      [b.id, { header: b, events: [messageEvent(0, 'b')], revision: 'rb' }],
    ])
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(store, counters))
    const reader = new SessionObservationReader(ctx, 1)

    const pinnedA = await reader.read(a.id, { projectionMode: 'none' })
    {
      using observedB = await reader.read(b.id, { projectionMode: 'none' })
      void observedB
    }
    // B's release found the cache over its bound (A stayed pinned) and evicted
    // the just-unpinned B instead of leaving it resident for good.
    expect(counters.read).toBe(2)
    {
      using rereadB = await reader.read(b.id, { projectionMode: 'none' })
      void rereadB
    }
    expect(counters.read).toBe(3)
    pinnedA[Symbol.dispose]()
    await ctx.fiber.dispose()
  })

  it('a release sweep keeps evicting while the cache stays over its bound', async () => {
    const ctx = await readerContext()
    const a = header('sweep-release-a')
    const b = header('sweep-release-b')
    const c = header('sweep-release-c')
    const store = new Map([
      [a.id, { header: a, events: [messageEvent(0, 'a')], revision: 'ra' }],
      [b.id, { header: b, events: [messageEvent(0, 'b')], revision: 'rb' }],
      [c.id, { header: c, events: [messageEvent(0, 'c')], revision: 'rc' }],
    ])
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(store, counters))
    const reader = new SessionObservationReader(ctx, 1)

    const pinnedA = await reader.read(a.id, { projectionMode: 'none' })
    const pinnedB = await reader.read(b.id, { projectionMode: 'none' })
    const pinnedC = await reader.read(c.id, { projectionMode: 'none' })
    // B's release evicts B but the cache is still over its bound past the
    // remaining pins, so the sweep continues (and finds only pinned entries).
    pinnedB[Symbol.dispose]()
    pinnedC[Symbol.dispose]()
    expect(counters.read).toBe(3)
    {
      using rereadB = await reader.read(b.id, { projectionMode: 'none' })
      void rereadB
    }
    expect(counters.read).toBe(4)
    pinnedA[Symbol.dispose]()
    await ctx.fiber.dispose()
  })

  it('evicts the least recently used unpinned entry at the capacity bound', async () => {
    const ctx = await readerContext()
    const a = header('lru-a')
    const b = header('lru-b')
    const c = header('lru-c')
    const store = new Map([
      [a.id, { header: a, events: [messageEvent(0, 'a')], revision: 'ra' }],
      [b.id, { header: b, events: [messageEvent(0, 'b')], revision: 'rb' }],
      [c.id, { header: c, events: [messageEvent(0, 'c')], revision: 'rc' }],
    ])
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(store, counters))
    const reader = new SessionObservationReader(ctx, 2)
    const readOnce = async (id: SessionIdType): Promise<void> => {
      using observed = await reader.read(id, { projectionMode: 'none' })
      void observed
    }

    await readOnce(a.id)
    await readOnce(b.id)
    await readOnce(a.id) // cache hit; A becomes most recently used
    expect(counters.read).toBe(2)
    await readOnce(c.id) // evicts B (least recently used), keeps A
    expect(counters.read).toBe(3)
    await readOnce(a.id)
    expect(counters.read).toBe(3)
    await readOnce(b.id)
    expect(counters.read).toBe(4)
    await ctx.fiber.dispose()
  })

  it('discards cached revisions produced by a replaced persistence instance', async () => {
    const meta = header('swapped-instance')

    class SwapHandle implements SessionHandle {
      readonly inheritedEventCount = SessionLogOffset(0)
      constructor(readonly id: SessionIdType, readonly header: SessionHeader, readonly access: SessionAccess) {}
      read(): Promise<SessionHandleReadResult> {
        SwapPersistence.readCalls += 1
        return Promise.resolve({ eventState: 'detached', events: [messageEvent(0, 'swap')] })
      }

      append(): Promise<void> {
        return Promise.reject(new SessionReadOnlyError(this.id, 'append'))
      }

      flush(): Promise<void> {
        return Promise.reject(new SessionReadOnlyError(this.id, 'flush'))
      }

      close(): Promise<void> {
        return Promise.resolve()
      }

      [Symbol.asyncDispose](): Promise<void> {
        return this.close()
      }
    }

    class SwapPersistence extends SessionPersistence {
      static readCalls = 0

      create(): Promise<SessionHandle> {
        return Promise.reject(new Error('not used'))
      }

      // Appends are durable on resolution here; nothing buffers, so the service-wide flush is a no-op.
      async flush(): Promise<void> {}

      open(id: SessionIdType, access: SessionAccess): Promise<SessionHandle> {
        return Promise.resolve(new SwapHandle(id, structuredClone(meta), access))
      }

      stat(): Promise<SessionPersistenceSnapshot | undefined> {
        return Promise.resolve({
          header: structuredClone(meta),
          revision: brandString<SessionPersistenceRevision>('constant'),
        })
      }

      list(): Promise<readonly SessionPersistenceSnapshot[]> {
        return Promise.resolve([])
      }
    }

    const ctx = await readerContext()
    const reader = new SessionObservationReader(ctx)
    const first = await ctx.plugin(SwapPersistence)
    {
      using observed = await reader.read(meta.id, { projectionMode: 'none' })
      void observed
    }
    expect(SwapPersistence.readCalls).toBe(1)
    await first.dispose()
    const second = await ctx.plugin(SwapPersistence)
    {
      using observed = await reader.read(meta.id, { projectionMode: 'none' })
      void observed
    }
    // The revision string matches, but revisions from different instances are
    // incomparable, so the cached entry must not be reused.
    expect(SwapPersistence.readCalls).toBe(2)
    await second.dispose()
    await ctx.fiber.dispose()
  })

  it('prefers a live Session that attaches while the cold log is read', async () => {
    const ctx = await readerContext()
    const meta = header('attached-during-read')
    const store = new Map([[meta.id, { header: meta, events: [messageEvent(0, 'stale')], revision: 'r1' }]])
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(store, counters, { onRead: attachOnce(ctx, meta.id) }))

    using observed = await new SessionObservationReader(ctx).read(meta.id, { projectionMode: 'none' })

    expect(observed.source).toBe('live')
    await ctx.fiber.dispose()
  })

  it('prefers a live Session that attaches while the snapshot is stated', async () => {
    const ctx = await readerContext()
    const meta = header('attached-during-stat')
    const store = new Map([[meta.id, { header: meta, events: [messageEvent(0, 'stale')], revision: 'r1' }]])
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(store, counters, { onStat: attachOnce(ctx, meta.id) }))

    using observed = await new SessionObservationReader(ctx).read(meta.id, { projectionMode: 'none' })

    expect(observed.source).toBe('live')
    // The one open is the resume's write handle; the reader itself never opened the stored log.
    expect(counters.open).toBe(1)
    await ctx.fiber.dispose()
  })

  it('maps a stored log the restore validation refuses to a corrupt-session failure', async () => {
    const ctx = await readerContext()
    const meta = header('bad-restore')
    const store = new Map([[meta.id, {
      header: meta,
      events: [{ ...messageEvent(0, 'gap'), seq: SessionSeq(5) }],
      revision: 'r1',
    }]])
    ctx.provide('sessionPersistence', stubPersistence(store, { stat: 0, open: 0, read: 0 }))

    await expect(new SessionObservationReader(ctx).read(meta.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_CORRUPT_SESSION',
      message: expect.stringContaining('is corrupt') as string,
    })
    await ctx.fiber.dispose()
  })

  it('maps stat absence, open not-found, corruption, and non-Error rejections', async () => {
    const ctx = await readerContext()
    const meta = header('failure-taxonomy')
    const counters = { stat: 0, open: 0, read: 0 }
    const store = new Map<SessionIdType, StoredEntry>()
    const hooks: StubHooks = {}
    ctx.provide('sessionPersistence', stubPersistence(store, counters, hooks))
    const reader = new SessionObservationReader(ctx)

    await expect(reader.read(meta.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_SESSION_NOT_FOUND',
    })

    store.set(meta.id, { header: meta, events: [messageEvent(0, 'gone')], revision: 'r1' })
    hooks.onStat = () => {
      delete hooks.onStat
      // Deleted between stat and open: open reports not-found.
      store.delete(meta.id)
    }
    await expect(reader.read(meta.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_SESSION_NOT_FOUND',
      cause: expect.any(SessionPersistenceNotFoundError) as Error,
    })

    store.set(meta.id, { header: meta, events: [messageEvent(0, 'torn')], revision: 'r2' })
    hooks.readFailure = new SessionPersistenceCorruptionError('stored prefix failed validation', {
      cause: new Error('torn record'),
    })
    await expect(reader.read(meta.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_CORRUPT_SESSION',
      message: `stored session "${meta.id}" is corrupt: stored prefix failed validation`,
    })
    hooks.readFailure = undefined

    hooks.statFailure = 'offline'
    await expect(reader.read(meta.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_PERSISTENCE_FAILED',
      message: expect.stringContaining('unknown error') as string,
    })
    await ctx.fiber.dispose()
  })

  it('reports a header whose id does not match the requested session as a source conflict', async () => {
    const ctx = await readerContext()
    const meta = header('expected-id')
    const store = new Map([[meta.id, {
      header: { ...meta, id: brandString<SessionId>('other-id') },
      events: [messageEvent(0, 'other')],
      revision: 'r1',
    }]])
    ctx.provide('sessionPersistence', stubPersistence(store, { stat: 0, open: 0, read: 0 }))

    await expect(new SessionObservationReader(ctx).read(meta.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_SOURCE_CONFLICT',
    })
    await ctx.fiber.dispose()
  })

  it('maps pre-abort, stat-time, read-time, and post-read cancellation to aborted reads', async () => {
    const ctx = await readerContext()
    const meta = header('aborted-cold')
    const store = new Map([[meta.id, { header: meta, events: [messageEvent(0, 'slow')], revision: 'r1' }]])
    const counters = { stat: 0, open: 0, read: 0 }
    const hooks: StubHooks = {}
    ctx.provide('sessionPersistence', stubPersistence(store, counters, hooks))
    const reader = new SessionObservationReader(ctx)

    const preAborted = new AbortController()
    preAborted.abort(new Error('before start'))
    await expect(reader.read(meta.id, { signal: preAborted.signal })).rejects.toMatchObject({
      code: 'SESSION_QUERY_ABORTED',
    })
    expect(counters.stat).toBe(0)

    const statAbort = new AbortController()
    hooks.onStat = () => {
      delete hooks.onStat
      statAbort.abort(new Error('stat deadline'))
      throw new Error('stat interrupted')
    }
    await expect(reader.read(meta.id, { signal: statAbort.signal })).rejects.toMatchObject({
      code: 'SESSION_QUERY_ABORTED',
    })

    const statResolvedAbort = new AbortController()
    hooks.onStat = () => {
      delete hooks.onStat
      statResolvedAbort.abort(new Error('after stat'))
    }
    await expect(reader.read(meta.id, { signal: statResolvedAbort.signal })).rejects.toMatchObject({
      code: 'SESSION_QUERY_ABORTED',
    })

    const readAbort = new AbortController()
    hooks.onRead = () => {
      delete hooks.onRead
      readAbort.abort(new Error('read deadline'))
      throw new Error('read interrupted')
    }
    await expect(reader.read(meta.id, { signal: readAbort.signal })).rejects.toMatchObject({
      code: 'SESSION_QUERY_ABORTED',
    })

    const readResolvedAbort = new AbortController()
    hooks.onRead = () => {
      delete hooks.onRead
      readResolvedAbort.abort(new Error('after read'))
    }
    await expect(reader.read(meta.id, { signal: readResolvedAbort.signal })).rejects.toMatchObject({
      code: 'SESSION_QUERY_ABORTED',
    })
    await ctx.fiber.dispose()
  })

  it('surfaces a read failure that is neither corruption nor absence as a persistence failure', async () => {
    const ctx = await readerContext()
    const meta = header('read-failed')
    const store = new Map([[meta.id, { header: meta, events: [messageEvent(0, 'x')], revision: 'r1' }]])
    ctx.provide('sessionPersistence', stubPersistence(store, { stat: 0, open: 0, read: 0 }, {
      readFailure: new Error('disk detached'),
    }))

    await expect(new SessionObservationReader(ctx).read(meta.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_PERSISTENCE_FAILED',
      message: expect.stringContaining('disk detached') as string,
    })
    await ctx.fiber.dispose()
  })
})

describe('SessionObservationReader cold projections', () => {
  it('snapshots prepared projections over the opened data when no projection cache is mounted', async () => {
    const ctx = await readerContext()
    const meta = header('cold-registry')
    const store = new Map([[meta.id, { header: meta, events: [messageEvent(0, 'projected')], revision: 'r1' }]])
    ctx.provide('sessionPersistence', stubPersistence(store, { stat: 0, open: 0, read: 0 }))
    const getProjections = vi.spyOn(ctx.sessionProjections, 'getProjections')

    using observed = await new SessionObservationReader(ctx).read(meta.id)

    expect(observed.source).toBe('prepared')
    expect(observed.projections).toBeDefined()
    expect(getProjections).toHaveBeenCalledExactlyOnceWith(observed.data)
    await ctx.fiber.dispose()
  })

  it('seeds prepared projections from the rows a mounted projection cache serves at the read open', async () => {
    const ctx = await readerContext()
    const meta = header('cold-cache')
    const store = new Map([[meta.id, { header: meta, events: [messageEvent(0, 'cached')], revision: 'r1' }]])
    ctx.provide('sessionPersistence', stubPersistence(store, { stat: 0, open: 0, read: 0 }))
    await ctx.sessionProjections.register({
      key: 'testColdEarlyMessages', stateVersion: 1, stateSchema: z.number(), init: () => 0,
      apply: (state: number, event) => event.type === 'user/message' ? state + 1 : state,
      wire: { viewSchema: z.number(), view: (state: number) => state },
    })
    const checkpointRowsFor = vi.fn().mockReturnValue({ testColdEarlyMessages: { ver: 1, seq: SessionSeq(0), val: 40 } })
    ctx.provide('sessionProjectionCache', { checkpointRowsFor } as never)

    using observed = await new SessionObservationReader(ctx).read(meta.id)

    expect(observed.projections).toEqual({
      asOfSeq: 0,
      values: { testColdEarlyMessages: 40 },
      meta: { testColdEarlyMessages: { seq: 0, stateVersion: 1, registered: true, error: false } },
    })
    expect(checkpointRowsFor).toHaveBeenCalledExactlyOnceWith(observed.data)
    await ctx.fiber.dispose()
  })

  it('computes no cold projections without a projection registry', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const meta = header('cold-unregistered')
    const events = [messageEvent(0, 'plain')]
    const store = new Map([[meta.id, { header: meta, events, revision: 'r1' }]])
    ctx.provide('sessionPersistence', stubPersistence(store, { stat: 0, open: 0, read: 0 }))
    // The persisted provider opens the stored log without a registry; only the cold projections need one.
    await ctx.plugin(PersistedSessionDataService)

    using observed = await new SessionObservationReader(ctx).read(meta.id)

    expect(observed.source).toBe('prepared')
    expect(observed.projections).toBeUndefined()
    expect(observed.persistedEventCount).toBe(1)
    await ctx.fiber.dispose()
  })

  it('folds a projection registered after a cold observation from the complete log on the next cold observation', async () => {
    const ctx = await readerContext()
    const meta = header('cold-late-key')
    const store = new Map([[meta.id, { header: meta, events: [messageEvent(0, 'first'), messageEvent(1, 'second')], revision: 'r1' }]])
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(store, counters))
    const countMessages = (): MessageCountTransition => (state, event) => event.type === 'user/message' ? (state ?? 0) + 1 : state ?? 0
    const messageCount = <K extends 'testColdEarlyMessages' | 'testColdLateMessages'>(key: K, apply: MessageCountTransition) => ({
      key, stateVersion: 1, stateSchema: z.number(), init: () => 0, apply, wire: { viewSchema: z.number(), view: (state: number) => state },
    })
    await ctx.sessionProjections.register(messageCount('testColdEarlyMessages', countMessages()))
    // The cache holds a row only for the key registered before the first observation; its value marks a start from the row.
    const checkpointRowsFor = vi.fn().mockReturnValue({ testColdEarlyMessages: { ver: 1, seq: SessionSeq(1), val: 40 } })
    ctx.provide('sessionProjectionCache', { checkpointRowsFor } as never)
    const reader = new SessionObservationReader(ctx)
    {
      using first = await reader.read(meta.id)
      expect(first.source).toBe('prepared')
      expect(first.projections).toEqual({
        asOfSeq: 1,
        values: { testColdEarlyMessages: 40 },
        meta: { testColdEarlyMessages: { seq: 1, stateVersion: 1, registered: true, error: false } },
      })
    }

    const lateApply = vi.fn(countMessages())
    await ctx.sessionProjections.register(messageCount('testColdLateMessages', lateApply))
    using second = await reader.read(meta.id)

    // The stored log is not read again: the cached cold entry serves the second observation,
    // and the rows seeded its data once at the read open.
    expect(counters.read).toBe(1)
    expect(checkpointRowsFor).toHaveBeenCalledTimes(1)
    expect(second.projections).toEqual({
      asOfSeq: 1,
      values: { testColdEarlyMessages: 40, testColdLateMessages: 2 },
      meta: {
        testColdEarlyMessages: { seq: 1, stateVersion: 1, registered: true, error: false },
        testColdLateMessages: { seq: 1, stateVersion: 1, registered: true, error: false },
      },
    })
    expect(lateApply.mock.calls.map(([state, event]) => [state, event.seq])).toEqual([[0, 0], [1, 1]])
    expect(ctx.sessionProjections.getProjections(second.data, ['testColdLateMessages']).values).toEqual({ testColdLateMessages: 2 })
    expect(second.data.getState('testColdLateMessages')?.value).toBe(2)
    expect(lateApply).toHaveBeenCalledTimes(2)
    await ctx.fiber.dispose()
  })

  it('wraps a prepared projection failure as a corrupt-session failure', async () => {
    const ctx = await readerContext()
    const meta = header('cold-projection-failure')
    const store = new Map([[meta.id, { header: meta, events: [messageEvent(0, 'broken')], revision: 'r1' }]])
    ctx.provide('sessionPersistence', stubPersistence(store, { stat: 0, open: 0, read: 0 }))
    vi.spyOn(ctx.sessionProjections, 'getProjections').mockImplementation(() => {
      throw new Error('projection failed')
    })

    await expect(new SessionObservationReader(ctx).read(meta.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_CORRUPT_SESSION',
      message: expect.stringContaining('failed to project') as string,
    })
    await ctx.fiber.dispose()
  })

  it('classifies a prepared unit stopped by a failed transition as a corrupt-session error', async () => {
    const ctx = await readerContext()
    const meta = header('cold-stopped-unit')
    const store = new Map([[meta.id, { header: meta, events: [messageEvent(0, 'stopped')], revision: 'r1' }]])
    ctx.provide('sessionPersistence', stubPersistence(store, { stat: 0, open: 0, read: 0 }))
    const failure = new Error('transition failed')
    await ctx.sessionProjections.register({
      key: 'testStoppedUnit', stateVersion: 1, stateSchema: z.number(), init: () => 0,
      apply: (state: number, event: SessionEvent) => { if (event.type === 'user/message') throw failure; return state },
      wire: { viewSchema: z.number(), view: (state: number) => state },
    })

    await expect(new SessionObservationReader(ctx).read(meta.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_CORRUPT_SESSION',
      message: `failed to project session "${meta.id}": transition failed`,
      cause: failure,
    })
    await ctx.fiber.dispose()
  })
})

describe('SessionObservationReader canonical query projections', () => {
  it('advances lazily, rebuilds old cuts, and drops disposed live-object state', async () => {
    const ctx = await readerContext()
    const session = await createDetachedSession(ctx, { id: brandString<SessionId>('query-live') })
    const detach = ctx.sessions.enter(session)
    ctx.sessions.announce(session)
    const original = session.append('user/message', messageEvent(0, 'original').data, { surfaceOp: 'append' })
    const reader = new SessionObservationReader(ctx)
    using old = await reader.read(session.id, { projectionMode: 'none' })
    const snapshots = vi.spyOn(session, 'snapshotEvents')
    let shared: EventLogAnalysis | undefined
    const first = await reader.project(session.id, (_observation, analysis) => {
      shared = analysis
      return analysis.surfaceEvents()
    })
    expect(snapshots.mock.calls).toEqual([[0, 1]])
    snapshots.mockClear()
    session.append('user/message', messageEvent(0, 'replacement').data, {
      surfaceOp: { op: 'replace', startSeq: original.seq, endSeq: original.seq }, sourceEventSeqs: [original.seq],
    })
    session.append('user/message', messageEvent(0, 'citation').data, { surfaceOp: 'append', sourceEventSeqs: [original.seq] })
    expect(snapshots).not.toHaveBeenCalled()
    const trace = await reader.project(session.id, (_observation, analysis) => analysis.trace(original.seq))
    expect(snapshots.mock.calls).toEqual([[1, 3]])
    expect(trace).toMatchObject({ replacementChain: [1], derivedEventSeqs: [1, 2] })
    const oldAnalysis = analyzeObservation(old, shared!)
    expect(oldAnalysis).not.toBe(shared)
    expect(oldAnalysis.surfaceEvents()).toEqual([original])
    expect(oldAnalysis.trace(original.seq).replacementChain).toEqual([])
    expect(first).toEqual([original])
    expect(shared?.processed).toBe(3)
    expect(reader['liveAnalyses'].has(session)).toBe(true)
    detach()
    expect(reader['liveAnalyses'].has(session)).toBe(false)
    const replacement = await createLiveSession(ctx, { id: session.id })
    replacement.append('user/message', messageEvent(0, 'new object').data, { surfaceOp: 'append' })
    await expect(reader.project(session.id, (_observation, analysis) => analysis.trace(SessionSeq(0))))
      .resolves.toMatchObject({ replacementChain: [], derivedEventSeqs: [] })
    reader.dispose()
    expect(reader['liveAnalyses'].has(replacement)).toBe(false)
    await ctx.fiber.dispose()
  })

  it('reuses one cold revision and rebuilds synthetic tails and new live objects', async () => {
    const ctx = await readerContext()
    const meta = header('query-cold-tail')
    const source = await createDetachedSession(ctx, { id: meta.id })
    const callId = brandString<ToolCallId>('pending')
    source.append('turn/start', { turn: 1 })
    source.append('step/start', { turn: 1, step: 1 })
    source.append('assistant/message', { turn: 1, step: 1, stream: [], message: createAssistantMessage({
      source: { provider: 'mock', model: 'mock' },
      content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }],
    }) }, { surfaceOp: 'append' })
    source.append('tool/call', { turn: 1, step: 1, callId, name: 'read', arguments: '{}' })
    const entry: StoredEntry = { header: meta, events: [...source.snapshotEvents()], revision: 'r1' }
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(new Map([[meta.id, entry]]), counters))
    const reader = new SessionObservationReader(ctx, 1)
    let oldLease: Awaited<ReturnType<SessionObservationReader['read']>> | undefined
    let oldAnalysis: EventLogAnalysis | undefined
    const first = await reader.project(meta.id, (observation, analysis) => {
      oldLease = observation.retain()
      oldAnalysis = analysis
      return { cut: observation.cursor, events: analysis.surfaceEvents(), trace: analysis.trace(SessionSeq(3)) }
    })
    expect(first).toMatchObject({ cut: 6, trace: { derivedEventSeqs: [4] } })
    expect(first.events.at(-1)).toMatchObject({ type: 'tool/result', seq: 4, data: { message: { isError: true } } })
    await reader.project(meta.id, (_observation, analysis) => { expect(analysis).toBe(oldAnalysis) })
    expect(counters.read).toBe(1)
    source.append('tool/result', { turn: 1, step: 1, message: createToolResultMessage({
      callId, content: [{ type: 'text', text: 'real result' }], isError: false,
    }) }, { surfaceOp: 'append' })
    source.append('step/end', { turn: 1, step: 1 })
    source.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    entry.events = [...source.snapshotEvents()]
    entry.revision = 'r2'
    const second = await reader.project(meta.id, (observation, analysis) => {
      expect(analysis).not.toBe(oldAnalysis)
      return { cut: observation.cursor, events: analysis.surfaceEvents(), trace: analysis.trace(SessionSeq(3)) }
    })
    expect(counters.read).toBe(2)
    expect(second).toMatchObject({ cut: 6, trace: { derivedEventSeqs: [] } })
    expect(second.events.at(-1)).toMatchObject({ seq: 4, data: { message: { isError: false } } })
    expect(analyzeObservation(oldLease!, oldAnalysis!).surfaceEvents()).toEqual(first.events)
    oldLease![Symbol.dispose]()
    const live = await createLiveSession(ctx, { id: meta.id,
      seed: entry.events, meta: { createdAt: meta.createdAt, ...meta.cwd === undefined ? {} : { cwd: meta.cwd } },
    })
    const liveSnapshots = vi.spyOn(live, 'snapshotEvents')
    await reader.project(meta.id, (observation, analysis) => {
      expect(analysis).not.toBe(oldAnalysis)
      expect(observation.cursor).toBe(7)
    })
    expect(liveSnapshots.mock.calls).toEqual([[0, 8]])
    reader.dispose()
    await ctx.fiber.dispose()
  })

  it('isolates store definitions and preserves interpreter and restore error ordering', async () => {
    const ctx = await readerContext()
    const meta = header('query-definitions')
    const image: SessionEvent = { ...messageEvent(0, ''), data: createUserMessage({ source: { kind: 'user' }, content: [{
      type: 'image', attachment: {
        attachmentId: 'sha256:' + 'a'.repeat(64) as never, mediaType: 'image/png', bytes: 1, width: 1, height: 1,
      },
    }] }) }
    const offload: SessionEvent<'image/offload'> = {
      type: 'image/offload', seq: SessionSeq(1), time: 2,
      data: { targets: [{ seq: SessionSeq(0), imageIndexes: [0] }] },
    }
    const entry: StoredEntry = { header: meta, events: [image, offload], revision: 'r1' }
    const counters = { stat: 0, open: 0, read: 0 }
    ctx.provide('sessionPersistence', stubPersistence(new Map([[meta.id, entry]]), counters))
    const reader = new SessionObservationReader(ctx)
    expect(await reader.project(meta.id, (_observation, analysis) => analysis.surfaceEvents())).toEqual([image])
    await expect(reader.read(meta.id, { projectionMode: 'none' })).rejects.toMatchObject({ code: 'SESSION_QUERY_CORRUPT_SESSION' })
    const remove = ctx.sessions.registerMessageProjection({ type: 'image/offload', project: () => new Map() })
    using publicLease = await reader.read(meta.id, { projectionMode: 'none' })
    expect(publicLease.cursor).toBe(1)
    expect(counters.read).toBe(3)
    expect(await reader.project(meta.id, (_observation, analysis) => analysis.surfaceEvents())).toEqual([image])
    expect(counters.read).toBe(4)
    entry.events = [image, { ...offload, data: { targets: [{ seq: SessionSeq(0), imageIndexes: [99] }] } }]
    entry.revision = 'r2'
    using acceptedByStore = await reader.read(meta.id, { projectionMode: 'none' })
    expect(acceptedByStore.cursor).toBe(1)
    await expect(reader.project(meta.id, () => undefined, undefined, SessionSeq(9)))
      .rejects.toMatchObject({ code: 'SESSION_QUERY_EVENT_NOT_FOUND' })
    await expect(reader.project(meta.id, () => undefined))
      .rejects.toMatchObject({ code: 'SESSION_QUERY_INVALID_SURFACE' })
    const missing = new EventLogAnalysis(meta.id, [])
    expect(() => { missing.append([image, offload]) }).toThrow(expect.objectContaining({ code: 'SESSION_QUERY_INVALID_SURFACE' }))
    const definitions = [...currentSessionMessageProjections]
    const used = new EventLogAnalysis(meta.id, definitions)
    used.append([image, offload])
    definitions.length = 0
    for (const read of [() => used.surfaceEvents(), () => used.trace(SessionSeq(0)), () => { used.append([]) }]) {
      expect(read).toThrow(expect.objectContaining({ code: 'SESSION_QUERY_INVALID_SURFACE', message: expect.stringContaining('removed or replaced') as string }))
    }
    entry.events = [{ type: 'turn/start', seq: SessionSeq(0), time: 1.5, data: { turn: 1 } }]
    entry.revision = 'r3'
    await expect(reader.project(meta.id, () => undefined, undefined, SessionSeq(9)))
      .rejects.toMatchObject({ code: 'SESSION_QUERY_EVENT_NOT_FOUND' })
    await expect(reader.project(meta.id, () => undefined))
      .rejects.toMatchObject({ code: 'SESSION_QUERY_CORRUPT_SESSION' })
    await remove()
    reader.dispose()
    await ctx.fiber.dispose()
  })

  it('projects after async source resolution and never repopulates a disposed reader', async () => {
    const ctx = await readerContext()
    const meta = header('query-async')
    const entry = { header: meta, events: [messageEvent(0, 'cold')], revision: 'r1' }
    const counters = { stat: 0, open: 0, read: 0 }
    const hooks: StubHooks = {}
    ctx.provide('sessionPersistence', stubPersistence(new Map([[meta.id, entry]]), counters, hooks))
    await ctx.plugin(TestSessionQueryEngine)
    const started = Promise.withResolvers<undefined>()
    const release = Promise.withResolvers<undefined>()
    hooks.onRead = () => { started.resolve(undefined); return release.promise }
    const pending = ctx.sessionQuery.readSurface(meta.id)
    await started.promise
    const live = await createLiveSession(ctx, { id: meta.id })
    live.append('user/message', messageEvent(0, 'live').data, { surfaceOp: 'append' })
    release.resolve(undefined)
    const appended = pending.then(() => { live.append('user/message', messageEvent(0, 'later').data, { surfaceOp: 'append' }) })
    const result = await pending
    await appended
    expect(result).toMatchObject({ capturedThroughSeq: 0, events: [{ data: { content: [{ text: 'live' }] } }] })
    expect(live.seq).toBe(2)
    for (const phase of ['stat', 'read'] as const) {
      const started = Promise.withResolvers<undefined>()
      const release = Promise.withResolvers<undefined>()
      const hooks: StubHooks = { [phase === 'stat' ? 'onStat' : 'onRead']: () => { started.resolve(undefined); return release.promise } }
      const coldCtx = await readerContext()
      coldCtx.provide('sessionPersistence', stubPersistence(new Map([[meta.id, entry]]), counters, hooks))
      await coldCtx.plugin(TestSessionQueryEngine)
      const owner = coldCtx.sessionQuery['_observations']
      const retained = coldCtx.sessionQuery.readSurface(meta.id)
      const rejected = expect(retained).rejects.toThrow('reader is disposed')
      await started.promise
      await coldCtx.fiber.dispose()
      release.resolve(undefined)
      await rejected
      expect(owner['cache'].size).toBe(0)
      expect(owner['disposed']).toBe(true)
    }
    await ctx.fiber.dispose()
  })
})

describe('SessionObservationReader Session data', () => {
  it('reads cold data state without preparing or attaching a Session', async () => {
    const ctx = await readerContext()
    try {
      const countMessages: MessageCountTransition = (state, event) => event.type === 'user/message' ? state + 1 : state
      const count: SessionStateDefinition<'testObservedMessages', number> = { key: 'testObservedMessages', init: () => 0, apply: countMessages }
      await ctx.sessionData.register(count)
      const meta = header('observe-cold')
      const store = new Map([[meta.id, { header: meta, events: [messageEvent(0, 'first')], revision: 'r1' }]])
      const counters = { stat: 0, open: 0, read: 0 }
      ctx.provide('sessionPersistence', stubPersistence(store, counters))
      const prepare = vi.spyOn(ctx.sessions, 'prepare')
      const reader = new SessionObservationReader(ctx, 1)
      {
        using observed = await reader.read(meta.id)
        expect({ id: observed.header.id, count: observed.data.getState(count.key)?.value }).toEqual({ id: meta.id, count: 1 })
      }
      expect(ctx.sessions.get(meta.id)).toBeUndefined()
      store.set(meta.id, { header: meta, events: [messageEvent(0, 'first'), messageEvent(1, 'second')], revision: 'r2' })
      {
        using observed = await reader.read(meta.id)
        expect(observed.data.getState(count.key)?.value).toBe(2)
      }
      expect(prepare).not.toHaveBeenCalled()
      expect(ctx.sessions.get(meta.id)).toBeUndefined()
    } finally { await ctx.fiber.dispose() }
  })

  it('serves registered units over cold data and other registered states on the same data', async () => {
    const ctx = await readerContext()
    const countEvents: MessageCountTransition = state => state + 1
    await ctx.sessionProjections.register({
      key: 'testObservedEvents', stateVersion: 1, stateSchema: z.number(), init: () => 100, apply: countEvents,
      wire: { viewSchema: z.number(), view: (state: number) => state },
    })
    // A state registered on the data service alone is read by key, on live and on cold data alike.
    const countOwn: SessionStateDefinition<'observedEvents', number> = { key: 'observedEvents', init: () => 0, apply: (state, event) => countEvents(state, event) }
    await ctx.sessionData.register(countOwn)
    const live = await createLiveSession(ctx, { id: brandString<SessionId>('data-live'), meta: { cwd: '/workspace' } })
    live.append('turn/start', { turn: 1 })
    const reader = new SessionObservationReader(ctx)
    using liveObservation = await reader.read(live.id, { projectionMode: 'none' })
    expect(liveObservation.data.seq).toBe(1)
    live.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect(liveObservation.data.getState('observedEvents')?.value).toBe(2)
    expect(liveObservation.cursor).toBe(0)

    const meta = header('data-cold')
    const store = new Map([[meta.id, { header: meta, events: [messageEvent(0, 'cold')], revision: 'r1' }]])
    ctx.provide('sessionPersistence', stubPersistence(store, { stat: 0, open: 0, read: 0 }))
    using cold = await reader.read(meta.id, { projectionMode: 'none' })
    expect(cold.data.seq).toBe(1)
    expect(ctx.sessionProjections.getProjections(cold.data, ['testObservedEvents']).values).toEqual({ testObservedEvents: 101 })
    expect(cold.data.getState('observedEvents')?.value).toBe(1)
    await ctx.fiber.dispose()
  })

  it('reports a missing SessionData provider as a persistence failure', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const meta = header('data-unmounted')
    const store = new Map([[meta.id, { header: meta, events: [], revision: 'r1' }]])
    ctx.provide('sessionPersistence', stubPersistence(store, { stat: 0, open: 0, read: 0 }))
    await expect(new SessionObservationReader(ctx).read(meta.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_PERSISTENCE_FAILED',
      message: `failed to observe session "${meta.id}": no SessionData provider is mounted`,
    })
    await ctx.fiber.dispose()
  })

  it('maps raw storage absence from a SessionData provider and counts every event as stored without a reported count', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    const meta = header('data-raw')
    const store = new Map([[meta.id, { header: meta, events: [messageEvent(0, 'raw')], revision: 'r1' }]])
    // The stored log vanishes between the stat and the provider's open: the provider reports the raw absence.
    let vanish = true
    ctx.provide('sessionPersistence', stubPersistence(store, { stat: 0, open: 0, read: 0 }, {
      onStat: () => { if (vanish) { vanish = false; store.delete(meta.id) } return Promise.resolve() },
    }))
    await ctx.plugin(PersistedSessionDataService)
    const reader = new SessionObservationReader(ctx)
    await expect(reader.read(meta.id)).rejects.toMatchObject({
      code: 'SESSION_QUERY_SESSION_NOT_FOUND', cause: expect.any(SessionPersistenceNotFoundError) as Error,
    })
    // Data the provider created reports no stored count; the reader then counts every event as stored.
    const created = await ctx.sessionData.create(meta, { seed: [messageEvent(0, 'raw')] })
    vi.spyOn(ctx.sessionData, 'open').mockResolvedValueOnce(created.readonlyView())
    using observed = await reader.read(meta.id, { projectionMode: 'none' })
    expect(observed.persistedEventCount).toBe(1)
    await created.close()
    await ctx.fiber.dispose()
  })

  it('prefers a live owner that attaches while a corrupt stored log is rejected', async () => {
    const ctx = await readerContext()
    const meta = header('data-corrupt-attach')
    const store = new Map([[meta.id, {
      header: meta,
      events: [{ ...messageEvent(0, 'gap'), seq: SessionSeq(5) }],
      revision: 'r1',
    }]])
    // The corrupt log cannot be resumed, so the live owner is created through the mounted provider while the read is in flight.
    ctx.provide('sessionPersistence', stubPersistence(store, { stat: 0, open: 0, read: 0 }, {
      onRead: async () => { await createLiveSession(ctx, { id: meta.id, meta: { createdAt: meta.createdAt, cwd: '/workspace' } }) },
    }))
    using observed = await new SessionObservationReader(ctx).read(meta.id, { projectionMode: 'none' })
    expect(observed.source).toBe('live')
    await ctx.fiber.dispose()
  })
})
