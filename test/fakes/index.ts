import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type {
  AppDeps,
  DirectorySurvey,
  EntryStore,
  OutputStore,
  ReleaseProvider,
  RevisionProvider,
  TemplateRepository,
  VaultRepository,
} from '../../src/application/ports.js';
import { builtinStarterSource } from '../../src/application/templates/starters.js';
import type { VaultHandle } from '../../src/application/vault/vault.js';
import type { AgentRules } from '../../src/domain/agents/permissions.js';
import {
  appError,
  conflict,
  notFound,
  unavailable,
  type AppError,
} from '../../src/domain/errors.js';
import { err, ok } from '../../src/domain/result.js';
import type { Revision } from '../../src/domain/revision/revision.js';
import type { Scope, ScopeMember } from '../../src/domain/scope/scope.js';
import { asVaultId, defaultVaultConfig, type VaultConfig } from '../../src/domain/vault/vault.js';
import {
  parseVaultConfig,
  toVaultConfigFile,
} from '../../src/infrastructure/config/vault-config.js';
import { toYamlEdit } from '../../src/infrastructure/filesystem/vault-repository.js';
import { createMarkdownParser } from '../../src/infrastructure/markdown/parser.js';
import { openSqlite } from '../../src/infrastructure/sqlite/driver.js';
import { createSqliteEntryIndex } from '../../src/infrastructure/sqlite/entry-index.js';
import { applyYamlEdit } from '../../src/infrastructure/yaml/edit-yaml.js';
import { createFrontmatterCodec } from '../../src/infrastructure/yaml/frontmatter-codec.js';
import { BUILTIN_DEFAULT_TEMPLATE } from '../../src/infrastructure/templates/template-repository.js';

/*
 * In-memory ports for application tests. The Markdown parser, YAML codec and SQLite index
 * (on an in-memory database) are pure and fast, so the real adapters are used; filesystem,
 * clock and randomness are faked. Every fake is keyed by vault root, so scope tests can hold
 * several vaults side by side.
 */

const version = (source: string) => createHash('sha256').update(source).digest('hex');
/** A content-derived "mtime": any edit to the fake file changes it, like a real clock would. */
const fingerprint = (path: string, source: string, physicalKey = path) => ({
  path,
  mtime: parseInt(version(source).slice(0, 10), 16),
  size: source.length,
  physicalKey,
});

export interface FakeFs {
  files: Map<string, string>;
  writes: { path: string; source: string }[];
  /** Alias path -> canonical path: two vault paths that resolve to the same physical note. */
  links?: Map<string, string>;
}

