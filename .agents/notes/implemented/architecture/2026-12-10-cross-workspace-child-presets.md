# Agent Note: Children placed in another workspace mount the parent's preset

Status: implemented

English | [中文](2026-12-10-cross-workspace-child-presets.zh.md)

## Problem

A delegated child without an explicit agent preset inherits its parent's composition through `AgentPresetRegistry.composeFrom`. Since a local child's resolved `cwd` became its session header `cwd` and its workspace-write root ([delegated permission presets](../feature/2026-12-09-delegated-permission-presets.md)), a placement integration that derives the workspace from the header `cwd`, such as `dsh-workspace-overlay`, places a child started in a separate Git worktree into a different workspace from its parent. `composeFrom` rejected that child with `Cannot inherit a preset across workspaces`, whatever its permission preset.

A parent therefore could not start a child in its own worktree. The dispatch that worked omitted `cwd` and had the child change directory by command. That made the parent's directory the child's workspace-write root, so a `workspace-write` child could not write its worktree, and callers dropped `permission_preset` as well. The child then inherited the parent's full access.

## Decision

`composeFrom(child, parent)` in [agent-preset-registry](../../../../packages/preset/agent-preset-registry/src/index.ts) chooses by the child's placement:

- When the parent retains no preset generation, it returns `undefined`, as before.
- When the child is placed in the workspace of the parent's generation, it joins that exact generation synchronously and returns the preset id, as before.
- Otherwise it calls `mount` with the parent's preset id in the child's own placement and returns a promise for the id. The child joins that workspace's current generation of the preset: the current definition, mounted under the child's workspace scope, so workspace-scoped configuration comes from the child's directory.

[`applyChildComposition`](../../../../packages/subagent/subagent/src/child-agent.ts) awaits that promise before it applies descriptor overrides, and the Agent is published only after setup completes. A preset that was removed or broke after the parent mounted it fails the dispatch with the registry's `agent-preset/not-found` or `agent-preset/invalid` error before the child starts.

The registry still never lets a generation serve an Agent outside its workspace: `bind` keeps its `Cannot bind a preset from another workspace` guard. Cold resume is unchanged; it already mounts the recorded preset id in the restored child's placement.

## Alternatives considered

**Place delegated children in the parent's workspace.** `dsh-workspace-overlay` could keep the child's `cwd` and workspace-write root but place it in the workspace of its top-level ancestor. The child would then run the parent tree's `.envrc` and workspace configuration. A worktree child can run its tests against the main tree, for example through a virtual environment or an absolute `PYTHONPATH` activated by the parent's `.envrc`, and nothing fails to show it. The rule also needs an ancestor walk that works while parents are offline for cold resume, and it changes the overlay's documented placement rule that a workspace is the exact header `cwd`.

**Inherit the parent's directory as the child's workspace and root.** Reverting the child's own `cwd` root removes the only way a narrower child can write a worktree, which is what a delegated `workspace-write` preset is for.

**Keep the rejection and select the preset explicitly.** An explicit `agent_preset` takes the `mount` path, but the tool exposes that parameter only when the deployment configures preset choices. The model would also have to repeat the parent's preset name on every dispatch, and dispatch without it would still fail.

**Share the parent's exact generation across workspaces.** A generation is one scope tree under one workspace scope. Serving it to a child in another workspace gives the child the parent workspace's services, which has the same drawback as placing the child in the parent's workspace.

**Special-case worktrees of the parent's repository.** Detecting a Git worktree would put repository-specific behavior into a generic registry, and a child in any other directory would still fail.

## Consequences

- A child in another workspace runs on that directory's configuration, not the parent's. Configuration kept in an untracked `.dsh/` or `.envrc` is absent from a new worktree until the user copies it or writes it so that it works from either location; DSH does not copy it.
- Such a child can get a newer preset revision than the parent retains when the definition changed while the parent was running. Cold resume already follows this rule. A child in the parent's workspace keeps the exact-generation guarantee.
- Each distinct child workspace holds its own preset generation alongside its own workspace composition.
- `composeFrom` returns `string | Promise<string> | undefined`. A caller must await a returned promise before it publishes the child; `applyChildComposition` is the only production caller.

## Testing

[registry.spec.ts](../../../../packages/preset/agent-preset-registry/tests/registry.spec.ts) checks that a child placed in another workspace receives the parent's preset id from a separate generation whose parent scope is the child's workspace. [continuation-presets.spec.ts](../../../../packages/subagent/subagent/tests/continuation-presets.spec.ts) starts a child with a `cwd` in another workspace through `SubagentRuntime`, with Agents placed by header `cwd` as the overlay places them, and checks that the published child carries the parent's preset under its own workspace.
