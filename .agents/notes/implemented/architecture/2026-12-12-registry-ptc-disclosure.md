# Agent Note: PTC direct entries and deferred schemas in the registry

Status: implemented

English | [中文](2026-12-12-registry-ptc-disclosure.zh.md)

## Problem

Context compression needs a standalone call, while ordinary tools belong in programs. Progressive discovery also needs to omit schemas without revoking calls that use a discovered name.

## Decision

A PTC registry exposes visible `ptcNativeTools` bindings through both direct lookups and listings. The profile selects `context_compress`. The same definitions remain available in programs. The direct-call rule names the step's entries, including host projections. Scoped presentation filters act only on the schemas sent to the model. A hidden schema stays callable under normal step admission and policy checks.

A wrapper that restores private values delegates through `exec.withBodyArguments(args, next)`. Calling the captured definition directly would bypass the owning registry's live identity check. A root lookup cannot substitute for that check because program-only bindings belong to a different registry. Only the tool body receives the private argument snapshot; forwarding tools keep handles so inner approvals see no plaintext.

## Alternatives considered

A second native root would compete with the [single invocation mode](../simplification/2026-10-05-native-or-ptc-presentation.md). Removing deferred entries from the step would make a discovered name unusable until another request. Rewriting program text in the registry would bypass other Node evaluators, so [raw token recognition](../bug-fix/2026-10-31-ptc-raw-token-recognition.md) runs before type stripping for all four formats, including scoped REPL.

## Consequences

Only configured exceptions duplicate schema information. Tests must exercise direct and nested calls, withdrawal of an exception, deferred execution, filter disposal and raw text through real Node evaluation. A presentation filter cannot enforce access policy.
