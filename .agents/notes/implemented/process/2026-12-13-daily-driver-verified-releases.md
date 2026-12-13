# Agent Note: Publish the tarballs checked by Daily-driver verify

Status: implemented

English | [中文](2026-12-13-daily-driver-verified-releases.zh.md)

## Problem

Rebuilding during release repeats dependency installation, tests, packaging and isolated smoke checks. A rebuild at the same commit can produce different bytes. Focused source tests also share a worker limit across hosted runners and memory-constrained workstations.

## Decision

[Release](../../../../.github/workflows/daily-driver-release.yml) uses only a successful [Verify](../../../../.github/workflows/daily-driver-verify.yml) push on `daily-driver` in the same repository at the tagged commit. GitHub’s success filter can omit a run whose first attempt failed, so Release checks the returned status and conclusion locally. Typecheck and every capability must pass. Release checks the selected archive against GitHub’s digest and every tarball against the checkout before publishing the requested subset. Verify limits Vitest to two workers locally and for `core` in CI. Other CI groups use four. Several `core` tests hit their five-second timeout with four workers in run 49082296853. Limiting concurrency preserves the timeout and test coverage. Package builds stay sequential.

## Alternatives considered

**Build on a cache miss.** This would publish bytes outside the successful push run. Missing, expired or invalid artifacts stop publication. Rerun Verify for the same push only while GitHub permits it. After that window closes, push a new commit, complete full verification and use a new tag without moving the old one.

**Use a manual check.** It exercises only one capability, so it cannot establish that the whole matrix passed.

## Consequences

Release depends on artifact retention. [Command tests](../../../../scripts/daily-driver.test.mjs) simulate GitHub and compare the published subset byte for byte. A read-only check of Verify run 49077575475 validated all four archives (47 tarballs including repeated prerequisites). These checks establish reuse, not elapsed time saved. Measure test duration and peak memory on hosted runners before attributing a speedup to worker count.
