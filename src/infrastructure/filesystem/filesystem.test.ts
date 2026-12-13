import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises';
import { writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unwrap } from '../../domain/result.js';
import { asVaultId, defaultVaultConfig } from '../../domain/vault/vault.js';
import { createEntryStore } from './entry-store.js';
import { createVaultRepository, replaceFile } from './vault-repository.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'notes-fs-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe('vault repository', () => {
  const vaults = createVaultRepository();

  it('creates .ofl with a self-ignoring cache and finds the nearest vault', async () => {
    const config = defaultVaultConfig(asVaultId('V1'), 'test');
    unwrap(await vaults.create(root, config));
    expect((await readdir(join(root, '.ofl'))).sort()).toEqual([
      'cache',
      'config.yaml',
      'snippets',
      'templates',
    ]);
    expect(await readFile(join(root, '.ofl', 'cache', '.gitignore'), 'utf8')).toBe('*\n');
    expect(unwrap(await vaults.load(root))).toEqual(config);

    await mkdir(join(root, 'a', 'b'), { recursive: true });
    expect(await vaults.findNearest(join(root, 'a', 'b'))).toBe(root);
    expect(await vaults.findNearest(tmpdir())).toBeNull();

    // A notes directory named by `include` is created with the vault.
    const nested = join(root, 'nested');
    await mkdir(nested);
    unwrap(await vaults.create(nested, { ...config, include: ['journal/**/*.md'] }));
    expect((await readdir(nested)).sort()).toEqual(['.ofl', 'journal']);
  });

  it('completes an .ofl without a configuration, replacing nothing in it', async () => {
    await mkdir(join(root, '.ofl', 'cache'), { recursive: true });
    await writeFile(join(root, '.ofl', 'cache', '.gitignore'), 'mine');
    const config = defaultVaultConfig(asVaultId('V1'), 'test');
    expect(await vaults.findNearest(root)).toBeNull();
    unwrap(await vaults.create(root, config));
    expect(await readFile(join(root, '.ofl', 'cache', '.gitignore'), 'utf8')).toBe('mine');
    expect(unwrap(await vaults.load(root))).toEqual(config);

    expect(await vaults.create(root, { ...config, name: 'other' })).toMatchObject({ ok: false });
    expect(unwrap(await vaults.load(root)).name).toBe('test');
  });

  it('takes back what it made when it fails, and only that', async () => {
    const config = defaultVaultConfig(asVaultId('V1'), 'test');
    await writeFile(join(root, 'notes'), 'a file where the directory would go');
    const include = ['notes/deep/**/*.md'];
    expect(await vaults.create(root, { ...config, include })).toMatchObject({
      ok: false,
      error: { code: 'UNAVAILABLE' },
    });
    expect(await readdir(root)).toEqual(['notes']);

    // A dangling link is no configuration, but it is in the way of one.
    await mkdir(join(root, '.ofl', 'templates'), { recursive: true });
    await symlink(join(root, 'gone'), join(root, '.ofl', 'config.yaml'));
    const journal = { ...config, include: ['journal/a/**/*.md'] };
    expect(await vaults.create(root, journal)).toMatchObject({ ok: false });
    expect((await readdir(root)).sort()).toEqual(['.ofl', 'notes']);
    expect((await readdir(join(root, '.ofl'))).sort()).toEqual(['config.yaml', 'templates']);
  });

  it('takes back the parents of a directory it could not make', async () => {
    const config = defaultVaultConfig(asVaultId('V1'), 'test');
    await mkdir(join(root, 'mine'));
    const include = [`mine/new/${'n'.repeat(300)}/**/*.md`];
    expect(await vaults.create(root, { ...config, include })).toMatchObject({ ok: false });
    expect(await readdir(root, { recursive: true })).toEqual(['mine']);
  });

  it('rejects invalid configuration with details', async () => {
    await mkdir(join(root, '.ofl'));
    await writeFile(join(root, '.ofl', 'config.yaml'), 'vault:\n  name: x\n');
    const loaded = await vaults.load(root);
    expect(loaded).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION', details: { file: join(root, '.ofl', 'config.yaml') } },
    });
    await writeFile(
      join(root, '.ofl', 'config.yaml'),
      'vault: {id: v, name: x}\nidentity: {strategy: formatted, format: "{vault}"}\n',
    );
    expect(await vaults.load(root)).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
  });
});

