# Configuration

There are two configuration files, at two scopes:

- **Vault configuration** — `.ofl/config.yaml`, one per vault, describing that vault.
- **User configuration** — `$XDG_CONFIG_HOME/ofl/config.yaml` (default `~/.config/ofl/config.yaml`),
  one per user, describing preferences that span vaults.

Both are YAML, validated with Zod (`src/infrastructure/config/{vault,user}-config.ts`). A missing
user config is treated as empty; an invalid vault config is a `VALIDATION` error at vault open,
reporting the file, the offending `path` and message rather than crashing.

> The per-type schema a plugin adds to its own notes is a different thing — those are _fields_, not
> configuration. See [plugins.md](./plugins.md) §2.

## 1. Vault configuration — `.ofl/config.yaml`

| Key                 | Type                     | Required | Default              | Notes                                         |
| ------------------- | ------------------------ | -------- | -------------------- | --------------------------------------------- |
| `vault.id`          | string                   | yes      | —                    | permanent identity; never edited by hand      |
| `vault.name`        | string                   | yes      | —                    | display name                                  |
| `vault.description` | string                   | no       | —                    | what the vault is for; agents choose by it    |
| `agents`            | map (below)              | no       | —                    | limits on agents, and when to verify          |
| `entries.include`   | string[] (globs)         | no       | `['**/*.md']`        | at least one entry                            |
| `entries.exclude`   | string[] (globs)         | no       | `[]`                 |                                               |
| `identity`          | union (below)            | no       | `{ strategy: ulid }` | how new note ids are minted                   |
| `editor`            | string                   | no       | —                    | overrides `$EDITOR` for the editor handoff    |
| `snapshot.push`     | boolean                  | no       | `false`              | a snapshot also pushes the branch (below)     |
| `plugins`           | map `name → settings`    | no       | —                    | which plugins are enabled, and their settings |
| `publications`      | map `name → publication` | no       | —                    | publish targets (below)                       |
| `inherit`           | boolean                  | no       | `true`               | `false`: take nothing from an outer vault     |

### Creating a vault

`ofl` in a directory that is in no vault asks a few questions and makes one there, then opens it:

1. **Name**, the directory's unless changed.
2. **Directory for notes**: `notes/`, the whole directory, one of those right under it that hold
   Markdown, or another path. It becomes the `include` glob. Each is shown with the number of
   Markdown files in it; `1000+` means at least that many, the count being cut short in a large
   tree or at a link to a directory. The whole directory is suggested when it is empty or holds only Markdown, `notes/`
   otherwise, since a large tree is slow to index.
