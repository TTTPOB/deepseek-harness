# Agent Note: Match glob patterns from the search root without overriding ignore rules

Status: implemented

English | [中文](2026-12-13-glob-search-root-and-ignores.zh.md)

## Problem

With `path: "app"`, a caller looking for `app/src/main.ts` naturally asks for `src/*.ts`. Matching against the workspace path instead requires the caller to repeat `app` in the pattern. Returning `src/main.ts` creates the opposite problem: passing that result to `read` from the workspace can open a different file.

A positive ripgrep `--glob` can override ignore rules. Dropping `--no-ignore` alone therefore still lets an ordinary search include generated files that compete with source files for the limited result page.

## Decision

`glob` separates the path used for matching from the path returned to the caller. Directory patterns start at the requested search root. A bare filename pattern searches at any depth; `./` restricts it to the root. Results inside the workspace keep their workspace-relative paths so the next tool can use them unchanged.

Ripgrep walks the tree with hidden files visible and ignore rules enabled by default. Hidden configuration files are useful inputs; a leading dot alone does not mean the project excludes a file. `noIgnore: true` lets callers inspect ignored outputs without opening version-control metadata to discovery. Metadata directories have explicit exclusions because they contain repository internals rather than working files.

The [glob implementation](../../../../packages/fs/tool-fs-search/src/glob.ts) uses ripgrep file types to narrow candidates where possible, then applies root-relative path matching when ripgrep's traversal alone cannot express the requested scope. Negative globs can prune directly when the anchors agree. `grep` retains its own content-search filters.

## Alternatives considered

Changing the process working directory for each search would also change the base of paths printed by ripgrep. Keeping traversal and display in the same workspace avoids reconstructing that base for every result. Relying on a system installation of `fd` or `rg` would add a host prerequisite. Reusing the existing ripgrep runner keeps local and remote execution on the same search interface without a second walker.

## Consequences

Candidate filtering can visit more files than a positive glob override. Pruning is an optimization, not the definition of a match. When updating the search backend, verify that a nested root containing both direct and deeper matches distinguishes `*.ts` from `./*.ts`, and that returned paths still open the intended files. Check hidden files, ignored outputs and version-control metadata separately with both ignore settings. The [upgrade guide](../../../../docs/upgrade-guide/v0.3.0-rc.1/glob-search/guide.md) covers saved calls that depended on the previous defaults.