describe('vault repository — inner vaults', () => {
  const vaults = createVaultRepository();
  const config = defaultVaultConfig(asVaultId('V1'), 'test');
  const make = async (...parts: string[]) => {
    await mkdir(join(root, ...parts), { recursive: true });
    unwrap(await vaults.create(join(root, ...parts), config));
  };

  it('finds the vaults directly inside, and not those of its own inner vaults', async () => {
    unwrap(await vaults.create(root, config));
    await make('projects', 'x');
    await make('projects', 'x', 'deep', 'y');
    await make('other');
    await mkdir(join(root, 'plain'));
    expect(await vaults.inner(root, config.exclude)).toEqual(['other', 'projects/x']);
    expect(await vaults.inner(join(root, 'projects', 'x'), config.exclude)).toEqual(['deep/y']);
    expect(await vaults.inner(join(root, 'plain'), config.exclude)).toEqual([]);
  });

  it('leaves out what is excluded, hidden, or reached by a link that leaves the vault', async () => {
    unwrap(await vaults.create(root, config));
    await make('archive', 'old');
    await make('.hidden', 'h');
    await make('node_modules', 'pkg');
    const outside = await mkdtemp(join(tmpdir(), 'notes-outside-'));
    try {
      unwrap(await vaults.create(outside, config));
      await symlink(outside, join(root, 'linked'));
      await symlink(root, join(root, 'loop'));
      expect(await vaults.inner(root, [...config.exclude, 'archive/**'])).toEqual([]);
      expect(await vaults.inner(root, config.exclude)).toEqual(['archive/old']);
    } finally {
      await rm(outside, { recursive: true, force: true });
    }
  });
});

