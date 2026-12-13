# Plan — Config view and in-TUI vault setup

Status: implemented (2026-12-13) · closes issue #7 · companions:
[configuration.md](../configuration.md) (the settings this edits; its §3 is the sketch this plan
replaces), ADR [0003](../decisions/0003-workspace-layout-and-leader-key.md) (leader chords), ADR
[0004](../decisions/0004-inkjs-ui-adoption.md) (TUI components), ADR
[0007](../decisions/0007-destination-options.md) (`OptionSpec`, the pattern the settings catalog
follows), ADR [0008](../decisions/0008-key-bindings-and-input-routing.md) (input routing), ADR
[0010](../decisions/0010-settings-catalog-and-config-writes.md) (the settings catalog and config
writes as built).

> **As built.** The design below is the plan as agreed. Where it differs from
> [ADR 0010](../decisions/0010-settings-catalog-and-config-writes.md), the ADR is right:
>
> - _Config writer:_ only `VaultRepository` has an `update`; no setting of the user configuration can
>   be changed, so `UserConfigRepository` has none. An edit is spliced into the text, and the document
>   is serialized only for shapes the splicing does not cover.
> - _Settings catalog:_ `SettingSpec` also has `required`, and `confirm.ask` a third case,
>   `when-removed`. Renaming a vault that a publication in its file lists by name is confirmed too.
>   `updateSettings` also takes the plugins.
> - _Reloading:_ a requested reload replaces the app without unmounting Ink, and follows a refused
>   write as well as a successful one.
> - _Form widgets:_ `TextField` and `EnumField` are built on the app's own dialog, line input and rows,
>   not on `@inkjs/ui` or `Picker`.

## Context

Two gaps stand between v0.2.0 and an MVP a new user can pick up without reading the docs:

1. **Configuration is invisible and hand-edited.** The app only reads config. Nothing writes
   `.ofl/config.yaml` after `VaultRepository.create`, there is no `ofl config` command and no TUI
   screen. Enabling a plugin means knowing the YAML shape; a mistake surfaces as a `VALIDATION`
   error at the next vault open.
2. **`ofl` in a directory without a vault is an error.** The root action resolves the scope before
   launching the TUI (`src/interfaces/cli/commands.ts`), so the TUI never opens. `initVault` writes
   only the config: a new vault has the in-memory `default` template and nothing else, and plugins
   must be enabled by hand afterwards.

Both need the same three things: a description of the settings as data, a way to write config
safely, and a handful of form widgets. This plan builds those once and delivers the config view
and the setup flow on top.

Issue #7 listed "reconfiguring an existing vault from the TUI" and "a generic form system" as out
of scope. The config view brings both in, so the setup flow shrinks to a guided pass over the same
fields plus a template choice.

## Decisions

Agreed in conversation (2026-12-12):

1. **MVP scope = read-only view with editor handoff, plus inline edits of the simple fields.**
   Nested editors (publications, scopes, the `tui:` block) and plugin settings beyond
   enable/disable come later; those stay reachable through the editor handoff.
2. **`ofl` always opens the TUI.** With no vault it shows the setup flow and lands in the entry
   list without restarting the process.
3. **The template registry is local for the MVP.** A built-in starter set ships in the binary
   behind a registry interface; the openform.link hub plugs in behind the same interface later.
   No network access in this plan.
4. **One settings catalog drives every surface.** The view, the inline editor, the setup flow and
   `ofl config` all read one list of `SettingSpec` data rather than each hard-coding fields.
5. **Under a composite scope the screen edits one vault at a time,** chosen with a picker.
6. **Inline edits cannot produce an invalid file.** Every write is validated against the Zod
   schema before it reaches disk. Only the editor handoff can leave an invalid file, and then the
   TUI keeps running on the last valid configuration and says so.
7. **Plugin templates are not copied into the vault.** Enabling a plugin already makes its
   templates available as `<plugin>/<name>` (`EntryPlugin.templates`). Only starter templates
   become files under `.ofl/templates/`, because those are meant to be edited.
8. **Leader chord `Space ,`** opens the config screen from any screen.
9. **Setup offers several notes directories rather than one default.** See the setup flow.
10. **Starter templates can be added later from the config screen,** not only at setup.
11. **`ofl config set` / `unset` are in the MVP.**
12. **Changing `identity.strategy` asks for confirmation** when the vault already has entries.
13. **Delivery order is A → B → C → D:** the config view first, so the setup flow reuses its
    widgets.
