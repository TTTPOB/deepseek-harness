# Agent Note: Incremental Session list projection updates

Status: implemented

English | [中文](2026-12-13-session-list-projection-updates.zh.md)

## Problem

A single `sessionStats` update used to flatten the entire Session lineage and reconstruct every Client summary. Even unchanged rows acquired new references, so a selector for an unrelated Session could trigger a render.

## Decision

`SessionManager` indexes flattened positions on each full rebuild. For projection values and explicit read states it collects changed Session ids in the existing microtask batch. `ClientSessions` patches the previous summaries only when the manager identifies their projection index as the direct predecessor. This preserves catalog labels and retained rows without scanning every parent. A stale frame or a delayed store callback for an already published snapshot causes no second list publication.

Membership, order, control baselines, title, list metadata and subagent catalog changes require full reconciliation, even in a mixed batch. A consumer that missed an intermediate snapshot also reconstructs its summaries.

## Alternatives considered

Filtering out token statistics would hide values from list subscribers. Delaying publication would change read timing. Mutating indexes in place would change snapshots still held by readers.

## Consequences

An isolated Node source run used 2,851 synthetic Sessions, nine active. After two warmups, five runs each rotated 30 separate `sessionStats` updates across the active Sessions. Median total time fell from 575.37 to 253.26 ms. A separate V8 `--trace-gc-nvp` run estimated 422.81 versus 174.55 MiB allocated, not resident memory or Edge measurements. Calls per run to `buildListSnapshot` and `projectList` each fell from 30 to zero. The real `reconcileStatus` still ran 30 times. Simulated React subscriptions still invoked `deriveGroups` 30 times and sidebar counts 60 times. Title changes, additions and removals still took the full path.

The Client still shallow-copies the projection index and, when rows change, the affected list containers. This takes linear time in the container sizes. It retains one previous projection index and a position per listed Session, but allocates new summaries only for affected rows on incremental updates.

The manager and service tests cover synchronous reads, stale frames, immutable snapshots, catalog-only children and mixed structural updates. Disabling incremental publication breaks both reference-stability tests.
