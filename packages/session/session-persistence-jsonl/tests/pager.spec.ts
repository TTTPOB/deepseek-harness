/** Paging across the real SessionStore, routed writer, and current-generation reader. */
import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { SessionSeq, type SessionEvent } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { scheduler } from 'node:timers/promises'
import { afterEach, expect, it, vi } from 'vitest'
import { meta, oneTurnLog } from '../../session-persistence/tests/contract.ts'
import * as Jsonl from '../src/index.ts'
import { logPath, toHeaderLine } from '../src/format.ts'
import { compressZstdFrame } from '../src/zstd.ts'
import { SessionPager } from '../src/pager.ts'

const reads = vi.hoisted(() => vi.fn<(position: number) => void>())
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>()
  return {
    ...fs,
    readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number) {
      reads(position)
      return fs.readSync(fd, buffer, offset, length, position)
    },
  }
})

const contexts: Context[] = []
const roots: string[] = []
async function mount(pageCacheBytes: number) {
  const root = await mkdtemp(join(tmpdir(), 'jsonl-paging-'))
  roots.push(root)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(Jsonl, { root, pageCacheBytes })
  reads.mockReset()
  return { ctx, root }
}

afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

function attempt(text: string): SessionEvent<'assistant/attempt'>['data'] {
  return { turn: 1, step: 1, stream: [{ type: 'text-chunks', time0: 1, index: 0, dt: [], texts: [text] }] }
}

it('defers eviction of an expensive frame but still releases it under pressure', async () => {
  const { root } = await mount(0)
  const path = join(root, 'cost.zstd')
  const texts = ['a'.repeat(1024 * 1024), 'b', 'c', 'd'.repeat(1024 * 1024)]
  const rows = texts.map((text, i): SessionEvent<'assistant/attempt'> => ({
    type: 'assistant/attempt', seq: SessionSeq(i), time: i, data: attempt(text),
  }))
  const bodies = rows.map(row => JSON.stringify(row) + '\n')
  const compressed = await Promise.all(bodies.map(compressZstdFrame))
  await writeFile(path, Buffer.concat(compressed))
  const pager = new SessionPager(Buffer.byteLength(bodies.slice(0, 2).join('')))
  let start = 0
  for (const [i, row] of rows.entries()) {
    const end = start + (compressed[i]?.length ?? 0)
    pager.prepare(row)
    pager.commit([row], { path, first: i, start, end, bytes: Buffer.byteLength(bodies[i] ?? '') })
    start = end
    if (i === 2) {
      expect(rows[0]?.data).toEqual(attempt(texts[0] ?? ''))
      expect(reads).not.toHaveBeenCalled()
    }
  }
  expect(rows[0]?.data).toEqual(attempt(texts[0] ?? ''))
  expect(reads).toHaveBeenCalledTimes(1)
})

it('keeps failed live writes pinned and reloads original single and batch events after durable eviction', async () => {
  const { ctx } = await mount(128)
  const session = await createLiveSession(ctx, { id: meta('live-pager').id })
  const writer = await ctx.sessionPersistence.create(session.header)
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const a = attempt('甲'.repeat(4096))
  const b = attempt('乙'.repeat(4096))
  const first = session.append('assistant/attempt', a)
  vi.spyOn(Jsonl.JsonlSessionPersistence.prototype, 'persistBatch').mockRejectedValueOnce(new Error('write failed'))
  await expect(ctx.sessions.flush(session)).rejects.toThrow('write failed')
  expect(first.data).toEqual(a)
  expect(reads).not.toHaveBeenCalled()
  await ctx.sessions.flush(session)
  const [second] = session.append([['assistant/attempt', b], ['step/end', { turn: 1, step: 1 }]])
  await ctx.sessions.flush(session)
  await writer.close()
  await scheduler.yield()
  expect(first.data).toEqual(a)
  expect(reads).toHaveBeenCalledTimes(1)
  expect(second?.data).toEqual(b)
  expect(reads).toHaveBeenCalledTimes(2)
  expect(reads.mock.calls[0]?.[0]).toBeLessThan(reads.mock.calls[1]?.[0] ?? 0)
  expect(session.deriveMessages()).toEqual([])
})

it('validates event shells without reading back PTC or assistant fields and preserves frozen JSON after faults', async () => {
  const { ctx, root } = await mount(128)
  const header = meta('cold-pager')
  const path = logPath(root, header.cwd, header.id, 'zstd')
  await mkdir(dirname(path), { recursive: true })
  const call = { rootCallId: 'r', parentCallId: 'r', subCallId: 's', name: 'read', arguments: {} }
  const text = '内容'.repeat(4096)
  const log = oneTurnLog()
  const rows = [
    ...log.slice(0, 3),
    { type: 'tool/ptc-dispatch-start', time: 3, data: call },
    { type: 'tool/ptc-dispatch', time: 4, data: { ...call, isError: false, content: [{ type: 'text', text }], meta: { nested: [text] } } },
    ...log.slice(3),
  ].map((event, seq) => ({ ...event, seq: SessionSeq(seq) }))
  const frames = await Promise.all([[toHeaderLine(header)], rows.slice(0, 5), rows.slice(5)].map(async group =>
    compressZstdFrame(group.map(row => JSON.stringify(row)).join('\n') + '\n')))
  await writeFile(path, Buffer.concat(frames))
  const handle = await ctx.sessionPersistence.open(header.id, 'read')
  const { events } = await handle.read()
  await handle.close()
  expect(events.map(event => event.type)).toEqual(rows.map(row => row.type))
  expect(reads).not.toHaveBeenCalled()
  const data = events[4]?.data as { meta?: { nested: string[] } }
  expect(data.meta?.nested).toEqual([text])
  expect(Object.isFrozen(data.meta?.nested)).toBe(true)
  expect(reads).toHaveBeenCalledTimes(1)
  expect(JSON.stringify(events)).toEqual(JSON.stringify(rows))
  expect(reads).toHaveBeenCalledTimes(2)
  reads.mockImplementationOnce(() => { throw new Error('archive unavailable') })
  expect(() => data.meta).toThrow(/cannot reread session frame/)
  expect(structuredClone(events)).toEqual(rows)
})
