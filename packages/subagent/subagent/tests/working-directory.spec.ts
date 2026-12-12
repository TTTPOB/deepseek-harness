import { startTestActivation } from './local-activation.ts'
import { mountWorkingDirectoryFixture } from './working-directory-fixture.ts'
import { mkdtemp, mkdir, realpath, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { FsTargetKey, FsVersion } from '@deepseek-ai/dsh-fs'
import SandboxPolicyService, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as JsonlSessionPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import * as Spawn from '@deepseek-ai/dsh-subagent-spawn-in-process'
import * as Fork from '@deepseek-ai/dsh-subagent-fork-in-process'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime from '../src/index.ts'
import { TestSessionQuery } from './test-session-query.ts'
import { brandString } from '@deepseek-ai/dsh-brand'

async function fixture({ remote = false } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'dsh-child-directory-')))
  const origin = join(root, 'origin')
  const first = join(origin, 'first')
  const second = join(origin, 'second')
  const outside = join(root, 'origin-other')
  const granted = join(root, 'granted')
  if (!remote) {
    await mkdir(first, { recursive: true })
    await Promise.all([mkdir(second), mkdir(outside), mkdir(granted)])
  }
  const ctx = new Context()
  onTestFinished(async () => {
    await ctx.fiber.dispose()
    await rm(root, { recursive: true, force: true })
  })
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: true })
  if (remote) {
    const directories = new Set([origin, first, second, outside, granted])
    vi.spyOn(ctx.fs, 'resolve').mockImplementation(async (path, opts) => {
      const displayPath = opts?.cwd === undefined ? path : resolve(opts.cwd, path)
      return { displayPath, targetKey: FsTargetKey(displayPath) }
    })
    vi.spyOn(ctx.fs, 'stat').mockImplementation(async target => directories.has(target.displayPath)
      ? { type: 'directory', version: FsVersion('remote-directory') }
      : undefined)
  }
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(JsonlSessionPersistence, { root: join(root, 'sessions') })
  await ctx.plugin(TestSessionQuery)
  await mountWorkingDirectoryFixture(ctx)
  await ctx.plugin(SandboxPolicyService, { mode: 'workspace-write', additionalWritableRoots: [granted] })
  await ctx.plugin(SubagentRuntime)
  await ctx.plugin(Spawn, { providerName: 'spawn' })
  await ctx.plugin(Fork, { providerName: 'fork' })
  const adapter = new MockAdapter([textResponse('parent'), textResponse('child'), textResponse('continued')])
  ctx.llm.registerAdapter(['mock'], adapter)
  const { agent: parent } = await ctx.agents.create({
    sessionId: brandString<SessionId>('directory-parent'),
    meta: { cwd: origin },
    agentOptions: { provider: 'mock', model: 'mock' },
  })
  return { ctx, parent, first, second, outside, granted, adapter }
}

