---
kind: upgrade-guide
description: "glob now matches patterns relative to the search directory and skips ignored files by default."
---

# Update saved glob calls

English | [中文](guide.zh.md)

## Change

`glob` previously included ignored files and matched slash-containing patterns from the working directory even when `path` selected a subdirectory. Saved calls in scripts and skills can now miss files if they repeat `path` in `pattern` or rely on ignored files appearing by default.

## Migration

1. Remove the search directory from `pattern`. For example, with `path: "app"`, change `app/src/*.ts` to `src/*.ts`. Use `./*.ts` for files directly in `app` or `*.ts` for all depths.
2. Add `noIgnore: true` to calls that need ignored files. Leave `grep` calls unchanged.
3. Rerun the call with `path: "app"` and `pattern: "src/*.ts"`. A matching file such as `app/src/main.ts` still appears with its `app/` prefix. If the file is ignored, confirm it appears only with `noIgnore: true`.
