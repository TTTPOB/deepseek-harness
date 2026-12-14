---
description: "The unified session-history query service for consumers and backend authors: exact reads, relationship traces, and provider-independent filters over live and durable session logs."
kind: "package-reference"
---

# @deepseek-ai/dsh-session-query

English | [中文](README.zh.md)

## Summary

`dsh-session-query` lets application code list, filter, read, and search session history, inspect bounded event context, and trace session or event relationships. Reads prefer live sessions over persisted copies and return detached clones from one consistent observation. Exact reads, filters, and traces work with any supported storage setup; ranked full-text search requires a backend such as `dsh-session-query-sqlite`. Use it when application code needs programmatic access to the history presented to the model.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Use `ctx.sessionQuery` from application code when you need to read or search session history without touching the session service or a storage backend directly. The service is provided by a concrete backend plugin — the shipped composition mounts `@deepseek-ai/dsh-session-query-sqlite` ([README](../session-query-sqlite/README.md)) — so this package is never mounted alone. The query operations below are available on `ctx.sessionQuery` once a backend is composed.

Incremental queries import `SurfaceFoldAccumulator` from `@deepseek-ai/dsh-session-store`. Install the matching Session Store fork and SQLite query backend together; the official `0.3.0-rc.1` Session Store does not export this accumulator.

### What you can do

| Operation | What you get |
|---|---|
| `listSessions()` | Every logical session, newest first, with `live` and `persisted` availability flags and optional `formatStatus` |
| `getListMetadata(session)` | Whether a live or prepared Session has no turn, and its latest human-authored prompt time |
| `pageSessions(request)` | Bounded metadata pages over an expiring immutable snapshot |
| `pageEvents(request)` | Bounded ascending raw-event metadata and optional semantic text |
| `captureSession(id, capture, options)` | Synchronously copy current nodes, previews, routing, and consumer-owned measurements from one selected Session |
| `readSession(id)` | The complete replay-validated raw event log, without making the session live |
| `filterSessions(filters)` | Sessions matching ANDed metadata and availability predicates |
| `filterEvents(id, filters)` | Semantic event documents matching metadata and literal-text predicates |
| `readTitleSnapshots(ids)` | The latest folded title per session, bound to its source header |
| `listEvents(id)` / `readSurface(id)` | Lightweight per-event records, or the complete current model surface |
| `readEvent(request)` | One full event plus a bounded raw-log window around it |
| `traceSession(id)` | The known ancestor chain and recursive descendant trees |
| `traceEvent(request)` | One event's positional replacements and cited source-event relationships |
| `searchSessions(request)` / `searchEvents(request)` | Full-text search pages, implemented by the mounted backend |

Body-free records expose only `SessionHeader.isSeeded`. Reads that return event bodies (`readSession`, `readSurface`, `readEvent`) and retained `SessionObservation` values also carry the exact `inheritedEventCount`, so callers can distinguish inherited and owned events without inferring a cut from the log.

<a id="paging-and-freshness"></a>
### Paging and freshness

pageSessions({ filters?, limit, cursor? }) fixes an immutable newest-first metadata snapshot. Continuations keep identical filters and may change limit; insertions and deletions do not shift positions, and deleted records remain in the original snapshot. Expiration, capacity eviction, persistence-source replacement, or service reload rejects with SESSION_QUERY_STALE_CURSOR; changed filters reject with SESSION_QUERY_INVALID_CURSOR. Consumers must emit the complete page rather than truncate items and reuse its end cursor.

pageEvents({ sessionId, afterSeq?, types?, limit, includeText? }) observes one source per page and returns ascending raw-event metadata, including structural events, without a surface fold. afterSeq is exclusive and defaults to -1; types are ORed, an empty list matches nothing, and includeText defaults to false. Semantic text is extracted only for emitted events. The result binds the session header and capturedThroughSeq to that observation; nextAfterSeq is present only when another matching event was observed. Continuations take a new observation and may see appended events.

Complete listings, non-exact-id filters, and session traces share a persisted-metadata catalog reused for metadataCacheTtlMs after a successful refresh; every call overlays the current live store. External-process and storage changes have a default five-second visibility window: the next read after expiry scans storage again. A zero TTL re-lists on each read. Persistence-instance identity changes prevent reuse immediately; local session creation and disposal invalidate the catalog, and query-service disposal clears it. Concurrent cold listings own separate cancellation signals and may scan in parallel; the catalog reuses only successfully completed listings. Exact-id filters and cold event reads still stat individual ids. First listings and expired refreshes still scan all metadata; first cold event reads still load and prepare the entire log.

