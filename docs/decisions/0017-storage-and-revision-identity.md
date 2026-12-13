# 0017 — Entry storage, revision identity and optional history

Date: 2026-12-13 · Status: accepted (design)

## Context

Authors and agents edit Markdown. A vault may eventually keep entries on another
machine while retaining the same editing and verification workflow. The application
needs to detect stale edits even when the vault keeps no previous copies.

## Decision

Keep Markdown as the MVP editing format and filesystem storage as the default.
Keep domain concepts independent of the storage representation. An adapter
may later reconstruct Markdown from structured data. Derived indexes can be
rebuilt from entries.

Use the existing `EntryStore` port for current content. The owning vault
([0014](./0014-nested-vaults.md)) selects its storage adapter. Route listing,
reading, writing and deletion through the same authoritative store. Preserve
vault-relative paths and expected-version conflict checks across adapters.

Every saved entry has a current revision identifier. The existing content hash
identifies content, so restoring identical text can yield the same identifier.
Keep verification ([0016](./0016-verifying-agent-entries.md)) independent of Git commits.

History retention is configurable per vault. Git is the MVP history provider.
A single adapter may implement both storage and history when it can commit
them together. With separate providers, a successful write alone cannot confirm
that history was recorded. Recovery after a partial failure remains open.

## Consequences and future work

A first remote experiment can keep vault configuration, templates and the
local search index on disk. Test round trips, stale writes, deletion, index
refresh and ambiguous network failures before enabling remote storage.
A remote primary requires connectivity unless a separate offline sync
protocol is implemented.

S3, PostgreSQL and an optional paid OpenForm Cloud service accessed through
an account are future adapter candidates. The MVP requires no hosted account.
Provider configuration, credentials and offline synchronization remain open.
