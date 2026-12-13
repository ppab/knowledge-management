# 0013 — Which vaults an agent reaches, and what it may do there

Date: 2026-12-13 · Status: accepted (implemented as `allow` and `deny`; `review` is refused until it can be held) · follows
[0011](./0011-concurrent-instances.md), [0012](./0012-agents-and-attribution.md)

## Context

An agent's session is usually open in some other folder, a code repository for instance, while what it
learns belongs in a vault. Named scopes already make that possible: from any folder,
`ofl --scope <name> capture --in <vault>` writes to the vault named, and without `--in` it is refused
with the list of vaults. But an agent is not told which vaults exist or what each is for, and nothing
limits what it may do in them.

## Decision

### Permissions live in the user configuration

```yaml
# ~/.config/ofl/config.yaml
agents:
  vaults:
    ~/notes/work:
      read: allow
      create: allow
      edit: review
      delete: deny
    ~/notes/team:
      read: allow
```

| Action    | Covers                                                       |
| --------- | ------------------------------------------------------------ |
| `read`    | listing, searching, showing, history                         |
| `create`  | capturing a new entry                                        |
| `edit`    | changing an entry: its text, links, tags, type, dates, or id |
| `delete`  | deleting an entry                                            |
| `publish` | publishing, releasing, and pushing to a remote               |

| Value    | Effect                                                                               |
| -------- | ------------------------------------------------------------------------------------ |
| `allow`  | done at once                                                                         |
| `review` | pending until a person accepts or rejects it; only for `create`, `edit` and `delete` |
| `deny`   | refused with a new error, `FORBIDDEN`, that names the vault and the action           |

- **What is not listed is denied,** whether a vault or an action.
- **A vault may set limits of its own** in `.ofl/config.yaml`, with the same actions and values. The
  stricter of the two applies, so a person's configuration cannot loosen the rule of a shared vault.
- **Without an `agents` section** an agent reaches only the vault that contains the working directory. It
  may `read`, `create` and `edit` there, but not `delete` or `publish`. In a vault without history it may
  not `edit` either, since nothing could be undone. An `agents` section replaces these defaults.
- **`ofl`'s own configuration is never changed by an agent,** so it cannot grant itself access.
- A change that requires review is reported to the agent as `pending`, not as saved. The entry is
  unchanged until a person accepts it.

### Where an agent writes

The first that applies:

1. The vault named in the command (`--in`). "Save it in project x" names the vault `x`
   ([0014](./0014-nested-vaults.md)).
2. The vault set for the session or by a skill.
3. The vault that contains the working directory.
4. None: nothing is written, and the error lists the vaults the agent reaches, each with the
   `description` from its configuration. The agent takes the one that clearly fits, or asks.

`ofl` never guesses. The permissions apply in every case, and the agent says which vault it used. What
the entry must contain is the template's part ([0015](./0015-templates-that-guide.md)).

### Every change is recorded, with no permission of its own

In a vault with history, an agent's change is recorded as a revision of that entry, as part of the
action that was allowed. A separate permission would make it possible to allow edits that cannot be
reviewed or undone. Pushing the revision to a remote is `publish`.

If the entry already had changes not yet recorded, they are recorded first, as a revision of their own,
so the agent is not credited with them.

### A guardrail, not a security boundary

The rules apply to callers that identify themselves as agents. An agent with a shell
can leave its name out or open the files directly. A vault that must stay private also needs
its folder blocked in the agent's own permissions.

## Consequences

- The permissions are nested deeper than the settings catalog and the YAML editing of
  [0010](./0010-settings-catalog-and-config-writes.md) reach. The config screen edits them all the
  same: a vault's limits are catalog settings, and a person's permissions for the vault shown are
  settings read from and written to the user's file, where only the `agents` section is rewritten.
- `FORBIDDEN` needs an exit code of its own, so that an agent can tell it from a `CONFLICT` and does
  not retry.
- An agent's tool may ask for approval, or refuse, when `ofl` writes outside the session's folder. The
  setup guide of the skill has to cover that.
- **Deliberately deferred:** rules per agent and per folder within a vault.

## As implemented

- **The rules are enforced at the ports,** not in each command: a caller that says it is an agent gets
  every port that reaches a vault wrapped with the check. A command added later is covered with no
  check of its own. See [agents.md](../agents.md).
- **A session or a skill sets its vault with `OFL_VAULT`,** a path or the name of a listed vault.
- **Keeping vaults apart.** With `OFL_VAULT` set, or inside a vault, the scope is that vault. Outside
  every vault it is all the vaults listed for agents, and a write there must name one.
- **A vault inside a listed one** has the rules of the nearest listed path above it.
- **`ofl init` is allowed.** Making a vault changes no existing configuration and grants nothing.
- **Under the built-in rules the working directory is the one the process started in,** not `--cwd`,
  which could name any vault.

## Open

- **`review`:** where pending changes are stored and how they are accepted
  ([0012](./0012-agents-and-attribution.md)).
