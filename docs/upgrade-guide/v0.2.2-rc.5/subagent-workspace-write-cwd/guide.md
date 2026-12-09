---
kind: upgrade-guide
description: "Local workspace-write subagents use their own starting directory and reject directories outside a workspace-write parent's writable roots."
---

# Local subagents use their own workspace-write root

English | [中文](guide.zh.md)

## Change

The in-process `subagent` and `subagent_fork` tools previously used the parent's workspace root even when the child started in a different `cwd`. Now a new child uses its own initial `cwd` as its workspace-write root. If both agents use `workspace-write`, dispatch rejects with `CWD_OUTSIDE_PARENT_WORKSPACE` unless the initial directory is inside the parent's workspace or a deployment-configured additional writable root. Session-local grants do not qualify. Workspace membership uses the child's own starting directory, so a child that starts elsewhere may not be listed under the parent's workspace. Such a child mounts the parent's agent preset in its own workspace and uses that directory's workspace configuration, such as `.dsh/` and `.envrc`, instead of the parent's. External providers and existing child Sessions are unchanged.

## Migration

1. Omitting `cwd` uses the parent's current directory as the child's root. If the parent has changed to a directory outside its allowed roots and both agents use `workspace-write`, pass `cwd` explicitly. Choose an existing directory inside an allowed root that contains the files the child must edit.
2. For a task that only needs reads outside these roots, use a `read-only` child. For writes, start the parent in the intended workspace or explicitly configure the directory in [sandbox policy's `additionalWritableRoots`](../../../../packages/sandbox/sandbox-policy/README.md).
3. When a child started in another directory needs the parent's workspace configuration, copy that configuration into the directory or write it with relative paths so it works from both locations.
4. Confirm the child starts and can edit an intended file inside the chosen directory. If the call returns `CWD_OUTSIDE_PARENT_WORKSPACE`, check the selected directory against the parent's writable roots before retrying.