describe('vault repository — inheritance', () => {
  const vaults = createVaultRepository();
  const inner = () => join(root, 'projects', 'x');
  const write = async (dir: string, yaml: string) => {
    await mkdir(join(dir, '.ofl'), { recursive: true });
    await writeFile(join(dir, '.ofl', 'config.yaml'), yaml);
  };
  const OUTER = `vault: { id: V1, name: outer }
entries: { include: ['notes/**/*.md'], exclude: ['archive/**'] }
identity: { strategy: formatted, format: 'n-{ulid}' }
editor: code --wait
snapshot: { push: true }
plugins:
  todos: { done: archive }
  goals:
publications:
  site: { destination: markdown, output: ./dist }
`;
  const INNER = 'vault: { id: V2, name: x }\n';
  // macOS reaches its temporary directory through a link.
  const real = () => realpath(root);

  it('takes what the inner file does not set, and never the name, the entries or publications', async () => {
    await write(root, OUTER);
    await write(inner(), INNER);
    const config = unwrap(await vaults.load(inner()));
    expect(config).toEqual({
      id: 'V2',
      name: 'x',
      include: ['**/*.md'],
      exclude: [],
      identity: { strategy: 'formatted', format: 'n-{ulid}' },
      editor: 'code --wait',
      snapshot: { push: true },
      plugins: { todos: { done: 'archive' }, goals: {} },
      inherited: {
        from: await real(),
        keys: ['identity', 'editor', 'snapshot', 'plugins.todos', 'plugins.goals'],
        plugins: ['todos', 'goals'],
      },
    });
    expect(unwrap(await vaults.load(root))).not.toHaveProperty('inherited');
  });

  it('keeps a section the inner file sets whole, and turns a plugin off with false', async () => {
    await write(root, OUTER);
    await write(
      inner(),
      `${INNER}identity: { strategy: uuidv7 }\nsnapshot: {}\nplugins:\n  todos: false\n  goals: { unit: h }\n  courses:\n`,
    );
    expect(unwrap(await vaults.load(inner()))).toMatchObject({
      identity: { strategy: 'uuidv7' },
      editor: 'code --wait',
      snapshot: { push: false },
      plugins: { goals: { unit: 'h' }, courses: {} },
      inherited: { keys: ['editor'], plugins: ['todos', 'goals'] },
    });
    expect(unwrap(await vaults.load(inner())).plugins).not.toHaveProperty('todos');
  });

  it('takes nothing with inherit: false, or under a path the outer vault excludes', async () => {
    await write(root, OUTER);
    await write(inner(), `${INNER}inherit: false\n`);
    const alone = unwrap(await vaults.load(inner()));
    expect(alone).toMatchObject({ inherit: false, identity: { strategy: 'ulid' } });
    expect(alone).not.toHaveProperty('inherited');
    expect(alone).not.toHaveProperty('plugins');

    const archived = join(root, 'archive', 'old');
    await write(archived, INNER);
    expect(unwrap(await vaults.load(archived))).not.toHaveProperty('inherited');
  });

  it('passes on what the outer vault inherited itself, up to one that does not inherit', async () => {
    await write(root, OUTER);
    await write(inner(), `${INNER}editor: vi\n`);
    const deep = join(inner(), 'deep');
    await write(deep, 'vault: { id: V3, name: deep }\n');
    expect(unwrap(await vaults.load(deep))).toMatchObject({
      editor: 'vi',
      snapshot: { push: true },
      inherited: { from: join(await real(), 'projects', 'x') },
    });
    await write(inner(), `${INNER}editor: vi\ninherit: false\n`);
    const cut = unwrap(await vaults.load(deep));
    expect(cut).toMatchObject({ editor: 'vi', inherited: { keys: ['editor'] } });
    expect(cut).not.toHaveProperty('snapshot');
  });

  it('does not load under an outer vault that does not, and says which file', async () => {
    await write(root, 'vault: { id: V1 }\n');
    await write(inner(), INNER);
    const failed = await vaults.load(inner());
    expect(failed).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION',
        details: { file: join(await real(), '.ofl', 'config.yaml') },
      },
    });
    expect(!failed.ok && failed.error.message).toContain('Cannot inherit from the vault at');
    await write(inner(), `${INNER}inherit: false\n`);
    expect((await vaults.load(inner())).ok).toBe(true);
  });

  it('writes only the inner file, and answers with what then applies', async () => {
    await write(root, OUTER);
    await write(inner(), INNER);
    const off = unwrap(await vaults.update(inner(), [{ key: 'plugins.todos', value: false }]));
    expect(off.config.plugins).toEqual({ goals: {} });
    expect(off.config.inherited?.keys).not.toContain('plugins.todos');
    const on = unwrap(await vaults.update(inner(), [{ key: 'plugins.todos', unset: true }]));
    expect(on.config.plugins).toEqual({ todos: { done: 'archive' }, goals: {} });
    expect(await readFile(join(root, '.ofl', 'config.yaml'), 'utf8')).toBe(OUTER);
    const cut = unwrap(await vaults.update(inner(), [{ key: 'inherit', value: false }]));
    expect(cut.config).not.toHaveProperty('editor');
  });
});