14. **Setup preselects no plugin** and shows a one-line description of each.
15. **Setup offers `git init`** when the directory is not already inside a repository, since
    snapshots and history need one.

## Design

### Settings catalog (`src/application/config/settings.ts`)

A setting is plain serializable data, in the spirit of `OptionSpec` and `FieldSpec`:

```ts
export interface SettingSpec {
  readonly key: string; // dotted path in the file: 'vault.name', 'entries.include'
  readonly scope: 'vault' | 'user';
  readonly section: string; // 'Vault' | 'Entries' | 'Identity' | 'Snapshots' | 'Plugins' | …
  readonly type: 'string' | 'boolean' | 'enum' | 'string-list';
  readonly values?: readonly string[]; // enum
  readonly default?: string | boolean | readonly string[];
  readonly readOnly?: boolean; // vault.id
  /** Shown only while another setting has this value: identity.format ← identity.strategy. */
  readonly when?: { readonly key: string; readonly equals: string };
  readonly description: string;
  /**
   * Asked before the write: narrowing `entries.include` hides entries from the index; a new
   * `identity.strategy` leaves existing ids as they are. `when-entries` asks only in a vault
   * that already has entries.
   */
  readonly confirm?: { readonly message: string; readonly ask: 'always' | 'when-entries' };
}
```

`settingsFor(vault, plugins)` returns the catalog for one vault: the static settings plus one
boolean per first-party plugin (`plugins.<name>`, true when the key is present). `readSettings`
pairs each spec with its current value and whether it is the default. No closures or live objects
cross this boundary, so the same catalog can later cross a plugin protocol.

MVP catalog:

| Key                 | Type        | Notes                                            |
| ------------------- | ----------- | ------------------------------------------------ |
| `vault.name`        | string      |                                                  |
| `vault.id`          | string      | read-only                                        |
| `entries.include`   | string-list | at least one; confirm before narrowing           |
| `entries.exclude`   | string-list |                                                  |
| `identity.strategy` | enum        | affects new ids only; confirm when entries exist |
| `identity.format`   | string      | only when strategy is `formatted`                |
| `editor`            | string      | empty unsets it                                  |
| `snapshot.push`     | boolean     |                                                  |
| `plugins.<name>`    | boolean     | one per first-party plugin                       |

Shown read-only, edited through the file: `publications` (one summary row each), astro themes
(names), the user config path and its `scopes`. The `tui:` block is not shown until ADR 0003/0008
implement it.

### Config writer

New port methods, `VaultRepository.update(root, changes)` and `UserConfigRepository.update(changes)`,
where a change is `{ key, value } | { key, unset: true }`.

- The adapter parses the file with `yaml`'s `parseDocument`, applies `setIn`/`deleteIn`, and
  serializes the document, so comments, key order and untouched formatting survive.
- The result is parsed with `parseVaultConfig` / `parseUserConfig` before writing. An invalid
  result is a `VALIDATION` error and the file is untouched.
- The write is atomic (temp file, then rename) and compares the text read against the text on
  disk just before renaming, so an edit made in another program meanwhile is a `CONFLICT`, not a
  silent overwrite.
- Disabling a plugin removes its key, including any settings under it; the confirm text says so
  when settings are present.

Use case: `updateSettings(deps, vault, changes)` in `src/application/config/`, shared by the TUI
and the CLI. The fake repositories in the test fixtures gain the same methods.

### Reloading after a change

The scope and the plugin registry are built once per `runTui` call, and both depend on config
(plugins enabled, include globs, vault name). The watcher ignores hidden paths, so it never sees
`.ofl/config.yaml` change.

`runTui` gains `requestReload()` beside `requestEdit()`: it unmounts, reloads the scope, rebuilds
the registry, and renders again from the preserved screen stack. It runs after every successful
inline write and after every editor handoff that started on the config screen. If the reload
fails, the previous scope and registry stay in use and the config screen shows the issues (path
and message from the Zod error) until the file is fixed.

### Config screen (`src/interfaces/tui/screens/ConfigView.tsx`)

A new `Screen` kind `{ kind: 'config', cursor, vault?, editing? }` in `model.ts`, pushed by the
`Space ,` chord added to `screenChords`; `,` joins `RESERVED_CHORDS` for every placement.

