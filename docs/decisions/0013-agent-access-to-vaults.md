# 0013 — Which vaults an agent reaches, and what it may do there

Date: 2026-12-13 · Status: accepted (not implemented) · follows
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

| Value    | Effect                                                                     |
| -------- | -------------------------------------------------------------------------- |
| `allow`  | done at once                                                               |
| `review` | held until a person accepts it; only for `create`, `edit` and `delete`     |
| `deny`   | refused with a new error, `FORBIDDEN`, that names the vault and the action |

- **What is not listed is denied,** whether a vault or an action.
- **A vault may set limits of its own** in `.ofl/config.yaml`, with the same actions and values. The
  stricter of the two applies, so a person's configuration cannot loosen the rule of a shared vault.
- **Without an `agents` section** an agent reaches only the vault that contains the working directory.
- **`ofl`'s own configuration is never changed by an agent,** so it cannot grant itself access.
- A held change is reported as waiting for review, not as saved.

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
  [0010](./0010-settings-catalog-and-config-writes.md) reach today. Both need extending before the
  config screen can edit them.
- `FORBIDDEN` needs an exit code of its own, so that an agent can tell it from a `CONFLICT` and does
  not retry.
- An agent's tool may ask for approval, or refuse, when `ofl` writes outside the session's folder. The
  setup guide of the skill has to cover that.
- **Deliberately deferred:** rules per agent and per folder within a vault.

## Open

- **Telling vaults apart.** Proposed: a `description` in each vault's configuration, shown to agents
  beside its name.
- **Choosing where to write.** Proposed, in order: the vault named in the command; the one set for the
  session or by a skill (`OFL_VAULT`); the one containing the working directory; otherwise an error
  that lists the vaults and their descriptions. Permissions apply in every case.
- **Choosing from the descriptions.** Proposed: the agent writes when one vault clearly fits, says
  which one it used, and asks when unsure.
- **Keeping vaults apart.** Proposed: a search covers only the session's vault when one is set, and all
  readable vaults only when asked to.
- What an agent may do in the vault of the working directory when there is no `agents` section.
