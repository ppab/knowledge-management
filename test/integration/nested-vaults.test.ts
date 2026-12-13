import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** The real CLI (through tsx) on a vault with another inside it (decision 0014). */
const run = promisify(execFile);
const tsx = resolve(import.meta.dirname, '../../node_modules/.bin/tsx');
const main = resolve(import.meta.dirname, '../../src/interfaces/cli/main.ts');

let base: string;
let root: string;
let inner: string;
let env: NodeJS.ProcessEnv;

const ofl = async (cwd: string, ...args: string[]): Promise<{ code: number; json: unknown }> => {
  try {
    const { stdout } = await run(tsx, [main, ...args, '--json'], { cwd, env });
    return { code: 0, json: JSON.parse(stdout) };
  } catch (error) {
    const e = error as { code?: number; stdout?: string; stderr?: string };
    if (!e.stdout) {
      throw new Error(`ofl ${args.join(' ')}: ${e.stderr ?? String(error)}`, { cause: error });
    }
    return { code: e.code ?? -1, json: JSON.parse(e.stdout) };
  }
};

interface Listed {
  entries: { vault: string; path: string; title: string }[];
}
const listed = async (cwd: string, ...args: string[]) =>
  ((await ofl(cwd, ...args, 'list')).json as Listed).entries
    .map((e) => `${e.vault}:${e.path}`)
    .sort();

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'notes-nested-')));
  root = join(base, 'my-notes');
  inner = join(root, 'projects', 'x');
  env = { ...process.env, XDG_CONFIG_HOME: join(base, 'config') };
  await mkdir(join(root, 'inbox'), { recursive: true });
  await mkdir(join(base, 'elsewhere'));
  expect((await ofl(root, 'init', '--name', 'my-notes')).code).toBe(0);
  expect((await ofl(root, 'capture', '--title', 'Root note')).code).toBe(0);
  // Written while `projects/x` was a plain folder, so the outer vault has it indexed.
  expect(
    (await ofl(root, 'capture', '--title', 'X note', '--path', 'projects/x/x-note.md')).code,
  ).toBe(0);
  expect(await listed(root)).toEqual(['my-notes:projects/x/x-note.md', 'my-notes:root-note.md']);
  expect((await ofl(inner, 'init', '--name', 'x')).code).toBe(0);
});
afterAll(() => rm(base, { recursive: true, force: true }));

describe('ofl CLI — a vault inside a vault', () => {
  it('lists every entry once, under the nearest vault above it', async () => {
    expect(await listed(root)).toEqual(['my-notes:root-note.md', 'x:x-note.md']);
    expect(await listed(join(root, 'inbox'))).toEqual(['my-notes:root-note.md', 'x:x-note.md']);
    expect(await listed(inner)).toEqual(['x:x-note.md']);
  });

  it('finds an entry of the inner vault by its title from the outer one', async () => {
    const shown = await ofl(root, 'show', 'X note');
    expect(shown).toMatchObject({ code: 0, json: { vault: 'x', path: 'x-note.md' } });
  });

  it('says which vaults it found, and where', async () => {
    const scope = (await ofl(root, 'scope', 'show')).json as {
      members: { name: string; within?: string }[];
    };
    expect(scope.members.map((m) => [m.name, m.within])).toEqual([
      ['my-notes', undefined],
      ['x', root],
    ]);
  });

  it('captures in the vault around the working directory, or in the one named', async () => {
    const at = async (cwd: string, title: string, ...args: string[]) =>
      ((await ofl(cwd, 'capture', '--title', title, ...args)).json as { vault: string }).vault;
    expect(await at(join(root, 'inbox'), 'In the outer vault')).toBe('my-notes');
    expect(await at(inner, 'In the inner vault')).toBe('x');
    expect(await at(root, 'Named', '--in', 'x')).toBe('x');
    expect(await at(join(base, 'elsewhere'), 'From elsewhere', '--vault', root)).toBe('my-notes');
    expect(await readdir(inner)).toEqual(
      expect.arrayContaining(['in-the-inner-vault.md', 'named.md']),
    );
  });

  it('refuses to put an entry of the outer vault inside the inner one', async () => {
    const refused = await ofl(
      root,
      'capture',
      '--title',
      'Misplaced',
      '--path',
      'projects/x/misplaced.md',
    );
    expect(refused).toMatchObject({ code: 6, json: { error: { code: 'VALIDATION' } } });
  });

  it("gives the inner vault the outer one's settings, plugins and templates", async () => {
    await mkdir(join(root, '.ofl', 'templates'), { recursive: true });
    await writeFile(
      join(root, '.ofl', 'templates', 'study.md'),
      '---\nid: "{{id}}"\ntitle: "{{title}}"\n---\n\nFrom the outer vault.\n',
    );
    expect((await ofl(root, 'config', 'set', 'editor', 'vi')).code).toBe(0);
    expect((await ofl(root, 'config', 'set', 'plugins.todos', 'on')).code).toBe(0);

    interface Shown {
      vaults: { vault: string; settings: { key: string; value?: unknown; inherited?: string }[] }[];
    }
    const settings = async () => {
      const [x] = ((await ofl(inner, 'config', 'show')).json as Shown).vaults;
      return Object.fromEntries((x?.settings ?? []).map((s) => [s.key, [s.value, s.inherited]]));
    };
    expect(await settings()).toMatchObject({
      editor: ['vi', root],
      'plugins.todos': [true, root],
      'vault.name': ['x', undefined],
    });

    const captured = await ofl(inner, 'capture', '--title', 'Studied', '--template', 'study');
    expect(captured).toMatchObject({ code: 0, json: { vault: 'x' } });
    expect(await readFile(join(inner, 'studied.md'), 'utf8')).toContain('From the outer vault.');

    // Off in the inner vault only, then on again as the outer one has it.
    expect((await ofl(inner, 'config', 'set', 'plugins.todos', 'off')).code).toBe(0);
    expect(await readFile(join(inner, '.ofl', 'config.yaml'), 'utf8')).toContain('todos: false');
    expect(await settings()).toMatchObject({ 'plugins.todos': [false, undefined] });
    expect(await readFile(join(root, '.ofl', 'config.yaml'), 'utf8')).toContain('todos: {}');
    expect((await ofl(inner, 'config', 'set', 'plugins.todos', 'on')).code).toBe(0);
    expect(await settings()).toMatchObject({ 'plugins.todos': [true, root] });

    expect((await ofl(inner, 'config', 'set', 'inherit', 'false')).code).toBe(0);
    expect(await settings()).toMatchObject({
      inherit: [false, undefined],
      'plugins.todos': [false, undefined],
    });
    expect((await settings()).editor).toEqual([undefined, undefined]);
    const refused = await ofl(inner, 'capture', '--title', 'Again', '--template', 'study');
    expect(refused).toMatchObject({ code: 3, json: { error: { code: 'NOT_FOUND' } } });
    // Still found from the outer vault.
    expect(await listed(root)).toContain('x:studied.md');
  });
});