```
 Config · personal                                    .ofl/config.yaml
 Vault
 ▸ name            personal
   id              01JD…                              read-only
 Entries
   include         notes/**/*.md
   exclude         —                                  default
 Identity
   strategy        ulid                               default
 Plugins
   todos           on
   courses         off
 Publications
   site            html → ./dist                      edit in file
 User · ~/.config/ofl/config.yaml
   scopes          work (2 vaults)                    edit in file
```

Keys: `j`/`k` and the shared motions to move, `Enter` to edit the row, `o` to open the row's file
in the editor (existing handoff), `v` to pick the vault under a composite scope, back as
elsewhere. The description of the row under the cursor shows in the footer.

A **Templates** section lists the vault's templates (files, plugin-provided, and the built-in
`default`). `Enter` on its "add starter templates" row opens the same `MultiSelect` the setup flow
uses, with starters already present in the vault marked and not selectable; confirming runs
`seedTemplates`. This row arrives with delivery C.

### Form widgets (`src/interfaces/tui/components/form/`)

Four small widgets, each a dialog that owns the keyboard while open, following `create-flow`'s
single-owner pattern: `TextField` (wraps `@inkjs/ui` `TextInput`), `EnumField` (the existing
`Picker`), `ListField` (add, remove and reorder strings; used for globs) and `MultiSelect` (a
checklist; used by the setup flow). A boolean toggles in place on `Enter` with no dialog. A
`SettingEditor` component maps a `SettingSpec` to the right widget, so the config screen and the
setup flow share it.

These add no new `isActive` gating scheme: the screen turns its own keys and the leader off while
`editing` is set, as `EntryList` does for the create flow. When the ADR 0008 arbiter lands they
migrate with the rest.

### Starter templates (`src/application/templates/starters.ts`)

```ts
export interface StarterTemplate {
  readonly name: string; // file name under .ofl/templates/
  readonly description: string;
  readonly source: string; // same frontmatter + body format a vault template uses
}
export interface StarterSource {
  list(): Promise<Result<readonly StarterTemplate[], AppError>>;
}
```

The built-in source ships four starters, using only the variables `domain/template/render.ts`
supports. This is a first draft to adjust in the delivery C review:

| Name       | Writes to               | Extra frontmatter                    | Body sections                   |
| ---------- | ----------------------- | ------------------------------------ | ------------------------------- |
| `meeting`  | `meetings/{{slug}}.md`  | `type: meeting`, `attendees: []`     | Agenda, Notes, Actions          |
| `decision` | `decisions/{{slug}}.md` | `type: decision`, `status: proposed` | Context, Decision, Consequences |
| `daily`    | `daily/{{date}}.md`     | `type: daily`                        | one file per date; Plan, Log    |
| `idea`     | `ideas/{{slug}}.md`     | `type: idea`                         | a single free paragraph         |

All four bind `dates: ["{{date}}"]` like the built-in `default`, so they show in the calendar.

`seedTemplates(deps, root, names)` writes the chosen ones
through a new `TemplateRepository.writeTemplate(root, name, source)` that refuses to overwrite an
existing file. A hub-backed `StarterSource` is a later addition, as is letting a plugin contribute
starters.

### Setup flow (`src/interfaces/tui/screens/Setup.tsx`)

- **Entry point.** The root action tries `currentScope`. When it fails with `NOT_FOUND` from
  nearest-vault discovery (no `--vault`, no `--scope`) and a terminal is present, it launches the
  TUI in setup mode instead of printing the error. `TuiLauncher` takes
  `{ scope } | { setupIn: dir }`. Without a terminal the error stays as today, with a hint to run
  `ofl init`.
- **Flow.** After the splash, `runTui` renders `Setup` as its own Ink root (it needs the theme and
  deps, not a registry). Steps, one keyboard owner throughout:
  1. vault name (prefilled with the directory name)
  2. notes directory, picked from several suggestions (below)
  3. identity strategy, and the format when `formatted`
  4. plugins to enable (`MultiSelect`, none preselected, each with a one-line description)
  5. starter templates (`MultiSelect`, each with its description; templates that come with the
     chosen plugins are listed as included)
  6. `git init` here, yes or no — asked only when the directory is not inside a repository
     (a new `RevisionProvider.isRepository` / `init` pair)
  7. review, then create