export const createFakeEntryStore = (roots: Map<string, FakeFs>): EntryStore => {
  const fsOf = (root: string): FakeFs => {
    const fs = roots.get(root);
    if (!fs) throw new Error(`fake store: unknown vault root ${root}`);
    return fs;
  };
  /** The physical note an alias path points at (itself when it is not a link). */
  const canonicalOf = (fs: FakeFs, path: string): string => fs.links?.get(path) ?? path;
  return {
    list: (root, include) => {
      const fs = fsOf(root);
      const entries = [...fs.files.entries()].map(([path, source]) => ({
        path,
        source,
        key: path,
      }));
      for (const [alias, canonical] of fs.links ?? []) {
        const source = fs.files.get(canonical);
        if (source !== undefined) entries.push({ path: alias, source, key: canonical });
      }
      return Promise.resolve(
        entries
          .filter(({ path }) => path.endsWith('.md') && include.length > 0)
          .sort((a, b) => a.path.localeCompare(b.path))
          .map(({ path, source, key }) => fingerprint(path, source, key)),
      );
    },
    read: (root, path) => {
      const fs = fsOf(root);
      const canonical = canonicalOf(fs, path);
      const source = fs.files.get(canonical);
      return Promise.resolve(
        source === undefined
          ? err(notFound(`No file at ${path}`, { path }))
          : ok({ ...fingerprint(path, source, canonical), source, version: version(source) }),
      );
    },
    write: (root, path, source, options = {}) => {
      const fs = fsOf(root);
      // Writing through an alias updates its canonical target, preserving the link.
      const canonical = canonicalOf(fs, path);
      const current = fs.files.get(canonical);
      if (options.createOnly && current !== undefined) {
        return Promise.resolve(err(conflict(`${path} already exists`, { path })));
      }
      if (options.expectedVersion !== undefined) {
        if (current === undefined) return Promise.resolve(err(conflict(`${path} deleted`)));
        if (version(current) !== options.expectedVersion) {
          return Promise.resolve(err(conflict(`${path} modified`, { path })));
        }
      }
      fs.files.set(canonical, source);
      fs.writes.push({ path, source });
      return Promise.resolve(ok({ version: version(source) }));
    },
    delete: (root, path, options = {}) => {
      const fs = fsOf(root);
      const canonical = canonicalOf(fs, path);
      const current = fs.files.get(canonical);
      if (current === undefined) {
        return Promise.resolve(err(notFound(`No file at ${path}`, { path })));
      }
      if (options.expectedVersion !== undefined && version(current) !== options.expectedVersion) {
        return Promise.resolve(err(conflict(`${path} modified`, { path })));
      }
      fs.files.delete(canonical);
      return Promise.resolve(ok(undefined));
    },
  };
};

export interface FakeOutputs extends OutputStore {
  /** Written files keyed `${dir}/${path}`. */
  readonly files: Map<string, string>;
  readonly writes: { dir: string; path: string; content: string }[];
}

/** In-memory output sink: no containment or filesystem, just what was written and where. */
export const createFakeOutputStore = (): FakeOutputs => {
  const files = new Map<string, string>();
  const writes: { dir: string; path: string; content: string }[] = [];
  return {
    files,
    writes,
    write: (dir, path, content) => {
      files.set(`${dir}/${path}`, content);
      writes.push({ dir, path, content });
      return Promise.resolve(ok(undefined));
    },
  };
};

/** Configuration loads to fail, as a file edited into something invalid would. */
export interface FakeConfigFailures {
  /** By vault root. */
  readonly vaults: Map<string, AppError>;
  user?: AppError | undefined;
}

/** What a directory nobody described looks like. */
const EMPTY_DIRECTORY: DirectorySurvey = {
  markdown: 0,
  others: false,
  partial: false,
  directories: [],
};

export const createFakeVaultRepository = (
  vaults: Map<string, VaultConfig>,
  failures: ReadonlyMap<string, AppError> = new Map(),
  surveys: ReadonlyMap<string, DirectorySurvey> = new Map(),
  onCreate: (root: string) => void = () => undefined,
): VaultRepository => ({
  survey: (dir) => Promise.resolve(ok(surveys.get(dir) ?? EMPTY_DIRECTORY)),
  findNearest: (cwd) => {
    const root = [...vaults.keys()]
      .filter((r) => cwd === r || cwd.startsWith(r + '/'))
      .sort((a, b) => b.length - a.length)[0];
    return Promise.resolve(root ?? null);
  },
  exists: (root) => Promise.resolve(vaults.has(root)),
  realRoot: (root) => Promise.resolve(root),
  inner: (root) => {
    const dirs = [...vaults.keys()]
      .filter((r) => r.startsWith(`${root}/`))
      .map((r) => r.slice(root.length + 1))
      .sort();
    return Promise.resolve(dirs.filter((d) => !dirs.some((o) => d.startsWith(`${o}/`))));
  },
  load: (root) => {
    const failure = failures.get(root);
    if (failure) return Promise.resolve(err(failure));
    const config = vaults.get(root);
    return Promise.resolve(config ? ok(config) : err(unavailable(`no vault at ${root}`)));
  },
  create: (root, config) => {
    vaults.set(root, config);
    onCreate(root);
    return Promise.resolve(ok(undefined));
  },
  update: (root, changes) => {
    const current = vaults.get(root);
    if (!current) return Promise.resolve(err(unavailable(`no vault at ${root}`)));
    const before = toVaultConfigFile(current) as Record<string, unknown>;
    const after = changes.map(toYamlEdit).reduce<Record<string, unknown>>(applyYamlEdit, before);
    const parsed = parseVaultConfig(after);
    if (!parsed.ok) return Promise.resolve(parsed);
    const written = !isDeepStrictEqual(before, after);
    const { astroThemes } = current;
    if (written) vaults.set(root, { ...parsed.value, ...(astroThemes && { astroThemes }) });
    return Promise.resolve(ok({ config: parsed.value, written }));
  },
});

