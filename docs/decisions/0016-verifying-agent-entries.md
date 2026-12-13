# 0016 — Verifying what agents saved

Date: 2026-12-13 · Status: accepted (implemented in the CLI) · follows
[0012](./0012-agents-and-attribution.md), [0013](./0013-agent-access-to-vaults.md),
[0014](./0014-nested-vaults.md)

## Context

After a conversation, I ask an agent to save a draft so I can read it later. I want one place
to find everything I still need to check. Once I have checked a draft, it should leave that list
while keeping the record of who wrote it.

This is not authorization. Under [0013](./0013-agent-access-to-vaults.md) a change that requires
`review` is _pending_ and does not reach the entry until a person accepts it. Verification is about
what was already saved: nothing waits on it, and the agent carries on.

## Decision

### An entry an agent saved is unverified until a person verifies it

The vault that owns the entry ([0014](./0014-nested-vaults.md)) sets the policy, even when the entry
is opened from an outer vault:

```yaml
# .ofl/config.yaml
agents:
  verify: always # always | on-creation | never
```

| Policy        | Agent captures an entry | Agent edits a verified entry |
| ------------- | ----------------------- | ---------------------------- |
| `always`      | unverified              | unverified again             |
| `on-creation` | unverified              | stays verified               |
| `never`       | not tracked             | not tracked                  |

- Under `always`, an agent's edit of an entry a person wrote also makes it unverified.
- An edit to an unverified entry leaves it unverified, under every policy. Repeated edits make one
  item, for the latest version.
- `never` does not mean that a person read the entry. It means the vault does not keep track.
- **Without a setting the policy is `always`.**
- **An inner vault inherits the policy and may set its own,** stricter or looser, like any other
  setting. Unlike the limits of 0013 it grants nothing, so there is nothing to escape.

Permissions come first. A denied change saves nothing and a pending change is not yet saved, so
neither makes an entry unverified.

### The state is in the entry

```yaml
verified: false
```

The line is written with the agent's change and removed when a person verifies the entry. An entry
without it needs no attention. It travels with the file, like `authors` and `contributors`
([0012](./0012-agents-and-attribution.md)), and verifying never changes those two.

Verifying is a write like any other:

- A person verifies the version they read. If the entry has changed since, it is a `CONFLICT`
  ([0011](./0011-concurrent-instances.md)) and the newer version stays unverified.
- It gives the entry a new version. A writer that read the entry before it was verified gets
  `CONFLICT` and reads it again.
- In a vault with history it records a revision that names who verified. Without history, nothing
  says who did.

### The list is a query, not a file

The unverified entries are listed from the index, which already holds every entry's frontmatter:
`ofl list --unverified`, with `--json` for agents, and a view in the TUI. From an outer vault or a
scope the list covers every vault, each entry with its vault.

No Markdown file is generated. One would change with every save and conflict between branches, be
listed and searched as an entry, give every unverified entry a backlink that `delete` refuses to
break, and go stale after an edit made outside `ofl`.

## MVP

The three policies, verifying a version, and the list. Permissions per agent, and writing an entry and
its revision as one step, are separate follow-ups.

## Open

- **Accepting a pending change.** Proposed: it also verifies that version, since the person has just
  read what was saved.
- **The TUI.** A view of the unverified entries and a key to verify one. The names are settled:
  `agents.verify` in the configuration, `verified` in the frontmatter, `ofl verify <id>` and
  `ofl list --unverified`.
- **Who verified.** The revision says that the entry was verified, not by whom, until a person has a
  name ([0012](./0012-agents-and-attribution.md)).
- **A policy that inner vaults cannot loosen.** Not needed now. If shared vaults need to enforce
  verification, an inner vault could be limited to a stricter policy than the outer one, as with the
  limits of 0013.
