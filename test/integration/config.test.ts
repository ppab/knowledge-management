import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

/** `ofl config` through the real CLI, with a private XDG config. */
const run = promisify(execFile);
const tsx = resolve(import.meta.dirname, '../../node_modules/.bin/tsx');
const main = resolve(import.meta.dirname, '../../src/interfaces/cli/main.ts');

let base: string;
let root: string;
let userFile: string;

const ofl = async (cwd: string, ...args: string[]) => {
  const env = { ...process.env, XDG_CONFIG_HOME: join(base, 'xdg') };
  try {
    const { stdout, stderr } = await run(tsx, [main, ...args], { cwd, env });
    return { code: 0, stdout, stderr };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    return { code: e.code ?? -1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
  }
};

interface Listing {
  file: string;
  settings: { key: string; value?: unknown; isDefault: boolean; readOnly?: boolean }[];
  nested: { key: string; summary: string; file: string }[];
}

beforeAll(async () => {
  // The CLI reports its real working directory, and macOS's temporary one is behind a symlink.
  base = await realpath(await mkdtemp(join(tmpdir(), 'notes-config-')));
  root = join(base, 'demo');
  userFile = join(base, 'xdg', 'ofl', 'config.yaml');
  await mkdir(root);
  expect((await ofl(root, 'init', '--name', 'demo', '--dir', 'notes')).code).toBe(0);
});
afterAll(() => rm(base, { recursive: true, force: true }));

describe('ofl config show', () => {
  it('lists every setting with its value, its default marker and the file', async () => {
    const file = join(root, '.ofl', 'config.yaml');
    await writeFile(
      file,
      `${await readFile(file, 'utf8')}plugins:\n  todos:\npublications:\n  site: { destination: html, output: ./dist }\n`,
    );
    const text = await ofl(root, 'config', 'show');
    expect(text.code).toBe(0);
    expect(text.stdout).toContain(`file: ${file}`);
    expect(text.stdout).toMatch(/^vault\.name +demo$/m);
    expect(text.stdout).toMatch(/^vault\.id +\S+ +read-only$/m);
    expect(text.stdout).toMatch(/^editor +- +default$/m);
    expect(text.stdout).toMatch(/^entries\.include +notes\/\*\*\/\*\.md$/m);
    expect(text.stdout).toMatch(/^identity\.strategy +ulid +default$/m);
    expect(text.stdout).toMatch(/^plugins\.todos +true$/m);
    expect(text.stdout).toMatch(/^plugins\.courses +false +default$/m);
    expect(text.stdout).toMatch(/^publications\.site +html → \.\/dist +edit in file$/m);

    const { vaults } = JSON.parse((await ofl(root, 'config', 'show', '--json')).stdout) as {
      vaults: (Listing & { vault: string; root: string })[];
    };
    expect(vaults).toHaveLength(1);
    expect(vaults[0]).toMatchObject({ vault: 'demo', root, file });
    expect(vaults[0]!.settings.find((s) => s.key === 'entries.include')).toMatchObject({
      section: 'Entries',
      type: 'string-list',
      value: ['notes/**/*.md'],
      default: ['**/*.md'],
      isDefault: false,
    });
    expect(vaults[0]!.nested).toMatchObject([{ key: 'publications.site', file }]);
  });

  it('shows the user configuration from anywhere, whether or not the file exists', async () => {
    const none = await ofl(base, 'config', 'show', '--user');
    expect(none.code).toBe(0);
    expect(none.stdout).toContain(`file: ${userFile}`);
    expect(none.stdout).toMatch(/^scopes +- +edit in file$/m);

    await mkdir(join(base, 'xdg', 'ofl'), { recursive: true });
    await writeFile(userFile, `scopes:\n  all:\n    vaults: [${root}, ${join(base, 'gone')}]\n`);
    const listing = JSON.parse(
      (await ofl(base, 'config', 'show', '--user', '--json')).stdout,
    ) as Listing;
    expect(listing).toMatchObject({
      file: userFile,
      settings: [],
      nested: [{ key: 'scopes', summary: 'all (2 vaults)' }],
    });
  });

  it('lists each vault of a composite scope and the ones it could not open', async () => {
    const result = await ofl(base, '--scope', 'all', 'config', 'show');
    expect(result.code).toBe(0);
    expect(result.stdout).toContain('[demo]\nfile: ');
    expect(result.stdout).toContain(`[${join(base, 'gone')}]\nunavailable: `);
  });

  it('fails like every command without a vault or with an invalid file, naming it', async () => {
    expect((await ofl(base, 'config', 'show')).code).toBe(3);
    const only = await ofl(base, '--vault', join(base, 'gone'), 'config', 'show', '--json');
    expect(only.code).toBe(7);

    const bad = join(base, 'bad');
    await mkdir(join(bad, '.ofl'), { recursive: true });
    await writeFile(join(bad, '.ofl', 'config.yaml'), 'vault: { id: B }\n');
    const invalid = await ofl(bad, 'config', 'show', '--json');
    expect(invalid.code).toBe(6);
    expect(JSON.parse(invalid.stdout)).toMatchObject({
      error: {
        code: 'VALIDATION',
        details: { issues: [{ path: 'vault.name' }], file: join(bad, '.ofl', 'config.yaml') },
      },
    });
  });
});

describe('ofl config set and unset', () => {
  const FILE = `# my vault
vault:
  id: S1
  name:   before   # shown in the header
entries:
  include: ['notes/**/*.md']
plugins:
  # tasks
  todos: { view: week }
`;
  let vault: string;
  let file: string;
  const text = () => readFile(file, 'utf8');

  beforeEach(async () => {
    vault = join(base, 'set');
    file = join(vault, '.ofl', 'config.yaml');
    await rm(vault, { recursive: true, force: true });
    await mkdir(join(vault, '.ofl'), { recursive: true });
    await mkdir(join(vault, 'notes'));
    await writeFile(join(vault, 'notes', 'a.md'), '# A\n');
    await writeFile(file, FILE);
  });

  it('changes one value of a commented file and puts it back', async () => {
    const set = await ofl(vault, 'config', 'set', 'vault.name', 'after');
    expect(set).toMatchObject({ code: 0, stdout: `vault.name = after (${file})\n` });
    expect(await text()).toBe(FILE.replace('before', 'after'));

    const push = await ofl(vault, 'config', 'set', 'snapshot.push', 'true', '--json');
    expect(JSON.parse(push.stdout)).toEqual({
      vault: 'after',
      root: vault,
      file,
      key: 'snapshot.push',
      value: true,
      isDefault: false,
      written: true,
    });
    const unset = await ofl(vault, 'config', 'unset', 'snapshot.push', '--json');
    expect(JSON.parse(unset.stdout)).toMatchObject({
      value: false,
      isDefault: true,
      written: true,
    });
    expect(await text()).toBe(FILE.replace('before', 'after'));
  });

  it('takes several values for a list, and says when nothing changed', async () => {
    const globs = ['notes/**/*.md', 'log/**/*.md'];
    expect((await ofl(vault, 'config', 'set', 'entries.include', ...globs)).code).toBe(0);
    expect(await text()).toContain('include: [');
    const again = await ofl(vault, 'config', 'set', 'entries.include', ...globs, '--json');
    expect(JSON.parse(again.stdout)).toMatchObject({ value: globs, written: false });
  });

  it('takes an empty value as no editor and no globs', async () => {
    expect((await ofl(vault, 'config', 'set', 'editor', 'vi')).code).toBe(0);
    expect((await ofl(vault, 'config', 'set', 'editor', '')).code).toBe(0);
    expect(await text()).toBe(FILE);
    expect((await ofl(vault, 'config', 'set', 'entries.exclude', 'x/**')).code).toBe(0);
    expect((await ofl(vault, 'config', 'set', 'entries.exclude', '')).code).toBe(0);
    expect(await text()).toContain('exclude: []');
    const include = await ofl(vault, 'config', 'set', 'entries.include', '', '--json');
    expect(include.code).toBe(6);
    expect(include.stdout).toContain('at least one');
  });

  it.each<[string[], number, string]>([
    [['set', 'nope', 'x'], 3, 'No setting'],
    [['set', 'vault.id', 'x'], 6, 'read-only'],
    [['unset', 'vault.name'], 6, 'required'],
    [['set', 'identity.strategy', 'serial'], 6, 'must be one of'],
    [['set', 'identity.strategy', 'formatted'], 6, 'set identity.format'],
    [['set', 'snapshot.push', 'maybe'], 6, 'true or false'],
    [['set', 'vault.name', 'two', 'words'], 2, 'one value'],
    [['set', 'entries.include', 'x/**'], 2, '--yes'],
    [['set', 'identity.format', '{ulid}'], 2, '--yes'],
    [['set', 'plugins.todos', 'off'], 2, '--yes'],
  ])('refuses %j and leaves the file', async (args, code, message) => {
    const result = await ofl(vault, 'config', ...args, '--json');
    expect(result.code).toBe(code);
    expect(result.stdout).toContain(message);
    expect(await text()).toBe(FILE);
  });

  it('makes the confirmed changes with --yes', async () => {
    expect((await ofl(vault, 'config', 'set', 'plugins.todos', 'off', '--yes')).code).toBe(0);
    expect((await ofl(vault, 'config', 'set', 'identity.format', 'x-{ulid}', '--yes')).code).toBe(
      0,
    );
    expect(await text()).toBe(
      FILE.replace('plugins:\n', '')
        .replace('  todos: { view: week }\n', '')
        .concat('identity:\n  strategy: formatted\n  format: x-{ulid}\n'),
    );
  });

  it('needs one vault of a composite scope', async () => {
    const both = ['--vault', root, '--vault', vault];
    const none = await ofl(base, ...both, 'config', 'set', 'editor', 'vi');
    expect(none).toMatchObject({ code: 2, stderr: expect.stringContaining('--in') as string });
    const named = await ofl(base, ...both, 'config', 'set', 'editor', 'vi', '--in', vault);
    expect(named.code).toBe(0);
    expect(await text()).toContain('editor: vi');
  });
});