describe('vault repository — update', () => {
  const vaults = createVaultRepository();
  const FILE = `# personal notes
vault:
  id: V1
  name:   test # shown in the header

entries:
  include: [ 'notes/**/*.md' ]   # only these
plugins:
  todos:
  # goals: {}
`;
  let file: string;
  const text = () => readFile(file, 'utf8');
  /** What is in the directory of the configuration besides the file and the lock's: no temporary is left. */
  const others = async (dir = join(root, '.ofl')) =>
    (await readdir(dir)).filter((name) => name !== 'config.yaml' && name !== 'cache');

  beforeEach(async () => {
    await mkdir(join(root, '.ofl'));
    file = join(root, '.ofl', 'config.yaml');
    await writeFile(file, FILE);
  });

  it('changes only what it is told to, and loads back', async () => {
    const changes = [
      { key: 'vault.name', value: 'work' },
      { key: 'plugins.courses', value: {} },
      { key: 'plugins.todos', unset: true },
      { key: 'snapshot.push', value: true },
    ] as const;
    const updated = unwrap(await vaults.update(root, changes));
    expect(updated.written).toBe(true);
    expect(await text()).toBe(
      `${FILE.replace('  test #', '  work #').replace('  todos:\n', '').replace('  # goals: {}\n', '  # goals: {}\n  courses: {}\n')}snapshot:\n  push: true\n`,
    );
    expect(unwrap(await vaults.load(root))).toEqual(updated.config);
    expect(await others()).toEqual([]);
  });

  it('does not touch the file when nothing changes', async () => {
    const before = await stat(file);
    const updated = unwrap(await vaults.update(root, [{ key: 'editor', unset: true }]));
    expect(updated).toMatchObject({ written: false, config: { name: 'test' } });
    expect((await stat(file)).ino).toBe(before.ino);
  });

  it.each([
    [{ key: 'entries.include', value: [] }, 'entries.include'],
    [{ key: 'vault.name', unset: true }, 'vault.name'],
    [{ key: 'identity.strategy', value: 'nope' }, 'identity.strategy'],
  ] as const)('refuses %j, which would not load, and leaves the file', async (change, path) => {
    expect(await vaults.update(root, [{ key: 'editor', value: 'vi' }, change])).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION', details: { file, issues: [{ path }] } },
    });
    expect(await text()).toBe(FILE);
    expect(await others()).toEqual([]);
  });

  it('refuses a file it cannot parse or read', async () => {
    await writeFile(file, 'vault: [\n');
    expect(await vaults.update(root, [{ key: 'editor', value: 'vi' }])).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION', details: { file } },
    });
    expect(await text()).toBe('vault: [\n');
    await rm(file);
    expect(await vaults.update(root, [{ key: 'editor', value: 'vi' }])).toMatchObject({
      ok: false,
      error: { code: 'UNAVAILABLE' },
    });
  });

  it('refuses a file that is not UTF-8, whose bytes it would not write back', async () => {
    const latin1 = Buffer.from(`# bo\u00EEte\n${FILE}`, 'latin1');
    await writeFile(file, latin1);
    expect(await vaults.update(root, [{ key: 'vault.name', value: 'm' }])).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION', message: expect.stringContaining('UTF-8') as string },
    });
    expect((await readFile(file)).equals(latin1)).toBe(true);
  });

  it('answers CONFLICT when the file changed while it was being edited', async () => {
    const pending = replaceFile(file, FILE, 'vault: { id: V1, name: mine }\n');
    const other = FILE.replace('test', 'theirs');
    writeFileSync(file, other); // before the pending write gets to compare
    expect(await pending).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(await text()).toBe(other);
    expect(await others()).toEqual([]);
  });

  it('writes through a symlink and keeps the mode of the file', async () => {
    const dotfiles = join(root, 'dotfiles');
    await mkdir(dotfiles);
    const target = join(dotfiles, 'ofl.yaml');
    await writeFile(target, FILE);
    await chmod(target, 0o660); // beyond what the umask usually lets through
    await rm(file);
    await symlink('../dotfiles/ofl.yaml', file);
    unwrap(await vaults.update(root, [{ key: 'vault.name', value: 'linked' }]));
    expect((await lstat(file)).isSymbolicLink()).toBe(true);
    expect(await readFile(target, 'utf8')).toBe(FILE.replace('test', 'linked'));
    expect((await stat(target)).mode & 0o777).toBe(0o660);
    expect(await readdir(dotfiles)).toEqual(['ofl.yaml']);
  });

  it('does not replace a file it may not write', async () => {
    if (process.getuid?.() === 0) return; // root may write anything
    await chmod(file, 0o444);
    expect(await vaults.update(root, [{ key: 'editor', value: 'vi' }])).toMatchObject({
      ok: false,
      error: { code: 'UNAVAILABLE' },
    });
    expect(await text()).toBe(FILE);
  });
});

describe('vault repository — astro themes', () => {
  const vaults = createVaultRepository();
  const theme = (name: string, yaml: string): Promise<void> =>
    mkdir(join(root, '.ofl', 'astro-themes', name), { recursive: true }).then(() =>
      writeFile(join(root, '.ofl', 'astro-themes', name, 'theme.yaml'), yaml),
    );

  beforeEach(async () => {
    unwrap(await vaults.create(root, defaultVaultConfig(asVaultId('V1'), 'test')));
  });

  it('loads every .ofl/astro-themes/<name>/theme.yaml and skips what is not a theme', async () => {
    expect(unwrap(await vaults.load(root)).astroThemes).toBeUndefined();

    await theme('site', 'version: 0.1.0\ncollections:\n  notes:\n    route: /notes/{{slug}}/\n');
    await theme(
      'blog',
      'version: 0.1.0\ncontentDir: content\ncollections:\n  posts:\n    route: /p/{{slug}}/\n',
    );
    await mkdir(join(root, '.ofl', 'astro-themes', 'empty'));
    await writeFile(join(root, '.ofl', 'astro-themes', 'README.md'), 'not a theme');

    const themes = unwrap(await vaults.load(root)).astroThemes ?? {};
    expect(Object.keys(themes)).toEqual(['blog', 'site']);
    expect(themes.blog).toMatchObject({ name: 'blog', contentDir: 'content' });
    expect(themes.site?.collections.notes?.route).toBe('/notes/{{slug}}/');
  });

  it('fails the load on an invalid theme, naming its file', async () => {
    await theme('site', 'version: 0.1.0\ncollections:\n  notes:\n    route: notes\n');
    expect(await vaults.load(root)).toMatchObject({
      ok: false,
      error: {
        code: 'VALIDATION',
        message: expect.stringContaining(join('astro-themes', 'site', 'theme.yaml')) as string,
      },
    });

    await theme('site', 'collections: [');
    expect(await vaults.load(root)).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
  });
});

