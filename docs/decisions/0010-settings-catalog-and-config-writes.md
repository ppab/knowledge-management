# 0010 — A settings catalog, and how configuration is written

Date: 2026-12-12 · Status: accepted (implemented) · follows
[0007](./0007-destination-options.md), [0008](./0008-key-bindings-and-input-routing.md) · plan:
[config-and-onboarding.md](../plans/config-and-onboarding.md)

## Context

Configuration was read and never written: after `ofl init`, changing a vault's name or enabling a
plugin meant opening `.ofl/config.yaml` and knowing its shape. A mistake surfaced as an error the next
time the vault was opened. The config screen, `ofl config` and the setup of a new vault all need the
same three things: to know which settings there are, to change one without harming the file, and a
widget for each type of value.

The file is the person's. It carries comments, an order and a layout they chose, it may live in a
dotfiles repository behind a symlink, and it may be open in an editor while `ofl` runs.

## Decision

### Settings are described once, as data

`application/config/settings.ts` holds a list of `SettingSpec`: key, section, type, allowed values,
default, description, whether it is required or read-only, when it applies (`identity.format` only
under the `formatted` strategy) and what to confirm before changing it. It is plain serializable data,
like `OptionSpec` ([0007](./0007-destination-options.md)) and a plugin's `FieldSpec`. Plugins add one
switch each. The screen, its editors and the CLI read this list and name no field themselves.

Structures a single value cannot express (publications, scopes, themes) are not in the catalog. They
are summarized and edited in the file. A plugin's own settings are opaque, so it can only be turned on
and off.

### One use case decides what a change means

`updateSettings(deps, vault, plugins, changes)` is behind the screen and `ofl config set`/`unset`. It
checks each change against the catalog and adds what must move with it: a format selects the
`formatted` strategy, and any other strategy drops the format, in one write. A setting that already has
its value is not written.

What to confirm is a pure function beside it (`confirmationsFor`), so both surfaces ask in the same
cases: an `include` glob removed or changed, another identity strategy in a vault with entries, a
plugin turned off that has settings, another name for a vault that a publication in its file lists by
name. The screen asks in a dialog. The CLI asks at a terminal, and
otherwise requires `--yes`: a script must not hang on a question, nor make such a change unnoticed.

### What a write guarantees

`VaultRepository.update(root, changes)` applies all the changes or none:

1. **Only the edited value changes.** The edit is spliced into the text at the position the YAML
   parser reports. Serializing the parsed document instead keeps most comments, but it normalizes
   spacing everywhere and moves a comment that follows a key with no value (`todos:`, the usual way to
   enable a plugin). It remains the fallback for shapes the splicing does not cover, such as a
   mapping that is an alias. Either way the new text is parsed again and must hold exactly the old data
   plus the change; otherwise the edit is refused. So is one that would lose a comment on something
   the edit does not remove, which some flow collections written over several lines lead to, and any
   edit of a file that is not UTF-8.
2. **The result is valid.** It goes through `parseVaultConfig` before anything is written. An invalid
   one is `VALIDATION` and the file is untouched.
3. **The write is atomic.** A temporary file beside the target, then a rename. The mode is kept, and a
   symlink is written through, not replaced.
4. **Edits made meanwhile are detected,** short of the gap described under Consequences. The text on disk is compared with the text that was read just before
   the rename, and a difference is a `CONFLICT`. `updateSettings` also compares the setting with the
   value the person was shown, which may be much older, and refuses on a difference.
5. **A broken file is not written over.** `updateSettings` loads the file first and reports why it
   does not load. The screen also starts no edit while its last reload failed for another reason (the
   plugin registry, another vault), since the values it shows are then not the file's.

Removing the last key of a section removes the section. Comments inside it stay.

`UserConfigRepository` has no such method: no setting of the user configuration is in the catalog, so
nothing would call it.

### The screen reloads after every write

The scope and the plugin registry are built from the configuration, so after a successful write the
runner replaces the app with one that starts from the same screens on the new configuration. The Ink
render goes on, so the terminal is never handed back to the shell in between. A refused write does
the same, since it usually means the file is not what the screen shows. One flow owns the keyboard from
`Enter` to the reload, as in the create flow; the widgets (`components/form/`) read no keys of a
parent. When the arbiter of [0008](./0008-key-bindings-and-input-routing.md) arrives they move to it
with the other dialogs.

## Consequences

- A new setting is an entry in the catalog and a case in `valueOf`; the screen and the CLI then show
  and change it.
- `infrastructure/yaml/edit-yaml.ts` understands a top-level key and a key of a top-level mapping,
  which is all the catalog has. Deeper keys need it extended.
- An edit that would change another value through a YAML anchor is refused; such a file is edited by
  hand.
- There is still a moment between the comparison and the rename in which another program's write would
  be lost. That includes a second `ofl`: two processes running `config set` in a tight loop lost 9 of
  512 writes that were reported as saved. Since [0011](./0011-concurrent-instances.md) a lock closes the
  gap between `ofl` processes, but not for editors, which do not take it.
- **Deliberately deferred:** editors for publications, scopes and themes; a settings schema for
  plugins; editing several vaults at once.