`SessionRecord.modifiedAt` is the persisted session's last modification time in Unix epoch milliseconds. It is present in lists, metadata pages, and exact-id results when the persistence provider reports it, including when a live session supplies the header. A live-only or unmaterialized session may have no modification time. List-based reads see changes when the persisted-metadata catalog refreshes; exact-id reads observe the provider through `stat`, and page continuations retain the timestamps from their original snapshot. Ordering still uses creation time.

### Synchronous sampling

Use `captureSession` for an independently owned result that combines current Session reads in one synchronous callback. Query passes the original Session through the readonly `SessionCaptureReader` type, paired with its source observation, then releases the lease in `finally`. Do not yield, mutate or retain the Session, retain the observation, or return borrowed containers. Use `projectionMode: none` for node-only reads and `all` when recorded projection summaries are also needed. Source authorization remains with the caller; callback errors propagate unchanged.

The [`captureSession` contract](src/index.ts) defines callback ownership and cold preparation cuts. Cold capture never activates an Agent or writes persistence; first misses still restore the complete log.

### Filters

`SessionResultFilter` narrows sessions by id, nullable cwd, created-at range, nullable parent, or source availability; `SessionEventResultFilter` narrows events by seq/time range, event type, surface, or literal text. Filter arrays are ANDed. Inclusion lists match any listed value and match nothing when empty. An `exclude-ids` clause removes every listed session id; an empty exclusion list removes none. Ranges are inclusive. Malformed ranges or unknown closed-union values fail with `SESSION_QUERY_INVALID_FILTER`.

The text clause is a literal, case-insensitive, whitespace-flexible scan of extracted semantic text — not a full-text query. Use it for arbitrary substring recall; use the mounted backend's search methods when you need ranked full-text results.

### Full-text search