const templateNames = (
  root: string,
  templates: ReadonlyMap<string, string>,
  written: ReadonlyMap<string, string>,
): string[] => [
  ...templates.keys(),
  ...[...written.keys()]
    .filter((key) => key.startsWith(`${root}/`))
    .map((key) => key.slice(root.length + 1)),
];

/** `templates` are files every vault has; `written` those one vault was given, by `root/name`. */
export const createFakeTemplateRepository = (
  templates: Map<string, string>,
  snippets: Map<string, string>,
  written: Map<string, string> = new Map(),
): TemplateRepository => ({
  getTemplate: (root, name) => {
    const source =
      written.get(`${root}/${name}`) ??
      templates.get(name) ??
      (name === 'default' ? BUILTIN_DEFAULT_TEMPLATE : undefined);
    return Promise.resolve(
      source === undefined ? err(notFound(`No template "${name}"`)) : ok({ name, source }),
    );
  },
  listTemplates: (root) =>
    Promise.resolve([...new Set([...templateNames(root, templates, written), 'default'])].sort()),
  inheritedTemplates: () => Promise.resolve([]),
  templateFiles: (root) => Promise.resolve(ok(templateNames(root, templates, written).sort())),
  writeTemplate: (root, name, source) => {
    if (templateNames(root, templates, written).includes(name)) {
      return Promise.resolve(err(conflict(`.ofl/templates/${name}.md already exists`, { name })));
    }
    written.set(`${root}/${name}`, source);
    return Promise.resolve(ok(undefined));
  },
  getSnippet: (_root, name) => {
    const source = snippets.get(name);
    return Promise.resolve(
      source === undefined ? err(notFound(`No snippet "${name}"`)) : ok({ name, source }),
    );
  },
});

export interface FakeRevisions extends RevisionProvider {
  /** Marks `root` as versioned; until then its status is `unversioned`. */
  enable(root: string): void;
  /** Records a revision holding `source` without touching the file. */
  seed(root: string, path: string, source: string, summary?: string): Revision;
  /** Makes the next `record` fail the way a rejecting pre-commit hook does. */
  rejectNext(output: string): void;
  /** Makes the next `push` fail the way an unreachable remote does. */
  rejectNextPush(output: string): void;
  readonly recorded: { root: string; path: string; message: string }[];
  /** The roots whose branch was pushed, in order. */
  readonly pushes: string[];
}

