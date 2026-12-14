/** Live/persisted logical-corpus resolution for session-query. */

import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Session, SessionEvent, SessionHeader, SessionId , SessionLogOffset } from '@deepseek-ai/dsh-session'
import type SessionPersistence from '@deepseek-ai/dsh-session-persistence'
import type { SessionPersistenceRevision, SessionPersistenceSnapshot } from '@deepseek-ai/dsh-session-persistence'
import type { SessionRecord, SessionTitleObservationResult, SessionTitleObservation } from './types.ts'
import { SessionQueryError } from './config.ts'
import { readColdSessionLog, type ColdSessionLog } from './cold-read.ts'
import { assertSessionHeadersCompatible } from './sources.ts'

/** Detached source selected for one exact read. */
export interface LogicalSession {
  /** Cloned source header. */
  header: SessionHeader
  /** Exact fork-inherited event count paired with {@link header}. */
  inheritedEventCount: SessionLogOffset
  /** Cloned raw event log. */
  events: SessionEvent[]
}

type Title = SessionTitleObservation['title']

interface PersistedTitles {
  read(id: SessionId, revision: SessionPersistenceRevision, identity: symbol): Promise<{ title: Title } | undefined> | undefined
  backfill(id: SessionId, revision: SessionPersistenceRevision, identity: symbol, title: Title): Promise<void> | undefined
}

interface CachedTitle {
  identity: symbol
  revision: SessionPersistenceRevision
  title: Title
}

/** Resolves a live-preferred corpus against the persistence service mounted now. */
export class SessionCorpus {
  private _persistence: SessionPersistence | undefined
  private readonly _optionalPersistenceFiber: Fiber
  private _catalog: { identity: symbol; expiresAt: number; headers: readonly SessionPersistenceSnapshot[] } | undefined
  private _catalogGeneration = 0
  private readonly _titles = new Map<SessionId, CachedTitle>()

  constructor(
    private readonly _ctx: Context,
    private readonly _persistedReadConcurrency: number,
    private readonly _metadataCacheTtlMs: number = 5000,
  ) {
    const invalidate = (): void => { this._catalog = undefined; this._catalogGeneration += 1 }
    _ctx.on('session/created', invalidate)
    _ctx.on('session/disposed', invalidate)
    this._optionalPersistenceFiber = _ctx.inject(['sessionPersistence'], (childCtx: Context) => {
      const service = childCtx.sessionPersistence
      this._persistence = service
      childCtx.effect(() => () => {
        /* v8 ignore next -- a stale optional-service disposer cannot clear a replacement */
        if (this._persistence === service) this._persistence = undefined
      }, 'sessionQuery.persistenceBinding')
    })
    _ctx.effect(() => {
      return () => {
        this._catalog = undefined
        return this._optionalPersistenceFiber.dispose()
      }
    }, 'sessionQuery.optionalPersistence')
  }

  /**
   * List the complete logical corpus with live precedence and cloned headers.
   * @param signal - optional cancellation for persistence listing.
   * @returns records in deterministic newest-first order.
   */
  async listSessions(signal?: AbortSignal): Promise<SessionRecord[]> {
    signal?.throwIfAborted()
    const persistence = this._persistence
    const persisted = persistence === undefined ? [] : await this.listMetadata(persistence, signal)
    signal?.throwIfAborted()
    const records = new Map<SessionId, SessionRecord>()
    for (const { header, formatStatus, modifiedAt } of persisted) {
      records.set(header.id, {
        header: structuredClone(header),
        live: false,
        persisted: true,
        ...(formatStatus === undefined ? {} : { formatStatus }),
        ...(modifiedAt === undefined ? {} : { modifiedAt }),
      })
    }
    for (const session of this._ctx.sessions.list()) {
      const durable = records.get(session.id)
      if (durable !== undefined) assertSessionHeadersCompatible(session.header, durable.header)
      const modifiedAt = durable?.modifiedAt
      records.set(session.id, {
        header: structuredClone(session.header),
        live: true,
        persisted: durable !== undefined,
        formatStatus: 'current',
        ...(modifiedAt === undefined ? {} : { modifiedAt }),
      })
    }
    return [...records.values()].sort(compareSessions)
  }

