# OpenFormLink (`ofl`)

Local-first, Git-native knowledge management for the terminal: a CLI for scripts and agents, and
a TUI for reading, linking and editing notes. Notes are Markdown files with YAML frontmatter in
a directory you own; a SQLite index is derived from them and can be rebuilt at any time; history
is your Git repository.

## Install

`ofl` ships as a single executable that needs no Node or Bun installed. Only `git` must be on
your `PATH` for history and `snapshot`, and an editor (`$VISUAL`/`$EDITOR`) for `edit`.

Pick the file for your machine from `release/` (after `bun run compile:all`, see below):

| Machine             | File                       |
| ------------------- | -------------------------- |
| Linux x64           | `release/ofl-linux-x64`    |
| Linux arm64         | `release/ofl-linux-arm64`  |
| macOS Apple Silicon | `release/ofl-darwin-arm64` |
| macOS Intel         | `release/ofl-darwin-x64`   |

Run it in place, or put it on your `PATH` as `ofl`:

```bash
./release/ofl-linux-x64 --version
install -m 755 release/ofl-linux-x64 ~/.local/bin/ofl
ofl --help
```

On macOS the binaries are not signed. After copying one over, mark it executable and clear the
quarantine flag if Gatekeeper refuses it:

```bash
chmod +x ofl
xattr -d com.apple.quarantine ofl
```

## Quick start

```bash
mkdir ~/wiki && cd ~/wiki
ofl                           # no vault here yet: sets one up, then opens it
```

In a directory without a vault, `ofl` asks for a name, where notes go, how ids are made, which
plugins and starter templates to add, and whether to create a Git repository (which enables
history, diff and snapshot). Nothing is written until you confirm the review. The same from a
script:

```bash
git init
ofl init --name wiki --plugins todos --templates meeting,daily
ofl capture --title "First note"
```

Inside the TUI: `j`/`k` move, `Enter` opens an entry, `/` searches, `c` captures, `Space` opens
the command menu, `Esc` goes back and `q` quits. In an entry: vim motions (`hjkl`, `w`/`b`/`e`),
`i`/`a` insert a reference, `v` selects text to turn into a reference, `x` unlinks the
reference under the cursor, `o` opens the file in your editor, `s` snapshots a revision to git
and `H` shows the history. `Space ,` opens the configuration from any screen; `ofl config show`,
`set` and `unset` do the same from the shell. See [docs/configuration.md](docs/configuration.md).

From a script or an agent, every command takes `--json` and reports failures with a stable exit
code (`ofl capabilities --json` lists the commands, flags and codes):

```bash
ofl list --json
ofl search kumquat --json
ofl show "first note" --json
ofl classify "first note" todo        # file a raw capture under a type (--clear sends it back to the inbox)
ofl snapshot "first note" -m "first words"
```

Several vaults can be read together: pass `--vault <path>` more than once, or define named scopes
in `$XDG_CONFIG_HOME/ofl/config.yaml` and select one with `--scope <name>`.

## Publishing

Only notes marked `visibility: public` are ever eligible to publish (the default is `private`).
Declare named **publications** in `.ofl/config.yaml`, each pointing at a **destination**:

```yaml
publications:
  site:
    destination: { kind: html, layout: directory } # or: destination: markdown
    output: ./dist
    include: ['docs/**']
    references: fail # fail | strip-to-label | keep-id
  blog:
    destination: { kind: astro, theme: modular } # Markdown into an Astro content collection
    output: ../my-site
    include: ['posts/**']
    references: strip-to-label
```

```bash
ofl publish                 # list the configured publications
ofl publish site --dry-run  # print the plan (routes, exclusions, reference violations); write nothing
ofl publish site            # write it; source notes are never modified
```

An Astro site of your own needs no plugin: declare its collections, required fields and frontmatter
mapping in `.ofl/astro-themes/<name>/theme.yaml` and use `theme: <name>` (see
`docs/configuration.md`).

To hand publishing to CI, cut a release instead of publishing locally:

```bash
ofl release site            # annotated tag release/site/20261123T143200Z on HEAD, pushed to the remote
ofl release site --dry-run  # print the tag; create and push nothing
ofl release site --no-push  # tag only
```

The name must be a publication in `.ofl/config.yaml`. `release` writes no publication itself: a
workflow triggered by `release/**` tags runs `ofl publish <name>` on the tagged commit. Uncommitted
changes are not part of a release (the command says so when the vault has any).

References between published notes become real links; a reference to an excluded or missing note is
handled by the publication's `references` policy. Every publication also emits a `manifest.json`.

## Build from source

Requirements: Node ≥ 24 and Bun ≥ 1.4 (both pinned in `mise.toml`; `mise install` provides them).

```bash
bun install                   # dependencies, from bun.lock
bun run check                 # lint, format, typecheck, tests
bun run build && node bin/ofl --version   # the Node build in dist/
bun run compile               # executable for this machine → release/
bun run compile:all           # Linux and macOS, x64 and arm64
```

`bun run test` includes a smoke test of the compiled binary for the current machine; it is
skipped until `bun run compile` has run.

## Continuous integration

`.github/workflows/ci.yml` validates every pull request and every push to `main`. It installs the
Node and Bun versions pinned in `mise.toml`, installs dependencies from the frozen `bun.lock`, and
then runs the same commands you run locally:

```bash
bun install --frozen-lockfile   # dependencies, without touching bun.lock
bun run compile                 # host binary first, so the smoke tests below run
bun run check                   # lint, format check, typecheck, tests (incl. the binary smoke test)
bun run build                   # the Node build in dist/
```

The host executable is compiled before `bun run check` so the compiled-binary smoke test is
exercised rather than skipped, and the suite still runs only once. The workflow has read-only
repository permissions and performs no publishing, deployment, or writes back to the repository; a
failing step fails the run.

## Releasing

`.github/workflows/release.yml` publishes a GitHub release when a version tag is pushed. Bump
`version` in `package.json` and `OFL_VERSION` in `src/domain/version.ts` together (a test keeps them
equal), merge that to `main`, then tag the merged commit:

```bash
git tag -a v0.2.0 -m v0.2.0
git push origin v0.2.0
```

The workflow refuses a tag that does not match `package.json`, runs `bun run check`, compiles the
four executables, and attaches them to a release with generated notes. Only `v*` tags trigger it;
`release/**` tags are vault publications cut by `ofl release`.

## Documentation

- `docs/architecture.md`: layers, domain model, ports, TUI and CLI contracts.
- `docs/plugins.md`: writing a plugin (panels, commands, fields, chords).
- `docs/agents.md`: how an agent identifies itself, what it may do, and how its entries are verified.
- `docs/decisions/`: architecture decision records.
- `docs/plan.md`: milestones and their status.
