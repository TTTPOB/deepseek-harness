/** A local child owns its Jobs across Turn boundaries until activation teardown. */
import { setImmediate } from 'node:timers/promises'
import { Context } from '@deepseek-ai/cordis'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { JobOutcome } from '@deepseek-ai/dsh-jobs'
import LocalJobRegistry from '@deepseek-ai/dsh-jobs-local'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import * as ToolJobs from '@deepseek-ai/dsh-tool-jobs'
import { expect, it, vi } from 'vitest'
import { MockAdapter, textResponse } from '../../../core/agent-loop/tests/mock-adapter.ts'
import SubagentRuntime, { NO_START_CAPABILITIES } from '../src/index.ts'
import { mountLocalActivations } from './local-activation.ts'
import { loadStoredSession } from './persistence-helpers.ts'

async function setup({ failWake = false, stopping = false, resume = false, busy = false } = {}) {
  const ctx = new Context()
  await mountAgentLoopTestDependencies(ctx)
  await mountLocalActivations(ctx)
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(LocalJobRegistry)
  await ctx.plugin(ToolJobs)
  await ctx.plugin(SubagentRuntime)
  ctx.subagents.registerProvider({
    name: 'local', capabilities: NO_START_CAPABILITIES, inheritsParentContext: false, continuable: true,
  })
  const adapter = new MockAdapter([
    busy ? 'hang' : textResponse('intermediate answer'),
    ...resume ? [textResponse('waiting again')] : [],
    ...failWake ? [] : [textResponse('final answer')],
  ])
  ctx.llm.registerAdapter(['mock'], adapter)
  const { agent: parent } = await ctx.agents.create({
    sessionId: brandString<SessionId>('job-parent'), agentOptions: { provider: 'mock', model: 'mock' },
  })
  const notices: string[] = []
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (agent === parent && message.source.kind === 'subagent-settled') notices.push(JSON.stringify(message.content))
  })
  const done = Promise.withResolvers<JobOutcome>()
  const cancel = vi.fn(() => { done.resolve({ status: 'killed' }) })
  let started = false
  ctx.on('agent/pre-step', async ({ agent }, next) => {
    if (agent === parent) return { kind: 'reject' }
    if (!started) {
      started = true
      const id = ctx.jobs.start({ kind: 'bash', label: 'child work', owner: agent.id, run: () => ({
        done: done.promise, cancel: stopping ? () => {} : cancel,
      }) })
      if (stopping) ctx.jobs.kill(id, agent.id)
    }
    return next()
  })
  const activation = await ctx.subagents.startActivation({
    parent, provider: 'local', label: 'child', delivery: 'parent', signal: new AbortController().signal,
    prompt: [{ type: 'text', text: 'start work' }],
  })
  const child = ctx.agents.get(activation.childId)!
  if (busy) {
    await vi.waitFor(() => { expect(adapter.requests).toHaveLength(1) })
    return { ctx, parent, child, activation, done, cancel, notices, adapter }
  }
  await child.whenIdle()
  // An eager close first waits for the final persistence flush. Cross that
  // checkpoint before releasing the producer, so a premature disposal is observable.
  await setImmediate()
  await ctx.sessions.flush(child.session)
  await setImmediate()
  return { ctx, parent, child, activation, done, cancel, notices, adapter }
}

it.each([false, true])('waits for its own Job, delivers only the wake Turn output (failWake=%s)', async (failWake) => {
  const { ctx, parent, child, activation, done, cancel, notices } = await setup({ failWake })
  const joined = ctx.subagents.waitForTreeWork(parent)
  expect(ctx.agents.get(child.id)).toBe(child)
  expect(notices).toEqual([])
  expect(cancel).not.toHaveBeenCalled()
  // An unowned live Job is visible to the child but must not keep it alive.
  const unrelated = Promise.withResolvers<JobOutcome>()
  ctx.jobs.start({ kind: 'bash', label: 'unowned', run: () => ({
    done: unrelated.promise, cancel: () => { unrelated.resolve({ status: 'killed' }) },
  }) })
  done.resolve({ status: 'completed', result: 'producer finished' })
  const result = await activation.result
  expect(await joined).toBe(true)
  const saved = await loadStoredSession(ctx.sessionPersistence, child.id)
  expect(saved.events.filter(event => event.type === 'assistant/message').map(event => event.data.message.content))
    .toContainEqual([{ type: 'text', text: 'intermediate answer' }])
  expect(result.stopReason).toBe(failWake ? 'error' : 'completed')
  expect(result.output).toEqual(failWake ? [] : [{ type: 'text', text: 'final answer' }])
  expect(notices).toHaveLength(1)
  expect(notices[0]).not.toContain('intermediate answer')
  if (!failWake) expect(notices[0]).toContain('final answer')
  expect(ctx.agents.get(child.id)).toBeUndefined()
  expect(cancel).not.toHaveBeenCalled()
})