- **Notes directory suggestions.** `suggestEntriesDirs(deps, dir)` (application, pure over a
  shallow listing from a new `VaultRepository.survey(dir)`) returns the options, each with the
  number of Markdown files it would index:
  - `notes/` — a new, dedicated directory; preselected when the directory already holds other
    files, since indexing a large tree is slow (issue #13)
  - `.` — the whole directory; preselected when it is empty or holds only Markdown
  - each existing top-level directory that contains Markdown files (`docs/`, `journal/`, …)
  - "other…" — a text field for any relative path

  The survey is bounded (depth and entry count) so it stays instant in a large tree; a count that
  hit the bound is shown as `1000+`.

- **Create.** `initVault` gains `plugins?: readonly string[]`; then `seedTemplates`. The vault
  config is written first, so a template that fails to write does not undo it: the reason is
  shown before the vault opens.
- **After.** `runTui` loads the scope for the new vault and continues into the normal loop.
  `Esc` on the first step, or `q`, cancels; nothing is written before the review step is
  confirmed, so cancelling leaves no `.ofl/`.

### CLI

- `ofl config show [--user] [--json]` lists settings with value, default marker and file, from
  the catalog.
- `ofl config set <key> <value>` and `ofl config unset <key>` go through `updateSettings`.
  List values take repeated arguments (`ofl config set entries.include 'notes/**/*.md' 'log/**/*.md'`).
- `ofl init` gains `--plugins a,b` and `--templates a,b`. It stays non-interactive under `--json`
  and without a terminal.
- `capabilities --json` lists the catalog and the starter templates.

## Deliveries

Each is one pull request that leaves `main` releasable.

**A — Read-only config view.** The settings catalog and `readSettings`; the `config` screen with
sections, default markers and the vault picker; `o` handoff; `requestReload` with the
invalid-config fallback; `ofl config show`. Tests: catalog and read model (unit), screen
navigation and reload (Ink harness), the invalid-file fallback.

**B — Inline edits.** The `update` port methods and both adapters (comment preservation, validate
before write, atomic write, conflict detection); `updateSettings`; the form widgets and
`SettingEditor`; `ofl config set` / `unset`. Tests: round-trip of a commented file, each rejection
path, each widget, a plugin toggle that changes the panels after reload.

**C — Starter templates.** `StarterSource` with the built-in set; `writeTemplate`;
`seedTemplates`; `ofl init --templates` and `--plugins`; `capabilities`; the Templates section
and its "add starter templates" row on the config screen when delivery A has landed. Tests:
seeding, refusal to overwrite, a seeded template usable by `capture` straight away.

**D — Setup flow.** The no-vault launch path, `survey` and `suggestEntriesDirs`, `Setup`, and the
hand-over into the normal loop. Tests: the suggestions for an empty, a Markdown-only and a mixed
directory; the acceptance criteria of issue #7 (create, no templates chosen, cancel leaves no trace,
existing vault unchanged, 80×24 and 40×15, `NO_COLOR`).

A and B deliver the config view, C and D the setup flow. They land in that order (decision 13).

Documentation with each delivery: `configuration.md` (§3 becomes the description of the screen,
plus `ofl config`), `architecture.md` (the reload path and the setup launch), and an ADR 0010 with
delivery B recording the settings catalog and the write guarantees.

## Out of scope

- Editors for publications, scopes, astro themes and the `tui:` block.
- A settings schema for plugins (they remain enable/disable only).
- Fetching templates or anything else from openform.link.
- Creating a vault somewhere other than the working directory, and multi-vault onboarding.
- Editing several vaults at once under a composite scope.
- Noticing a config change made outside the TUI while it runs (the watcher skips `.ofl/`).

## Deferred — vaults screen

A screen listing every vault (and named scope) with switching between them was discussed on
2026-12-12 and set aside to revisit after this plan. What was sketched, undecided:

- Nothing records which vaults exist today, so the screen needs a list of known vaults. The sketch
  was a state file (`$XDG_STATE_HOME/ofl/vaults.yaml`) the app writes when a vault is created or
  opened, merged with the vaults named in the user config's `scopes`, plus an explicit
  `ofl vaults add <path>`. This mirrors the config-versus-state split Neovim plugins follow
  (obsidian.nvim and neorg declare workspaces in config; project.nvim and the Obsidian app
  remember them in a data file).
- The screen (`Space v`) would switch vault or scope through `requestReload`, open a vault's
  config, forget a vault, and create one elsewhere through the setup flow.
- With no vault in the working directory and some vaults known, `ofl` could open on that screen
  rather than going straight into setup.
