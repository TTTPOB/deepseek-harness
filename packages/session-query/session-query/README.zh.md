---
description: "面向消费方与后端作者的统一会话历史查询服务：对实时与持久化会话日志的精确读取、关系追踪与提供方无关过滤。"
kind: "package-reference"
---

# @deepseek-ai/dsh-session-query

[English](README.md) | 中文

## 概述

`dsh-session-query` 让应用代码可以列出、过滤、读取和搜索会话历史，检查带边界的事件上下文，并追踪会话或事件关系。读取优先使用实时会话而非持久化副本，并返回来自同一次一致观察的脱离存储克隆。精确读取、过滤与追踪可用于任何受支持的存储设置；带排名的全文搜索需要 `dsh-session-query-sqlite` 等后端。当应用代码需要以编程方式访问呈现给模型的历史时，请使用本包。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

当你需要读取或搜索会话历史、而不直接触碰会话服务或存储后端时，从应用代码使用 `ctx.sessionQuery`。该服务由具体后端插件提供——已发布组合挂载 `@deepseek-ai/dsh-session-query-sqlite`（[README](../session-query-sqlite/README.zh.md)）——因此本包从不单独挂载。一旦组合了后端，以下查询操作都可在 `ctx.sessionQuery` 上使用。

增量查询从 `@deepseek-ai/dsh-session-store` 导入 `SurfaceFoldAccumulator`。请同时安装匹配的 Session Store 分支包与 SQLite 查询后端；官方 `0.3.0-rc.1` 的 Session Store 不导出此累加器。

### 你可以做什么

| 操作 | 你得到什么 |
|---|---|
| `listSessions()` | 每个逻辑会话，最新的在前，带 `live` 与 `persisted` 可用性标志及可选 `formatStatus` |
| `getListMetadata(session)` | 实时或已准备的 Session 是否还没有 turn，及其最近一条人工提示词的时间 |
| `pageSessions(request)` | 带到期语义的不可变快照上的有界元数据页 |
| `pageEvents(request)` | 有界、seq 升序的原始事件元数据及可选语义文本 |
| `captureSession(id, capture, options)` | 在同一个选定 Session 上同步复制当前节点、预览、路由与消费方自有计量结果 |
| `readSession(id)` | 经过回放校验的完整原始事件日志，且不会让该会话变为实时 |
| `filterSessions(filters)` | 匹配 AND 连接的元数据与可用性谓词的会话 |
| `filterEvents(id, filters)` | 匹配元数据与字面文本谓词的语义事件文档 |
| `readTitleSnapshots(ids)` | 每个会话的最新折叠标题，绑定到其来源 header |
| `listEvents(id)` / `readSurface(id)` | 轻量逐事件记录，或完整的当前模型表层 |
| `readEvent(request)` | 一个完整事件加其周围有界的原始日志窗口 |
| `traceSession(id)` | 已知祖先链与递归后代树 |
| `traceEvent(request)` | 一个事件的位置替换与被引用源事件关系 |
| `searchSessions(request)` / `searchEvents(request)` | 全文搜索分页结果，由挂载的后端实现 |

不带正文的记录只公开 `SessionHeader.isSeeded`。返回事件正文的读取（`readSession`、`readSurface`、`readEvent`）与保留的 `SessionObservation` 值还携带精确 `inheritedEventCount`，因此调用方无需从日志推断切点即可区分继承事件与自有事件。

<a id="paging-and-freshness"></a>
### 分页与新鲜度

pageSessions({ filters?, limit, cursor? }) 固定最新优先的不可变元数据快照。续页必须保留相同过滤器，可改变 limit；期间插入和删除不移动页位置，已删除记录仍出现在原快照中。游标在快照到期、被容量淘汰、持久化换源或服务重载后以 SESSION_QUERY_STALE_CURSOR 失败；过滤器变化以 SESSION_QUERY_INVALID_CURSOR 失败。消费方必须完整发出一页，不能截短 items 后仍使用其页末游标。

