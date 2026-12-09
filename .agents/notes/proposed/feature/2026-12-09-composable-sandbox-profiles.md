# Agent Note: Composable sandbox profiles for delegation

Status: proposed

English | [中文](2026-12-09-composable-sandbox-profiles.zh.md)

## Problem

The sandbox offers three file modes: `read-only`, `workspace-write`, and `danger-full-access`. Common delegated work falls between them. An environment-setup child needs a package-manager cache writable and network access; a routine child on a cheaper model needs the workspace writable and no network. The first case currently requires `danger-full-access`, and the second cannot be expressed because the sandbox does not isolate the network.

[Delegated permission presets](../../implemented/feature/2026-12-09-delegated-permission-presets.md) let the parent agent pick one of the configured presets for a child, but presets carry only a mode and an approval policy. The parent agent needs to compose finer permissions for a child at delegation time, and the user needs named combinations for the root session, without either one gaining a way to exceed the access the user granted.

The intended threat is a careless model writing where it should not, using credentials, or reaching the network, and secondarily a prompt injected through fetched content steering an agent. Attackers running as the same user on the same machine are out of scope.

## Proposal

### Permission model

A profile has a base mode, a set of writable directories, a network setting, and a host-tool allowlist. Named permission groups contribute directories, and named presets select a base mode, groups, a network setting, and tools:

```yaml
sandboxGroups:
  pkg-cache: { write: [~/.cache/uv, ~/.local/share/pnpm/store] }
presets:
  env-setup:    { sandbox: workspace-write, groups: [pkg-cache], network: full }
  cheap-worker: { sandbox: workspace-write, network: none }
```

- The user switches the root session between named presets in the existing preset picker. There is no user interface for free composition.
- The parent agent composes a child freely through the delegation tools: `permission_preset` as a starting point, `groups` additions and removals, existing `write` directories, `network`, and exact `tools` names.
- No agent can change its own permissions. Only the user widens access, by switching the root session's preset.
- Groups expand one level. Multi-level `extends` waits until configurations show real duplication.

### Resolution at delegation

The delegation service resolves the request once, against the immediate parent's effective profile and the child's working directory, before the child is published:

- Each child writable directory must equal or lie beneath a parent writable directory, compared by path components so that `/work` does not contain `/work-old`.
- The child's working directory must lie inside the parent's workspace, because the working directory is the child's `workspace-write` root.
- The network setting and the tool list must not be broader than the parent's.
- `danger-full-access` cannot be combined with `network: none`, because Bash and the PTC Node runtime run unconfined under that mode.
- A request that exceeds the parent fails and names each offending directory, tool, or network setting. Nothing is clipped silently.
- One-shot grants and directories that plugins register at runtime do not pass to children.
- External providers are rejected when the parent is restricted, including when the request omits a profile, until a provider can enforce the whole profile.

### Durable snapshot

The child's log receives one required `sandbox/profile` event holding the resolved result: absolute writable directories, network setting, and tool list. Preset and group names are display labels only. A cold resume reads the snapshot and never consults group definitions, so editing a group does not widen children that already exist. The same event records the root session's profile when the user switches presets. Readers fold legacy `sandbox/mode` events, including the delegation events written by delegated permission presets, with their original meaning; writers emit only the new event. Introducing it follows the [persistence-change acknowledgement](../../../../docs/persistence-changes/README.md) process.

A delegated child's profile is immutable. The setter refuses changes addressed to a delegated session, so the `/permission` command cannot alter it.

### Enforcement on every execution route

Bash, persistent terminals, the PTC Node runtime, and filesystem tools compute writable directories from the snapshot through one shared function. A change in the effective profile, including a change that keeps the mode, such as moving from online to offline, triggers the existing handling for mode switches: open terminals refuse the switch and retained PTC workers are invalidated.

### Network isolation

`network: none` has two parts that apply together:

- Processes launched through the sandbox start in a separate network namespace (`bwrap --unshare-net`). A backend without network namespaces, such as the Landlock runner, refuses the dispatch.
- Host tools are limited to an offline allowlist that the deployment reviews. `web_fetch`, `web_search`, MCP tools, resources, and probes run in the Host process outside the sandbox, so they are absent from that list. Newly registered tools are excluded unless a preset names them. The post-approval execution check enforces the list for native calls and for each call nested inside `run_code`.

An isolated process has its own empty loopback interface and cannot reach services listening on the host's `localhost`.

### Hiding paths and environment variables

A later phase adds `hide` and `unsetEnv` to groups. The user lists the paths and variable names; the harness has no built-in knowledge of SSH or other credentials.

