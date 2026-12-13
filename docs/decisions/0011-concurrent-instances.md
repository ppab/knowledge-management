# 0011 — Several instances on one vault

Date: 2026-12-13 · Status: accepted (step 1 implemented) · issue
[#2](https://github.com/ppab/openformlink/issues/2) · replaces the approach of PR
[#8](https://github.com/ppab/openformlink/pull/8)

## Context

People and agents run `ofl` in several terminals on the same vault. Each run is its own process, so
two of them can read one entry and both try to write it.

When this was decided, `EntryStore.write` compared `expectedVersion` before it staged the temporary
file. A change made between that check and the rename was overwritten without notice. `delete` had the
same gap between its check and the unlink. [0010](./0010-settings-catalog-and-config-writes.md) measured the equivalent gap
for the configuration file: two processes in a tight loop lost 9 of 512 writes reported as saved.

Neovim has the same situation. Its instances share nothing: a swap file warns that a file is already
open, and a save checks whether the file changed and asks the person. An agent cannot answer a prompt.

## Decision

- **An open entry is never locked.** Any number of instances read and browse freely. An idle TUI does
  not hold up anyone.
- **A write that lost the race returns `CONFLICT`** and changes nothing. The caller reads the entry
  again and decides whether to retry. `ofl` does not merge, prompt or overwrite.
- **The version is compared immediately before the file is replaced or removed,** after the new content
  is staged.
- **Cooperating writers take turns only for that last step.** First within one process, then between
  `ofl` processes. `write` and `delete` follow the same rule.

## Delivery

1. **Done in [#25](https://github.com/ppab/openformlink/pull/25):** the comparison right before the last
   step, for `write` and `delete`, and turns within one process. PR #8 also gated the TUI during an
   editor session. That was dropped: the TUI is unmounted while the editor runs.
2. A lock between processes, in a separate change.

## Consequences

- An editor or any other program does not take our lock. A moment remains between the comparison and
  the rename in which its write can be lost. The documentation says so and claims no more.
- Callers need the version they read. The CLI prints it in `show --json` but no command accepts one
  yet; [0012](./0012-agents-and-attribution.md) adds that.

## Open

- **How the lock between processes works.** Proposed: a small SQLite file used only for locking, one
  per vault, because the operating system releases its locks when a process dies. To be checked: vaults
  on network file systems.
- Whether the writes to `.ofl/config.yaml` take the same lock.