pageEvents({ sessionId, afterSeq?, types?, limit, includeText? }) 每页只观察一次来源，按 seq 升序返回原始事件元数据（包括结构事件），不折叠 surface。afterSeq 是排他的下界，默认 -1；types 使用 OR，空列表无匹配；includeText 默认 false，只有本页发出的事件才提取语义文本。结果携带同次观察的 session header 和 capturedThroughSeq；观察中仍有匹配事件时才返回 nextAfterSeq。续页是新的观察，允许看到新追加事件。

完整列表、非精确 id 筛选和会话 trace 共用持久化元数据目录，成功刷新后在 metadataCacheTtlMs 内复用；每次读取仍叠加当前 live store。默认跨进程或存储变化最多有 5 秒可见性延迟，TTL 到期后的下一次读取重扫存储；TTL 为 0 时每次读取重新列举。持久化实例身份变化立即阻止旧 catalog 复用；本机会话创建和卸载使 catalog 失效，查询服务卸载清空缓存。同时启动的冷列表读取各自拥有取消信号，可能并行扫描；缓存只复用已成功完成的列举。精确 id 筛选及冷事件读取仍逐 id stat。首次列举和到期刷新仍需完整扫描元数据，冷事件首次读取仍需完整加载与 prepare 日志。

`SessionRecord.modifiedAt` 是持久化会话的最后修改时间，以 Unix 纪元毫秒计。只要持久化提供方报告该时间，列表、元数据分页及精确 id 查询就会返回它，即使 header 来自实时会话。仅在内存中或尚未落盘的会话可能没有修改时间。基于列表的读取在持久化元数据目录刷新后看到变化；精确 id 查询通过 `stat` 从提供方读取，分页续页则保留原快照中的时间。排序仍按创建时间。

### 同步采样

需要在一个同步回调中组合当前 Session 读取并返回独立拥有的结果时，使用 `captureSession`。Query 通过只读 `SessionCaptureReader` 类型传入原始 Session 及配对的源 observation，再在 `finally` 释放租约。不能 yield、修改或保留 Session、retain observation，或返回借用容器。只读节点时使用 `projectionMode: none`，还需已记录 projection 汇总时使用 `all`。源授权仍由调用方负责；回调错误原样传播。

[`captureSession` 的说明](src/index.ts)定义回调所有权以及冷准备的来源截点。cold capture 从不激活 Agent 或写持久存储；首次未命中仍恢复完整日志。

### 过滤器

`SessionResultFilter` 按 id、可空 cwd、创建时间范围、可空父级或来源可用性缩小会话范围；`SessionEventResultFilter` 按 seq/时间范围、事件类型、表层或字面文本缩小事件范围。过滤器数组使用 AND 连接。包含列表匹配其中任一值，空列表不匹配任何内容。`exclude-ids` 子句排除所有列出的会话 id；空排除列表不排除任何会话。范围包含端点。格式错误的范围或未知的封闭联合值以 `SESSION_QUERY_INVALID_FILTER` 失败。

文本子句是对所提取语义文本的字面、不区分大小写、空白灵活的扫描——而非全文查询。需要任意子字符串召回时使用它；需要带排名的全文结果时使用挂载后端的搜索方法。

### 全文搜索