/** Revisions per vault root and path; `status` compares against the fake filesystem. */
export const createFakeRevisions = (roots: Map<string, FakeFs>): FakeRevisions => {
  const repos = new Map<string, Map<string, (Revision & { source: string })[]>>();
  const recorded: { root: string; path: string; message: string }[] = [];
  let n = 0;
  let rejection: string | null = null;
  const pushes: string[] = [];
  let pushRejection: string | null = null;
  const historyOf = (root: string, path: string) => repos.get(root)?.get(path) ?? [];
  const add = (root: string, path: string, source: string, summary: string, author: string) => {
    const repo = repos.get(root);
    if (!repo) throw new Error(`fake revisions: ${root} is not versioned`);
    n += 1;
    const revision = {
      id: `rev${String(n).padStart(4, '0')}${'0'.repeat(33)}`,
      timestamp: new Date(Date.UTC(2026, 9, 27, 12, n)).toISOString(),
      summary,
      author,
      path,
      source,
    };
    repo.set(path, [revision, ...historyOf(root, path)]);
    return revision;
  };
  const strip = ({ source: _source, ...revision }: Revision & { source: string }): Revision =>
    revision;
  return {
    recorded,
    pushes,
    isRepository: (dir) =>
      Promise.resolve(ok([...repos.keys()].some((r) => dir === r || dir.startsWith(`${r}/`)))),
    init: (dir) => {
      repos.set(dir, new Map());
      return Promise.resolve(ok(undefined));
    },
    rejectNextPush: (output) => {
      pushRejection = output;
    },
    push: (root) => {
      if (!repos.has(root)) {
        return Promise.resolve(err(unavailable(`${root} is not under version control`)));
      }
      if (pushRejection !== null) {
        const output = pushRejection;
        pushRejection = null;
        return Promise.resolve(
          err(appError('INTERNAL', `git push exited 1: ${output}`, { code: 1, output })),
        );
      }
      pushes.push(root);
      return Promise.resolve(ok(undefined));
    },
    enable: (root) => {
      if (!repos.has(root)) repos.set(root, new Map());
    },
    seed: (root, path, source, summary = `Edit ${path}`) =>
      strip(add(root, path, source, summary, 'Seed')),
    rejectNext: (output) => {
      rejection = output;
    },
    status: (root, path) => {
      if (!repos.has(root)) return Promise.resolve(ok({ kind: 'unversioned' }));
      const [last] = historyOf(root, path);
      if (!last) return Promise.resolve(ok({ kind: 'unrecorded' }));
      const current = roots.get(root)?.files.get(path);
      return Promise.resolve(
        ok({ kind: current === last.source ? 'clean' : 'modified', last: strip(last) }),
      );
    },
    list: (root, path) => Promise.resolve(ok(historyOf(root, path).map(strip))),
    read: (root, revision) => {
      const repo = repos.get(root);
      if (!repo) return Promise.resolve(err(unavailable(`${root} is not under version control`)));
      const found = [...repo.values()].flat().find((r) => r.id === revision.id);
      return Promise.resolve(
        found ? ok(found.source) : err(notFound(`No revision ${revision.id}`)),
      );
    },
    record: (root, path, message) => {
      if (!repos.has(root)) {
        return Promise.resolve(err(unavailable(`${root} is not under version control`)));
      }
      if (rejection !== null) {
        const output = rejection;
        rejection = null;
        return Promise.resolve(
          err(
            appError(
              'INTERNAL',
              `Revision of ${path} was not recorded (git commit exited 1):\n${output}`,
              {
                path,
                code: 1,
                output,
              },
            ),
          ),
        );
      }
      const source = roots.get(root)?.files.get(path);
      if (source === undefined) {
        // The working file is gone: record the deletion, as `git rm` + commit does. That needs
        // the path to have been tracked; an untracked missing path has nothing to record.
        if (historyOf(root, path).length === 0) {
          return Promise.resolve(err(notFound(`No file at ${path}`)));
        }
        recorded.push({ root, path, message });
        return Promise.resolve(ok(strip(add(root, path, '', message, 'Tester'))));
      }
      recorded.push({ root, path, message });
      return Promise.resolve(ok(strip(add(root, path, source, message, 'Tester'))));
    },
  };
};

export interface FakeReleases extends ReleaseProvider {
  /** Marks `root` as held by a repository checked out at `commit`, with these remotes. */
  enable(root: string, repo?: { commit?: string; remotes?: string[]; uncommitted?: boolean }): void;
  /** Makes the next `push` fail the way an unreachable remote does. */
  rejectNextPush(output: string): void;
  readonly tags: { root: string; name: string; message: string }[];
  readonly pushed: { root: string; remote: string; tag: string }[];
}

