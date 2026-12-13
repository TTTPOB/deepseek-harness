# Agent Note: Reusing Session list structure across projection updates

Status: implemented

English | [中文](2026-12-13-session-list-structure-version.zh.md)

## Problem

[Incremental list updates](2026-12-13-session-list-projection-updates.md) preserve unrelated rows but still publish a new list when token usage changes. A subscriber that only needs grouping, reference counts or parent relationships cannot tell from a new `byId` object whether it needs to scan the list again.

## Decision

[ClientSessions](../../../../packages/api/session-controller/README.md) publishes an optional `SessionListState.structureVersion`. Within one list store, a defined previous version equal to the current version permits reuse of `ids` order, `byId` membership, all summary fields except `projectionValues`, `phase` and `subagentCatalog` contents. Each full projection and each direct `retainedBy` update advances the version, even when the Host ids stay the same. A structural change invalidates the whole batch. Pure projection patches, including read state changes, keep the version. Rejected stale frames publish nothing.

Status reconciliation, Workspace grouping and subagent lookups can reuse only results derived from those inputs. Consumers recompute on first use, on a change of store or other dependencies, and whenever either version is absent. Live values such as `workingDirectory`, token usage and projection read errors still come from the latest snapshot. A cached row cannot supply those values.

## Alternatives considered

Comparing `ids` misses catalog-only children and local reference counts. Comparing every summary in each subscriber repeats the scan. Suppressing notifications would leave live values stale. The publisher already distinguishes patches from full reconciliation.

## Consequences

The version allows constant-time invalidation checks, not constant-time publication. The controller still copies indexes. A full rebuild can invalidate consumers even if the resulting structure is identical. Versions have no meaning across Client instances or on the wire.

The observable distinction is that a statistics update reaches live readers without redoing structural work. Renames, catalog changes, mixed removals and changes in `mainView` counts still reach structural readers, and previously published snapshots retain their original values. Unversioned providers retain the original recomputation behavior.

An isolated Node v24.22.3 comparison used incremental publication without structural versions (A) and the Session controller, status, Workspace and subagent packages plus the independent sidebar using structural versions together (B). Six fresh processes ran in pairs AB, BA, AB. Each rotated single `sessionStats` updates through nine active Sessions out of 2,851, warmed up twice and measured five batches of 30 notifications. The fixture had one expanded ungrouped section, one header and one row. It simulated hooks and called sidebar checks directly, without a browser or DOM.

Across 15 batches per variant, the median batch mean fell from 12.090 to 3.331 ms per notification. The median allocation estimate from V8 `--trace-gc-nvp` fell from 7,764,297 to 1,437,716 bytes per notification. This measures allocation, not live heap size.

Neither variant rebuilt the manager list or ran `projectList` during the 30 notifications. Status reconciliation and the production grouping function each ran 30 times in A and zero times in B. Sidebar detection scans fell from 60 to zero: 30 header misses and 30 row hits in A. Structural changes still triggered updates in B.