  private async listMetadata(persistence: SessionPersistence, signal?: AbortSignal): Promise<readonly SessionPersistenceSnapshot[]> {
    const catalog = this._catalog
    if (catalog !== undefined && catalog.identity === persistence.identity && Date.now() < catalog.expiresAt) return catalog.headers
    const generation = this._catalogGeneration
    const headers = await listPersisted(persistence, signal)
    signal?.throwIfAborted()
    if (this._persistence?.identity === persistence.identity && generation === this._catalogGeneration) {
      this._catalog = { identity: persistence.identity, expiresAt: Date.now() + this._metadataCacheTtlMs, headers }
    }
    return headers
  }

  /**
   * Resolve only the requested ids with live precedence and accurate availability.
   * @param sessionIds - exact ids selected by ANDed id filters.
   * @param signal - optional cancellation for persistence observations.
   * @returns detached records in the same newest-first order as a corpus listing.
   */
  async selectSessions(sessionIds: readonly SessionId[], signal?: AbortSignal): Promise<SessionRecord[]> {
    signal?.throwIfAborted()
    const persistence = this._persistence
    const records: SessionRecord[] = []
    for (const id of new Set(sessionIds)) {
      const durable = persistence === undefined ? undefined : await statPersisted(persistence, id, signal)
      signal?.throwIfAborted()
      const live = this._ctx.sessions.get(id)
      if (live !== undefined && durable !== undefined) assertSessionHeadersCompatible(live.header, durable.header)
      const header = live?.header ?? durable?.header
      const formatStatus = live !== undefined ? 'current' : durable?.formatStatus
      const modifiedAt = durable?.modifiedAt
      if (header !== undefined) records.push({
        header: structuredClone(header), live: live !== undefined, persisted: durable !== undefined,
        ...(formatStatus === undefined ? {} : { formatStatus }),
        ...(modifiedAt === undefined ? {} : { modifiedAt }),
      })
    }
    return records.sort(compareSessions)
  }

  /**
   * Load one logical source, preferring a detached live snapshot.
   *
   * A known live target never consults persistence, so an optional backend's
   * failure cannot make current in-memory history unreadable.
   * @param sessionId - session to resolve.
   * @param signal - optional cancellation for persisted source resolution.
   * @returns detached live-preferred header and events.
   */
  async load(sessionId: SessionId, signal?: AbortSignal): Promise<LogicalSession> {
    signal?.throwIfAborted()
    const live = this._ctx.sessions.get(sessionId)
    if (live !== undefined) {
      const snapshot = snapshotLive(live)
      signal?.throwIfAborted()
      return snapshot
    }
    const persistence = this._persistence
    if (persistence === undefined) throw notFound(sessionId)
    const listed = await statPersisted(persistence, sessionId, signal)
    signal?.throwIfAborted()
    if (listed === undefined) throw notFound(sessionId)
    const loaded = await inspectPersisted(persistence, sessionId, signal)
    signal?.throwIfAborted()
    const attached = this._ctx.sessions.get(sessionId)
    if (attached !== undefined) {
      const snapshot = snapshotLive(attached)
      signal?.throwIfAborted()
      return snapshot
    }
    assertSessionHeadersCompatible(loaded.header, listed.header)
    const snapshot = {
      header: structuredClone(loaded.header),
      inheritedEventCount: loaded.inheritedEventCount,
      events: loaded.events.map(event => structuredClone(event)),
    }
    signal?.throwIfAborted()
    return snapshot
  }