describe('note store', () => {
  const store = createEntryStore();

  it('lists by include/exclude globs and never looks inside .ofl', async () => {
    await mkdir(join(root, 'docs', 'sub'), { recursive: true });
    await mkdir(join(root, 'node_modules', 'pkg'), { recursive: true });
    await mkdir(join(root, '.ofl', 'templates'), { recursive: true });
    for (const p of [
      'docs/a.md',
      'docs/sub/b.md',
      'docs/c.txt',
      'node_modules/pkg/r.md',
      '.ofl/templates/t.md',
      'top.md',
    ]) {
      await writeFile(join(root, p), p);
    }
    const listed = await store.list(root, ['**/*.md'], ['node_modules/**']);
    expect(listed.map((f) => f.path)).toEqual(['docs/a.md', 'docs/sub/b.md', 'top.md']);
    expect(listed[0]).toMatchObject({
      size: 'docs/a.md'.length,
      mtime: expect.any(Number) as number,
    });
    expect((await store.list(root, ['docs/**/*.md'], [])).map((f) => f.path)).toEqual([
      'docs/a.md',
      'docs/sub/b.md',
    ]);
    const doc = unwrap(await store.read(root, 'top.md'));
    expect(doc).toMatchObject({ size: 6, mtime: listed[2]!.mtime });
  });

  it('writes atomically, creates directories and leaves no temp files', async () => {
    unwrap(await store.write(root, 'deep/dir/n.md', 'hello'));
    expect(await readFile(join(root, 'deep', 'dir', 'n.md'), 'utf8')).toBe('hello');
    expect(await readdir(join(root, 'deep', 'dir'))).toEqual(['n.md']);
    const doc = unwrap(await store.read(root, 'deep/dir/n.md'));
    expect(doc.version).toMatch(/^[0-9a-f]{64}$/);
  });

  it('detects concurrent modification and refuses to clobber on createOnly', async () => {
    const first = unwrap(await store.write(root, 'n.md', 'v1'));
    await writeFile(join(root, 'n.md'), 'someone else');
    const stale = await store.write(root, 'n.md', 'v2', { expectedVersion: first.version });
    expect(stale).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(await readFile(join(root, 'n.md'), 'utf8')).toBe('someone else');

    const clash = await store.write(root, 'n.md', 'v3', { createOnly: true });
    expect(clash).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(await readdir(root)).toEqual(['n.md']);
  });

  it('lets the first of two readers win and the second see a conflict', async () => {
    unwrap(await store.write(root, 'n.md', 'base'));
    const reader1 = unwrap(await store.read(root, 'n.md'));
    const reader2 = unwrap(await store.read(root, 'n.md'));
    unwrap(await store.write(root, 'n.md', 'from 1', { expectedVersion: reader1.version }));
    const second = await store.write(root, 'n.md', 'from 2', { expectedVersion: reader2.version });
    expect(second).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(await readFile(join(root, 'n.md'), 'utf8')).toBe('from 1');
  });

  it('deletes a file, reports it missing afterwards, and guards on the expected version', async () => {
    const written = unwrap(await store.write(root, 'n.md', 'v1'));
    await writeFile(join(root, 'n.md'), 'changed');
    const stale = await store.delete(root, 'n.md', { expectedVersion: written.version });
    expect(stale).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(await readFile(join(root, 'n.md'), 'utf8')).toBe('changed');

    const fresh = unwrap(await store.read(root, 'n.md'));
    unwrap(await store.delete(root, 'n.md', { expectedVersion: fresh.version }));
    expect(await readdir(root)).toEqual([]);
    expect(await store.delete(root, 'n.md')).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
  });

  it('refuses paths outside the note area even if a caller bypassed normalization', async () => {
    expect(await store.write(root, '../escape.md', 'x')).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
    expect(await store.delete(root, '../escape.md')).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
    expect(await store.read(root, '.ofl/config.yaml')).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
    expect(await store.read(root, 'missing.md')).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
  });
});

