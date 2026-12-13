/**
 * Integration tests: the REAL local subprocess service plus the PACKAGED
 * ripgrep binary (`@vscode/ripgrep`), exercised through `executeToolFixture()`.
 * These verify the WORLD — actual files on disk are discovered and grepped,
 * hostile patterns stay inert (they are plain argv elements; there is no
 * shell layer to escape), and real `rg` stderr classifies into the
 * `SEARCH_*` vocabulary. The binary ships inside the npm dependency, so the
 * suite runs on every platform without a system `rg` install; the
 * fake-service suite (tools.spec.ts) carries the coverage gate.
 */
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { executeModelToolFixture, executeToolFixture } from '@deepseek-ai/dsh-tool-testkit'

import * as NativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'
import { provideWorkingDirectoryFixture } from '@deepseek-ai/dsh-agent-loop-testkit'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, sep } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { TOOL_ABORTED_BEFORE_DISPATCH } from '@deepseek-ai/dsh-tools'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import * as ToolFsSearch from '@deepseek-ai/dsh-tool-fs-search'

const testToolSignal = new AbortController().signal

let dir: string
let ctx: Context

let callCounter = 0
function call(name: string, args: unknown, agentObj?: object) {
  return executeToolFixture(ctx, {
    signal: testToolSignal,
    callId: brandString<ToolCallId>(`it-${++callCounter}`),
    name,
    arguments: args,
    ...agentObj ? { agent: agentObj as never } : {},
  })
}

function text(result: { content: { type: string; text?: string }[] }): string {
  return result.content.filter(b => b.type === 'text').map(b => b.text).join('')
}

/** The fixture workspace as a session cwd, so relative paths resolve inside `dir`. */
const agent = () => ({ session: { header: { id: 'session-int', cwd: dir } } })

