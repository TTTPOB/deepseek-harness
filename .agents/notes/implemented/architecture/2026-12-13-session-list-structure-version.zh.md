# Agent Note: 在投影更新间复用 Session 列表结构

Status: implemented

[English](2026-12-13-session-list-structure-version.md) | 中文

## 问题

[列表增量更新](2026-12-13-session-list-projection-updates.zh.md)会保留无关行，但 token 用量变化仍会发布新列表。只关心分组、引用计数或父子关系的订阅方，无法从新 `byId` 对象判断是否需要再次扫描列表。

## 决策

[ClientSessions](../../../../packages/api/session-controller/README.zh.md) 发布可选的 `SessionListState.structureVersion`。在同一列表 store 内，前一版本有值且等于当前版本时，可以复用 `ids` 顺序、`byId` 成员、除 `projectionValues` 外的所有摘要字段、`phase` 和 `subagentCatalog` 内容。即使 Host 的 ID 不变，每次完整投影和每次单独更新 `retainedBy` 都会推进版本。批次内只要发生结构变化，整批就不能复用旧结构。纯投影补丁（包括读取状态变化）保留版本。被拒绝的过期帧不触发发布。

状态同步、Workspace 分组和子代理查询只能复用由上述输入推导出的结果。首次使用、更换 store、其他依赖变化或任一版本缺失时，消费方都重新计算。`workingDirectory`、token 用量和投影读取错误等实时数据仍取自最新快照，不能从缓存行读取。

## 考虑过的替代方案

比较 `ids` 会漏掉只在子代理目录中出现的子会话和本地引用计数。让每个订阅方逐行比较摘要仍会重复扫描。抑制通知会让实时数据过期。发布方已经能区分补丁与完整重建。

## 后果

版本比较只需要常数时间，列表发布仍需复制索引。即使重建结果相同，完整重建也会使消费方缓存失效。版本不能跨 Client 实例比较，也不用于传输协议。

可观察的区别在于，统计更新会送达实时读者，而不触发结构重算。重命名、子代理目录变化、混合批次中的移除和 `mainView` 计数变化仍会送达结构读者，已发布快照保留原值。提供方未给出版本时，消费方维持原有的重算行为。
