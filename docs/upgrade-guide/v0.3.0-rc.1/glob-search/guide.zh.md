---
kind: upgrade-guide
description: "glob 现在相对于搜索目录匹配模式，默认跳过被忽略的文件。"
---

# 更新已保存的 glob 调用

[English](guide.md) | 中文

## 变更

过去 `glob` 会包含被忽略的文件，即使 `path` 指定了子目录，也会从工作目录开始匹配含 `/` 的模式。如果脚本或技能中的 `pattern` 重复了 `path`，或调用依赖默认返回被忽略的文件，升级后就可能漏掉文件。

## 迁移

1. 从 `pattern` 中去掉搜索目录。例如，指定 `path: "app"` 时，将 `app/src/*.ts` 改为 `src/*.ts`。只查 `app` 直属文件用 `./*.ts`，递归查找用 `*.ts`。
2. 需要查找被忽略的文件时，加上 `noIgnore: true`。`grep` 调用无需修改。
3. 用 `path: "app"` 和 `pattern: "src/*.ts"` 重新调用。匹配的文件（如 `app/src/main.ts`）仍带有 `app/` 前缀。如果该文件被忽略，请确认只有加上 `noIgnore: true` 才会返回它。
