import type { Actor, AgentAction, AgentRules, Permission } from '../domain/agents/permissions.js';
import type { AppError } from '../domain/errors.js';
import type { UniqueSource } from '../domain/identity/identity.js';
import type { Heading, AnyEntry } from '../domain/entry/entry.js';
import type { AnySummary, EntrySummary } from '../domain/entry/summary.js';
import type { Reference } from '../domain/reference/reference.js';
import type { Result } from '../domain/result.js';
import type { Revision, RevisionStatus } from '../domain/revision/revision.js';
import type { RenderedLine } from '../domain/text/rendered.js';
import type { SourceRange } from '../domain/text/text-edit.js';
import type { VaultConfig } from '../domain/vault/vault.js';
import type { StarterSource } from './templates/starters.js';

/*
 * Ports: what the application needs from the outside world. Infrastructure implements them;
 * tests substitute in-memory fakes (test/fakes). Paths handed to ports are vault-relative POSIX
 * paths already normalized by the domain; `root` is the vault's absolute directory.
 */

export interface Clock {
  now(): Date;
}

/**
 * One edit of a configuration file, as plain data. `key` is the dotted path in the file: the
 * section, then the name in it, which may itself hold dots (`plugins.<name>`).
 */
export type ConfigChange =
  | { readonly key: string; readonly value: unknown }
  /** Removes the key, and its section when nothing is left in it. */
  | { readonly key: string; readonly unset: true };

export interface ConfigUpdate {
  /** The configuration the file holds now; `astroThemes` is not part of that file. */
  readonly config: VaultConfig;
  /** `false` when the changes left the file as it was. */
  readonly written: boolean;
}

/** What a directory holds, hidden files and `node_modules` aside, as far as it was looked at. */
export interface DirectorySurvey {
  /** Markdown files anywhere in it. */
  readonly markdown: number;
  /** There is a file that is not Markdown. */
  readonly others: boolean;
  /** Not all of it was looked at, so `markdown` is a lower bound and `others` may be missing. */
  readonly partial: boolean;
  /** The directories right under it, links to one included, by name, each with its own count. */
  readonly directories: readonly {
    readonly name: string;
    readonly markdown: number;
    readonly partial: boolean;
  }[];
}

export interface VaultRepository {
  /** Nearest directory at or above `cwd` that contains `.ofl/config.yaml`, or `null`. */
  findNearest(cwd: string): Promise<string | null>;
  exists(root: string): Promise<boolean>;
  /** `root` with symlinks resolved, or `root` itself when it cannot be resolved. */
  realRoot(root: string): Promise<string>;
  load(root: string): Promise<Result<VaultConfig, AppError>>;
  /**
   * The vaults directly inside the one at `root`, as sorted paths relative to it: those with no
   * other vault in between. One under a path that `exclude` matches, or under a directory whose
   * name starts with a dot, is not looked for.
   */
  inner(root: string, exclude: readonly string[]): Promise<string[]>;
  /**
   * Looks at a directory that may become a vault. Bounded in depth and in entries read, and no
   * link to a directory is followed, so it answers soon in a tree of any size. `NOT_FOUND` when
   * there is no such directory.
   */
  survey(dir: string): Promise<Result<DirectorySurvey, AppError>>;
  /**
   * Creates `.ofl/` (config, templates/, snippets/, cache/.gitignore) and the notes directory under
   * `root`. What is already there stays, and what a failed attempt made is removed again.
   */
  create(root: string, config: VaultConfig): Promise<Result<void, AppError>>;
  /**
   * Applies `changes` to the configuration file, all or none, keeping its comments and order, and
   * its formatting wherever the changed text can be replaced in place. A result that is not a valid
   * configuration is `VALIDATION`, and a file that changed while it was being edited `CONFLICT`;
   * either leaves the file untouched. Other `ofl` processes wait for the replacement; a program
   * that is not `ofl` can still write between the last check and the rename, and that is lost.
   */
  update(root: string, changes: readonly ConfigChange[]): Promise<Result<ConfigUpdate, AppError>>;
}

/** A file's cheap fingerprint; a change in either means the content must be re-read. */
export interface EntryFile {
  readonly path: string;
  readonly mtime: number;
  readonly size: number;
  /**
   * Opaque key identifying the file's physical target: a normalized real path (symlinks in the
   * path resolved), so two vault paths that resolve to the same file share it. It identifies
   * symlink aliases, not hard links. Absent when the target cannot be resolved (a missing or
   * dangling path), in which case the path is its own identity. Computed by the filesystem
   * adapter — the application groups and selects by it without touching the filesystem.
   */
  readonly physicalKey?: string;
}

