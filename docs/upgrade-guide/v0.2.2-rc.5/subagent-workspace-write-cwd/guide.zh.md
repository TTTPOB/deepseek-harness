---
kind: upgrade-guide
description: "本地 workspace-write 子 agent 使用自己的初始目录，并拒绝 workspace-write 父 agent 可写根目录以外的目录。"
---

# 本地子 agent 使用自己的 workspace-write 根目录

[English](guide.md) | 中文

## 变更

进程内的 `subagent` 和 `subagent_fork` 工具以前使用父 agent 的工作区根目录，即使子 agent 在另一个 `cwd` 中启动。现在，新建的子 agent 将自己的初始 `cwd` 用作 workspace-write 根目录。若双方都使用 `workspace-write`，初始目录必须位于父 agent 的工作区或部署配置的额外可写根目录内，否则派发会以 `CWD_OUTSIDE_PARENT_WORKSPACE` 拒绝。仅对当前 Session 生效的授权不计入。工作区归属按子级自己的启动目录判断，因此在其他目录启动的子级不一定列在父级的工作区中。这样的子级在自己的工作区中挂载父 agent 的 agent 预设，并使用该目录的工作区配置（如 `.dsh/` 和 `.envrc`），而不是父 agent 的配置。外部 provider 和已有子会话不变。

## 迁移

1. 省略 `cwd` 时，父 agent 的当前目录就是子级根目录。若父 agent 已切换到允许的根目录之外，且双方都使用 `workspace-write`，请显式传入 `cwd`。选择允许的根目录内的现有目录，并确保其中包含子级要编辑的文件。
2. 若任务只需读取这些根目录以外的文件，可使用 `read-only` 子 agent。若需要写入，请让父 agent 在目标工作区启动，或在[沙箱策略的 `additionalWritableRoots`](../../../../packages/sandbox/sandbox-policy/README.zh.md) 中显式配置该目录。
3. 在其他目录启动的子 agent 需要父 agent 的工作区配置时，请把配置复制到该目录，或用相对路径编写，使其在两个位置都能工作。
4. 确认子 agent 已启动，并能编辑所选目录内的目标文件。如果调用返回 `CWD_OUTSIDE_PARENT_WORKSPACE`，请先对照父 agent 的可写根目录检查所选目录，再重试。