describe('subagent working directories', () => {
  it.each(['spawn', 'fork'])('%s inherits current directory independently of origin and inherited history', async (provider) => {
    const { ctx, parent, first, second } = await fixture()
    await ctx.workingDirectory.set(parent, first)
    parent.followup(createUserMessage({ content: [{ type: 'text', text: 'record first directory' }], source: { kind: 'user' } }))
    await parent.whenIdle()
    const selected = await ctx.workingDirectory.set(parent, second)
    const run = await startTestActivation(ctx, provider, {
      parent, prompt: [{ type: 'text', text: 'child' }], signal: new AbortController().signal,
    })
    await run.result
    const child = run.localAgent
    expect(ctx.sandboxPolicy.resolve({ session: child.session }).workspaceRoot).toBe(selected)
    expect(child.session.header.cwd).toBe(selected)
    expect(ctx.workingDirectory.get(child.session)).toBe(selected)
    await ctx.workingDirectory.set(parent, first)
    expect(ctx.workingDirectory.get(child.session)).toBe(selected)
    await run.dispose()
  })

  it.each(['relative', 'absolute'])('retains an explicit %s directory when a continuable child cold-resumes', async (form) => {
    const { ctx, parent, first, second } = await fixture()
    const selected = await realpath(second)
    const started = await ctx.subagents.startActivation({
      delivery: 'caller',
      provider: 'spawn', label: 'directory child',
      parent, cwd: form === 'absolute' ? second : 'second', prompt: [{ type: 'text', text: 'child' }],
      signal: new AbortController().signal,
    })
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
    await ctx.workingDirectory.set(parent, first)
    const resumedDirectories: string[] = []
    ctx.on('agent/pre-step', ({ agent }, next) => {
      if (agent.id === started.childId) resumedDirectories.push(ctx.workingDirectory.get(agent.session))
      return next()
    })
    await ctx.subagents.sendMessage(parent, started.childId, [{ type: 'text', text: 'continue' }], {
      signal: new AbortController().signal,
    })
    await vi.waitFor(() => { expect(ctx.agents.get(started.childId)).toBeUndefined() })
    using observed = await ctx.sessionQuery.observeSession(started.childId)
    expect(observed.header.cwd).toBe(selected)
    expect(resumedDirectories).toEqual([selected])
  })

  it('rejects a cwd outside the parent writable roots before publishing a child', async () => {
    const { ctx, parent, outside, adapter } = await fixture()
    const sessions = ctx.sessions.list()
    const creation = vi.spyOn(ctx.agents, 'create')
    try {
      await expect(startTestActivation(ctx, 'spawn', {
        parent, cwd: outside, prompt: [{ type: 'text', text: 'child' }],
      }).then(run => run.childId)).rejects.toMatchObject({ name: 'SubagentError', code: 'CWD_OUTSIDE_PARENT_WORKSPACE' })
      expect(creation).not.toHaveBeenCalled()
      expect(ctx.sessions.list()).toEqual(sessions)
      expect(adapter.requests).toEqual([])
    } finally {
      creation.mockRestore()
    }
  })

  it('uses the current workspace rather than the creation header as the writable ceiling', async () => {
    const { ctx, parent, first, second } = await fixture()
    await ctx.workingDirectory.set(parent, first)
    await expect(startTestActivation(ctx, 'fork', {
      parent, cwd: second, prompt: [{ type: 'text', text: 'child' }],
    })).rejects.toMatchObject({ code: 'CWD_OUTSIDE_PARENT_WORKSPACE' })
  })

  it('accepts a cwd in a deployment-configured writable root', async () => {
    const { ctx, parent, granted } = await fixture()
    const run = await startTestActivation(ctx, 'spawn', {
      parent, cwd: granted, prompt: [{ type: 'text', text: 'child' }],
    })
    try {
      await run.result
      const policy = ctx.sandboxPolicy.resolve({ session: run.localAgent.session })
      expect(policy.workspaceRoot).toBe(granted)
    } finally {
      await run.dispose()
    }
  })

  it('rejects a cwd covered only by a Session-local grant', async () => {
    const { ctx, parent, outside } = await fixture()
    const revoke = ctx.sandboxPolicy.registerWritableRoot(parent.session, outside)
    try {
      await expect(startTestActivation(ctx, 'spawn', {
        parent, cwd: outside, prompt: [{ type: 'text', text: 'child' }],
      }).then(run => run.childId)).rejects.toMatchObject({ code: 'CWD_OUTSIDE_PARENT_WORKSPACE' })
    } finally {
      revoke()
    }
  })

  it('accepts a cwd that exists only in the execution-world filesystem', async () => {
    const { ctx, parent, second } = await fixture({ remote: true })
    await expect(realpath(second)).rejects.toMatchObject({ code: 'ENOENT' })
    const run = await startTestActivation(ctx, 'spawn', {
      parent, cwd: 'second', prompt: [{ type: 'text', text: 'child' }],
    })
    try {
      expect((await run.result).stopReason).toBe('completed')
      expect(ctx.sandboxPolicy.resolve({ session: run.localAgent.session }).workspaceRoot).toBe(second)
    } finally {
      await run.dispose()
    }
  })

  it.each(['danger-full-access', 'read-only'] as const)('allows an outside cwd under %s', async (mode) => {
    const { ctx, parent, outside } = await fixture()
    setSandboxMode(parent.session, mode)
    const run = await startTestActivation(ctx, 'spawn', {
      parent, cwd: outside, prompt: [{ type: 'text', text: 'child' }],
    })
    try {
      await run.result
      expect(ctx.sandboxPolicy.resolve({ session: run.localAgent.session })).toMatchObject({ mode, workspaceRoot: outside })
    } finally {
      await run.dispose()
    }
  })

  it('rolls back a local child whose setup realm has no directory service', async () => {
    const { ctx, parent, second, adapter } = await fixture()
    const beforeSessions = ctx.sessions.list().length
    const childId = brandString<SessionId>('missing-directory-service')
    const create = ctx.agents.create.bind(ctx.agents)
    const creation = vi.spyOn(ctx.agents, 'create').mockImplementation(options => create({
      ...options,
      setup: (childCtx, child) => options.setup?.(childCtx.isolate('workingDirectory'), child),
    }))
    try {
      await expect(ctx.subagents.startActivation({
        delivery: 'caller',
        provider: 'spawn', label: 'unavailable directory service', childId,
        parent, cwd: second, prompt: [{ type: 'text', text: 'child' }],
        signal: new AbortController().signal,
      })).rejects.toMatchObject({
        name: 'SubagentError',
        code: 'WORKING_DIRECTORY_UNAVAILABLE',
        message: expect.stringMatching(/subagents require the working-directory service/) as string,
      })

      expect(ctx.agents.list().map(agent => agent.id)).toEqual([parent.id])
      expect(parent.session.snapshotEvents().filter(event => event.type === 'subagent/catalog')).toEqual([])
      expect(ctx.sessions.list()).toHaveLength(beforeSessions)
      expect(adapter.requests).toEqual([])
    } finally {
      creation.mockRestore()
    }
  })
})
