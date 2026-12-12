/** Full-text index admission rules shared by live and persisted projection. */

import { createHash } from 'node:crypto'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import { extractSessionEventText } from '@deepseek-ai/dsh-session-query'
import { FTS_TEXT_VERSION } from './query.ts'

/** Resolved configuration that can change durable index contents. */
export interface IndexContentConfig {
  indexedUserMessageSourceKinds: string[]
  maxIndexedToolResultCodePoints: number
  maxIndexedSessionBytes: number
}

/**
 * Construct one SQLite event text extractor for a resolved configuration.
 * @param config - full-text admission policy.
 * @returns an extractor that returns empty text for excluded events.
 */
export function createIndexTextExtractor(config: IndexContentConfig): (event: SessionEvent) => string {
  const kinds = new Set(config.indexedUserMessageSourceKinds)
  const limit = config.maxIndexedToolResultCodePoints
  return (event) => {
    if (event.type === 'tool/call') return ''
    if (event.type === 'user/message' && !kinds.has(event.data.source.kind)) return ''
    const text = extractSessionEventText(event)
    return event.type === 'tool/result' && exceedsCodePointLimit(text, limit) ? '' : text
  }
}

/**
 * Identify interchangeable persisted corpora, independent of allowlist order and duplicates.
 * @param config - resolved settings that affect persisted index contents.
 * @returns a stable document policy digest for the database identity check.
 */
export function indexContentFingerprint(config: IndexContentConfig): string {
  return createHash('sha256').update(JSON.stringify([
    FTS_TEXT_VERSION,
    [...new Set(config.indexedUserMessageSourceKinds)].sort(),
    config.maxIndexedToolResultCodePoints,
    config.maxIndexedSessionBytes,
  ])).digest('hex')
}

function exceedsCodePointLimit(text: string, limit: number): boolean {
  if (text.length <= limit) return false
  let count = 0
  for (const _ of text) {
    if (++count > limit) return true
  }
  return false
}
