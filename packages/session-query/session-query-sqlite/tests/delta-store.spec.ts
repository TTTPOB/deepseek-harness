import { expect, it } from 'vitest'
import { SESSION_FORMAT_VERSION, SessionId, SessionLogOffset, SessionSeq } from '@deepseek-ai/dsh-session'
import type { ObservedSession } from '../src/protocol.ts'
import { normalizeEventRequest, normalizeSessionRequest } from '../src/query.ts'
import { openSearchDatabase } from '../src/schema.ts'
import { SearchStore } from '../src/store.ts'

const id = SessionId('delta')
const limits = { defaultLimit: 10, maxLimit: 10 }
const request = normalizeEventRequest({ query: 'needle' }, limits)

function entry(...seqs: number[]): ObservedSession {
  return {
    header: { id, version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false },
    inheritedEventCount: SessionLogOffset(0),
    documents: seqs.map(seq => ({
      sessionId: id, seq: SessionSeq(seq), type: 'user/message', time: seq, surface: 'current', text: 'needle',
    })),
  }
}

it('keeps the live prefix, shadows only selected sequences and updates persistence visibility', async () => {
  using db = await openSearchDatabase(':memory:', 'wal', ':memory:', 'fixture')
  const store = new SearchStore(db, 80)
  const live = entry(0, 1)
  live.documents[0]!.surface = 'log-only'
  store.writeLive(id, { ...live, fingerprint: 'base' }, false)
  store.writeLive(id, { ...entry(2), fingerprint: 'append' }, false, [])
  store.writeLive(id, { ...entry(3), fingerprint: 'shadow' }, true, [0, 1])
  expect(store.searchEvents(request, true).items.map(hit => [hit.seq, hit.surface])).toEqual([
    [3, 'current'], [2, 'current'], [1, 'shadowed'], [0, 'log-only'],
  ])
  expect(store.searchSessions(normalizeSessionRequest({ query: 'needle' }, limits), true).items[0])
    .toMatchObject({ live: true, persisted: true })
  store.writeLive(id, { ...entry(0), fingerprint: 'replace' }, false)
  expect(store.searchEvents(request, true).items.map(hit => hit.seq)).toEqual([0])
})
