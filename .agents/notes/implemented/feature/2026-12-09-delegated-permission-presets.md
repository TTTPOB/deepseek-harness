# Agent Note: Choose a permission preset when delegating

Status: implemented

English | [中文](2026-12-09-delegated-permission-presets.zh.md)

## Problem

A delegated in-process child inherits the parent session's explicit sandbox override and runs with its approval policy pinned to `never`. A parent that runs with broad access, for example to set up an environment, therefore hands the same access to every child it starts, including children that run cheaper models on routine work. The only way to start a child with less access was for the user to switch the parent to a narrower preset before delegating and switch it back afterwards.

## Decision

`subagent` and `subagent_fork` accept an optional `permission_preset` parameter that names a preset configured in [`dsh-permission-presets`](../../../../packages/interaction/permission-presets/README.md). Both tools are instances of [`dsh-tool-subagent`](../../../../packages/subagent/tool-subagent/README.md) and forward the value to `SubagentRuntime.startActivation`. `SubagentManager` validates it synchronously, before the delegation's first `await`, in `captureDelegatedPolicyOverrides` ([child-agent.ts](../../../../packages/subagent/subagent/src/child-agent.ts)), so a parent preset switch after the manager starts the delegation does not affect the check. `dsh-tool-subagent` resolves the child's model route before it calls the manager, so a switch during that earlier step does apply.

- The child takes only the preset's `sandbox` mode. A delegated child's approval policy stays pinned to `never`; the preset's approval policy does not apply.
- The requested mode must not exceed the parent's effective mode, ranked `read-only` < `workspace-write` < `danger-full-access`. The effective mode is the parent session's explicit override or, when the parent has none, the deployment default `sandboxPolicy.defaultMode`. One-shot `sandbox_permissions` grants do not count.
- The child's log receives `sandbox/mode` with `source: 'delegation'` and `permission/preset` with the requested name. `appendDelegatedPolicyOverrides` appends both after any fork seed, so they replace inherited permission facts. The change adds no session event type and no event field.
- Without the parameter, delegation captures the parent's explicit override and its Auto or Full access identity exactly as before.

Every rejection happens before the child is published or started:

| Code | Cause |
|---|---|
| `INVALID_PERMISSION_PRESET` | The name is unknown or is `auto`; the message lists the names that are allowed |
| `PERMISSION_PRESET_EXCEEDS_PARENT` | The preset's sandbox mode is above the parent's effective mode; the message names both modes |
| `CWD_OUTSIDE_PARENT_WORKSPACE` | Both agents use `workspace-write` and the child's `cwd` cannot be resolved inside any parent writable root |
| `UNSUPPORTED_CAPABILITY` | The provider is external, or no sandbox policy service is composed |

### External subagents

External providers such as [`dsh-subagent-codex`](../../../../packages/subagent/subagent-codex/README.md) run under a permission mode configured on the provider, and DSH does not translate a preset into that mode. `SubagentManager` rejects `permission_preset` for an external provider, so a caller that reaches `SubagentRuntime` without the tool cannot bypass the rejection. An external delegation without the parameter behaves as before.

### Ceiling across generations

The ceiling is always the immediate parent's effective mode. A fork child started with a narrower preset is the parent of its own children, so a grandchild is checked against the fork child's mode, not against the root's mode or the permission facts copied into the fork seed.

## Alternatives considered

**Keep inheritance only and switch the parent around each delegation.** This works without code changes, but it requires two manual preset switches for every narrowed child, and the parent agent cannot narrow a child on its own.

**Clip a preset that exceeds the parent to the parent's mode.** The model would believe the child has access that it lacks, and the child would fail later without a visible cause. An explicit error lets the model choose another preset or ask the user to widen the parent.

**Translate presets into external providers' permission modes.** Each external backend has its own permission settings; Codex, for example, combines a sandbox mode with an approval mode. A mapping needs design for each provider, and an incorrect mapping could grant more than the parent has. The manager rejects the parameter until such a mapping exists.

**Allow `auto`.** Auto depends on the live auto-review integration and its admission check. Delegating it requires a separate design for whose admission applies and what a child does when the integration is absent.

**Record a new resolved-permission event now.** A complete permission snapshot is part of the [composable sandbox profile proposal](../../proposed/feature/2026-12-09-composable-sandbox-profiles.md). Reusing `sandbox/mode` and `permission/preset` keeps this change outside the persistence format; that proposal folds these delegation events into its snapshot.

**Change a running child's permissions, revoke grants on a trigger, or scope grants to commands.** The composable profile proposal records why these were rejected.

## Consequences

- The parent agent can start narrower children without user involvement. Widening still requires the user to switch the parent's preset, and switching the parent back does not affect children that were already started.
- Only the three sandbox modes exist. A child that needs a package-manager cache to be writable still needs `danger-full-access`.
- A child's preset is not locked. A user who runs `/permission` in the child session can still change it.
- A local child's resolved `cwd` is its recorded workspace-write root, including on a fork. If both modes are `workspace-write`, this directory must be inside the immediate parent's workspace or a deployment-configured additional writable root. Session-local grants expire and cannot become a child's recorded root. A full-access parent or a read-only child does not impose that directory restriction. A child whose directory places it in another workspace mounts the parent's agent preset there ([cross-workspace child presets](../architecture/2026-12-10-cross-workspace-child-presets.md)).
- Because the child's approval is pinned to `never`, the preset label derived for a child session can differ from the requested name when that preset's approval policy is not `never`. The recorded sandbox mode is unaffected.

## Testing

[continuation-inheritance.spec.ts](../../../../packages/subagent/subagent/tests/continuation-inheritance.spec.ts) covers rejection above the parent's mode before any child is published, the recorded sandbox mode, preset identity, and approval pin, a grandchild of a fork child checked against the fork child's mode, and rejection for an external backend. [tool-subagent.spec.ts](../../../../packages/subagent/tool-subagent/tests/tool-subagent.spec.ts) covers forwarding from both delegation tool names. Recorded-session snapshots pin the `permission_preset` schema of both tools. [working-directory.spec.ts](../../../../packages/subagent/subagent/tests/working-directory.spec.ts) covers the resolved sandbox root, early directory rejection, the parent's additional roots, and preservation across cold resume.
