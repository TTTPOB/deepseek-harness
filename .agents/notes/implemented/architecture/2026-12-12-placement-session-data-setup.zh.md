# Agent Note: 从会话数据创建 Agent 时确定工作区

Status: implemented

[English](2026-12-12-placement-session-data-setup.md) | 中文

## 问题

分叉操作可以直接把[可写会话数据](2026-12-04-session-construction-over-data.zh.md)交给 Agent 工厂。如果工作区初始化只覆盖按 ID 创建和恢复，调用方在这条路径上挂载预设时，Agent 作用域就没有工作区父级。

## 决策

[Agent 注册表](../../../../packages/core/agent/src/index.ts)在每次调用 `create`、`resume` 和 `createFromData` 时复制已注册的初始化回调。注册表先按注册顺序执行这些回调，再执行调用方的回调，返回的同步发布操作也按相同顺序执行，调用方排在最后。工厂仍负责会话数据和初始化回滚。在[继承预设](2026-12-10-cross-workspace-child-presets.zh.md)前，工作区插件把租约转交给尚未发布的 Agent 作用域。

## 考虑过的替代方案

让每个分叉入口或导入器调用工作区插件，会让会话构造依赖可选的部署配置。等到 `agent/created` 监听器运行时，预设已经从指定工作区加载了插件。

## 后果

直接构造也会为未指定预设的导入操作执行初始化。工作区插件决定是否为这些 Agent 指定工作区。初始化失败会释放 Agent 作用域，不执行发布操作。[工厂测试](../../../../packages/core/agent/tests/agent.spec.ts)覆盖三个入口的顺序和注销行为。
