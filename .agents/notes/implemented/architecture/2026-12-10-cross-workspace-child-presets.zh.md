# Agent Note: 放在其他工作区的子 agent 挂载父 agent 的预设

Status: implemented

[English](2026-12-10-cross-workspace-child-presets.md) | 中文

## 问题

没有显式指定 agent 预设的委派子 agent（智能体）通过 `AgentPresetRegistry.composeFrom` 继承父 agent 的组合。自从本地子 agent 解析后的 `cwd` 成为其会话头的 `cwd` 和 workspace-write 根目录（[委派时选择权限预设](../feature/2026-12-09-delegated-permission-presets.zh.md)）以来，按会话头 `cwd` 推导工作区的放置集成（例如 `dsh-workspace-overlay`）会把在独立 Git worktree 中启动的子 agent 放进与父 agent 不同的工作区。`composeFrom` 以 `Cannot inherit a preset across workspaces` 拒绝这样的子 agent，与它的权限预设无关。

因此父 agent 无法在子 agent 自己的 worktree 中启动它。能成功的派发方式是省略 `cwd`，让子 agent 用命令切换目录。这样子 agent 的 workspace-write 根目录变成父 agent 的目录，`workspace-write` 子 agent 写不了自己的 worktree，调用方于是连 `permission_preset` 也一并省略，子 agent 随之继承了父 agent 的完全访问权限。

## 决策

[agent-preset-registry](../../../../packages/preset/agent-preset-registry/src/index.ts) 中的 `composeFrom(child, parent)` 按子 agent 的放置位置选择：

- 父 agent 没有保留预设代际时，返回 `undefined`，与以前相同。
- 子 agent 放在父 agent 代际所在的工作区时，同步加入该精确代际并返回预设 id，与以前相同。
- 其他情况下，它在子 agent 自己的放置位置中以父 agent 的预设 id 调用 `mount`，返回解析为该 id 的 promise。子 agent 加入该工作区中此预设的当前代际：使用当前定义，挂载在子 agent 的工作区作用域下，因此工作区级配置来自子 agent 的目录。

[`applyChildComposition`](../../../../packages/subagent/subagent/src/child-agent.ts) 先等待该 promise，再应用描述符中的覆盖项；Agent 在 setup 完成后才发布。父 agent 挂载之后被移除或损坏的预设，会在子 agent 启动前以注册表的 `agent-preset/not-found` 或 `agent-preset/invalid` 错误使派发失败。

注册表仍不允许一个代际服务其工作区以外的 Agent：`bind` 保留 `Cannot bind a preset from another workspace` 检查。冷恢复不变，它本来就在恢复后的子 agent 的放置位置中挂载记录的预设 id。

## 考虑过的替代方案

**把委派子 agent 放进父 agent 的工作区。** `dsh-workspace-overlay` 可以保留子 agent 的 `cwd` 和 workspace-write 根目录，但把它放进顶层祖先所在的工作区。子 agent 随后会使用父目录树的 `.envrc` 和工作区配置。worktree 中的子 agent 可能针对主目录树运行测试，例如通过父 agent 的 `.envrc` 激活的虚拟环境或绝对路径 `PYTHONPATH`，且不会有任何失败提示。这一规则还需要在父 agent 离线时也能完成的祖先查找以支持冷恢复，并会改变 overlay 已记录的放置规则：工作区就是会话头的精确 `cwd`。

**让子 agent 继承父 agent 的目录作为工作区和根目录。** 撤回子 agent 自己的 `cwd` 根目录，会去掉权限更窄的子 agent 写入 worktree 的唯一途径，而这正是委派 `workspace-write` 预设的用途。

**保留拒绝，改为显式选择预设。** 显式 `agent_preset` 走 `mount` 路径，但只有部署配置了预设选项时，工具才暴露该参数。模型还得在每次派发时重复父 agent 的预设名称，不带该参数的派发仍会失败。

**跨工作区共享父 agent 的精确代际。** 一个代际是某个工作区作用域下的一棵作用域树。把它提供给另一个工作区中的子 agent，会让子 agent 使用父工作区的服务，缺点与把子 agent 放进父工作区相同。

**对父 agent 仓库的 worktree 做特殊处理。** 检测 Git worktree 会把仓库特定的行为放进通用注册表，而且子 agent 在其他任何目录中仍会失败。

## 后果

- 放在其他工作区的子 agent 使用该目录的配置，而不是父 agent 的配置。保存在未跟踪的 `.dsh/` 或 `.envrc` 中的配置不会出现在新的 worktree 中，除非用户复制过去，或把它写成在两个位置都能工作的形式；DSH 不会复制它。
- 如果父 agent 运行期间预设定义发生变化，这样的子 agent 可能拿到比父 agent 保留的更新的预设修订。冷恢复本来就遵循这一规则。父 agent 工作区中的子 agent 仍保留精确代际保证。
- 每个不同的子 agent 工作区各自持有一个预设代际，与其工作区组合并存。
- `composeFrom` 返回 `string | Promise<string> | undefined`。调用方必须先等待返回的 promise，再发布子 agent；`applyChildComposition` 是唯一的生产调用方。

## 测试

[registry.spec.ts](../../../../packages/preset/agent-preset-registry/tests/registry.spec.ts) 检查放在其他工作区的子 agent 从一个独立代际获得父 agent 的预设 id，且该代际的父作用域是子 agent 的工作区。[continuation-presets.spec.ts](../../../../packages/subagent/subagent/tests/continuation-presets.spec.ts) 通过 `SubagentRuntime` 启动 `cwd` 位于其他工作区的子 agent，Agent 按会话头 `cwd` 放置（与 overlay 的放置方式相同），并检查发布的子 agent 在自己的工作区下带有父 agent 的预设。
