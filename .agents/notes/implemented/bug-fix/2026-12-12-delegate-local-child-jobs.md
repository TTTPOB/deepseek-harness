# Agent Note: Keep local child agents resident for owned jobs

Status: implemented

English | [中文](2026-12-12-delegate-local-child-jobs.zh.md)

## Problem

A child can end a Turn while its background work is running. Releasing the Agent then cancels the job and reports the waiting reply to the parent as a final result. The running job belongs to that Agent instance and cannot be restored from the Session log.

## Decision

The [activation manager](../../../../packages/subagent/subagent/README.md) checks the child's own running and stopping jobs before natural closure. It reuses the inbox wake mechanism to recheck on terminal job events, even without a model notification. The jobs tool still delivers completion notices. A Turn ending with active jobs contributes no closing text, even if a later wake fails. Explicit interruption and disposal can cancel jobs.

The child's starting directory selects its workspace at creation, under the parent's permission ceiling at delegation. A writable workspace cannot depend on a temporary grant because cold restoration would make that grant durable.

## Alternatives considered

**Poll the job list.** Timers consume resources while idle and cannot replace a synchronous check before closing admission.

**Wait only for an inbox message.** A result collected by a waiter generates no notice and could leave the slot occupied indefinitely.

## Consequences

A waiting child occupies one slot. Unowned jobs and other Sessions' jobs do not block it. The [unified activation](../simplification/2026-09-17-unified-subagent-activations.md) remains the sole owner of execution; the child itself does not register as a job.