describe('note store symlink containment', () => {
  const store = createEntryStore();
  let external: string;
  beforeEach(async () => {
    external = await mkdtemp(join(tmpdir(), 'notes-ext-'));
    await mkdir(join(root, '.ofl'), { recursive: true });
  });
  afterEach(() => rm(external, { recursive: true, force: true }));

  /** Creates a symlink, or returns false on a platform/filesystem that forbids them (explicit skip). */
  const linked = async (target: string, path: string): Promise<boolean> => {
    try {
      await symlink(target, path);
      return true;
    } catch {
      return false; // e.g. Windows without privilege: the test is skipped, not failed.
    }
  };

  it('rejects reads and writes through a symlink that escapes the vault', async () => {
    await writeFile(join(external, 'secret.md'), 'secret');
    if (!(await linked(join(external, 'secret.md'), join(root, 'leak.md')))) return;
    expect(await store.read(root, 'leak.md')).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
    expect(await store.write(root, 'leak.md', 'hacked')).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
    expect(await readFile(join(external, 'secret.md'), 'utf8')).toBe('secret'); // untouched
  });

  it('rejects access through a symlinked ancestor directory', async () => {
    if (!(await linked(external, join(root, 'out')))) return;
    await writeFile(join(external, 'x.md'), 'ext');
    expect(await store.read(root, 'out/x.md')).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
    expect(await store.write(root, 'out/new.md', 'y')).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
    expect(await readdir(external)).toEqual(['x.md']); // no file created outside the vault
  });

  it('follows an internal symlink and writes through to its target, preserving the link', async () => {
    unwrap(await store.write(root, 'real.md', 'original'));
    if (!(await linked(join(root, 'real.md'), join(root, 'alias.md')))) return;
    const doc = unwrap(await store.read(root, 'alias.md'));
    expect(doc.source).toBe('original');
    expect(doc.physicalKey).toBe('real.md');
    unwrap(await store.write(root, 'alias.md', 'updated'));
    expect(await readFile(join(root, 'real.md'), 'utf8')).toBe('updated');
    expect((await lstat(join(root, 'alias.md'))).isSymbolicLink()).toBe(true); // link preserved
  });

  it('rejects a symlink that resolves into the reserved .ofl area', async () => {
    await writeFile(join(root, '.ofl', 'config.yaml'), 'x');
    if (!(await linked(join(root, '.ofl', 'config.yaml'), join(root, 'sneak.md')))) return;
    expect(await store.read(root, 'sneak.md')).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
  });

  it('treats a dangling symlink as not found to read, validation to write, conflict to create', async () => {
    if (!(await linked(join(root, 'nowhere.md'), join(root, 'dangling.md')))) return;
    expect(await store.read(root, 'dangling.md')).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
    expect(await store.write(root, 'dangling.md', 'x')).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
    expect(await store.write(root, 'dangling.md', 'x', { createOnly: true })).toMatchObject({
      ok: false,
      error: { code: 'CONFLICT' },
    });
  });

  it('rejects a symlink loop as validation, never as missing', async () => {
    if (!(await linked(join(root, 'b.md'), join(root, 'a.md')))) return;
    if (!(await linked(join(root, 'a.md'), join(root, 'b.md')))) return;
    expect(await store.read(root, 'a.md')).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
  });

  it('reports real-path keys and never lists files from a symlinked directory that escapes', async () => {
    unwrap(await store.write(root, 'note.md', 'hi'));
    await writeFile(join(external, 'ext.md'), 'ext');
    if (!(await linked(external, join(root, 'escape')))) return;
    const listed = await store.list(root, ['**/*.md'], []);
    expect(listed.map((f) => f.path)).toEqual(['note.md']); // escape/ext.md filtered out
    expect(listed[0]!.physicalKey).toBe('note.md');
  });
});
