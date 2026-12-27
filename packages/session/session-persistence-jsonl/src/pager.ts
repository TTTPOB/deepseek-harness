/** Demand-load opaque event fields from committed, independently compressed JSONL frames. */
import { closeSync, openSync, readSync } from 'node:fs'
import { zstdDecompressSync } from 'node:zlib'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { SessionPersistenceCorruptionError } from '@deepseek-ai/dsh-session-persistence'

/** Only offsets survive the scan; retaining a Buffer slice would pin the complete archive. */
export interface Frame {
  readonly path: string
  readonly start: number
  readonly end: number
  readonly bytes: number
  readonly first: number
}

type Fields = Map<number, unknown[]>
type RecordValue = Record<string, unknown>

function record(value: unknown): value is RecordValue {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Keep the discriminants that the format and Session validators inspect. */
function visitFields(event: unknown, visit: (parent: RecordValue, key: string) => void): void {
  if (!record(event) || !record(event['data'])) return
  const data = event['data']
  function payload(parent: RecordValue, key: string): void {
    const value = parent[key]
    if ((value !== null && typeof value === 'object') || (typeof value === 'string' && value.length >= 256)) {
      visit(parent, key)
    }
  }
  function block(value: unknown): void {
    if (!record(value)) return
    for (const key of Object.keys(value)) if (key !== 'type') payload(value, key)
  }
  if (event['type'] === 'tool/ptc-dispatch') {
    payload(data, 'meta')
    if (Array.isArray(data['content'])) data['content'].forEach(block)
    return
  }
  if (event['type'] !== 'assistant/message' && event['type'] !== 'assistant/attempt') return
  if (!Array.isArray(data['stream'])) return
  for (const entry of data['stream']) {
    if (!record(entry)) continue
    for (const key of Object.keys(entry)) {
      if (key !== 'chunk' && key !== 'type') payload(entry, key)
    }
    const chunk = entry['chunk']
    if (!record(chunk)) continue
    for (const key of Object.keys(chunk)) {
      if (key === 'block') block(chunk[key])
      else if (key !== 'type' && key !== 'blockType') payload(chunk, key)
    }
  }
}

/**
 * Freeze JSON data properties without faulting the getters installed during the scan.
 * @param value - a parsed JSON tree with only data properties and pager-owned getters.
 */
export function freezeJson(value: object): void {
  const pending = [value]
  while (pending.length) {
    const current = pending.pop()
    if (!current || Object.isFrozen(current)) continue
    Object.freeze(current)
    for (const key of Object.keys(current)) {
      const child: unknown = Object.getOwnPropertyDescriptor(current, key)?.value
      if (child !== null && typeof child === 'object') pending.push(child)
    }
  }
}

function readFrame(frame: Frame): Fields {
  const { path, start, end, bytes, first } = frame
  try {
    const compressed = Buffer.allocUnsafe(end - start)
    const fd = openSync(path, 'r')
    try {
      let offset = 0
      while (offset < compressed.length) {
        const n = readSync(fd, compressed, offset, compressed.length - offset, start + offset)
        if (!n) throw new Error('short frame read')
        offset += n
      }
    } finally {
      closeSync(fd)
    }
    const plain = zstdDecompressSync(compressed)
    if (plain.length !== bytes) throw new Error('frame length changed')
    const fields: Fields = new Map()
    let seq = first
    for (let pos = 0; pos < plain.length; seq++) {
      const newline = plain.indexOf(10, pos)
      if (newline < 0) throw new Error('incomplete event row')
      const event: unknown = JSON.parse(plain.toString('utf8', pos, newline))
      if (!record(event) || event['seq'] !== seq) throw new Error(`expected event ${seq}`)
      const values: unknown[] = []
      visitFields(event, (parent, key) => { values.push(parent[key]) })
      if (values.length) {
        freezeJson(values)
        fields.set(seq, values)
      }
      pos = newline + 1
    }
    return fields
  } catch (cause) {
    throw new SessionPersistenceCorruptionError(`cannot reread session frame at byte ${start} (raw log: ${path})`, { cause })
  }
}

interface Page {
  fields: Fields
  touched: number
  cost: number
}

/** A single row transitions from a pinned live snapshot to its durable frame. */
class Row {
  constructor(readonly pager: SessionPager, readonly seq: number, public source: Frame | unknown[]) {}

  getter(index: number): () => unknown {
    return () => {
      if (Array.isArray(this.source)) return this.source[index]
      const fields = this.pager.load(this.source).get(this.seq)
      if (!fields || index >= fields.length) {
        throw new SessionPersistenceCorruptionError(`missing field ${index} in event ${this.seq} (raw log: ${this.source.path})`, {})
      }
      return fields[index]
    }
  }
}

/** One shared cache per JSONL backend. Live rows are not eviction candidates until fsync succeeds. */
export class SessionPager {
  private readonly pending = new WeakMap<SessionEvent, Row>()
  private readonly pages = new Map<Frame, Page>()
  private resident = 0
  private clock = 0
  private last?: Frame
  private readonly seen = new WeakSet<Frame>()
  private probation?: Frame

  constructor(private readonly budget: number) {}

  /** Install accessors on the store's detached snapshot before its recursive freeze. */
  prepare(event: SessionEvent): void {
    const type: string = event.type
    if (type !== 'assistant/message' && type !== 'assistant/attempt' && type !== 'tool/ptc-dispatch') return
    const row = this.attach(event, event.seq, [])
    if (row) this.pending.set(event, row)
  }

  /** Attach an admitted physical row without retaining any of its selected payloads. */
  restore(event: unknown, seq: number, frame: Frame): void {
    this.attach(event, seq, frame)
  }

  private attach(event: unknown, seq: number, source: Frame | unknown[]): Row | undefined {
    let row: Row | undefined
    let index = 0
    visitFields(event, (parent, key) => {
      row ??= new Row(this, seq, source)
      if (Array.isArray(source)) source.push(parent[key])
      Object.defineProperty(parent, key, { enumerable: true, get: row.getter(index++) })
    })
    return row
  }

  /** Bind original events, not the detached copies used by the writer. */
  commit(events: readonly SessionEvent[], frame: Frame): void {
    const fields: Fields = new Map()
    for (const event of events) {
      const row = this.pending.get(event)
      if (!row || !Array.isArray(row.source)) continue
      fields.set(row.seq, row.source)
      row.source = frame
      this.pending.delete(event)
    }
    if (fields.size) this.retain(frame, fields, (frame.bytes + frame.end - frame.start) / 262144)
  }

  /** Repeated field accesses within one frame count as one visit, not independent hits. */
  load(frame: Frame): Fields {
    const page = this.pages.get(frame)
    if (page) {
      if (frame !== this.last) {
        page.touched = ++this.clock
        this.pages.delete(frame)
        this.pages.set(frame, page)
        this.last = frame
      }
      return page.fields
    }
    const start = performance.now()
    const fields = readFrame(frame)
    // First reads share one slot. A scan across many fields per frame cannot fill the hot cache.
    const previous = this.probation
    if (previous && this.pages.delete(previous)) this.resident -= previous.bytes
    if (this.seen.has(frame)) {
      delete this.probation
    } else {
      this.seen.add(frame)
      this.probation = frame
    }
    this.retain(frame, fields, performance.now() - start)
    return fields
  }

  private retain(frame: Frame, fields: Fields, cost: number): void {
    // The most recent frame may exceed the budget by itself. Evict it on the next miss.
    while (this.pages.size && this.resident + frame.bytes > this.budget) {
      let victim: Frame | undefined
      let best = -1
      let inspected = 0
      for (const [candidate, page] of this.pages) {
        // Compare a bounded LRU window; expensive frames age out rather than becoming permanent.
        const priority = (this.clock + 1 - page.touched) / (1 + Math.log2(1 + page.cost))
        if (priority > best) {
          victim = candidate
          best = priority
        }
        if (++inspected === 8) break
      }
      if (!victim) break
      this.pages.delete(victim)
      this.resident -= victim.bytes
    }
    this.pages.set(frame, { fields, cost, touched: ++this.clock })
    this.last = frame
    this.resident += frame.bytes
    if (frame.bytes > this.budget) {
      // Coalesce synchronous reads of this oversized frame without pinning it while idle.
      setImmediate(() => {
        if (this.pages.delete(frame)) this.resident -= frame.bytes
      }).unref()
    }
  }
}