export interface EntryDocument extends EntryFile {
  readonly source: string;
  /** Content hash; compare with `WriteOptions.expectedVersion` to detect concurrent edits. */
  readonly version: string;
}

export interface WriteOptions {
  /** Refuse with `CONFLICT` if the file's current version differs. */
  readonly expectedVersion?: string;
  /** Refuse with `CONFLICT` if the file already exists. */
  readonly createOnly?: boolean;
}

export interface DeleteOptions {
  /** Refuse with `CONFLICT` if the file's current version differs (it changed since it was read). */
  readonly expectedVersion?: string;
}

/** What a write stored. */
export interface Written {
  readonly version: string;
  /** The text stored, when it is not the text given: an agent's entry is marked unverified. */
  readonly source?: string;
}

export interface EntryStore {
  list(root: string, include: readonly string[], exclude: readonly string[]): Promise<EntryFile[]>;
  read(root: string, path: string): Promise<Result<EntryDocument, AppError>>;
  write(
    root: string,
    path: string,
    source: string,
    options?: WriteOptions,
  ): Promise<Result<Written, AppError>>;
  /** Removes the file at `path`; `NOT_FOUND` when it is already gone. */
  delete(root: string, path: string, options?: DeleteOptions): Promise<Result<void, AppError>>;
}

export interface ParsedMarkdown {
  readonly headings: readonly Heading[];
  readonly references: readonly Reference[];
  /** Prose spans (mdast `text` nodes); the only places selections and references may live. */
  readonly textSpans: readonly SourceRange[];
}

export interface RenderOptions {
  /** Columns available for text; `0` or less disables wrapping. */
  readonly width: number;
  /** Display text for the `index`-th reference (default: its label, else its target). */
  readonly referenceText?: (reference: Reference, index: number) => string;
}

export interface MarkdownParser {
  /** Parses `source` from `bodyStart` on; all ranges are absolute offsets into `source`. */
  parse(source: string, bodyStart: number): ParsedMarkdown;
  /**
   * The body as terminal lines. Every span that carries `source` shows exactly that slice of
   * `source`; references are numbered in the order `parse` reports them.
   */
  render(source: string, bodyStart: number, options: RenderOptions): RenderedLine[];
  /** GFM Markdown → an HTML fragment (no document wrapper); raw HTML passes through verbatim. */
  toHtml(markdown: string): string;
}

/**
 * Writes files a publication produces. `dir` is an absolute output directory; `path` is a
 * relative POSIX path the domain has already validated as inside it. Creates parent directories
 * and writes atomically; it never reads, lists or deletes.
 */
export interface OutputStore {
  write(dir: string, path: string, content: string): Promise<Result<void, AppError>>;
}

/*
 * Interface-level ports: what the CLI's `edit` and the TUI need from the system beyond the
 * application's use cases. They are not part of `AppDeps` because no use case depends on them.
 */

export interface EditorOptions {
  /** The vault's configured editor command; the adapter falls back to the environment. */
  readonly command?: string;
}

export interface ExternalEditor {
  /** Runs the editor on `file` (absolute path) and resolves when it exits. */
  open(file: string, options?: EditorOptions): Promise<Result<void, AppError>>;
}

export interface FileChange {
  readonly root: string;
  /** Vault-relative POSIX path of a Markdown file that was added, changed or removed. */
  readonly path: string;
}

export interface FileWatcher {
  /**
   * Reports note file changes under `roots`, batched per tick; resolves to the function that
   * stops watching. Nothing under `.ofl/` or any other dot directory is ever reported.
   */
  watch(
    roots: readonly string[],
    onChange: (changes: readonly FileChange[]) => void,
  ): Promise<() => Promise<void>>;
}

export interface FrontmatterUpdate {
  /** Applied to every string scalar before the structural changes. */
  readonly mapStrings?: (value: string) => string;
  readonly remove?: readonly string[];
  readonly set?: Readonly<Record<string, unknown>>;
  readonly setIfMissing?: Readonly<Record<string, unknown>>;
}