describe('search tools over the real subprocess service + the packaged rg', () => {
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'dsh-search-int-'))
    await mkdir(join(dir, 'src'), { recursive: true })
    await mkdir(join(dir, '.git'), { recursive: true })
    await mkdir(join(dir, 'spaced dir'), { recursive: true })
    await writeFile(join(dir, 'src', 'alpha.ts'), 'export const alpha = 1\n// TODO: refit alpha\n')
    await writeFile(join(dir, 'src', 'beta.ts'), 'export const beta = 2\n')
    await writeFile(join(dir, 'notes.md'), 'alpha appears here too\n')
    await writeFile(join(dir, '.hidden.ts'), 'export const hidden = 3\n')
    await writeFile(join(dir, '.git', 'config.ts'), 'never listed\n')
    await writeFile(join(dir, 'spaced dir', "wei'rd name.ts"), 'const inside = true\n')
    // Deterministic --sort=modified order: alpha oldest, beta newest.
    await utimes(join(dir, 'src', 'alpha.ts'), new Date(2000, 0, 1), new Date(2000, 0, 1))
    await utimes(join(dir, 'src', 'beta.ts'), new Date(2020, 0, 1), new Date(2020, 0, 1))

    ctx = new Context()

    provideWorkingDirectoryFixture(ctx)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt)
    await ctx.plugin(ToolRuntime)
    await ctx.plugin(NativeToolRegistry)
    await ctx.plugin(LocalSubprocessRuntime)
    await ctx.plugin(ToolFsSearch, { sampleOverCapGlobResults: true, rawOutputMaxBytes: 4096 })
  })

  afterEach(async () => {
    vi.restoreAllMocks()
    await ctx.fiber.dispose()
    await rm(dir, { recursive: true, force: true })
  })

  describe('glob', () => {
    it('keeps unrelated dependency trees out of the raw output budget for narrow patterns', async () => {
      const target = join('packages', 'core', 'src', 'target.ts')
      await mkdir(join(dir, 'packages', 'core', 'src'), { recursive: true })
      await writeFile(join(dir, target), '')
      for (const parent of ['.', 'packages', 'packages/core']) {
        const deps = join(dir, parent, 'node_modules')
        await mkdir(deps)
        for (let i = 0; i < 64; i++) await writeFile(join(deps, `dependency-${i}-${'x'.repeat(64)}.ts`), '')
      }
      expect(text(await call('glob', { pattern: 'packages/core/src/*.ts' }, agent()))).toBe(target)
      expect(text(await call('glob', { path: 'packages', pattern: 'core/src/*.ts' }, agent()))).toBe(target)
    })

    it('prunes unrelated directories and preserves workspace-relative results with noIgnore', async () => {
      await mkdir(join(dir, 'packages', 'core', 'src', 'nested'), { recursive: true })
      await writeFile(join(dir, 'packages', 'core', 'src', 'old.ts'), '')
      await writeFile(join(dir, 'packages', 'core', 'src', '.hidden.ts'), '')
      await writeFile(join(dir, 'packages', 'core', 'src', 'nested', 'other.ts'), '')
      await mkdir(join(dir, 'packages', 'src', 'core'), { recursive: true })
      await writeFile(join(dir, 'packages', 'src', 'core', 'other.ts'), '')
      await writeFile(join(dir, '.gitignore'), 'packages/\n')
      await utimes(join(dir, 'packages', 'core', 'src', 'old.ts'), new Date(2000, 0, 1), new Date(2000, 0, 1))
      const spawn = vi.spyOn(ctx.subprocess, 'spawn')
      const ensure = vi.spyOn(ctx.workingDirectory, 'ensure')
      const result = await call('glob', { pattern: 'packages/core/src/*.ts', noIgnore: true }, agent())
      expect(ensure).toHaveBeenCalledTimes(1)
      expect(result.isError).toBe(false)
      if (result.isError) throw new Error('expected glob success')
      expect(result.value).toEqual({ root: '.', paths: [
        join('packages', 'core', 'src', 'old.ts'),
        join('packages', 'core', 'src', '.hidden.ts'),
      ] })
      expect(spawn.mock.calls[0]?.[0].argv).not.toContain('--')
    })

    it.each(['*.ts', '**/*.ts', 'src/**/*.ts', '!src/*.ts', './src/*.ts', 'src/../src/*.ts', '.git/*.ts'])(
      'keeps matching consistent across ignore modes on an unignored tree for %s', async (pattern) => {
        const result = await call('glob', { pattern }, agent())
        expect(result.isError).toBe(false)
        expect((await call('glob', { pattern, noIgnore: true }, agent())).value).toEqual(result.value)
      },
    )

    it.each(['missing/*.ts', 'notes.md/*.ts', 'src/alpha.ts/*.ts'])('reports no matches when a literal prefix names a missing directory or file: %s', async (pattern) => {
      const result = await call('glob', { pattern }, agent())
      expect(result.isError).toBe(false)
      expect(text(result)).toBe('No files found')
    })

    it.each([[1, 8170], [1, 8171], [1500, 1], [16, 240]])('keeps %i directories of length %i searchable through Native execution', async (depth, length) => {
      const pattern = `${Array.from({ length: depth }, () => 'a'.repeat(length)).join('/')}/*.ts`
      const spawn = vi.spyOn(ctx.subprocess, 'spawn')
      const result = await executeModelToolFixture(ctx, {
        signal: testToolSignal,
        callId: brandString<ToolCallId>(`deep-glob-${++callCounter}`),
        name: 'glob',
        arguments: { pattern, noIgnore: true },
        agent: agent() as never,
      })
      expect(result.isError).toBe(false)
      expect(text(result)).toBe('No files found')
      const argv = spawn.mock.calls[0]?.[0].argv ?? []
      const pruning = argv.filter(arg => arg.startsWith('--glob=!/'))
      expect(pruning.reduce((bytes, arg) => bytes + Buffer.byteLength(arg) + 1, 0)).toBeLessThanOrEqual(8 * 1024)
    })

    it('preserves case-sensitive matching while pruning directories', async () => {
      expect(text(await call('glob', { pattern: 'SRC/*.ts' }, agent()))).toBe('No files found')
    })

    it('prunes without adding a search root or following a directory link', async () => {
      await mkdir(join(dir, 'src', 'nested'))
      await writeFile(join(dir, 'src', 'nested', 'file.ts'), '')
      await symlink(join(dir, 'src'), join(dir, 'linked'), 'junction')
      const spawn = vi.spyOn(ctx.subprocess, 'spawn')
      expect(text(await call('glob', { pattern: 'linked/nested/*.ts', noIgnore: true }, agent()))).toBe('No files found')
      expect(spawn.mock.calls[0]?.[0].argv).not.toContain('--')
    })

    it('discovers files by pattern, sorted by modification time, hidden included, .git excluded', async () => {
      const result = await call('glob', { pattern: '**/*.ts' }, agent())
      expect(result.isError).toBe(false)
      const paths = text(result).split('\n')
      expect(paths.indexOf(join('src', 'alpha.ts'))).toBeLessThan(paths.indexOf(join('src', 'beta.ts')))
      expect(paths).toContain('.hidden.ts')
      expect(paths).toContain(join('spaced dir', "wei'rd name.ts"))
      expect(paths).not.toContain(join('.git', 'config.ts'))
      expect(paths).not.toContain('notes.md')
    })

    it.each([false, true])('anchors ./ at the selected root with noIgnore=%s', async (noIgnore) => {
      expect(text(await call('glob', { pattern: './*.ts', noIgnore }, agent()))).toBe('.hidden.ts')
      await mkdir(join(dir, 'src', 'nested'))
      await writeFile(join(dir, 'src', 'nested', 'alpha.ts'), 'nested')
      const result = await call('glob', { path: 'src', pattern: './*.ts', noIgnore }, agent())
      expect(result.value).toEqual({ root: 'src', paths: [join('src', 'alpha.ts'), join('src', 'beta.ts')] })
      expect(text(await call('glob', { path: 'src', pattern: 'alpha.ts', noIgnore }, agent())).split('\n')).toEqual([
        join('src', 'alpha.ts'), join('src', 'nested', 'alpha.ts'),
      ])
    })

    it.each(['!src', '!**/src', '!src/sub', '!src/'])('excludes descendants of directories matched by %s', async (pattern) => {
      const tree = join(dir, 'tree')
      const nested = join('src', 'sub', 'deep', 'nested.ts')
      const sibling = join('src', 'sibling.ts')
      await mkdir(join(tree, 'src', 'sub', 'deep'), { recursive: true })
      for (const file of [nested, sibling, 'keep.ts']) await writeFile(join(tree, file), '')
      const expected = pattern === '!src/sub' ? ['keep.ts', sibling] : ['keep.ts']
      const session = { session: { header: { ...agent().session.header, cwd: tree } } }
      for (const options of [{}, { noIgnore: true }]) {
        const local = await call('glob', { pattern, ...options }, session)
        expect(text(local).split('\n').sort()).toEqual(expected)
        for (const path of ['tree', tree]) {
          const scoped = await call('glob', { pattern, path, ...options }, agent())
          expect(text(scoped).split('\n').sort()).toEqual(expected.map(file => join('tree', file)))
        }
      }
    })

    it.each([
      ['{,src/}*.ts', '.hidden.ts'],
      ['src/[[:digit:]]*.ts', join('src', '123.ts')],
      ['src/???.ts', join('src', '123.ts')],
    ])('uses the same matcher with and without ignore rules for %s', async (pattern, match) => {
      await writeFile(join(dir, 'src', '123.ts'), '')
      await writeFile(join(dir, 'src', '猫.ts'), '')
      await writeFile(join(dir, 'src', '中文名.ts'), '')
      const result = await call('glob', { pattern }, agent())
      expect(text(result).split('\n')).toContain(match)
      expect((await call('glob', { pattern, noIgnore: true }, agent())).value).toEqual(result.value)
    })

    it('matches at the root even when the directory ends with repeated separators', async () => {
      const result = await call('glob', { path: 'src//', pattern: './*.ts' }, agent())
      expect(text(result).split('\n').map(file => join(file))).toEqual([join('src', 'alpha.ts'), join('src', 'beta.ts')])
    })

    it('enters an ignored directory when selected explicitly as the search root', async () => {
      await writeFile(join(dir, '.gitignore'), '/src/\n')
      const result = await call('glob', { path: 'src', pattern: '*.ts' }, agent())
      expect(text(result).split('\n')).toEqual([join('src', 'alpha.ts'), join('src', 'beta.ts')])
    })

    it('matches literal parentheses in directory and file names', async () => {
      await mkdir(join(dir, 'src', '(app)'))
      await writeFile(join(dir, 'src', '(app)', 'page(1).ts'), '')
      await writeFile(join(dir, 'src', '(app)', 'page1.ts'), '')
      const result = await call('glob', { path: 'src', pattern: '(app)/page(1).ts' }, agent())
      expect(text(result)).toBe(join('src', '(app)', 'page(1).ts'))
    })

    it('matches slash patterns under path and returns files readable from the workspace', async () => {
      await mkdir(join(dir, 'spaced dir', 'src', 'deep'), { recursive: true })
      await writeFile(join(dir, 'spaced dir', 'src', 'deep', 'a1.tsx'), 'scoped')
      await writeFile(join(dir, 'spaced dir', 'src', 'deep', 'x1.tsx'), 'other')
      await writeFile(join(dir, 'spaced dir', 'a1.tsx'), 'wrong prefix')
      await writeFile(join(dir, 'src', 'a1.tsx'), 'outside')
      for (const path of ['spaced dir', join(dir, 'spaced dir')]) {
        const result = await call('glob', { path, pattern: 'src/**/[ab]?.{ts,tsx}' }, agent())
        const file = text(result)
        expect(file).toBe(join('spaced dir', 'src', 'deep', 'a1.tsx'))
        expect(result.value).toMatchObject({ paths: [file] })
        expect(await readFile(join(dir, file), 'utf8')).toBe('scoped')
      }
    })

    it('treats .gitignore as repository-specific but still honors .ignore outside Git', async () => {
      await rename(join(dir, '.git'), join(dir, 'not-a-repo'))
      await writeFile(join(dir, '.gitignore'), 'alpha.ts\n')
      await writeFile(join(dir, '.ignore'), 'beta.ts\n')
      expect(text(await call('glob', { pattern: 'src/*.ts' }, agent()))).toBe(join('src', 'alpha.ts'))
    })

    it.each([{ pattern: 'src/*.ts' }, { path: 'src', pattern: '*.ts' }])('respects Git exceptions and nested ignore files for %j', async (args) => {
      await writeFile(join(dir, '.gitignore'), '/src/*.ts\n!/src/alpha.ts\n!/src/skip.ts\n!/src/omit.ts\n')
      await writeFile(join(dir, 'src', '.ignore'), 'skip.ts\n')
      await writeFile(join(dir, 'src', '.rgignore'), 'omit.ts\n')
      await writeFile(join(dir, 'src', 'skip.ts'), '')
      await writeFile(join(dir, 'src', 'omit.ts'), '')
      expect(text(await call('glob', args, agent()))).toBe(join('src', 'alpha.ts'))
      expect(text(await call('glob', { ...args, noIgnore: true }, agent())).split('\n').sort())
        .toEqual(['alpha.ts', 'beta.ts', 'omit.ts', 'skip.ts'].map(name => join('src', name)))
    })

    it('does not override ignore rules when the pattern names the exact file', async () => {
      await writeFile(join(dir, '.gitignore'), '/src/beta.ts\n')
      expect(text(await call('glob', { pattern: 'src/beta.ts' }, agent()))).toBe('No files found')
    })

    it('does not traverse a Git-ignored directory for a literal prefix unless requested', async () => {
      await writeFile(join(dir, '.gitignore'), '/src/\n')
      const args = { pattern: 'src/*.ts' }
      expect(text(await call('glob', args, agent()))).toBe('No files found')
      expect(text(await call('glob', { ...args, noIgnore: true }, agent())).split('\n'))
        .toEqual([join('src', 'alpha.ts'), join('src', 'beta.ts')])
    })

    it('keeps hidden files but excludes nested VCS metadata even with noIgnore', async () => {
      await mkdir(join(dir, 'src', '.hidden', '.hg'), { recursive: true })
      await writeFile(join(dir, 'src', '.hidden', '.hg', 'internal.txt'), '')
      await writeFile(join(dir, 'src', '.hidden', '.visible.txt'), '')
      for (const noIgnore of [false, true]) {
        expect(text(await call('glob', { pattern: '**/*.txt', path: 'src', noIgnore }, agent())))
          .toBe(join('src', '.hidden', '.visible.txt'))
      }
    })

    it('scopes to a directory search root (path arg)', async () => {
      const result = await call('glob', { pattern: '*.ts', path: 'src' }, agent())
      expect(text(result).split('\n').sort()).toEqual([join('src', 'alpha.ts'), join('src', 'beta.ts')])
    })

    it('keeps an explicit path as the only search root when the pattern has a literal prefix', async () => {
      const spawn = vi.spyOn(ctx.subprocess, 'spawn')
      const result = await call('glob', { pattern: 'src/*.ts', path: '.' }, agent())
      expect(result.isError).toBe(false)
      expect(text(result).split('\n')).toEqual(['alpha.ts', 'beta.ts'].map(name => `.${sep}${join('src', name)}`))
      const argv = spawn.mock.calls[0]?.[0].argv
      expect(argv?.filter(part => part === '--')).toHaveLength(1)
      expect(argv?.slice(-2)).toEqual(['--', '.'])
      expect(argv).not.toContain('--glob=!**')
    })

    it('discovers files in a directory named dash without treating it as stdin', async () => {
      await mkdir(join(dir, '-'))
      await writeFile(join(dir, '-', 'file.ts'), '')
      const spawn = vi.spyOn(ctx.subprocess, 'spawn')
      const result = await call('glob', { pattern: '-/*.ts' }, agent())
      expect(result.isError).toBe(false)
      expect(text(result)).toBe(join('-', 'file.ts'))
      expect(spawn.mock.calls[0]?.[0].argv).not.toContain('--')
    })

    it('reports zero discoveries as No files found', async () => {
      expect(text(await call('glob', { pattern: '*.nomatch' }, agent()))).toBe('No files found')
    })

    it('excludes VCS internals even when the search root IS the VCS directory', async () => {
      for (const noIgnore of [false, true]) {
        expect(text(await call('glob', { pattern: '*', path: '.git', noIgnore }, agent()))).toBe('No files found')
      }
    })

    it('classifies an invalid glob as SEARCH_INVALID_PATTERN', async () => {
      const result = await call('glob', { pattern: '[' }, agent())
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_INVALID_PATTERN' } })
    })
  })

  describe('grep', () => {
    it.each([undefined, ''])('greps without a file filter when include is %j', async (include) => {
      const result = await call('grep', { pattern: 'alpha', ...include !== undefined ? { include } : {} }, agent())
      expect(result.isError).toBe(false)
      const output = text(result)
      expect(output).toContain('Found 3 matches')
      expect(output).toContain(`${join('src', 'alpha.ts')}\nLine 1: export const alpha = 1\nLine 2: // TODO: refit alpha`)
      expect(output).toContain('notes.md\nLine 1: alpha appears here too')
    })

    it('greps a single FILE target', async () => {
      const result = await call('grep', { pattern: 'alpha', path: 'notes.md' }, agent())
      expect(text(result)).toBe('Found 1 match\n\nnotes.md\nLine 1: alpha appears here too')
    })

    it('greps a directory target with an include filter', async () => {
      const result = await call('grep', { pattern: 'alpha', path: '.', include: '*.ts' }, agent())
      const output = text(result)
      expect(output).toContain('alpha.ts')
      expect(output).not.toContain('notes.md')
    })

    it('a hostile pattern stays inert (a plain argv element, the world untouched)', async () => {
      // There is no shell layer between the argv vector and rg, so the pattern
      // is a literal regex — but the world-untouched guarantee is the shipped
      // contract, and a future shell-wrapping change must not reintroduce it.
      // The canary name carries no path so the regex stays valid on every
      // platform (a Windows path's backslashes would be regex escapes).
      const canary = join(dir, 'pwned')
      const result = await call('grep', { pattern: '$(touch pwned)' }, agent())
      expect(result.isError).toBe(false) // exit 1: found nothing, executed nothing
      expect(text(result)).toBe('No matches found')
      expect(existsSync(canary)).toBe(false)
    })

    it('a leading-dash pattern is a pattern, not a flag', async () => {
      await writeFile(join(dir, 'dashes.txt'), 'value --flag value\n')
      const result = await call('grep', { pattern: '--flag', path: 'dashes.txt' }, agent())
      expect(text(result)).toBe('Found 1 match\n\ndashes.txt\nLine 1: value --flag value')
    })

    it('classifies a real rg regex error as SEARCH_INVALID_PATTERN', async () => {
      const result = await call('grep', { pattern: '(unclosed' })
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { code: 'SEARCH_INVALID_PATTERN' } })
    })

    it('classifies a missing target as SEARCH_FAILED', async () => {
      const result = await call('grep', { pattern: 'x', path: 'no-such-dir' })
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { code: 'SEARCH_FAILED' } })
    })

    it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
      'keeps the matches ripgrep found when an unreadable file makes it exit 2',
      async () => {
        await writeFile(join(dir, 'readable.txt'), 'needle in the readable file\n')
        const unreadable = join(dir, 'unreadable.txt')
        await writeFile(unreadable, 'needle in the unreadable file\n')
        await chmod(unreadable, 0o000)
        try {
          const result = await call('grep', { pattern: 'needle' }, agent())
          expect(result.isError).toBe(false)
          if (result.isError) throw new Error('expected a partial grep success')
          expect(result.value).toMatchObject({ matches: [{ path: 'readable.txt', lineNumber: 1 }] })
          const output = text(result)
          expect(output).toContain('readable.txt\nLine 1: needle in the readable file')
          expect(output.endsWith('(Incomplete result: ripgrep reported an error for part of this search, so some results are missing.)')).toBe(true)
          expect(output).toContain('Permission denied')
        } finally {
          await chmod(unreadable, 0o644)
        }
      },
    )
  })

  describe('per-session cwd', () => {
    it('resolves the search in the SESSION workspace, not the process cwd', async () => {
      const sessionDir = await mkdtemp(join(tmpdir(), 'dsh-search-session-'))
      try {
        await writeFile(join(sessionDir, 'only-here.ts'), 'const sessionFile = true\n')
        const agentObj = { session: { header: { id: 'session-int', cwd: sessionDir } } }
        const globbed = await call('glob', { pattern: '*.ts' }, agentObj)
        expect(text(globbed)).toBe('only-here.ts')
        const grepped = await call('grep', { pattern: 'sessionFile' }, agentObj)
        expect(text(grepped)).toContain('only-here.ts\nLine 1: const sessionFile = true')
      } finally {
        await rm(sessionDir, { recursive: true, force: true })
      }
    })
  })

  describe('pre-dispatch cancellation and spawn failures', () => {
    it('a pre-aborted registry call is ABORTED_BEFORE_DISPATCH', async () => {
      const controller = new AbortController()
      controller.abort()
      const result = await executeToolFixture(ctx, {
        callId: brandString<ToolCallId>(`it-${++callCounter}`),
        name: 'grep',
        arguments: { pattern: 'x' },
        signal: controller.signal,
      })
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { name: 'AbortError', code: TOOL_ABORTED_BEFORE_DISPATCH } })
    })

    it.each(['*', 'src/*.ts'])('an unusable session cwd provider rejection is SEARCH_FAILED for %s', async (pattern) => {
      const gone = join(dir, 'deleted-session-dir')
      const result = await call('glob', { pattern }, { session: { header: { id: 'session-int', cwd: gone } } })
      expect(result.isError).toBe(true)
      expect(result.error).toMatchObject({ info: { name: 'SearchError', code: 'SEARCH_FAILED' } })
      expect(text(result)).toContain('subprocess failed before reporting an outcome')
      expect(text(result)).not.toContain('could not start')
    })
  })
})
