# 0012 — Agents as writers, and who wrote what

Date: 2026-12-13 · Status: accepted (writing from the CLI implemented; attribution not yet) · follows
[0010](./0010-settings-catalog-and-config-writes.md), [0011](./0011-concurrent-instances.md) ·
permissions: [0013](./0013-agent-access-to-vaults.md)

## Context

An agent can find and read entries with `--json` and branch on stable exit codes. It cannot write
text: `capture` takes a title and template variables but no body, `edit` opens an editor, and no command
accepts the version the agent read. An agent that wants to change an entry edits the file itself, which
skips conflict detection.

Nothing records that an agent made a change. `Revision.author` exists, but comes from Git, and Git may
not stay the only place where history is kept.

## Decision

### The shell first, then MCP

Agents that can run commands come first. An MCP server follows once that is solid, for agents that
cannot. Both call the same use cases, so the rules here hold for both.

### What agents may do is set per vault and per action

[0013](./0013-agent-access-to-vaults.md) defines the permissions: which vaults an agent reaches, and
whether each action there is allowed, requires review or is denied.

### Attribution does not depend on Git

**The frontmatter holds who.** It travels with the file, whatever stores the history:

```yaml
authors: [jose]
contributors: [claude-code]
```

- `authors` is who created the entry, a person or an agent.
- `contributors` is everyone else who changed it through `ofl`. A name is added once, on the first
  change, in the same write as that change.

**The revision history holds who, what and when.** The actor, and the model and session when the agent
gives them, are part of the domain's `Revision`. Each provider stores them its own way: trailers on a
Git commit, columns in a database. The frontmatter is not a change log, which would grow with every edit
and cause merge conflicts.

Attribution is not a setting: it is always recorded for whoever is identified.

### What an agent saved is marked until a person verifies it

[0016](./0016-verifying-agent-entries.md) defines it: an entry an agent saved is unverified until a
person verifies it, and each vault sets when that applies. Verifying never changes `authors` or
`contributors`.

### A person's name is a user setting

`user.name` in `~/.config/ofl/config.yaml`, once per person and for all vaults. It does not go in the
vault's configuration, which may be shared. It is edited in the User section of the config screen and
with `ofl config set --user user.name <name>`, through the same validation and write.

Without a name `ofl` works as before and leaves the person out. It does not guess one from Git or the
system account.

## Consequences

- The user configuration becomes writable. [0010](./0010-settings-catalog-and-config-writes.md) left
  that out because no user setting was in the catalog; `user.name` is the first.
- Changes made outside `ofl`, including in an external editor, do not update `contributors`.
- Without a history provider, an entry says who contributed but not what each one changed.

## Delivery

After the two steps of [0011](./0011-concurrent-instances.md) and the first of
[0014](./0014-nested-vaults.md):

1. Attribution and `user.name`. Not done yet: step 2 was built first, and names the agent in the
   message of the revision it records.
2. **Done:** writing from the CLI, with the permissions of
   [0013](./0013-agent-access-to-vaults.md) as `allow` and `deny`, and verifying what agents saved
   ([0016](./0016-verifying-agent-entries.md)). See [agents.md](../agents.md).
3. Templates that guide ([0015](./0015-templates-that-guide.md)) and a skill file that teaches an agent
   to read, write and handle `CONFLICT`.
4. `review`: a change stays pending until a person accepts it.
5. The MCP server.

## Open

- **The model and session of an agent,** beside its name. The name is `OFL_ACTOR`, and the commands
  are `capture --body-file -`, `write <id> --expect <version> --body-file -` (the version is
  required) and `append <id> --body-file -`.
- **Publishing.** Proposed: agent names are left out of published output unless asked for.
- **Pending changes:** where they are stored and how they are reviewed. Proposed: under `.ofl/`, outside
  the entries, and `ofl review` lists them. One made against an older version is a `CONFLICT`, and an accepted one records both the
  agent and who accepted it.
