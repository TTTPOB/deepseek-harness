/** Project committed live ranges without replaying the prefix or cloning opaque tool payloads. */

import { setImmediate } from 'node:timers/promises'
import { isReplacementSurfaceEvent, isSurfaceEvent } from '@deepseek-ai/dsh-session'
import type { Session, SessionEvent, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionEventSearchDocument } from '@deepseek-ai/dsh-session-query'

/** A live owner's exclusive high-water mark. Only a replacement needs a copy of surface membership. */
export interface LiveCut {
  readonly session: Session
  readonly end: SessionLogOffset
  readonly generation: number
  readonly nodes?: ReadonlySet<SessionSeq>
}

/**
 * Capture positions before yielding so later rewrites cannot change this batch's visibility.
 * @param session - current owner of the log.
 * @param previous - last successfully committed range for this id.
 * @returns immutable range end and any necessary surface membership.
 */
export function captureLive(session: Session, previous?: LiveCut): LiveCut {
  const generation = session.surface.replaceGeneration
  const changed = generation !== (previous?.session === session ? previous.generation : 0)
  return { session, end: session.seq, generation, ...(changed ? { nodes: new Set(session.surface.nodes) } : {}) }
}

/**
 * Extract only the uncommitted suffix. Replacement sources include every shadowed node, but can also
 * reference retained or log-only events. Only previously current, now absent documents are retired.
 * @param cut - frozen upper bound of an already validated Session.
 * @param from - first event outside the prior successful write.
 * @param signal - binding lifetime.
 * @param extract - configured full-text admission and extraction.
 * @returns searchable suffix and old positions to retire in the same transaction.
 */
export async function projectLive(cut: LiveCut, from: SessionLogOffset, signal: AbortSignal, extract: (event: SessionEvent) => string) {
  const events = await cut.session.readEvents(from, cut.end)
  const documents: SessionEventSearchDocument[] = []
  const shadowed = new Set<number>()
  for (const event of events) {
    if (event.seq > from && (event.seq - from) % 128 === 0) await setImmediate(undefined, { signal })
    if (isReplacementSurfaceEvent(event)) {
      for (const seq of event.sourceEventSeqs ?? []) {
        if (seq < from && !cut.nodes?.has(seq)) shadowed.add(seq)
      }
    }
    const text = extract(event)
    if (!text) continue
    const surface = isSurfaceEvent(event) ? 'current' : 'log-only'
    documents.push({ sessionId: cut.session.id, seq: event.seq, type: event.type, time: event.time, text,
      surface: surface === 'current' && cut.nodes && !cut.nodes.has(event.seq) ? 'shadowed' : surface })
  }
  return { documents, shadowed: [...shadowed] }
}