3. **Ids**: the `identity` strategy and, for `formatted`, its format.
4. **Plugins** to enable. None is marked to begin with.
5. **[Starter templates](#templates--ofltemplatesnamemd)** to copy. Those that come with the chosen
   plugins are listed as included.
6. Whether to run `git init`. Snapshots and history need a repository; nothing is committed. Not
   asked when the directory is in one already or git is not installed.
7. A review, where `Enter` creates the vault.

`Esc` goes back a step and keeps the answers; on the first step it leaves, as `q` does wherever it
is not text and `Ctrl-C` does anywhere. Nothing is written until the review is confirmed. If the
vault cannot be made, the review says why and what was begun is removed. A template or repository that
cannot be added does not undo the vault: each is listed with its reason, and `Enter` then opens the
vault.

`ofl init` writes the same files from its flags, for scripts, and never runs `git init`. Without a
terminal or with `--json`, `ofl` in such a directory is an error (exit 3), as any other command is.
`--cwd` names another directory to make the vault in: `ofl` refuses one that does not exist, `ofl init`
creates it. An `.ofl/` without a
`config.yaml` is not a vault: it is completed, and the files in it stay.

### A vault inside a vault

A directory inside a vault becomes a vault of its own with `ofl init` there. Use it for a folder that
needs its own rules; the others stay plain folders of the vault around them.

```
my-notes/            a vault
  .ofl/
  inbox/             a folder of my-notes
  projects/
    x/  .ofl/        the vault "x"
    y/               a folder of my-notes
```

- **An entry belongs to the nearest vault above it.** `my-notes` no longer lists, indexes or writes
  what is under `projects/x/`.
- **From `my-notes` you see everything,** each entry with its vault, in the CLI and the TUI. From
  inside `projects/x/` you see only `x`.
- **A new entry goes to the vault around the working directory,** and `--in x` names another. Outside
  all of them, as with `--vault ~/my-notes` from elsewhere, it goes to `my-notes`.
- Inner vaults are found, not listed anywhere. One under a path that `exclude` matches, or under a
  directory whose name starts with a dot, is not looked for. `ofl scope show` says what was found.
- They share the Git repository of the directory they are in.

A link from an entry of the inner vault to one outside it resolves when the outer vault is open, not
from within the inner one.

#### What an inner vault inherits

An inner vault takes from the nearest vault above it what its own `.ofl/` does not set, and that
vault from the one above it:

| Part                               | Inherited as                                                                                  |
| ---------------------------------- | --------------------------------------------------------------------------------------------- |
| `identity`, `editor`, `snapshot`   | the whole section, unless the inner file has that section                                     |
| `agents.verify`                    | the policy, unless the inner file sets one                                                    |
| the limits under `agents`          | always, and only stricter: `inherit: false` does not lift them                                |
| `plugins`                          | each plugin with its settings, unless the inner file names it                                 |
| templates and snippets             | each file, unless the inner vault has one of that name                                        |
| `vault`, `entries`, `publications` | never: they say what this vault is, which files are its entries, and where they are published |

```yaml
# projects/x/.ofl/config.yaml
vault: { id: 01J…, name: x }
plugins:
  todos: false # the outer vault enables it; not here
  goals: { unit: h } # its own settings instead of the outer vault's
# inherit: false       # take nothing from the outer vault
```

- `plugins.<name>: false` turns off a plugin the outer vault enables. Setting `plugins.todos` to
  `off` with `ofl config set` writes it, and `on` removes it again.
- A list is never merged: a section the inner file sets is its own, whole.
- `inherit: false` makes the inner vault stand alone. It is still found from the outer one.
- A vault under a path the outer vault excludes is not its inner vault, and inherits nothing.
- `ofl config show` and the config screen mark each value that comes from above as `inherited`, with
  the vault it comes from. Setting it in the inner vault writes only the inner file; `unset` goes
  back to the inherited value.
- If the outer vault's configuration does not load, neither does the inner one, and the error names
  the outer file.

### `agents`

```yaml
agents:
  delete: deny # a limit: read | create | edit | delete | publish, each allow | review | deny
  verify: always # always | on-creation | never
```

The actions are limits on what the person's own configuration [grants an agent](./agents.md): the
stricter of the two applies, and a vault that says `allow` grants nothing. The limits of an outer
vault hold in the vaults inside it, even with `inherit: false`. `verify` says when an entry an agent
saved is unverified until a person verifies it; it is inherited like any other setting.

### `identity`

A discriminated union on `strategy`; the `formatted` strategy carries one extra key:

```yaml
identity: { strategy: ulid } # the default
# identity: { strategy: uuidv7 }
# identity: { strategy: formatted, format: '{vault}-{date}-{ulid}' } # needs {ulid} or {uuidv7}
```

### `snapshot`

```yaml
snapshot:
  push: true # after recording a revision, also `git push` the checked-out branch
```

Off by default: a snapshot (`ofl snapshot`, TUI `s`) records one entry locally and nothing more.
With `push: true` it then runs a bare `git push`, so the repository's own upstream and
`push.default` decide where the branch goes; `ofl snapshot --push` / `--no-push` override the
setting for one call. A push that fails never undoes the revision: the snapshot reports it as
saved and not pushed (the CLI exits 1).

### `plugins`

A map whose key is the plugin name and whose value is that plugin's settings. An empty value means
"enabled, default settings":

```yaml
plugins:
  todos: {} # enabled, defaults (a bare `todos:` is the same)
  courses: {}
  goals: {}
```

No `plugins:` key means no plugins are enabled. Each plugin validates its own settings via
`settings()`, so the settings shape is plugin-specific and otherwise opaque to the core. (Only
_enablement_ is generic today; there is no declared schema for a plugin's settings the way there is
for its note fields — a settings-schema is a known gap.)

### `publications`

A map whose key is the publication name. Each publication:

| Key           | Type                           | Required | Default      | Allowed values                                       |
| ------------- | ------------------------------ | -------- | ------------ | ---------------------------------------------------- |
| `destination` | string \| `{ kind, …options }` | yes      | —            | kinds: `markdown`, `html`, `astro`                   |
| `output`      | string (path)                  | yes      | —            | where files are written                              |
| `route`       | string (template)              | no       | `/{{slug}}/` |                                                      |
| `include`     | string[] (globs)               | no       | `[]`         |                                                      |
| `exclude`     | string[] (globs)               | no       | `[]`         |                                                      |
| `vaults`      | string[]                       | no       | —            | restrict to these vaults (≥1); omit for all in scope |
| `references`  | enum                           | no       | `fail`       | `fail` \| `strip-to-label` \| `keep-id`              |

The `destination` is a bare kind when it needs no options (`destination: markdown`), or a `kind`
plus options the destination itself declares and validates (ADR
[0007](./decisions/0007-destination-options.md)). Because the options are declared as `OptionSpec`
data, tools can discover them from `ofl capabilities` rather than hard-coding them. Built-in
options:

- `markdown` — `layout`: `flat` \| `directory`
- `html` — `description` (string); `layout`: `flat` \| `directory`
- `astro` — `theme`: a theme name (the built-in `modular`, or one the vault declares, below);
  `collection`: values that **depend on the chosen `theme`** (a dependent enum)

```yaml
publications:
  site:
    destination: { kind: html, layout: directory }
    output: ./dist
    include: ['notes/**']
    references: strip-to-label
  blog:
    destination: { kind: astro, theme: modular, collection: pages }
    output: ../site # the Astro project root; the theme adds its content directory
```

### Astro themes — `.ofl/astro-themes/<name>/theme.yaml`

A vault can declare its own Astro theme as data, so publishing to a site of your own needs no
plugin and no rebuild (ADR [0009](./decisions/0009-vault-astro-themes.md)). The directory name is
the theme name (lowercase letters, digits, hyphens); it then appears as a value of the `astro`
kind's `theme` option in that vault. An invalid theme file is a `VALIDATION` error at vault open.

| Key           | Type                    | Required | Default       | Notes                                                                                             |
| ------------- | ----------------------- | -------- | ------------- | ------------------------------------------------------------------------------------------------- |
| `version`     | string                  | yes      | —             | the ofl version the file was written for, e.g. `0.1.0`; one newer than the running ofl is refused |
| `contentDir`  | string (relative path)  | no       | `src/content` | under the publication's `output`                                                                  |
| `collections` | map `name → collection` | yes      | —             | at least one; the `collection` option's values                                                    |

Each collection:

| Key           | Type                | Required | Default                    | Notes                                                                    |
| ------------- | ------------------- | -------- | -------------------------- | ------------------------------------------------------------------------ |
| `route`       | string (template)   | yes      | —                          | starts with `/`; `{{slug}}` `{{id}}` `{{dir}}` `{{stem}}` `{{type}}`     |
| `path`        | string (template)   | no       | `<collection>/{{slug}}.md` | under `contentDir`; ends in `.md`/`.mdx`; `{{slug}}` `{{id}}` `{{stem}}` |
| `images`      | `allow` \| `forbid` | no       | `allow`                    | `forbid` refuses a note whose body shows an image                        |
| `fields`      | field[]             | no       | `[]`                       | what a note must carry (below)                                           |
| `frontmatter` | map `key → source`  | no       | `{ title: title }`         | every key the published file gets                                        |

A **field** is `{ name, type?, values?, of?, required?, pattern?, description? }`. `type` is
`string` (default), `number`, `boolean`, `date`, `enum` (with `values`) or `list` (with `of`);
`pattern` is a regular expression a string must match in full. A missing `required` field, a wrong
type or a failed pattern **refuses the publication** — nothing is written, `--dry-run` lists the
problems and `doctor` warns about them. A field named `slug`, `type` or `tags` takes only
`required`: the note must set that core key itself (a required `slug` keeps a published URL from
following a retitle).

A **source** is a name, a list of names (the first with a value wins), or `{ from, as: date }`,
which trims a date or instant to `YYYY-MM-DD`. `title`, `id`, `slug`, `type` and `tags` are the
entry's resolved values; any other name is read from the note's frontmatter. A key with no value is
left out, and nothing is copied that the mapping does not name.

```yaml
# .ofl/astro-themes/site/theme.yaml
version: 0.1.0
collections:
  notebook:
    route: /notebook/{{slug}}/
    path: notebook/en/{{slug}}.md
    fields:
      - { name: slug, required: true }
      - { name: kind, required: true, pattern: '[a-z0-9]+(-[a-z0-9]+)*' }
    frontmatter:
      title: title
      kind: kind
      summary: [summary, description]
      date: { from: created, as: date }
```

### Templates — `.ofl/templates/<name>.md`

A template is a Markdown file that `ofl capture --template <name>` and the TUI's `c` make entries
from. `{{title}}`, `{{slug}}`, `{{id}}`, `{{date}}`, `{{datetime}}`, `{{type}}`, `{{vault}}` and
`{{entriesDir}}` are filled in, as are those given with `--var`. An optional `template:` block in its
frontmatter says where the entry goes and is left out of it:

```markdown
---
id: '{{id}}'
title: '{{title}}'
type: meeting
dates: ['{{date}}']
template:
  version: 0.2.0 # the ofl version it was written for; optional
  path: 'meetings/{{slug}}.md' # under the notes directory; a leading / starts at the vault root
---

# {{title}}
```

A vault can capture with three kinds: its own files, the templates of the plugins it enables
(`todos/task`), and the built-in `default`. A file named like one of the others is used in its place:
`.ofl/templates/default.md`, `.ofl/templates/todos/task.md`.

**Starter templates** are ready-made ones to copy into the vault and edit from then on:

| Name       | Writes to               | Frontmatter of its own               | Sections                        |
| ---------- | ----------------------- | ------------------------------------ | ------------------------------- |
| `meeting`  | `meetings/{{slug}}.md`  | `type: meeting`, `attendees: []`     | Agenda, Notes, Actions          |
| `decision` | `decisions/{{slug}}.md` | `type: decision`, `status: proposed` | Context, Decision, Consequences |
| `daily`    | `daily/{{date}}.md`     | `type: daily`                        | Plan, Log; one file per date    |
| `idea`     | `ideas/{{slug}}.md`     | `type: idea`                         | none                            |

The paths are under the notes directory, the fixed part of the first `include` glob, so the entries
are indexed whichever directory that is. All four bind the entry to the day it is made, which puts it
in the calendar. Copy them when the vault is created or, later, from the
[config screen](#the-config-screen):

```
ofl init --dir notes --plugins todos,goals --templates meeting,daily
```

`--plugins` enables plugins with their default settings. An unknown name in either list exits 3 and
creates nothing; `ofl capabilities` lists what there is. `init` asks only for the notes directory, at
a terminal and without `--dir` or `--json`. A template that cannot be written, such as one whose file
is already there, is reported and sets the exit code (5 for that case), but the vault and the other
templates stay. With `--json` and `--templates`, the output has
`templates: { written, failed: [{ name, error }] }`.

## 2. User configuration — `~/.config/ofl/config.yaml`

Spans vaults; holds preferences, not facts about any one vault. Vault paths may be absolute,
`~`-relative, or relative to the config file's directory.

### `scopes` (implemented)

Named composite scopes — a set of vaults addressed together:

```yaml
scopes:
  work:
    vaults: [~/notes/work, ~/notes/team] # ≥1 vault
```

Default `{}` (no named scopes).

### `agents`

What agents may do, by the root of a vault. See [agents.md](./agents.md).

```yaml
agents:
  vaults:
    ~/notes/work: { read: allow, create: allow, edit: allow }
    ~/notes/team: { read: allow }
```

With the section an agent reaches only what it lists. Without it, only the vault around the directory
it was started in. The [config screen](./agents.md#setting-it-in-the-tui) sets the rules of the vault
it shows; `ofl config` does not change the user configuration yet.

### `tui` (proposed — not yet implemented)

Defined by ADR [0003](./decisions/0003-workspace-layout-and-leader-key.md) (workspace + leader) and
ADR [0008](./decisions/0008-key-bindings-and-input-routing.md) (configurable bindings). Documented
here so a settings UI can account for it, but the user-config schema does **not** parse it yet;
building a screen that edits it means implementing its config side.

```yaml
tui:
  leader: ' ' # the leader key; default Space
  layout: focus # which named layout to start in; `focus` is built in
  layouts: # name → ordered list of columns
    review:
      - { width: 1fr, panels: [main] } # width: '1fr' | '2fr' | '28' (cells)
      - { width: 1fr, panels: [core.backlinks, todos.open] } # panels by id
  keys: # action-id → key | key[]  (ADR 0008)
    list.open: enter
    note.edit: e
    list.delete: [d, delete]
```

## 3. Seeing and changing the configuration

### The config screen

`Space ,` opens it from any screen of the TUI. It shows one vault's settings and the user
configuration:

```
Config · personal                                              .ofl/config.yaml
Vault
▸ name      personal
  id        01JD…                      read-only
  editor    —                          default
Entries
  include   notes/**/*.md
  exclude   —                          default
Identity
  strategy  ulid                       default
Snapshots
  push      off                        default
Plugins
  todos     on
  courses   off                        default
Templates
  default   built in                   no file
  meeting   this vault                 edit in file
  add starter templates
Publications
  site      html → ./dist              edit in file
User · /home/me/.config/ofl/config.yaml
  scopes    work (2 vaults)            edit in file
Display name of the vault
j/k move  Enter change  o edit file  Space menu  Esc back
```

- The right-hand column says what kind of value it is: `default` (what an absent key gives,
  whether or not the file spells it out), `read-only`, `edit in file` for what the screen only
  summarizes (publications, Astro themes, scopes, the vault's own templates), or `no file` for a
  template that comes with a plugin or with ofl. No mark: the vault sets it.
- `identity.format` appears only under the `formatted` strategy.
- The line above the hints describes the row under the cursor; the header shows its file.
- `j`/`k`, the arrows and `g`/`G` move. `o` opens the row's file in the editor (the shown vault's
  `editor`, else `$VISUAL`, `$EDITOR`, `nvim`). `v` picks the vault when the scope has several. The
  first one shown is the vault a new entry would go to.

#### Changing a value

`Enter` changes the setting under the cursor:

- A switch (`push`, a plugin) flips at once.
- Text opens a field. `Enter` saves it, `Esc` cancels. Emptying `editor` unsets it.
- `strategy` opens its list of values. Choosing `formatted` asks for the format next and writes both;
  choosing another drops the format.
- `include` and `exclude` open their list: `a` adds a glob, `e` edits, `d` removes, `J`/`K` reorder,
  `Enter` saves the list and `Esc` drops the changes. New entries go under the first `include` glob.

Four changes ask first: removing or changing an `include` glob, since the entries it matched are no
longer listed; another strategy in a vault that already has entries, which keep their ids;
turning off a plugin with settings of its own, which are removed with it; and renaming a vault that a
publication in its own file lists under `vaults`, since it is found there by name. Publications of
other vaults are not looked at. `y` saves; `n`, `Esc` and
`Enter` do not. Rows marked `read-only` or
`edit in file` are not changed here.

Only that value changes in the file: comments, order and formatting stay. The exception is a file where
the value cannot be replaced in place, such as a section written as a YAML alias (`snapshot: *base`):
it is written out again, which keeps comments and order but normalizes indentation and spacing. An edit
that would lose a comment on something else is refused. The result has to be a
valid configuration or nothing is written, and a value that was changed in the file since it was
shown is reported rather than overwritten. Nothing is written over a file that does not load either, nor while
the screen lists a problem with the configuration it last loaded; fix the file with `o`.

One gap remains: the file is not locked, so a change that another program, or a second `ofl`, saves in
the instant `ofl` is writing can still be lost.

#### Adding templates

The Templates section lists [what the vault can capture with](#templates--ofltemplatesnamemd) and
where each comes from. `o` on one of the vault's own opens its file. The others have no file; the
line above the hints names the one that would replace them. A file in a subdirectory that replaces no
enabled plugin's template is not offered when creating an entry; `ofl capture --template <dir>/<name>`
uses it.

`Enter` on "add starter templates" opens a checklist: `Space` marks, `Enter` copies the marked ones,
`Esc` cancels. Starters whose name the vault already has are shown as such and cannot be marked; no
file is ever replaced. The list then shows the new templates, and the status line says which were
added and which could not be. Why not is listed above the rows, `e` showing all of it, until the next
attempt.

This works while the screen lists a problem with the configuration too. Copying a template writes a
file of its own and does not touch `config.yaml`, so there is nothing in it to lose.

#### Reloading

After a value is saved, and when the editor closes, the configuration is loaded again and the TUI
carries on with it: plugins come and go, entries are indexed by the new globs. If the file no longer
loads, or a plugin refuses its settings, the TUI keeps running on the last valid configuration and
the screen lists the problems, with their keys where the problem is in one key, until the file is
fixed with `o`. When they do not all fit above the rows, `e` shows the whole list. Changes made
outside the TUI are not noticed until such a reload.

With several vaults in the scope, one whose configuration does not load when the TUI starts is left
out of it. The screen lists its problems too, and a row under "Vaults that did not load" whose `o`
opens the broken file.

A user configuration that does not exist yet has an empty `scopes` row. `o` there creates the
directory and opens the editor on the missing file; leaving without saving creates nothing. A
broken user configuration is reported on the screen and holds back nothing else, unless the TUI
runs on a scope it names (`--scope`).

### `ofl config show`

```
ofl config show          # the current vault: key, value, default / read-only / edit in file
ofl config show --user   # the user configuration; needs no vault
```

With several vaults in the scope it lists each, and names those it could not open. `--json` prints
`{ vaults: [{ vault, root, file, settings, nested }], unavailable }`, or `{ file, settings, nested }`
with `--user`. Each of `settings` carries its description, type, allowed `values`, `default`,
current `value` and `isDefault`, and `inherited`, the root of the outer vault, when the value comes
from one; `nested` holds the summaries.

### `ofl config set` and `unset`

```
ofl config set vault.name work
ofl config set entries.include 'notes/**/*.md' 'log/**/*.md'   # a list takes several values
ofl config set plugins.todos on                                # true/false or on/off
ofl config set identity.format '{vault}-{ulid}'                # also selects the formatted strategy
ofl config set entries.exclude ''                              # an empty list
ofl config unset snapshot.push                                 # back to the default
```

The keys are those `config show` lists for a vault, and the write is the one the screen makes. Text is
saved without surrounding spaces, and an empty `editor` unsets it. Setting
`identity.strategy` to `formatted` without a format is refused: set `identity.format`. What has no
default and is required (`vault.name`) cannot be unset.

A change the screen would confirm is asked about at a terminal. Without one, or with `--json`, it is a
usage error unless `--yes` is given. With several vaults in the scope, `--in <vault>` names the one to
configure. `--json` prints `{ vault, root, file, key, value, isDefault, written }`; `written` is `false`
when the file already said so. An unknown key exits 3, a value that is not allowed 6, and a file that
changed during the write 5.

### The settings catalog

Both read `src/application/config/settings.ts`: a list of `SettingSpec` data (key, section, type,
default, description, whether it is required, when it applies, what to confirm before changing it)
in the spirit of `OptionSpec`, plus one switch per first-party plugin. A new setting is added there
and shows up in both, editable with the widget its type calls for. A plugin's own settings are not
described by the catalog, only whether it is enabled; nor is the proposed `tui:` block.
