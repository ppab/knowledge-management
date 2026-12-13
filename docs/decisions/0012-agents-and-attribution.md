# 0012 — Agents as writers, and who wrote what

Date: 2026-12-13 · Status: accepted (not implemented) · follows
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
whether each action there is allowed, held for review or denied.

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

### Each vault decides which saved entries need a person's review

For the MVP, the vault that owns the entry ([0014](./0014-nested-vaults.md)) sets the review
policy. A nested vault has its own policy and pending list. The same boundary applies to vault
limits on agent access ([0013](./0013-agent-access-to-vaults.md)). Publishing rules can follow later.

Permissions apply first. A denied write changes nothing. A write held by `review` under 0013
still waits for acceptance before it reaches the entry. The policy below covers agent writes
that can be saved immediately. It never grants permission to write or publish.

| Vault policy | When a saved entry needs review |
| --- | --- |
| Always | On creation and after every agent edit, even if a person created or already reviewed the entry. |
| On creation | When an agent creates the entry. Later edits do not reopen a completed review. |
| Never | Agent writes are approved automatically. |

Keep review state in the entry's frontmatter, separate from authors and contributors. An edit
to a pending entry keeps it pending. A person marks the version they read as reviewed. If it
has changed, return `CONFLICT` and keep the newer version pending. Reviewing an entry preserves
the original attribution. Automatic approval does not imply that a person read the entry.

Generate `pending-reviews.md` automatically from that vault's frontmatter. Link to each pending
entry once and remove its link when reviewed. Exclude the index itself. Rebuilding the index
must recover the same list without relying on its previous contents.

The MVP needs only this index. General query-based indexes, expanded IAM and changes to
atomicity are deferred. The initial policy for an unconfigured vault remains open.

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

1. Attribution and `user.name`.
2. Per-vault review of saved entries and the pending index. Writing from the CLI, with the permissions of [0013](./0013-agent-access-to-vaults.md) as `allow`
   and `deny`.
3. Templates that guide ([0015](./0015-templates-that-guide.md)) and a skill file that teaches an agent
   to read, write and handle `CONFLICT`.
4. `review`: holding a change until a person accepts it.
5. The MCP server.

## Open

- **Command names.** Proposed: `capture --body-file -`, `write <id> --expect <version> --body-file -`
  (the version is required) and `append <id> --body-file -`.
- **How an agent identifies itself.** Proposed: `OFL_ACTOR`, with the model and session beside it.
- **Publishing.** Proposed: agent names are left out of published output unless asked for.
- **Changes held for review:** where they are stored and how they are reviewed. Proposed: `ofl review`
  lists them. One made against an older version is a `CONFLICT`, and an accepted one records both the
  agent and who accepted it.