export const createFakeReleases = (): FakeReleases => {
  const repos = new Map<string, { commit: string; remotes: string[]; uncommitted: boolean }>();
  const tags: { root: string; name: string; message: string }[] = [];
  const pushed: { root: string; remote: string; tag: string }[] = [];
  let rejection: string | null = null;
  return {
    tags,
    pushed,
    enable: (root, repo = {}) => {
      repos.set(root, {
        commit: repo.commit ?? `head${'0'.repeat(36)}`,
        remotes: repo.remotes ?? ['origin'],
        uncommitted: repo.uncommitted ?? false,
      });
    },
    rejectNextPush: (output) => {
      rejection = output;
    },
    head: (root) => {
      const repo = repos.get(root);
      return Promise.resolve(
        ok(repo ? { commit: repo.commit, uncommitted: repo.uncommitted } : null),
      );
    },
    remotes: (root) => Promise.resolve(ok(repos.get(root)?.remotes ?? [])),
    tag: (root, name, message) => {
      if (tags.some((t) => t.root === root && t.name === name)) {
        return Promise.resolve(err(conflict(`Tag ${name} already exists`, { tag: name })));
      }
      tags.push({ root, name, message });
      return Promise.resolve(ok(undefined));
    },
    push: (root, remote, tag) => {
      if (rejection !== null) {
        const output = rejection;
        rejection = null;
        return Promise.resolve(
          err(
            appError(
              'INTERNAL',
              `Tag ${tag} was not pushed to ${remote} (git exited 1): ${output}`,
              {
                code: 1,
                output,
              },
            ),
          ),
        );
      }
      pushed.push({ root, remote, tag });
      return Promise.resolve(ok(undefined));
    },
  };
};

export interface Fixture {
  deps: AppDeps;
  revisions: FakeRevisions;
  releases: FakeReleases;
  /** What publications wrote; empty until a publish runs. */
  outputs: FakeOutputs;
  /** The default vault at `/vault`, named `monitor`. */
  fs: FakeFs;
  vault: VaultHandle;
  /** The single-vault scope of the default vault. */
  scope: Scope;
  /** Template files every vault has, by name. */
  templates: Map<string, string>;
  /** Template files written to one vault, by `<root>/<name>`. */
  writtenTemplates: Map<string, string>;
  snippets: Map<string, string>;
  vaults: Map<string, VaultConfig>;
  /** What `survey` finds in a directory; one that is not here is empty. */
  surveys: Map<string, DirectorySurvey>;
  userConfig: {
    scopes: Record<string, { vaults: string[] }>;
    /** What agents may do, by vault root; absent for the built-in rules. */
    agents?: { vaults: Record<string, AgentRules> };
  };
  /** Set an entry to make that configuration fail to load; delete it to repair the file. */
  configFailures: FakeConfigFailures;
  /** How many times the user config directory was asked for. */
  userDirRequests: () => number;
  ids: string[];
  /** Registers another vault (own files, own index) and returns its handle. */
  addVault(
    root: string,
    name: string,
    overrides?: Partial<VaultConfig>,
  ): { fs: FakeFs; vault: VaultHandle };
  /** A scope over registered roots; a `{ root, reason }` entry is an unavailable member. */
  scopeOf(...members: (string | { root: string; reason: string })[]): Scope;
}

