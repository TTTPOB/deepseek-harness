# Agent Note: 注册表中的 PTC 直接入口和延迟披露的 schema

Status: implemented

[English](2026-12-12-registry-ptc-disclosure.md) | 中文

## 问题

上下文压缩需要独立调用，普通工具则在程序中使用。渐进发现还需要省略部分 schema，同时允许通过已发现的名称调用工具。

## 决策

PTC 注册表在直接查找与列举入口时都提供可见的 `ptcNativeTools` 绑定。Profile 选择 `context_compress`。程序内仍可使用同一份定义。直接调用规则列出本步骤的入口，包括执行主机投影。作用域呈现过滤器只处理发给模型的 schema。隐藏的工具仍可在正常的步骤准入和策略检查下调用。

还原私有值的包装器通过 `exec.withBodyArguments(args, next)` 委托执行。直接调用捕获的定义会跳过所属注册表的实时身份检查。仅程序内可用的绑定属于其他注册表，无法用根入口查找替代该检查。只有工具体收到私有参数快照；转发工具保留句柄，内层审批不会收到明文。

## 考虑过的替代方案

第二个原生根注册表会与[单一调用模式](../simplification/2026-10-05-native-or-ptc-presentation.zh.md)冲突。从步骤中删除延迟披露的入口，会使已发现的名称直到下一次请求才能使用。在注册表中重写程序文本会漏掉其他 Node 求值器，因此四种格式（含 scoped REPL）都在擦除类型前执行[原样文本词法识别](../bug-fix/2026-10-31-ptc-raw-token-recognition.zh.md)。

## 后果

只有配置的例外会重复提供 schema 信息。测试需要覆盖直接与嵌套调用、撤回例外、延迟发现后的调用、过滤器销毁和真实 Node 求值中的原样文本。呈现过滤器不能用于实施访问策略。
