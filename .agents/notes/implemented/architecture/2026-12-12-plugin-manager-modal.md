# Agent Note: Keep plugin management in the current conversation on narrow screens

Status: implemented

English | [中文](2026-12-12-plugin-manager-modal.zh.md)

## Problem

Opening the Plugins panel replaces the conversation on narrow screens. Duplicating the page in a mobile plugin also duplicates the manager's child slot declarations and separates the installed list from client refresh failures.

## Decision

The plugin manager registers one root factory with the page's child slots, header layout and client synchronization hooks. The main panel and shell overlay share the navigation store. Only one renders the factory at a time. Opening the modal leaves the selected panel and Session alone. Opening bundle details while it is visible keeps them in the modal; closing clears its tab and detail selection.

## Alternatives considered

Switching to the full panel and switching back on dismissal changes navigation history. A second manager registration would compete for the same extension slots. The shared factory preserves the existing contributions and leaves focus restoration to the standard modal.

## Consequences

Clients request the dialog through pluginNavigation.openModal rather than importing the page. The modal tests keep the background conversation visible, navigate to a contributed page and verify that closing and reopening restores the list. The browser plugin tests also exercise module refresh and unloading.