`searchSessions({ query, sessionFilters?, eventFilters?, limit?, cursor? })` 按各会话匹配度最高的事件排序。`searchEvents({ query, sessionFilters?, filters?, limit?, cursor? })` 返回单条事件命中，每条携带来自同一索引观察的 `session` 头信息。两种方法都可通过 `sessionFilters: [{ kind: 'id', values: ids }]` 限定会话；省略则搜索全库，不存在的 ID 不产生结果。[挂载的提供方](../session-query-sqlite/README.zh.md#search-behavior)定义索引收录范围、查询语法与相关性排序。索引排除规则不影响精确读取或 `filterEvents()`。

### 配置

继承的旋钮通过挂载后端的配置设置：

| 字段 | 默认值 | 含义 |
|---|---|---|
| `readWindowMax` | `50` | `readEvent` 接受的 `before`/`after` 原始事件数上限 |
| `persistedReadConcurrency` | `4` | 一次批量标题读取中的并发持久化日志读取数 |
| `preparedSessionCacheSize` | `5` | 为观察和规范 query 分析复用而保留的冷 prepared 条目数 |
| `metadataCacheTtlMs` | `5000` | 持久化元数据新鲜度窗口（毫秒），0 关闭复用 |
| `sessionPageSnapshotTtlMs` | `60000` | 会话列表快照固定有效期（毫秒） |
| `sessionPageSnapshotCapacity` | `8` | 同时保留的会话列表快照数上限 |

### 失败与恢复

失败带有稳定的 `SessionQueryError.code` 类型。你会遇到的包括：id 不存在时 `SESSION_QUERY_SESSION_NOT_FOUND`；同一会话的实时与持久化观察在不可变 header 上不一致时 `SESSION_QUERY_SOURCE_CONFLICT`；已挂载持久化不可读时 `SESSION_QUERY_PERSISTENCE_FAILED`；持久化记录未通过 Session 校验，或实时或 prepared 观察的投影计算失败时 `SESSION_QUERY_CORRUPT_SESSION`；加载的日志破坏表层约定时 `SESSION_QUERY_INVALID_SURFACE`。投影失败会将原始错误保留为 `cause`。针对已知实时会话的读取从不查询持久化，因此后端故障不会让当前内存历史变得不可读。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现细节——点击展开</summary>

本节解释服务背后的设计决策，并指出实现它们的代码位置；可观察行为已在[使用本包](#use-this-package)中完整说明。

### 设计理念

本服务建立在一个分离与三项承诺之上：

- **实时优先的逻辑语料库。** 每次读取都解析一个一致的观察：实时 `ctx.sessions` 优先，可选的 `ctx.sessionPersistence` 补充其余部分，冲突的不可变 header 宁可失败也不合并。
- **自有结果。** 精确读取结果为独立克隆；observation 有显式租约，capture 回调仅在复制自有输出时借用所选 Session。
- **精确读取具体，搜索抽象。** 读取、过滤与追踪在此只实现一次；两个全文方法是由后端拥有的唯一抽象表面。
- **同一规范表层解释器。** `listEvents`、`readSurface` 与 `traceEvent` 使用 `dsh-session-store` 的表层转换和目录中的消息定义。公共观察使用 Store 注册的定义。

决策历史记录在[统一服务决策](../../../.agents/notes/archived/architecture/2026-07-23-unified-session-query-service.md)、[追踪笔记](../../../.agents/notes/archived/feature/2026-07-13-session-query-tracing.md)与 [SQLite 提供方笔记](../../../.agents/notes/archived/feature/2026-07-10-sqlite-session-query-provider.md)中。

### 源码地图

| 文件 | 职责 |
|---|---|
| [`src/index.ts`](src/index.ts) | 服务定义：抽象 `SessionQueryEngine`、具体读取、配置校验 |
| [`src/corpus.ts`](src/corpus.ts) | 实时优先的语料库解析、可选持久化绑定、批量投影 |
| [`src/observation.ts`](src/observation.ts) | 实时优先的定点观察，带按修订键控、缓存只读冷数据的有界缓存 |
| [`src/list-metadata.ts`](src/list-metadata.ts) | Session 列表空白状态与人工提示词活动时间投影定义 |
| [`src/cold-read.ts`](src/cold-read.ts) | 基于句柄的冷日志读取，附内存中的中断轮次闭合事件 |
| [`src/types.ts`](src/types.ts) | 公共记录、过滤器、请求与分页类型 |
| [`src/config.ts`](src/config.ts) | 继承配置与封闭的 `SessionQueryError` 分类体系 |
| [`src/filters.ts`](src/filters.ts) | 提供方无关谓词与字面文本扫描 |
| [`src/extraction.ts`](src/extraction.ts) | 按事件类型的第一方语义文本提取 |
| [`src/documents.ts`](src/documents.ts) | 感知事件表面的文档投影，提供方可指定文本提取函数 |
| [`src/tracing.ts`](src/tracing.ts) | 增量规范事件分析与会话血缘追踪 |
| [`src/sources.ts`](src/sources.ts) | 不可变 header 兼容性检查 |
| [`src/paging.ts`](src/paging.ts) | 有界元数据快照及分页游标 |


### 语料库解析

`SessionCorpus` 通过 fiber 绑定可选的 `ctx.sessionPersistence`，并实时优先解析每次读取：已知实时目标直接快照，不查询持久化；否则只对该 id 执行 `stat`，再通过短生命周期的读取句柄完整读出日志，并在克隆前重新检查实时挂载。冷日志用 `interruptedTurnClosers` 在内存中补齐，读取从不修改持久化；stat 与加载观察之间会断言 header 兼容性。精确 id 筛选先取 id 条款交集，只 stat 这些 id，保留可用性标记与最新优先顺序；不含 id 条款的筛选仍列举语料库。批量标题读取对每个 id 执行有界并发 stat，并隔离逐会话失败；取消会拒绝整个批次。查询实例按观察到的持久化修订缓存最新标题（包括无标题的结果）。修订未变时跳过事件日志。如果查询后端已打开标题索引，内存未命中也可复用相同修订的索引快照；否则读取日志。

<a id="session-list-metadata"></a>
### Session 列表元数据

服务启动时注册记录 Session 空白状态与最近人工提示词时间的 `sessionListMetadata` 投影，释放服务时移除该注册；因此服务依赖 `sessionProjections`。`getListMetadata(session)` 同步读取实时或已准备 Session 的该投影。Session API 与可选的[列表工具](../tool-session-list/README.zh.md)通过 `ctx.sessionQuery` 读取。

### 观察缓存

`observeSession` 不经过列表预检直接构建定点观察。实时观察以当前日志长度固定 cut，并在首次读取时才物化 `events`，因此只需要 header、cursor 或 projection 的消费者永远不会复制日志；日志只会追加，所以延后的首次读取得到的仍然正好是该前缀。冷路径先对存储会话执行 `stat`，再查询自有的有界缓存，缓存键为持久化实例加 `stat` 修订：修订未变则复用已打开的只读数据，不再重读日志；修订变化或持久化实例被替换则经 `ctx.sessionData.open(id, { mode: 'read' })` 重新打开日志并替换条目。未挂载 `sessionData` 提供方时，冷观察以 `SESSION_QUERY_PERSISTENCE_FAILED` 失败。缓存保留 `preparedSessionCacheSize` 个条目并按最久未用淘汰，被活跃观察租约钉住的条目从不被淘汰；读取中途转为实时的会话会重试实时路径。

冷 `SessionObservation` 通过 `persistedEventCount` 区分 `events` 中已存储的前缀与内存中补出的中断轮次修复事件。fork 调用方将这些修复事件保留在孩子的后缀中。实时观察不带该字段，因为实时 log 没有读取时补出的修复。

每个观察都以 `data` 暴露一个 `ReadonlySessionData`：冷数据反映观察到的日志，live 数据是 Session 的转发视图，可以越过 `cursor` 继续前进。观察的 events、cursor、revision、已存储事件计数与投影基线保持固定。任何数据都可以用 `observation.data.getState(key)` 按 key 读取其 `sessionData` 服务上登记的状态；已登记的投影通过 `sessionProjections.getProjections(observation.data, keys?)` 或登记句柄读取。

冷观察从不构造 `Session`，也不追加恢复标记。`projectionMode: 'all'` 时，它通过 `sessionProjections.getProjections(data)` 同步读取所有已登记单元；读模式打开已在投影缓存持有匹配记录时从其行恢复了单元状态；投影失败会拒绝该观察。`projectionMode: 'none'` 时，观察不操作投影状态。每份观察租约都应在读取结束后释放。

### 读取与追踪

`readSession` 使用 `dsh-session-store` 的 `validateSessionLog` 校验日志。`readSurface`、`listEvents` 与 `traceEvent` 共用一次 `foldSurface` 遍历，把事件分类为 `current`、`shadowed` 或 `log-only`，并校验从零开始且连续的 seq、表层标记的适用性以及替换或引用完整性；任何违规都以 `SESSION_QUERY_INVALID_SURFACE` 失败。追踪是一次性的：会话血缘只读取一次语料库并确定性遍历父级与后代树；事件追踪沿位置替换者跟进到最终节点，同时保持被引用源事件链接不传递。
### 读取与追踪

`EventLogAnalysis` 在借用的事件引用上增量维护规范 surface、实际替换历史和反向直接来源引用。surface 读取只生成当前事件，trace 只生成目标 record；`eventRecords` 仍物化完整列表。reader 在 `WeakMap<Session, state>` 中持有 live 分析，在 prepared 条目上持有 cold 分析。查询惰性处理 `[processed, cut)`；没有 replacement 的普通引用也会推进反向索引。Session dispose（资源释放）删除弱键；query 服务 dispose 清空 prepared 条目并替换 weak map，进行中的读取不能回填。

`readSurface` 与 `traceEvent` 异步解析来源后，在同一同步段 capture cut、推进分析并复制最终输出，且在 `finally` 释放租约。surface 输出包含按节点位置排序的原事件，保留空消息；image-offload 解释校验日志，但不把投影消息替入输出。事件 trace 先检查目标存在，再执行规范 fold 和 cold preparation；沿实际位置替换追踪，保留直接来源顺序及升序的后来引用。规范 fold 失败仍为 `SESSION_QUERY_INVALID_SURFACE`；冷数据打开时会在分析前校验已存事件的封装。

prepared 条目仅在持久化 identity、revision 及 preparation mode 相同的情况下复用分析。规范 query preparation 使用 catalog 定义，与公共 `observeSession` 的 store 定义隔离。revision 改变时重建完整的补齐前缀，包括 synthetic interrupted closers；新 live Session 也完整重建，包括其 end-seed marker。旧租约 cut 落后于共享分析时临时重建该前缀，而不通过过滤较新的 surface 生成答案。`readSession` 保持完整回放校验，`listEvents` 保持完整 record 列表。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

当包级约定不够用时阅读以下页面。它们从共享查询词汇逐步进入具体后端与决策证据。

- [规范 query 诊断](tests/performance/README.zh.md)——可复现的合成 CPU、heap 与 clone 量测。
- [会话查询子系统参考](../../../docs/subsystems/session-query.zh.md)——完整类型级约定：记录、过滤器、搜索页、血缘、有界读取与错误。
- [dsh-session-query-sqlite](../session-query-sqlite/README.zh.md)——已发布的全文后端及其索引生命周期。
- [dsh-tool-session-query](../../experimental/tool-session-query/README.zh.md)——构建在本服务之上的面向模型消费方。
- [会话查询关系追踪](../../../.agents/notes/archived/feature/2026-07-13-session-query-tracing.md)——追踪语义与校验边界。
- [SQLite FTS5 会话搜索](../../../.agents/notes/archived/feature/2026-07-10-sqlite-session-query-provider.md)——搜索表面如何实现与对账。

-----

<a id="model-experience"></a>
## 模型体验

无，因为本服务不注册面向模型的工具，模型可见呈现由消费方负责。

#### KV Cache 影响

无；本包既不组装也不发送提供方请求。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>


这些限制说明本包何时不合适，或何时需要特别的运维注意。它们是当前包约束，不是任务积压。

- **无调用方授权**——这是上下文范围内的可信基础设施；模型工具或 UI 必须限制调用方可检查的会话。
- **无提供方协调器或回退**——服务在搜索上是抽象的，组合必须挂载具体后端；没有搜索提供方注册表或回退实现。
- **冷缓存未命中仍检查完整日志**——首次 cold 读取和 revision 改变仍加载并恢复完整日志。`readSurface` 与事件 trace 复用 owner 持有的分析；`readSession`、`listEvents` 与 `filterEvents` 仍每次检查完整日志。[合成诊断](tests/performance/README.zh.md)量测复用成本，不构成部署保证。
- **字面文本扫描，而非全文搜索**——`text` 过滤器用正则表达式扫描提取出的文档且不提供排名；带排名的搜索需要挂载后端。
- **全文搜索的 AND 以单条事件为单位**——即使结果页按会话分组，SQLite 提供方也不跨事件合并词项。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者的工作上下文——点击展开</summary>

本开发备注是维护者的工作上下文：开放设计问题与尚未决定的探索方向。它明确不具权威性——已交付的行为、限制与既定理由以上文、包代码和相关 Agent Note 为准。

#### 未来：提取器与搜索提供方注册表

对被引用源事件的递归遍历、提取器与搜索提供方注册表以及更多面向模型表面均被推迟；[tool-session-query README](../../experimental/tool-session-query/README.zh.md)说明了当前的消费方表面。

</details>
