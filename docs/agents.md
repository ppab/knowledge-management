# Agents

An agent that can run commands uses `ofl` as a person does, with `--json` and the exit codes. This
page says how it identifies itself, what it may do, how it writes, and what a person does afterwards.
The decisions behind it are records [0012](./decisions/0012-agents-and-attribution.md),
[0013](./decisions/0013-agent-access-to-vaults.md) and
[0016](./decisions/0016-verifying-agent-entries.md).

## 1. Saying who is calling

```sh
export OFL_ACTOR=claude-code   # a short name: letters, digits and . @ + - _
export OFL_VAULT=work          # optional: the vault of this session, as a path or a name
```

With `OFL_ACTOR` set, the caller is an agent: the rules below apply to every command, and what it
saves carries its name. Without it the caller is a person and nothing is limited.

This is a guardrail, not a security boundary. An agent with a shell can leave the name out or open
the files directly. A vault that must stay private also needs its folder blocked in the agent's own
permissions.

## 2. What an agent may do

| Action    | Covers                                                       |
| --------- | ------------------------------------------------------------ |
| `read`    | listing, searching, showing, history                         |
| `create`  | capturing a new entry                                        |
| `edit`    | changing an entry: its text, links, tags, type, dates, or id |
| `delete`  | deleting an entry                                            |
| `publish` | publishing, releasing, and pushing to a remote               |

Each is `allow` or `deny`. `review` is accepted in both files and refused for now, with a message
that says so: holding a change until a person accepts it is a later step.

**Without an `agents` section** in the user configuration, an agent reaches only the vault around the
directory it was started in, and the vaults inside that one. It may `read`, `create` and `edit` there,
not `delete` or `publish`. In a vault without history it may not `edit` either, since the edit could
not be undone. `--cwd` does not change which vault that is.

**With an `agents` section** it reaches what the section lists, and nothing else:

```yaml
# ~/.config/ofl/config.yaml
agents:
  vaults:
    ~/notes/work:
      read: allow
      create: allow
      edit: allow
    ~/notes/team:
      read: allow
```

- What is not listed is denied, whether a vault or an action.
- A vault inside a listed one has the rules of the nearest listed path above it.
- **A vault may set limits of its own**, and the stricter of the two applies:

  ```yaml
  # .ofl/config.yaml
  agents:
    delete: deny
    verify: always
  ```

  The limits of an outer vault hold in the vaults inside it, even with `inherit: false`.

- `ofl`'s own configuration is never changed by an agent: `config set`, and adding templates, are
  refused. `ofl init` is not.

### Setting it in the TUI

The config screen (`Space ,`) has three sections for the vault it shows:

| Section           | File                  | What it sets                                                   |
| ----------------- | --------------------- | -------------------------------------------------------------- |
| Agents            | the vault's           | `verify`: when what an agent saved needs verifying             |
| Agent limits      | the vault's           | the most an agent may be allowed per action, whoever allows it |
| Agent permissions | yours (`~/.config/…`) | what you allow agents in this vault, per action                |

`Enter` on a row chooses `allow`, `review` or `deny`. A permission marked `default` is a built-in
rule, and one marked `inherited` comes from a vault around this one that the file lists.

- **The first permission you change adds the `agents` section,** and the screen asks first: from then
  on agents reach only the vaults it lists. The vault is written with the built-in rules it had, so
  only what you changed changes.
- A vault inside a listed one gets rules of its own when you change one there, starting from those
  that applied; the screen asks first.
- Only the `agents` section of your file is written. The rest stays byte for byte, and a change that
  would lose a comment is refused.
- The limits are also `ofl config set agents.delete deny`. The permissions have no command yet.

What is refused is the error `FORBIDDEN`, exit code `8`, with the vault, the action and the actor in
`details`. Retrying does not help. A vault the agent may not read is left out of a scope like one
that does not open; asked for by its path, or when it is the only one, the answer is `FORBIDDEN`.

`ofl scope show --json` lists the vaults the agent reaches, each with its `description` and
`permissions`, so that it need not find out by trying.

## 3. Which vault it writes to

The first that applies:

1. The vault named in the command: `--in <name>`, or `--vault <path>` for one outside the scope.
2. `OFL_VAULT`.
3. The vault around the working directory.
4. None. Outside every vault the scope is all the vaults listed for agents, and a write without
   `--in` is a `USAGE` error whose `details.choices` names each vault with its `description`. The
   agent takes the one that clearly fits, or asks.

Give each vault a line that says what it is for:

```sh
ofl config set vault.description 'Notes on client work; one entry per meeting or decision'
```

## 4. Writing

```sh
# A new entry, with its text from a file or from standard input.
echo 'What we found.' | ofl capture --title 'Further study' --body-file - --json

# The whole text of an entry, for the version that was read.
ofl show <id> --json          # gives `version`
ofl write <id> --expect <version> --body-file new.md --json

# More text at the end.
ofl append <id> --body-file more.md --json
```

- `--body-file` takes Markdown without frontmatter. In `capture` it goes where the template says
  `{{body}}`, else after what the template renders.
- `write` and `append` never touch the frontmatter. The other commands (`link`, `bind`, `classify`
  and the plugins' own) change one thing each, as they do for a person.
- `write` requires `--expect`. If the entry changed since it was read, the answer is `CONFLICT`
  (exit `5`): read it again and decide anew. Nothing is merged and nothing blocks
  ([0011](./decisions/0011-concurrent-instances.md)).
- Every command takes `--dry-run` where a person's does, and prints the diff.

**Every change is recorded.** In a vault with history, an agent's write is recorded as a revision of
that entry: `note: edit <path> (<actor>)`. If the entry had changes not yet recorded, they are
recorded first as a revision of their own, so the agent is not credited with them. If that cannot be
recorded, nothing is written. Pushing a revision is `publish`.

## 5. Verifying what an agent saved

An entry an agent saved is unverified until a person verifies it. The mark is one line of
frontmatter, written with the agent's change:

```yaml
verified: false
```

The vault that owns the entry sets when it applies. An inner vault inherits the policy and may set
its own.

| `agents.verify`    | Agent captures an entry | Agent edits a verified entry |
| ------------------ | ----------------------- | ---------------------------- |
| `always` (default) | unverified              | unverified again             |
| `on-creation`      | unverified              | stays verified               |
| `never`            | not tracked             | not tracked                  |

```sh
ofl list --unverified          # everything still to check, in every vault of the scope
ofl verify <id>                # removes the mark; in a vault with history, records a revision
ofl verify <id> --expect <version>   # refused with CONFLICT if the entry changed since it was read
```

Only a person verifies: for an agent `verify` is `FORBIDDEN`. Nothing waits on verification, and the
agent carries on.

## 6. Not there yet

- `review`: a change that stays pending until a person accepts it.
- `authors` and `contributors` in the frontmatter, and the actor on a revision other than in its
  message ([0012](./decisions/0012-agents-and-attribution.md)).
- A view of the unverified entries in the TUI, and a key to verify one there.
- `ofl config set` for the permissions in the user's file; the config screen sets them.
- Templates that say what an entry must contain ([0015](./decisions/0015-templates-that-guide.md)),
  and a skill file.
- An MCP server, for agents that cannot run commands.