export const fixture = (overrides: Partial<VaultConfig> = {}): Fixture => {
  const roots = new Map<string, FakeFs>();
  const vaults = new Map<string, VaultConfig>();
  const surveys = new Map<string, DirectorySurvey>();
  const databases = new Map<string, ReturnType<typeof openSqlite>>();
  const templates = new Map<string, string>();
  const writtenTemplates = new Map<string, string>();
  const snippets = new Map<string, string>();
  const userConfig: Fixture['userConfig'] = { scopes: {} };
  const configFailures: FakeConfigFailures = { vaults: new Map() };
  let userDirs = 0;
  const revisions = createFakeRevisions(roots);
  const releases = createFakeReleases();
  const outputs = createFakeOutputStore();
  const ids = ['ID1', 'ID2', 'ID3', 'ID4'];
  let n = 0;

  const addStorage = (root: string, fs: FakeFs) => {
    roots.set(root, fs);
    // One in-memory database per vault, shared by every open(): the index persists across
    // use cases exactly as the on-disk one does, so incremental refresh is exercised for real.
    databases.set(root, openSqlite(':memory:'));
  };

  const addVault = (root: string, name: string, vaultOverrides: Partial<VaultConfig> = {}) => {
    const fs: FakeFs = { files: new Map(), writes: [] };
    const config: VaultConfig = {
      ...defaultVaultConfig(asVaultId(name.toUpperCase()), name),
      ...vaultOverrides,
    };
    vaults.set(root, config);
    addStorage(root, fs);
    return { fs, vault: { root, config } };
  };

  const scopeOf = (...members: (string | { root: string; reason: string })[]): Scope => ({
    members: members.map((m): ScopeMember => {
      if (typeof m !== 'string') return { available: false, root: m.root, reason: m.reason };
      const config = vaults.get(m);
      if (!config) throw new Error(`fixture: unknown vault root ${m}`);
      return { available: true, root: m, vault: { root: m, config } };
    }),
  });

  const deps: AppDeps = {
    clock: { now: () => new Date(2026, 9, 27, 12, 0, 0) },
    unique: { ulid: () => ids[n++] ?? `ID${String(n)}`, uuidv7: () => `uuid-${String(++n)}` },
    vaults: createFakeVaultRepository(vaults, configFailures.vaults, surveys, (root) => {
      addStorage(root, { files: new Map(), writes: [] });
    }),
    entries: createFakeEntryStore(roots),
    markdown: createMarkdownParser(),
    frontmatter: createFrontmatterCodec(),
    templates: createFakeTemplateRepository(templates, snippets, writtenTemplates),
    starters: builtinStarterSource,
    revisions,
    releases,
    indexes: {
      open: (root) => {
        const database = databases.get(root);
        return Promise.resolve(
          database
            ? ok(createSqliteEntryIndex(database, { closeDriver: false }))
            : err(unavailable(`fake index: unknown vault root ${root}`)),
        );
      },
    },
    userConfig: {
      path: () => '/home/user/.config/ofl/config.yaml',
      load: () => Promise.resolve(configFailures.user ? err(configFailures.user) : ok(userConfig)),
      ensureDir: () => {
        userDirs += 1;
        return Promise.resolve(ok(undefined));
      },
      setAgentRules: (root, rules) => {
        const vaultsNow = { ...userConfig.agents?.vaults };
        const next: Record<string, string> = { ...vaultsNow[root] };
        for (const [action, value] of Object.entries(rules)) {
          if (value === null) Reflect.deleteProperty(next, action);
          else next[action] = value;
        }
        const written = !isDeepStrictEqual(vaultsNow[root], next) || !userConfig.agents;
        userConfig.agents = { vaults: { ...vaultsNow, [root]: next } };
        return Promise.resolve(ok({ written }));
      },
    },
    outputs,
  };

  const main = addVault('/vault', 'monitor', overrides);
  // Keep the historical id for the default vault.
  vaults.set('/vault', { ...main.vault.config, id: asVaultId('V1') });
  const vault = { root: '/vault', config: vaults.get('/vault') ?? main.vault.config };
  return {
    deps,
    revisions,
    releases,
    outputs,
    fs: main.fs,
    vault,
    scope: scopeOf('/vault'),
    templates,
    writtenTemplates,
    snippets,
    vaults,
    surveys,
    userConfig,
    configFailures,
    userDirRequests: () => userDirs,
    ids,
    addVault,
    scopeOf,
  };
};
