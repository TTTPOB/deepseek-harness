# Agent Note: Reusing a captured Session surface prefix

Status: implemented

English | [中文](2026-12-12-surface-retained-prefix.zh.md)

## Problem

A reader tracing successive cuts of one Session needs the nodes that each replacement actually displaced. A compression can replace an earlier summary, and its source list can also cite diagnostics that were never visible. Sequence intervals and source lists therefore cannot recover surface order.

## Decision

[Session Store](../../../../packages/core/session-store/README.md) owns the accumulator alongside complete replay and live append validation. All three use the same transition rules. The reader supplies immutable history from sequence zero and appends only the committed suffix through its captured cut. A rejected event leaves the next offset unchanged. Removing a used message projection invalidates further reads and appends.

## Alternatives considered

**Replay every cut.** This preserves order but reinterprets the entire prefix for every suffix. Repeated single-event captures make the total work quadratic even on append-only logs.

**Read the live surface.** A live Session can advance beyond the captured cut and does not retain the replacement history needed for tracing.

## Consequences

The accumulator retains current node sequences, projected messages and used definitions. The reader owns event storage and any replacement history. Readers copy borrowed views before advancing when an earlier answer must remain stable. Prefix tests compare nested replacements with live and complete replay and check retry after a rejected projection.
