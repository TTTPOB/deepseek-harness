# Agent Note: Workspace placement for Agents created from Session data

Status: implemented

English | [中文](2026-12-12-placement-session-data-setup.zh.md)

## Problem

A fork can pass [writable Session data](2026-12-04-session-construction-over-data.md) directly to the Agent factory. Registering workspace setup only for creation by ID and resume leaves this path without a workspace parent when the caller mounts its preset.

## Decision

The [Agent registry](../../../../packages/core/agent/src/index.ts) snapshots registered setup contributions for each of `create`, `resume` and `createFromData`. It runs them in registration order before caller setup and returns their synchronous publication commits in the same order, with the caller last. The factory still owns Session data and setup rollback. Placement transfers the workspace lease to the unpublished Agent scope before [preset inheritance](2026-12-10-cross-workspace-child-presets.md).

## Alternatives considered

Asking every fork or importer to call a workspace plugin would couple Session construction to an optional deployment choice. An `agent/created` listener runs too late to change which workspace supplied the preset's plugins.

## Consequences

Direct construction also runs setup for imports that do not request a preset. The workspace plugin decides whether to place these Agents. A failed setup disposes the Agent scope without publishing its commits. [Factory tests](../../../../packages/core/agent/tests/agent.spec.ts) cover ordering and removal of contributions across the three entry points.
