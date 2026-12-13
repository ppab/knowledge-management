# 0016 — Reviewing saved agent contributions by vault

Date: 2026-12-13 · Status: accepted (not implemented)

## Context

After a conversation, I ask an agent to save a draft so I can read it later. I want one place
to find everything I still need to check. Once I review a draft, it should leave that list
while keeping the record of who wrote it.

## Decision

**The vault is the unit of configuration and governance.** The vault that owns an entry
under [0014](./0014-nested-vaults.md) determines its review policy, even when the entry is
opened from an outer vault. The same boundary applies to authorization and future publishing
rules. Inherited restrictions on agent access still apply.

**Check permission first.** Under [0013](./0013-agent-access-to-vaults.md), a denied change
cannot be saved and a held proposal must wait for approval. Neither creates a pending entry
in this index. The following policy applies to saved content and grants no permissions.

| Vault policy | Agent creates an entry | Agent edits a reviewed entry |
| ------------ | ---------------------- | ---------------------------- |
| Always       | Pending                | Pending again                |
| On Creation  | Pending                | Automatically approved       |
| Never        | Automatically approved | Automatically approved       |

Under Always, an agent editing a human-authored entry also triggers review. Under On Creation,
editing a draft still awaiting its first review leaves it pending. Repeated edits produce one
item for the latest version.

**Attribution survives review.** Keep the authors and contributors defined in
[0012](./0012-agents-and-attribution.md) under every policy. Record pending status separately
in the entry's frontmatter. A person marks the version they read as reviewed. If the entry
has changed, return `CONFLICT` under [0011](./0011-concurrent-instances.md) and leave the
newer version untouched.

## Pending reviews index

Generate `pending-reviews.md` automatically from entry metadata. Link to each pending entry
once and identify its owning vault. Respect vault visibility when collecting entries and
avoid exposing restricted titles or links through a shared index. Exclude the index itself.

Reviewing the current version removes the link on regeneration. Deleting the index loses
no review state. Rebuilding it from the same entries yields the same pending list.

## MVP and open questions

The MVP covers the three policies, version-aware review and this one generated index.
General query-based indexes, broader IAM and atomicity across Markdown and Git are separate
follow-ups.

- Which policy applies when a vault has no explicit or inherited setting?
- How should the configuration and frontmatter fields be named?
- When a person accepts a held proposal, does that also count as reviewing the saved content?
