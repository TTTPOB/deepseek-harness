# Agent Note: Session search tokenization and index contents

Status: implemented

English | [中文](2026-11-29-session-search-index-content.zh.md)

## Problem

`unicode61` can treat consecutive Han characters as one token, making a query such as `日本文章` miss `日本文章的结构` despite the exact text being present. Search also ranks duplicates and recurring reminders alongside authored content.

Data accumulated in daily use shows why the indexed corpus can be smaller. One local index contains 499,000 events and 950 million characters. Tool dispatches account for roughly 12% of the text; all 200 sampled dispatches repeat content in an assistant message in the same session. Repeated injected user-role messages account for roughly 8%. Tool results larger than 10 KB account for roughly 37% of text, but only about 5% of subsequent-use matches among 3,579 historical search hits across 46 sessions during a month.

## Decision

The SQLite provider retains `unicode61` and inserts U+200B on both sides of each Han, Hiragana, Katakana, and Hangul character. The same text transformation handles documents and parsed query items, before FTS5 tokenization or ranking. A bare or quoted CJK phrase matches a sequence of adjacent character tokens; surrounding letters in other scripts use their ordinary tokenization. Returned snippets omit U+200B. The [query syntax and ranking decision](2026-11-28-session-search-query-syntax.md) owns the parser and scores.

Both live and persisted index projection omit tool dispatches, admit user-role events by a configured source-kind allowlist, and omit a tool result entirely when its extracted text exceeds the configured Unicode code point limit. Assistant tool-call blocks remain eligible. Surface classification still uses the complete log, and neither the exact readers nor the literal scan adopt the index filter. The [SQLite configuration and search reference](../../../../packages/session-query/session-query-sqlite/README.md#search-behavior) defines the defaults and how to retrieve excluded events.

SQLite's main index state records a content fingerprint over the effective allowlist (independent of order and duplicates), tool-result limit, persisted-session size limit, and indexed-text transformation version. A different fingerprint triggers the same reset as an incompatible derived schema, invalidating sidecar keys. A matching version and fingerprint let startup reconciliation reuse unchanged persisted revisions.

Search results include the Session header. An index without `origin` cannot distinguish subagent, side, and rewind Sessions from a parent id alone. Adding an empty column would leave unchanged revisions incomplete, so the worker rebuilds these indexes from stored headers.

## Alternatives considered

**Use FTS5 trigram.** It cannot match two-character terms; requiring three characters would exclude common CJK queries.

**Use a custom tokenizer.** The `node:sqlite` interface does not support registering one.

**Keep every event or truncate large results.** Keeping every event uses index space on repeated content with little retrieval value. Truncating a result would let the indexed prefix match while hiding the rest of the same event. Full text belongs in the Session log; increasing the limit can index the whole result.

## Consequences

CJK fragments have higher recall; very common characters can match many more documents, increasing query time. Search is not exhaustive: excluded events still exist and remain readable through the query service. The [SQLite integration tests](../../../../packages/session-query/session-query-sqlite/tests/sqlite.spec.ts) check matching and snippet output across sources, complete reads of excluded events, and stored revision reuse after an equivalent policy reopens.
