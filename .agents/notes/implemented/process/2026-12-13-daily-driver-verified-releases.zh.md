# Agent Note: 发布 Daily-driver verify 检查过的 tarball

Status: implemented

[English](2026-12-13-daily-driver-verified-releases.md) | 中文

## 问题

发布时重新构建会重复安装依赖、测试、打包和隔离冒烟检查。即使提交相同，重新构建也可能生成不同的字节。托管运行器和内存有限的工作站还共用同一套定向源码测试并发上限。

## 决策

[Release](../../../../.github/workflows/daily-driver-release.yml) 仅使用同仓库 `daily-driver` 分支推送标签所指提交时成功的 [Verify](../../../../.github/workflows/daily-driver-verify.yml) 运行。GitHub 的成功筛选条件可能漏掉首次失败后重跑成功的运行，因此 Release 在本地检查返回的状态和结论。类型检查和所有能力组都必须通过。Release 按 GitHub 摘要核验所选归档，逐个对照检出源码检查 tarball，再发布指定子集。本地验证和 CI 的 `core` 组最多使用两个 Vitest worker，其他 CI 组最多使用四个。运行 49082296853 中，`core` 组使用四个 worker 时多项测试触及五秒超时限制。降低并发数可保留原有超时限制和测试覆盖范围。包仍按顺序构建。

## 考虑过的替代方案

**缓存未命中时构建。** 这会发布成功推送检查之外生成的字节。产物缺失、过期或无效时停止发布。仅在 GitHub 允许重跑的期限内重跑同一次推送的 Verify。超期后需推送新提交，完成全套验证并使用新标签，不移动旧标签。

**使用手动检查。** 手动检查只运行一个能力组，无法确认整个矩阵都已通过。

## 影响

发布依赖产物保留期。[命令测试](../../../../scripts/daily-driver.test.mjs) 模拟 GitHub，逐字节比对发布子集。对 Verify 运行 49077575475 的只读检查验证了全部四个归档（共 47 个 tarball，含重复的依赖包）。这些检查能确认复用，不能确定节省的时间。要判断 worker 数量带来的加速，需在托管运行器上测量测试耗时和峰值内存。
