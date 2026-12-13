import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { listEntries } from '../../src/application/entries/list-entries.js';
import { suggestEntriesDirs } from '../../src/application/vault/suggest-entries-dirs.js';
import { initVault, loadScope } from '../../src/application/vault/vault.js';
import { unwrap } from '../../src/domain/result.js';
import { createDeps } from '../../src/infrastructure/deps.js';
import { buildProgram } from '../../src/interfaces/cli/program.js';
import { runTui } from '../../src/interfaces/tui/tui.js';
import { firstPartyPlugins } from '../../src/plugins/index.js';
import { fakeEditor, FakeStdin, FakeStdout, KEYS } from '../tui/harness.js';

/** The setup flow through `runTui` on the real adapters, against what `ofl init` writes. */
const exec = promisify(execFile);
const deps = createDeps();

let base: string;
beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'notes-setup-'));
});
afterEach(() => rm(base, { recursive: true, force: true }));

/** Every file under `dir` with its text, the vault's id and the index aside; directories too. */
const contents = async (dir: string): Promise<Record<string, string>> => {
  const found = await readdir(dir, { recursive: true, withFileTypes: true });
  const kept = found
    .map((entry) => ({ entry, path: join(entry.parentPath, entry.name).slice(dir.length + 1) }))
    .filter(({ path }) => !path.startsWith('.git/') && !path.includes('index.sqlite'));
  return Object.fromEntries(
    await Promise.all(
      kept.map(async ({ entry, path }) => [
        path,
        entry.isDirectory()
          ? 'directory'
          : (await readFile(join(dir, path), 'utf8')).replace(/id: \w{26}\n/, 'id: ID\n'),
      ]),
    ),
  ) as Record<string, string>;
};

const open = (dir: string) => {
  const stdin = new FakeStdin();
  const stdout = new FakeStdout(80, 24);
  const running = runTui({
    deps,
    editor: fakeEditor(),
    watcher: { watch: () => Promise.resolve(() => Promise.resolve()) },
    plugins: firstPartyPlugins,
    setupIn: dir,
    loadScope: () => loadScope(deps, { cwd: dir }),
    cwd: dir,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stdout: stdout as unknown as NodeJS.WriteStream,
    env: { OFL_NO_SPLASH: '1' },
  });
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      stdin.write(key);
      await new Promise((resolve) => setTimeout(resolve, 60));
    }
  };
  const renders = () => stdin.rawMode.filter((on) => on).length;
  return { running, press, renders };
};

it('writes what ofl init writes for the same answers, and captures into it', async () => {
  const viaTui = join(base, 'tui', 'wiki');
  const viaCli = join(base, 'cli', 'wiki');
  await mkdir(viaTui, { recursive: true });
  await mkdir(viaCli, { recursive: true });

  const { running, press, renders } = open(viaTui);
  await expect.poll(renders).toBe(1);
  // The directory and Git are looked at while the name is on the screen.
  await new Promise((resolve) => setTimeout(resolve, 1000));
  await press(KEYS.enter, 'k', KEYS.enter, KEYS.enter); // notes/, ulid
  await press(' ', 'j', ' ', KEYS.enter, ' ', KEYS.enter); // todos and goals; meeting
  await press(KEYS.enter, KEYS.enter); // a repository; create
  await expect.poll(renders, { timeout: 5000 }).toBe(2);

  const codes: number[] = [];
  const io = { deps, editor: fakeEditor(), cwd: viaCli, out: () => undefined };
  await buildProgram({ ...io, errOut: () => undefined }, (code) => codes.push(code)).parseAsync(
    ['init', '--dir', 'notes', '--plugins', 'todos,goals', '--templates', 'meeting'],
    { from: 'user' },
  );
  expect(codes).toEqual([0]);
  const { '.git': git, ...written } = await contents(viaTui);
  expect(git).toBe('directory');
  expect(written).toEqual(await contents(viaCli));
  expect(Object.keys(written)).toContain('.ofl/templates/meeting.md');
  const { stdout } = await exec('git', ['rev-list', '--all', '--count'], { cwd: viaTui });
  expect(stdout.trim()).toBe('0');

  await press('c', 'H', 'i', KEYS.enter, 'j', 'j', 'j', KEYS.enter); // the template that was just copied
  const scope = unwrap(await loadScope(deps, { cwd: viaTui }));
  await expect
    .poll(async () => unwrap(await listEntries(deps, scope)).map((e) => [e.title, e.type]))
    .toEqual([['Hi', 'meeting']]);
  await press(' ', 'q');
  expect((await running).ok).toBe(true);
});

it('counts for each suggested directory the files a vault there would list', async () => {
  const files = [
    'top.md',
    'real/z.md',
    'packages/app/doc.md',
    'packages/app/node_modules/dep/README.md',
    'docs/node_modules/x/a.md',
    'docs/b.md',
    'docs/.hidden/c.md',
    'node_modules/y/README.md',
  ];
  const fill = async (dir: string) => {
    for (const file of files) {
      await mkdir(dirname(join(dir, file)), { recursive: true });
      await writeFile(join(dir, file), 'text\n');
    }
  };
  const looked = join(base, 'looked');
  await fill(looked);
  const { options } = await suggestEntriesDirs(deps, looked);
  expect(options.map(({ dir }) => dir)).toEqual(['notes', '.', 'docs', 'packages', 'real']);
  for (const [i, { dir: entriesDir, markdown }] of options.entries()) {
    const dir = join(base, String(i));
    await fill(dir);
    unwrap(await initVault(deps, { dir, entriesDir }));
    const listed = unwrap(await listEntries(deps, unwrap(await loadScope(deps, { cwd: dir }))));
    expect([entriesDir, listed.length]).toEqual([entriesDir, markdown]);
  }
});

it('leaves the directory as it was when it is cancelled', async () => {
  const { running, press, renders } = open(base);
  await expect.poll(renders).toBe(1);
  await press(KEYS.enter, KEYS.escape, KEYS.escape);
  expect((await running).ok).toBe(true);
  expect(await readdir(base)).toEqual([]);
});