it('releases a stopping Job even when a waiter suppresses its completion notice', async () => {
  const { ctx, child, activation, done } = await setup({ stopping: true })
  const job = ctx.jobs.list(child.id)[0]!
  expect(job.status).toBe('stopping')
  const waiting = ctx.jobs.wait(job.id, 10_000, child.id)
  done.resolve({ status: 'killed' })
  expect((await waiting).status).toBe('killed')
  expect((await activation.result).output).toEqual([])
  expect(ctx.agents.get(child.id)).toBeUndefined()
})

it.each([false, true])('interrupts without waking parked input, then reports new work (busy=%s)', async (busy) => {
  const { ctx, child, parent, activation, cancel, notices, adapter } = await setup({ resume: true, busy })
  const correction = createUserMessage({ content: [{ type: 'text', text: 'keep queued' }], source: { kind: 'user' } })
  if (busy) child.steer(correction)
  else child.inject(correction)
  const original = ctx.jobs.list(child.id)[0]!
  ctx.subagents.interrupt(child.id, busy ? { kind: 'user' } : { kind: 'ancestor', agent: parent })
  await child.whenIdle()
  expect(cancel).toHaveBeenCalledOnce()
  await setImmediate()
  expect(ctx.jobs.list(child.id).find(job => job.id === original.id)?.status).toBe('killed')
  expect(child.inbox.nextStep.map(message => message.id)).toEqual([correction.id])
  expect(adapter.requests).toHaveLength(1)

  const nextJob = Promise.withResolvers<JobOutcome>()
  const cancelNext = vi.fn(() => { nextJob.resolve({ status: 'killed' }) })
  const started = Promise.withResolvers<void>()
  const off = ctx.on('agent/pre-step', ({ agent }, next) => {
    if (agent === child) {
      off()
      ctx.jobs.start({ kind: 'bash', label: 'new work', owner: child.id, run: () => ({
        done: nextJob.promise, cancel: cancelNext,
      }) })
      started.resolve()
    }
    return next()
  })
  await ctx.subagents.sendMessage(parent, child.id, [{ type: 'text', text: 'resume' }], { signal: new AbortController().signal })
  await started.promise
  await child.whenIdle()
  await setImmediate()
  await ctx.sessions.flush(child.session)
  await setImmediate()
  expect(cancelNext).not.toHaveBeenCalled()
  expect(notices).toEqual([])
  nextJob.resolve({ status: 'completed' })
  expect(await activation.result).toMatchObject({ stopReason: 'completed', output: [{ type: 'text', text: 'final answer' }] })
  expect(notices).toHaveLength(1)
  expect(notices[0]).toContain('final answer')
  expect(notices[0]).not.toContain('waiting again')
})

it('reports an idle job owner to ancestor archive admission and stops only its work', async () => {
  const { ctx, child, parent, activation, cancel, adapter } = await setup()
  const unrelated = Promise.withResolvers<JobOutcome>()
  const cancelOther = vi.fn(() => { unrelated.resolve({ status: 'killed' }) })
  ctx.jobs.start({ kind: 'bash', label: 'unowned', run: () => ({ done: unrelated.promise, cancel: cancelOther }) })
  expect(child.status).toBe('idle')
  const request = { sessionId: parent.id }
  expect(await ctx.waterfall('workspace/session-activity', request, () => Promise.resolve([])))
    .toEqual([{ kind: 'subagent', items: [{ id: child.id, label: 'child' }] }])
  child.inject(createUserMessage({ content: [{ type: 'text', text: 'discard on archive' }], source: { kind: 'user' } }))
  await ctx.parallel('workspace/session-stop', request)
  expect(cancel).toHaveBeenCalledOnce()
  expect(await activation.result).toEqual({ stopReason: 'aborted', output: [] })
  expect(adapter.requests).toHaveLength(1)
  expect(cancelOther).not.toHaveBeenCalled()
})

it.each(['interrupt', 'dispose'])('%s cancels live work without reporting an intermediate answer', async (operation) => {
  const { ctx, child, parent, activation, cancel, notices } = await setup()
  if (operation === 'interrupt') ctx.subagents.interrupt(child.id, { kind: 'ancestor', agent: parent })
  else await activation.dispose()
  expect(await activation.result).toEqual({ stopReason: 'aborted', output: [] })
  expect(cancel).toHaveBeenCalledOnce()
  expect(notices).toHaveLength(1)
  expect(notices[0]).not.toContain('intermediate answer')
})