`searchSessions({ query, sessionFilters?, eventFilters?, limit?, cursor? })` ranks sessions by their strongest matching event. `searchEvents({ query, sessionFilters?, filters?, limit?, cursor? })` ranks individual events; each hit includes its `session` header from the same indexed observation. To restrict either search to specific sessions, pass `sessionFilters: [{ kind: 'id', values: ids }]`; omit it to search the whole corpus. Missing ids produce no hits. The [mounted provider](../session-query-sqlite/README.md#search-behavior) defines which events enter its index, query syntax, and relevance scoring. Its index exclusions do not affect exact reads or `filterEvents()`.

### Configuration

The inherited knobs are set through the mounted backend's config:

| Field | Default | Meaning |
|---|---|---|
| `readWindowMax` | `50` | Maximum `before`/`after` raw events accepted by `readEvent` |
| `persistedReadConcurrency` | `4` | Concurrent persisted-log reads in one batch title read |
| `preparedSessionCacheSize` | `5` | Cold prepared entries retained for observations and canonical query analysis |
| `metadataCacheTtlMs` | `5000` | Persisted metadata freshness window in milliseconds; 0 disables reuse |
| `sessionPageSnapshotTtlMs` | `60000` | Fixed listing snapshot lifetime in milliseconds |
| `sessionPageSnapshotCapacity` | `8` | Maximum concurrently retained listing snapshots |

### Failures and recovery

Failures are typed with a stable `SessionQueryError.code`. The ones you will meet: `SESSION_QUERY_SESSION_NOT_FOUND` when an id is absent; `SESSION_QUERY_SOURCE_CONFLICT` when live and persisted observations of one session disagree on immutable headers; `SESSION_QUERY_PERSISTENCE_FAILED` when mounted persistence is unreadable; `SESSION_QUERY_CORRUPT_SESSION` when a durable record fails Session validation or a live or prepared observation fails projection computation; and `SESSION_QUERY_INVALID_SURFACE` when a loaded log breaks the surface contract. Projection failures retain the original error as `cause`. Reads targeting a known live session never consult persistence, so a failing backend cannot make current in-memory history unreadable.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

This section explains the design decisions behind the service and points at the code that realizes them; the observable behavior is fully covered in [Use this package](#use-this-package).

### Design philosophy

The service is built on one separation and three commitments:

- **Live-preferred logical corpus.** Every read resolves one consistent observation: live `ctx.sessions` wins, optional `ctx.sessionPersistence` fills the rest, and conflicting immutable headers fail rather than merge.
- **Owned results.** Exact-read results are detached clones; observations have explicit leases, and capture callbacks borrow the selected Session only while copying their own output.
- **Exact reads concrete, search abstract.** Reads, filters, and traces are implemented here once; the two full-text methods are the only abstract surface a backend owns.
- **One canonical surface interpreter.** `listEvents`, `readSurface`, and `traceEvent` use `dsh-session-store` transitions with catalog message definitions. Public observations use the Store's registered definitions.

The decision history lives in the [unified service decision](../../../.agents/notes/archived/architecture/2026-07-23-unified-session-query-service.md), the [tracing note](../../../.agents/notes/archived/feature/2026-07-13-session-query-tracing.md), and the [SQLite provider note](../../../.agents/notes/archived/feature/2026-07-10-sqlite-session-query-provider.md).

### Source map

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Service definition: the abstract `SessionQueryEngine`, concrete reads, config validation |
| [`src/corpus.ts`](src/corpus.ts) | Live-preferred corpus resolution, optional persistence binding, batch projections |
| [`src/observation.ts`](src/observation.ts) | Live-preferred point observations with a bounded revision-keyed cache of read-only cold data |
| [`src/list-metadata.ts`](src/list-metadata.ts) | Session-list blankness and human-prompt recency projection definition |
| [`src/cold-read.ts`](src/cold-read.ts) | Handle-based cold log read with in-memory interrupted-turn closers |
| [`src/types.ts`](src/types.ts) | Public records, filters, requests, and page types |
| [`src/config.ts`](src/config.ts) | Inherited config and the closed `SessionQueryError` taxonomy |
| [`src/filters.ts`](src/filters.ts) | Provider-independent predicates and the literal text scan |
| [`src/extraction.ts`](src/extraction.ts) | First-party semantic text extraction per event type |
| [`src/documents.ts`](src/documents.ts) | Surface-aware document projection with an optional provider text extractor |
| [`src/tracing.ts`](src/tracing.ts) | Incremental canonical event analysis and session-lineage tracing |
| [`src/sources.ts`](src/sources.ts) | Immutable-header compatibility check |
| [`src/paging.ts`](src/paging.ts) | Bounded metadata snapshots and continuation cursors |


### Corpus resolution

`SessionCorpus` binds optional `ctx.sessionPersistence` through a fiber and resolves each read live-first: a known live target is snapshotted without consulting persistence; otherwise only that id is observed through `stat`, read completely through a short-lived read handle, and re-checked for a live attachment before cloning. Cold logs are balanced in memory with `interruptedTurnClosers`; reads never mutate persistence. Header compatibility is asserted between stat and loaded observations. Exact-id filters intersect id clauses and stat only those ids, preserving availability flags and newest-first order; filters without id clauses still list the corpus. Batch title reads use bounded-concurrency per-id stat and isolate per-session failures; cancellation rejects the whole batch. The query instance caches the latest persisted title (including no title) for the observed backend revision. An unchanged revision skips the event log. If a query backend has an open title index, a memory miss can reuse an indexed snapshot at the same revision; otherwise the query reads the log.

<a id="session-list-metadata"></a>
### Session-list metadata

The service registers the `sessionListMetadata` projection for Session blankness and the latest human-authored prompt time when it starts, and its disposal releases that registration; it therefore requires `sessionProjections`. `getListMetadata(session)` reads the projection synchronously for a live or prepared Session. The Session API and optional [listing tools](../tool-session-list/README.md) read it through `ctx.sessionQuery`.

### Observation cache

`observeSession` builds point observations without a listing preflight. A live observation fixes its cut as the current log length and materializes `events` on first read, so header-, cursor-, or projection-only consumers never copy the log; the log only appends, so a late first read still yields exactly that prefix. The cold path stats the stored session first and consults its own bounded cache keyed by the persistence instance and the `stat` revision: an unchanged revision reuses the opened read-only data without re-reading the log; a changed revision, or a replaced persistence instance, reopens the log through `ctx.sessionData.open(id, { mode: 'read' })` and replaces the entry. Without a mounted `sessionData` provider, a cold observation fails with `SESSION_QUERY_PERSISTENCE_FAILED`. The cache holds `preparedSessionCacheSize` entries with least-recently-used eviction, entries pinned by active observation leases are never evicted, and a session that goes live mid-read retries the live path.

A cold `SessionObservation` reports `persistedEventCount` to separate the stored prefix from the in-memory interrupted-turn repairs in `events`. Fork callers keep those repairs in the child's suffix. A live observation omits the field, since a live log carries no read-time repairs.

Every observation exposes a `ReadonlySessionData` as `data`: cold data reflects the observed log, while live data is the Session's forwarding view and can advance beyond `cursor`. The observation's events, cursor, revision, stored-event count, and projection baseline remain fixed. Any data reads a state registered on its `sessionData` service by key with `observation.data.getState(key)`; registered projections are read with `sessionProjections.getProjections(observation.data, keys?)` or a registration handle.

Cold observation never constructs a `Session` or appends a resume marker. With `projectionMode: 'all'`, it synchronously reads every registered unit through `sessionProjections.getProjections(data)`; the read open already restored the unit states from the projection cache's rows when it holds a matching record; a projection failure rejects the observation. With `projectionMode: 'none'`, observation leaves projection state untouched. Dispose each observation lease when its read lifetime ends.

### Reads and traces

`readSession` validates the log with `validateSessionLog` from `dsh-session-store`. `readSurface`, `listEvents`, and `traceEvent` share one `foldSurface` pass that classifies events as `current`, `shadowed`, or `log-only` and validates zero-based contiguous seqs, surface-marker eligibility, and replacement or citation integrity; any violation fails with `SESSION_QUERY_INVALID_SURFACE`. Traces are one-shot: session lineage reads the corpus once and walks parents and descendant trees deterministically, and event traces follow positional replacers to the final node while keeping cited-source links non-transitive.
### Reads and traces

`EventLogAnalysis` incrementally maintains the canonical surface, actual replacement history, and reverse direct-source citations over borrowed event references. It generates only current events for a surface read and only the requested record for a trace; `eventRecords` still materializes the complete list. The reader holds live analysis in a `WeakMap<Session, state>` and cold analysis on its prepared entry. Queries lazily process only `[processed, cut)`; ordinary citations advance the reverse index even without a replacement. Session disposal removes its weak key; query-service disposal clears prepared entries and replaces the weak map, and in-flight reads cannot refill them.

`readSurface` and `traceEvent` resolve the source asynchronously, then capture the cut, advance analysis, and copy final output in one synchronous segment, releasing the lease in `finally`. Surface output contains original events in node-position order, including empty messages; image-offload interpretation validates the log without substituting projected messages in the output. Event traces check target existence before canonical folding and cold preparation, follow actual positional replacements, and retain direct source order and ascending later citations. Canonical fold failures remain `SESSION_QUERY_INVALID_SURFACE`; cold data opens validate stored event envelopes before analysis.

Prepared entries reuse analysis only for the same persistence identity, revision, and preparation mode. Canonical query preparation uses catalog definitions, separately from public `observeSession` store definitions. Revision changes rebuild the complete balanced prefix, including synthetic interrupted closers; a new live Session also rebuilds, including its end-seed marker. An older lease whose cut precedes shared analysis gets a temporary prefix rebuild rather than a filtered newer surface. `readSession` retains full replay validation and `listEvents` retains its complete record list.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

Read these pages when the package-level contract is not enough. They move from the shared query vocabulary to the concrete backend and the decision evidence.

- [Canonical query diagnostics](tests/performance/README.md) — reproducible synthetic CPU, heap, and clone measurements.
- [Session Query subsystem reference](../../../docs/subsystems/session-query.md) — the full type-level contract: records, filters, search pages, lineage, bounded reads, and errors.
- [dsh-session-query-sqlite](../session-query-sqlite/README.md) — the shipped full-text backend and its index lifecycle.
- [dsh-tool-session-query](../../experimental/tool-session-query/README.md) — the model-facing consumer built on this service.
- [Session query relationship tracing](../../../.agents/notes/archived/feature/2026-07-13-session-query-tracing.md) — trace semantics and the validation boundary.
- [SQLite FTS5 session search](../../../.agents/notes/archived/feature/2026-07-10-sqlite-session-query-provider.md) — how the search surface is implemented and reconciled.

-----

<a id="model-experience"></a>
## Model Experience

None, as this service registers no model-facing tools and leaves model-visible presentation to consumers.

#### KV Cache effect

None; this package neither assembles nor sends a provider request.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>


These limits define when this package is a poor fit or needs special operational care. They are current package constraints, not a task backlog.

- **No caller authorization** — this is trusted context-wide infrastructure; a model tool or UI must constrain which sessions its caller may inspect.
- **No provider coordinator or fallback** — the service is abstract over search, so a composition must mount a concrete backend; there is no search-provider registry or fallback implementation.
- **Cold misses inspect whole logs** — first cold reads and changed revisions still load and restore the complete log. `readSurface` and event traces reuse owner-held analysis; `readSession`, `listEvents`, and `filterEvents` still inspect complete logs per call. The [synthetic diagnostic](tests/performance/README.md) measures reuse costs, not deployment guarantees.
- **Literal text scan, not full-text search** — the `text` filter scans extracted documents with a regular expression and does not rank; ranked search requires the mounted backend.
- **Full-text AND matches one event** — the SQLite provider does not combine terms from different events, even when the result page groups by session.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers: open design questions and directions that are not decided. It is explicitly non-authoritative — shipped behavior, limits, and accepted rationale live in the sections above, the package code, and the linked Agent Notes.

#### Future: extractor and search-provider registries

Recursive traversal through cited source events, extractor and search-provider registries, and additional model-facing surfaces are deferred; the [tool-session-query README](../../experimental/tool-session-query/README.md) documents the current consumer surface.

</details>