export interface FrontmatterCodec {
  /** `{}` for empty text; `VALIDATION` if the YAML is invalid or not a mapping. */
  parse(yaml: string): Result<Record<string, unknown>, AppError>;
  /** Returns YAML text ending in a newline, preserving comments, order and unknown keys. */
  update(yaml: string, update: FrontmatterUpdate): Result<string, AppError>;
}

/*
 * Revisions of one file at a time. A vault that no provider holds is not an error: `status`
 * answers `unversioned`, `list` is empty, and only `read`/`record` refuse (`UNAVAILABLE`).
 */
export interface RevisionProvider {
  /** Whether `dir` is in a repository, at its top or anywhere below. */
  isRepository(dir: string): Promise<Result<boolean, AppError>>;
  /** Makes `dir` a repository of its own, with nothing recorded. */
  init(dir: string): Promise<Result<void, AppError>>;
  status(root: string, path: string): Promise<Result<RevisionStatus, AppError>>;
  /** Newest first, following renames; `[]` when nothing was recorded. */
  list(root: string, path: string): Promise<Result<Revision[], AppError>>;
  /** The file's content at `revision` (taken from `list`, so its path is the right one). */
  read(root: string, revision: Revision): Promise<Result<string, AppError>>;
  /**
   * Records the working file as a new revision and returns it. Only `path` is recorded; other
   * pending changes in the repository stay as they are. A provider hook that refuses the
   * revision surfaces as `INTERNAL` with the hook's output in `details`.
   */
  record(root: string, path: string, message: string): Promise<Result<Revision, AppError>>;
  /**
   * Sends the recorded revisions of the checked-out branch wherever the provider's own
   * configuration says they go. A refusal surfaces as `INTERNAL` with the provider's output.
   */
  push(root: string): Promise<Result<void, AppError>>;
}

/** Where a release would be cut: the checked-out commit of the repository holding a vault. */
export interface ReleaseHead {
  readonly commit: string;
  /** The vault has changes the commit does not hold; a release leaves them behind. */
  readonly uncommitted: boolean;
}

/*
 * Release marks on the repository that holds a vault. Unlike revisions these concern the whole
 * repository; `push` sends one tag, where `RevisionProvider.push` sends the branch.
 */
export interface ReleaseProvider {
  /** `null` when no repository holds `root`; `UNAVAILABLE` when it has no commit yet. */
  head(root: string): Promise<Result<ReleaseHead | null, AppError>>;
  /** Names of the configured remotes, in the provider's order. */
  remotes(root: string): Promise<Result<string[], AppError>>;
  /** An annotated tag on the checked-out commit; `CONFLICT` when `name` is already a tag. */
  tag(root: string, name: string, message: string): Promise<Result<void, AppError>>;
  /** Sends the tag (and the commits it needs) to `remote`; nothing else is pushed. */
  push(root: string, remote: string, tag: string): Promise<Result<void, AppError>>;
}

export interface TemplateSource {
  readonly name: string;
  readonly source: string;
}

export interface TemplateRepository {
  /** The vault's template, else that of the nearest vault it inherits from (decision 0014). */
  getTemplate(root: string, name: string): Promise<Result<TemplateSource, AppError>>;
  /** The top-level templates `getTemplate` finds for the vault, inherited ones included. */
  listTemplates(root: string): Promise<string[]>;
  /**
   * The template files of the vaults this one inherits from, each name once with the root of the
   * nearest vault that has it. One the vault has a file for is listed too; its own file wins.
   */
  inheritedTemplates(root: string): Promise<{ readonly name: string; readonly root: string }[]>;
  /**
   * The names of the template files the vault has, those one directory down (`<plugin>/<name>`)
   * included and the built-in `default` left out. No directory is no files.
   */
  templateFiles(root: string): Promise<Result<string[], AppError>>;
  /**
   * Creates `.ofl/templates/<name>.md` in an existing vault, whole or not at all. `CONFLICT` when
   * there is a file of that name, which is left as it is.
   */
  writeTemplate(root: string, name: string, source: string): Promise<Result<void, AppError>>;
  /** `.ofl/snippets/<name>.md`, the vault's or an inherited one; there is no built-in snippet. */
  getSnippet(root: string, name: string): Promise<Result<TemplateSource, AppError>>;
}

/*
 * The note index is a disposable projection of the vault's files. It is keyed by path, not id,
 * because duplicate ids must be representable so `doctor` can report them.
 */

export interface IndexedFile extends EntryFile {
  readonly version: string;
}

