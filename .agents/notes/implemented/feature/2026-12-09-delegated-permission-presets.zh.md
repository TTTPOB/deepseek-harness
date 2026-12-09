# Agent Note: 委派时选择权限预设

Status: implemented

[English](2026-12-09-delegated-permission-presets.md) | 中文

## 问题

进程内委派的子 agent（智能体）会继承父会话显式设置的沙箱模式，审批策略固定为 `never`。父 agent 如果为了配置环境等工作开着宽权限，它启动的每个子 agent 也都拿到同样的权限，包括用便宜模型做日常工作的子 agent。要让子 agent 权限更小，以前只能由用户在委派前把父 agent 切到更窄的预设，委派后再切回来。

## 决策

`subagent` 和 `subagent_fork` 接受一个可选参数 `permission_preset`，值为 [`dsh-permission-presets`](../../../../packages/interaction/permission-presets/README.zh.md) 中已配置的预设名。这两个工具都是 [`dsh-tool-subagent`](../../../../packages/subagent/tool-subagent/README.zh.md) 的实例，会把该值转交给 `SubagentRuntime.startActivation`。`SubagentManager` 在委派的第一个 `await` 之前，在 `captureDelegatedPolicyOverrides`（[child-agent.ts](../../../../packages/subagent/subagent/src/child-agent.ts)）中同步完成校验，因此 manager 开始委派之后父 agent 再切换预设，不影响这次检查。`dsh-tool-subagent` 在调用 manager 之前会先解析子 agent 的模型路由，在这一步期间切换预设则会生效。

- 子 agent 只取该预设的 `sandbox` 模式。被委派的子 agent 审批策略仍固定为 `never`，预设里的审批策略不生效。
- 请求的模式不得高于父 agent 的生效模式，等级为 `read-only` < `workspace-write` < `danger-full-access`。生效模式是父会话显式设置的模式；父会话没有显式设置时，取部署默认值 `sandboxPolicy.defaultMode`。一次性的 `sandbox_permissions` 授权不计入。
- 子会话日志写入 `sandbox/mode`（`source: 'delegation'`）和带请求名称的 `permission/preset`。`appendDelegatedPolicyOverrides` 在 fork 种子之后追加这两条事件，因此它们会取代继承来的权限记录。本次改动没有新增会话事件类型或事件字段。
- 不传该参数时，委派仍和以前一样，只捕获父会话的显式模式及其 Auto 或 Full access 身份。

所有拒绝都发生在子 agent 发布或启动之前：

| 错误码 | 原因 |
|---|---|
| `INVALID_PERMISSION_PRESET` | 名称不存在或为 `auto`；错误信息列出允许的名称 |
| `PERMISSION_PRESET_EXCEEDS_PARENT` | 预设的沙箱模式高于父 agent 的生效模式；错误信息给出两个模式 |
| `CWD_OUTSIDE_PARENT_WORKSPACE` | 父子 agent 都使用 `workspace-write`，且子 agent 的 `cwd` 无法解析到父 agent 的任何可写根目录内 |
| `UNSUPPORTED_CAPABILITY` | provider 是外部 provider，或没有组装沙箱策略服务 |

### 外部 subagent

[`dsh-subagent-codex`](../../../../packages/subagent/subagent-codex/README.zh.md) 等外部 provider 按 provider 上配置的权限模式运行，DSH 不会把预设转换成该模式。`SubagentManager` 对外部 provider 拒绝 `permission_preset`，因此不经过工具、直接调用 `SubagentRuntime` 的调用方也绕不过去。不带该参数的外部委派行为不变。

### 跨代的上限

上限始终是直接父 agent 的生效模式。用更窄预设启动的 fork 子 agent 是它自己子 agent 的父 agent，因此孙 agent 按 fork 子 agent 的模式检查，而不是按根 agent 的模式，也不是按 fork 种子里复制来的权限记录。

## 考虑过的替代方案

**只保留继承，每次委派前后切换父 agent。** 不需要改代码，但每启动一个收窄的子 agent 都要手动切换两次预设，父 agent 也无法自己收窄子 agent。

**预设超出父 agent 时裁到父 agent 的模式。** 模型会以为子 agent 拿到了实际没有的权限，子 agent 之后失败也看不出原因。明确报错能让模型换一个预设，或请用户放宽父 agent。

**把预设转换成外部 provider 的权限模式。** 每个外部后端有自己的权限设置，例如 Codex 同时有沙箱模式和审批模式。转换需要逐个 provider 设计，转换错了可能给出比父 agent 更大的权限。在有这样的转换之前，manager 一律拒绝该参数。

**允许 `auto`。** Auto 依赖运行中的 auto-review 集成及其准入检查。委派 Auto 需要另行设计：由谁的准入检查生效，集成不存在时子 agent 如何处理。

**现在就记录新的解析后权限事件。** 完整的权限快照属于[可组合沙箱配置提案](../../proposed/feature/2026-12-09-composable-sandbox-profiles.zh.md)。复用 `sandbox/mode` 和 `permission/preset` 让本次改动不涉及持久化格式；该提案会把这些委派事件折算进它的快照。

**运行中修改子 agent 的权限、按触发条件收回授权、按命令限定授权。** 否决理由记录在可组合沙箱配置提案中。

## 后果

- 父 agent 无需用户参与就能启动权限更窄的子 agent。放宽权限仍须用户切换父 agent 的预设；把父 agent 切回去，不影响已经启动的子 agent。
- 沙箱模式仍只有三档。需要写包管理器缓存的子 agent 仍需 `danger-full-access`。
- 子 agent 的预设没有锁定。用户在子会话里执行 `/permission` 仍能修改它。
- 本地子 agent 解析后的 `cwd` 记录为 workspace-write 根目录，fork 也一样。若双方都是 `workspace-write`，此目录必须位于直接父 agent 的工作区或部署配置的额外可写根目录内。仅对当前 Session 生效的授权会过期，不能成为子会话记录中的根目录。父 agent 有完全访问权限或子 agent 为只读时，不受这一目录限制。目录使子 agent 落在其他工作区时，子 agent 在那里挂载父 agent 的 agent 预设（[跨工作区子 agent 的预设](../architecture/2026-12-10-cross-workspace-child-presets.zh.md)）。
- 由于子 agent 的审批固定为 `never`，当所选预设的审批策略不是 `never` 时，子会话推导出的预设标签可能与请求的名称不同。记录的沙箱模式不受影响。

## 测试

[continuation-inheritance.spec.ts](../../../../packages/subagent/subagent/tests/continuation-inheritance.spec.ts) 覆盖：超出父 agent 模式时在发布任何子 agent 之前拒绝；记录的沙箱模式、预设身份和审批固定值；fork 子 agent 的孙 agent 按 fork 子 agent 的模式检查；外部后端被拒绝。[tool-subagent.spec.ts](../../../../packages/subagent/tool-subagent/tests/tool-subagent.spec.ts) 覆盖两个委派工具名都会转交该参数。录制会话快照固定了两个工具的 `permission_preset` schema。[working-directory.spec.ts](../../../../packages/subagent/subagent/tests/working-directory.spec.ts) 覆盖沙箱根目录解析、创建前拒绝目录、父 agent 的额外可写根目录，以及冷恢复后保留目录。