  /**
   * Read titles from live logs or revision-checked persisted observations.
   * @param sessionIds - sessions to resolve in first-occurrence order.
   * @param foldTitle - extract the latest title from a log.
   * @param signal - cancellation shared by every persisted observation and inspection.
   * @param index - optional index operations supplied by the query backend.
   * @returns one fulfilled or rejected observation per unique requested id.
   */
  async readTitleSnapshots(
    sessionIds: readonly SessionId[],
    foldTitle: (events: readonly SessionEvent[]) => Title,
    signal: AbortSignal | undefined,
    index: PersistedTitles,
  ): Promise<SessionTitleObservationResult[]> {
    const ids = [...new Set(sessionIds)]
    signal?.throwIfAborted()
    const resolved = new Map<SessionId, SessionTitleObservationResult>()
    const unresolved: SessionId[] = []
    for (const id of ids) {
      const session = this._ctx.sessions.get(id)
      if (session === undefined) {
        unresolved.push(id)
      } else {
        resolved.set(id, observeLiveTitle(session, foldTitle))
      }
    }
    if (unresolved.length === 0) return orderedResults(ids, resolved)

    const persistence = this._persistence
    if (persistence === undefined) {
      for (const sessionId of unresolved) {
        resolved.set(sessionId, { sessionId, status: 'rejected', reason: notFound(sessionId) })
      }
      return orderedResults(ids, resolved)
    }

    const prepared = unresolved.length > 1
      ? persistence.prepareStats?.(unresolved, signal === undefined ? undefined : { signal })
      : undefined
    const resolvePersisted = async (sessionId: SessionId): Promise<void> => {
      try {
        const listed = await statPersisted(persistence, sessionId, signal, prepared)
        signal?.throwIfAborted()
        const current = this._ctx.sessions.get(sessionId)
        if (listed === undefined) this._titles.delete(sessionId)
        if (current !== undefined || listed === undefined) {
          resolved.set(sessionId, current === undefined
            ? { sessionId, status: 'rejected', reason: notFound(sessionId) }
            : observeLiveTitle(current, foldTitle))
          return
        }
        const cached = this._titles.get(sessionId)
        if (cached?.identity === persistence.identity && cached.revision === listed.revision) {
          resolved.set(sessionId, observeTitle(listed.header, cached.title))
          return
        }
        const { identity } = persistence
        const { revision } = listed
        const lookup = index.read(sessionId, revision, identity)
        if (lookup !== undefined) {
          const indexed = await lookup
          signal?.throwIfAborted()
          const attached = this._ctx.sessions.get(sessionId)
          if (attached !== undefined) {
            resolved.set(sessionId, observeLiveTitle(attached, foldTitle))
            return
          }
          if (indexed !== undefined) {
            const title = freezeIndexedTitle(indexed.title)
            this._titles.set(sessionId, { identity, revision, title })
            resolved.set(sessionId, observeTitle(listed.header, title))
            return
          }
        }
        const loaded = await inspectPersisted(persistence, sessionId, signal)
        signal?.throwIfAborted()
        const attached = this._ctx.sessions.get(sessionId)
        if (attached !== undefined) {
          resolved.set(sessionId, observeLiveTitle(attached, foldTitle))
          return
        }
        assertSessionHeadersCompatible(loaded.header, listed.header)
        const title = foldTitle(loaded.events)
        const backfill = index.backfill(sessionId, revision, identity, title)
        if (backfill !== undefined) {
          await backfill
          signal?.throwIfAborted()
        }
        this._titles.set(sessionId, { identity, revision, title })
        const live = this._ctx.sessions.get(sessionId)
        resolved.set(sessionId, live === undefined
          ? observeTitle(loaded.header, title)
          : observeLiveTitle(live, foldTitle))
      } catch (error: unknown) {
        if (signal?.aborted) signal.throwIfAborted()
        resolved.set(sessionId, { sessionId, status: 'rejected', reason: error })
      }
    }
    let cursor = 0
    const worker = async (): Promise<void> => {
      for (;;) {
        signal?.throwIfAborted()
        const index = cursor
        if (index >= unresolved.length) return
        cursor += 1
        await resolvePersisted(unresolved[index] as SessionId)
      }
    }
    const workerCount = Math.min(this._persistedReadConcurrency, unresolved.length)
    const settlements = await Promise.allSettled(
      Array.from({ length: workerCount }, () => worker()),
    )
    if (signal?.aborted) signal.throwIfAborted()
    /* v8 ignore start -- per-id failures settle inside resolvePersisted; workers reject only on abort above */
    for (const settlement of settlements) {
      if (settlement.status === 'rejected') {
        const reason: unknown = settlement.reason
        throw reason
      }
    }
    /* v8 ignore stop */
    return orderedResults(ids, resolved)
  }
}