- `hide` covers existing directories with an empty `tmpfs` and existing files with a read-only bind of `/dev/null`. Missing paths are skipped, never created.
- A hidden path inside a writable directory is rejected before the child starts.
- `unsetEnv` removes variables after the environment is fully assembled, including workspace additions.
- Every read route honors `hide`: the filesystem tools' read check, `grep` and `glob`, and LSP servers, which are disabled for a profile with hidden paths unless they run confined.
- A backend that cannot hide a path refuses the dispatch instead of reporting partial enforcement.
- `hide` is introduced through a new required event type, not an optional field that earlier readers would ignore.

### Delivery phases

| Phase | Delivers | Estimate |
|---|---|---|
| 1 | Groups with `write`, the snapshot event, delegation parameters and the parent check, shared writable-directory computation, fork and cold-resume behavior, invalidation on same-mode profile changes | 5–8 days |
| 2 | `network: none` with namespace isolation and the offline tool allowlist, rejection of external delegation from restricted parents | 3–5 days |
| 3 | `hide` and `unsetEnv` with coverage of every read route | 5–9 days |

## Alternatives considered

**Change a running child's permissions, opening access and tightening it once the needed access has happened.** Narrowing affects only processes started later, writes already made stay, and the parent cannot observe which files or connections a child used.

**Let the child request escalation and let the parent agent approve it.** One model would approve another's access, and the approving parent can itself be steered by injected content.

**Attach trigger expressions to grants.** At the sandbox boundary the harness observes command starts and exits, not individual file accesses or connections, so triggers could only be written at command granularity.

**Scope grants to commands, for example network only for `pnpm install`.** A command that runs code, such as `python script.py` or an install that runs dependency scripts, can do anything its permissions allow; the command name does not constrain what it does.

**Record group names or per-setting events instead of a resolved snapshot.** Names depend on configuration that can change between runs, and separate events expose intermediate permission states. Adding fields to `sandbox/mode` would let earlier readers ignore restrictions silently.

**Compare modes or group membership for the parent check.** Two children with the same mode differ when their working directories differ; only the resulting directories, network setting, and tools describe the access.

**Network isolation with Landlock and seccomp.** Landlock network rules cover TCP by port, not by address; UDP rules arrive in Linux 7.2. Landlock cannot express loopback-only access or domain allowlists.

**Files governed by Landlock instead of bind mounts.** Landlock avoids mount points entirely and is unaffected when the host replaces a path by rename, but it requires granting every sibling directory to exclude one path, depends on the kernel ABI on each machine, and adds a second file-confinement mechanism. Bind mounts restricted to existing paths avoid the empty mount-point files that nested deny mounts produce.

**A domain allowlist through a host proxy.** It is the only way to allow specific registries, but it needs a proxy and a socket bridge into the namespace. It waits until a concrete need for registry-only access appears.

**A user interface for free composition.** The user rarely composes permissions by hand, while the parent agent composes them at delegation time; named presets serve the root session.

## Acceptance criteria

- A child request that exceeds the parent in any directory, working directory, network setting, or tool fails before the child is published, and the error names each excess.
- After a cold resume following a change to a group definition, a child keeps the directories recorded in its snapshot.
- A grandchild of a fork child is bounded by the fork child's snapshot.
- Under `network: none`, a process launched through Bash, a terminal, or `run_code` cannot open an outbound connection, and calls to `web_fetch`, `web_search`, and MCP tools are refused, including calls nested in `run_code`.
- Switching the root session from an online to an offline preset with the same mode invalidates retained PTC workers, and an open terminal refuses the switch.
- Running a sandboxed no-op command leaves the workspace tree unchanged, including untracked and empty files.
- With `hide`, a sentinel file under a hidden directory is unreadable through Bash, `read`, `grep`, and `glob`.

## Risks

- An execution route that keeps an earlier, broader profile, most likely a reused PTC worker after a same-mode switch, would bypass the new limits. This is the first thing to test.
- Until phase 3, children can read credentials such as `~/.ssh` or tokens under `~/.config`. An offline child cannot send them over the network, but it can print them into a tool result that reaches the model and the Session log.
- A path-based Unix socket such as an SSH agent socket remains reachable from a separate network namespace when its path is visible, so an offline child can still ask the agent to sign.
- A hide mount over a path that the host later replaces by rename is detached for processes that are already running; new commands mount again. Hiding directories rather than files reduces exposure, because credential updates usually rewrite files inside a directory.
- The event transition touches about eight packages and the complete feature more than a dozen, so the estimates above can grow.
