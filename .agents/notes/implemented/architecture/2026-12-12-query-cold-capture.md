# Agent Note: Cold Session capture without resuming a writer

Status: implemented

English | [中文](2026-12-12-query-cold-capture.zh.md)

## Problem

An observation exposes the stored prefix and in-memory repairs, but token measurement and message previews also need the Store's interpreters and a full Session. Acquiring a write handle for a preview can conflict with the active writer. Constructing a Session on every observation makes metadata-only callers replay the surface and risks including a resume marker in a fork.

## Decision

The [observation reader](../../../../packages/session-query/session-query/src/observation.ts) opens read-only data. Only `captureSession` prepares a detached Session over a separate in-memory array of the same immutable events, cached for that data revision. A resume marker stays in that private array. A live capture borrows the actual Session. Both callbacks run synchronously and release their observation on return or throw.

## Alternatives considered

**A second read for measurement** can observe a different log from the preview. **A synthetic reader object** cannot supply the Session identity and store-specific interpretation that measurements rely on.

## Consequences

The first cold capture pays for surface replay and one extra array of references. Ordinary observations and forks avoid both. [Capture tests](../../../../packages/session-query/session-query/tests/observation.spec.ts) compare the source cut with the measured log, check reuse and release, and exercise replacement during a live read.