function observeLiveTitle(
  session: Session,
  foldTitle: (events: readonly SessionEvent[]) => Title,
): SessionTitleObservationResult {
  try {
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    return observeTitle(session.header, foldTitle(session.snapshotEvents()))
  } catch (reason: unknown) {
    return { sessionId: session.id, status: 'rejected', reason }
  }
}

function freezeIndexedTitle(title: Title): Title {
  if (title === undefined) return undefined
  Object.freeze(title.messageSeqs)
  if (title.source.kind === 'provider' && title.source.model !== undefined) Object.freeze(title.source.model)
  Object.freeze(title.source)
  return Object.freeze(title)
}

function observeTitle(header: SessionHeader, title: Title): SessionTitleObservationResult {
  return {
    sessionId: header.id,
    status: 'fulfilled',
    value: {
      session: structuredClone(header),
      ...title === undefined ? {} : { title },
    },
  }
}

function orderedResults(
  ids: readonly SessionId[],
  resolved: ReadonlyMap<SessionId, SessionTitleObservationResult>,
): SessionTitleObservationResult[] {
  return ids.map(sessionId => resolved.get(sessionId) as SessionTitleObservationResult)
}

async function listPersisted(
  persistence: SessionPersistence,
  signal?: AbortSignal,
): Promise<readonly SessionPersistenceSnapshot[]> {
  try {
    const snapshots = await persistence.list(signal === undefined ? undefined : { signal })
    return snapshots.map(snapshot => structuredClone(snapshot))
  } catch (error: unknown) {
    if (signal?.aborted) signal.throwIfAborted()
    throw new SessionQueryError(
      `session persistence listing failed: ${errorMessage(error)}`,
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: error },
    )
  }
}

async function statPersisted(
  persistence: SessionPersistence,
  sessionId: SessionId,
  signal?: AbortSignal,
  preparation?: ReturnType<NonNullable<SessionPersistence['prepareStats']>>,
): Promise<SessionPersistenceSnapshot | undefined> {
  try {
    const observe = await preparation
    return await (observe === undefined
      ? persistence.stat(sessionId, signal === undefined ? undefined : { signal })
      : observe(sessionId))
  } catch (error: unknown) {
    if (signal?.aborted) signal.throwIfAborted()
    throw new SessionQueryError(
      `failed to stat stored session "${sessionId}": ${errorMessage(error)}`,
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: error },
    )
  }
}

async function inspectPersisted(
  persistence: SessionPersistence,
  sessionId: SessionId,
  signal?: AbortSignal,
): Promise<ColdSessionLog> {
  try {
    return await readColdSessionLog(persistence, sessionId, signal)
  } catch (error: unknown) {
    if (signal?.aborted) signal.throwIfAborted()
    if (error instanceof Error && error.name === 'SessionPersistenceCorruptionError') {
      throw new SessionQueryError(
        `stored session "${sessionId}" is corrupt: ${errorMessage(error)}`,
        'SESSION_QUERY_CORRUPT_SESSION',
        { cause: error },
      )
    }
    throw new SessionQueryError(
      `failed to read stored session "${sessionId}": ${errorMessage(error)}`,
      'SESSION_QUERY_PERSISTENCE_FAILED',
      { cause: error },
    )
  }
}

function snapshotLive(session: Session): LogicalSession {
  return {
    header: structuredClone(session.header),
    inheritedEventCount: session.inheritedEventCount,
    // oxlint-disable-next-line typescript/no-deprecated -- Existing Session history read; migration deferred.
    events: session.snapshotEvents().map(event => structuredClone(event)),
  }
}

function compareSessions(a: SessionRecord, b: SessionRecord): number {
  return b.header.createdAt - a.header.createdAt || a.header.id.localeCompare(b.header.id)
}

function notFound(sessionId: SessionId): SessionQueryError {
  return new SessionQueryError(`session "${sessionId}" not found`, 'SESSION_QUERY_SESSION_NOT_FOUND')
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : 'unknown error'
}
