import { createUserMessage } from '@deepseek-ai/dsh-llm'
/**
 * Keyless real-Loader-path smoke for the combined SQLite session-query service.
 *
 * @module @deepseek-ai/dsh-session-query-sqlite/tests/load-path
 */

import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import { SessionSeq, SESSION_FORMAT_VERSION, type SessionId } from '@deepseek-ai/dsh-session'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SqliteSessionQueryEngine, * as queryModule from '@deepseek-ai/dsh-session-query-sqlite'
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { brandString } from '@deepseek-ai/dsh-brand'
import { setTimeout as delay } from 'node:timers/promises'
import { SessionQueryError } from '@deepseek-ai/dsh-session-query'

const temporaryDirectories: string[] = []

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    await rm(directory, { recursive: true, force: true })
  }
})

async function temporaryPath(name: string): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), 'dsh-session-search-loader-'))
  temporaryDirectories.push(directory)
  return join(directory, name)
}

describe('dsh-session-query-sqlite real Loader path', () => {
  it('unwraps, mounts, and searches the real persistence backend', async () => {
    const persistenceRoot = await temporaryPath('canonical')
    const searchPath = await temporaryPath('derived.db')
    const ctx = new Context()
    try {
      await ctx.plugin(PersistedSessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SessionStore)
      await ctx.plugin(JsonlSessionPersistence, { root: persistenceRoot, compression: 'none' })

      const loader = Object.create(Loader.prototype) as Loader
      const unwrapped = loader.unwrapExports(queryModule) as Parameters<Context['plugin']>[0]
      expect(unwrapped).toBe(SqliteSessionQueryEngine)
      const id = brandString<SessionId>('loader-path')
      const snippet = 'real Loader 日本文章的结构'
      {
        await using writer = await ctx.sessionPersistence.create({ version: SESSION_FORMAT_VERSION, id, createdAt: 10, isSeeded: false })
        await writer.append([{
          type: 'user/message', seq: SessionSeq(0), time: 10, surfaceOp: 'append',
          data: createUserMessage({ content: [{ type: 'text', text: snippet }], source: { kind: 'user' } }),
        }])
      }
      await ctx.plugin(unwrapped, { path: searchPath, openAt: 'first-search', warmupWaitMs: 0 })
      await expect(stat(searchPath)).rejects.toMatchObject({ code: 'ENOENT' })
      const search = () => ctx.sessionQuery.searchSessions({ query: '日本文章' })
      await expect(search()).rejects.toMatchObject({ code: 'SESSION_QUERY_INDEX_WARMING' })

      const deadline = performance.now() + 15_000
      for (;;) {
        try {
          expect(await search())
            .toMatchObject({ items: [{ header: { id }, persisted: true, live: false, bestMatch: { snippet } }] })
          break
        } catch (error: unknown) {
          if (!(error instanceof SessionQueryError) || error.code !== 'SESSION_QUERY_INDEX_WARMING' || performance.now() >= deadline) throw error
          await delay(10)
        }
      }
      await expect(ctx.sessionQuery.listSessions())
        .resolves.toMatchObject([{ header: { id }, persisted: true, live: false }])
    } finally { await ctx.fiber.dispose() }
  })
})
