# 0014 — Vaults inside a vault

Date: 2026-12-13 · Status: accepted (implemented)

## Context

A person keeps one tree of notes, `my-notes`, with folders such as `inbox` and `projects/x`. Some
folders need rules of their own: templates, plugins, what agents may do. The model is a workspace with
packages: a folder that needs its own rules is a vault, and the others stay plain folders.

`ofl` takes a vault to be self-contained: it owns every included file below its root and depends on
nothing outside. A vault can already be created inside another and used from its own folder, sharing the
Git repository, but:

- the outer vault lists the inner one's entries as its own, so the wrong rules apply to them;
- a scope with both lists those entries twice, and opening one by its title is `AMBIGUOUS`;
- the inner vault does not see the outer one's templates.

## Decision

- **An entry belongs to one vault: the nearest one above it.** A vault stops where an inner one begins.
- **The outer vault finds its inner vaults.** They are not listed anywhere. One under a path the outer
  vault excludes is left out.
- **From the outer vault one sees everything,** each entry with its vault. From an inner vault one sees
  only that vault.
- **An inner vault inherits** templates, plugins and settings, and overrides what differs. Its name and
  id are always its own.
- **`inherit: false`** in the inner vault's `.ofl/config.yaml` turns inheritance off. It is still found
  and shown from the outer vault.
- **Limits on agents only get stricter on the way down** ([0013](./0013-agent-access-to-vaults.md)).
  `inherit: false` does not lift them, or any inner vault could escape a limit by declaring it.

A vault with no other inside behaves as before, and the format of existing files does not change.

## Delivery

1. **Done:** boundaries and discovery. The vaults inside a vault become members of its scope, so
   listing, search, links and the TUI treat them as they treat any scope of several vaults.
2. **Done:** inheritance, with `inherit: false`.

### How inheritance was settled

- **Sections are taken whole.** `identity`, `editor` and `snapshot` each come from the outer vault
  unless the inner file has that section. Nothing is merged within one, so a list is never part
  inherited and part its own.
- **Each plugin is one such part,** with its settings. `plugins.<name>: false` turns off one the outer
  vault enables.
- **Templates and snippets fall back by name,** the inner vault's file first.
- **`entries` and `publications` are never inherited.** Their globs and output paths are relative to
  the vault they are written in.
- **An outer vault that does not load fails the inner one,** since what applies is then not known.
- `ofl config show` and the config screen mark an inherited value and name the vault it comes from.

## Open

- **Links from an inner vault to an entry outside it.** Proposed: they resolve by looking in the outer
  vaults, although those entries are not listed.