export interface IndexedReference {
  readonly sourcePath: string;
  readonly target: string;
  readonly label?: string;
  readonly range: SourceRange;
}

export interface SearchHit {
  readonly entry: AnySummary;
  /** Lower is better (bm25); comparable only within one index. */
  readonly score: number;
  readonly snippet: string;
}

export interface DateHit {
  readonly date: string;
  readonly entry: EntrySummary;
}

export interface IndexStats {
  readonly entries: number;
  readonly unidentified: number;
  readonly references: number;
  readonly schemaVersion: number;
}

export interface EntryIndex {
  files(): IndexedFile[];
  upsert(entry: AnyEntry, file: EntryFile): void;
  /** Records a new fingerprint for an unchanged file (e.g. after `touch`). */
  touch(file: EntryFile): void;
  remove(path: string): void;
  clear(): void;
  /** Runs `work` in one transaction. */
  batch<T>(work: () => T): T;

  all(): AnySummary[];
  byPath(path: string): AnySummary | null;
  byId(id: string): EntrySummary[];
  /** Case-insensitive match on title or alias; identified notes only. */
  byName(name: string): EntrySummary[];
  byField(key: string, value?: string): AnySummary[];
  onDate(date: string): EntrySummary[];
  /** Inclusive range, ordered by date then path. */
  datesBetween(from: string, to: string): DateHit[];
  search(query: string, limit: number): SearchHit[];
  outgoing(sourcePath: string): IndexedReference[];
  backlinks(targetId: string): IndexedReference[];
  /** References whose target matches no indexed id. */
  dangling(): IndexedReference[];
  stats(): IndexStats;
  close(): void;
}

export interface EntryIndexProvider {
  /** Opens (creating or resetting on schema mismatch) the index under `root/.ofl/cache/`. */
  open(root: string): Promise<Result<EntryIndex, AppError>>;
}

/** Named scopes from the user's own configuration (not any vault's). Roots are absolute. */
export interface ScopeDefinition {
  readonly vaults: readonly string[];
}

export interface UserConfig {
  readonly scopes: Readonly<Record<string, ScopeDefinition>>;
  /**
   * What agents may do, by the root of a vault (decision 0013). With the section an agent reaches
   * only what it lists; without it, only the vault around the working directory.
   */
  readonly agents?: { readonly vaults: Readonly<Record<string, AgentRules>> };
}

export interface UserConfigRepository {
  /** Where the configuration is read from, for messages. */
  path(): string;
  /** A missing file is an empty configuration, not an error. */
  load(): Promise<Result<UserConfig, AppError>>;
  /**
   * Makes `path()` writable for an editor by creating the directory it lives in. The file itself
   * is left for the editor to create, so leaving without saving leaves no file behind.
   */
  ensureDir(): Promise<Result<void, AppError>>;
  /**
   * Sets what agents may do in the vault at `root`, under `agents.vaults`: each action named gets
   * its value, or is removed when it has none, and the others stay. The vault is listed from then
   * on, under the path the file already has for it or a new one. The file and its directory are
   * made when missing. A result that is not a valid configuration, or that would lose a comment,
   * is `VALIDATION` and leaves the file untouched.
   */
  setAgentRules(
    root: string,
    rules: Readonly<Partial<Record<AgentAction, Permission | null>>>,
  ): Promise<Result<{ readonly written: boolean }, AppError>>;
}

/**
 * Set when the caller is an agent (decision 0013). The ports check what they can see for
 * themselves; a use case asks here for what no port can tell, such as where a publication's
 * files come from.
 */
export interface AgentPort {
  readonly actor: Actor;
  /** `FORBIDDEN` unless the agent may do `action` in the vault at `root`. */
  authorize(root: string, action: AgentAction): Promise<Result<void, AppError>>;
}

export interface AppDeps {
  /** Absent when a person is the caller. */
  readonly agent?: AgentPort;
  readonly clock: Clock;
  readonly unique: UniqueSource;
  readonly vaults: VaultRepository;
  readonly entries: EntryStore;
  readonly markdown: MarkdownParser;
  readonly frontmatter: FrontmatterCodec;
  readonly templates: TemplateRepository;
  readonly starters: StarterSource;
  readonly revisions: RevisionProvider;
  readonly releases: ReleaseProvider;
  readonly indexes: EntryIndexProvider;
  readonly userConfig: UserConfigRepository;
  readonly outputs: OutputStore;
}
