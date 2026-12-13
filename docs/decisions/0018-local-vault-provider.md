# 0018 — Local vault as the reference provider

Date: 2026-12-13 · Status: accepted (contract formalization pending)

## Decision

Use `LocalVaultProvider` as the proposed name for the MVP composition of
existing [application ports](../../src/application/ports.ts). It supplies
adapters for one vault. Application use cases coordinate their operations.

| Responsibility       | Existing port                   | Local default               |
| -------------------- | ------------------------------- | --------------------------- |
| Current entries      | EntryStore                      | Markdown files on disk      |
| Optional history     | RevisionProvider                | Git when history is enabled |
| Derived search index | EntryIndexProvider / EntryIndex | Local SQLite cache          |

Under [0017](./0017-storage-and-revision-identity.md), a saved entry carries
a version even without Git. Saving and recording a snapshot are distinct.
Keep [initialization](../configuration.md) unchanged. The wizard can offer
Git initialization and `ofl init` never runs `git init`.

## Implementation tasks

- [ ] Locate the existing dependency wiring and expose the local composition
      there. Verify entry operations go through EntryStore.
- [ ] Create reusable contract tests per port and run them against local
      adapters first. Separate Git-specific behavior from shared guarantees.
- [ ] Test creation, round trips, listing, stale writes and deletion with
      history disabled. Verify a save returns a version without a commit.
- [ ] Test explicit snapshots, reading prior revisions and isolation of
      unrelated changes. Verify a failed push preserves a recorded snapshot.
- [ ] Rebuild SQLite from Markdown and compare search results.
- [ ] Inject failures in the application coordinator. A rejected write must
      not trigger downstream updates. Report a saved entry separately from
      a failed index refresh or requested snapshot. Define safe retries
      when the file changes before recovery.

Remote adapters and cross-provider recovery protocols remain future work.
