import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { boundDates } from '../../src/application/calendar/calendar.js';
import { diagnose } from '../../src/application/doctor/diagnose.js';
import { captureEntry } from '../../src/application/entries/capture-entry.js';
import { listEntries } from '../../src/application/entries/list-entries.js';
import { buildRegistry } from '../../src/application/plugin/registry.js';
import { seedTemplates } from '../../src/application/templates/seed-templates.js';
import { BUILTIN_STARTERS } from '../../src/application/templates/starters.js';
import { initVault } from '../../src/application/vault/vault.js';
import { parseDateRange } from '../../src/domain/calendar/date-binding.js';
import { unwrap } from '../../src/domain/result.js';
import type { Scope } from '../../src/domain/scope/scope.js';
import { createDeps } from '../../src/infrastructure/deps.js';
import { firstPartyPlugins } from '../../src/plugins/index.js';

let base: string;
beforeAll(async () => {
  // The CLI reports its real working directory, and macOS's temporary one is behind a symlink.
  base = await realpath(await mkdtemp(join(tmpdir(), 'notes-starters-')));
});
afterAll(() => rm(base, { recursive: true, force: true }));

const names = BUILTIN_STARTERS.map((s) => s.name);

describe('a seeded vault', () => {
  it.each([
    { entriesDir: '.', include: '**/*.md', prefix: '' },
    { entriesDir: 'notes', include: 'notes/**/*.md', prefix: 'notes/' },
  ])(
    'captures with every starter straight away when it indexes $include',
    async ({ entriesDir, include, prefix }) => {
      const deps = { ...createDeps(), clock: { now: () => new Date(2026, 9, 27, 12) } };
      const dir = join(base, `vault-${entriesDir.replace('.', 'root')}`);
      await mkdir(dir);
      const plugins = firstPartyPlugins.map((p) => p.name);
      const vault = unwrap(await initVault(deps, { dir, entriesDir, plugins }, firstPartyPlugins));
      expect(vault.config.include).toEqual([include]);
      expect(unwrap(await seedTemplates(deps, dir, names)).failed).toEqual([]);

      const captured = [];
      for (const template of names) {
        captured.push(unwrap(await captureEntry(deps, vault, { title: 'A "new" one', template })));
      }
      const paths = [
        `${prefix}meetings/a-new-one.md`,
        `${prefix}decisions/a-new-one.md`,
        `${prefix}daily/2026-10-27.md`,
        `${prefix}ideas/a-new-one.md`,
      ];
      expect(captured.map((entry) => entry.path)).toEqual(paths);
      for (const [i, entry] of captured.entries()) {
        expect(entry.frontmatter).toMatchObject({
          title: 'A "new" one',
          type: names[i],
          dates: ['2026-10-27'],
        });
        expect(entry.frontmatter).not.toHaveProperty('template');
        expect(entry.source).not.toContain('{{');
      }
      expect(captured[0]?.frontmatter).toMatchObject({ attendees: [] });
      expect(captured[1]?.frontmatter).toMatchObject({ status: 'proposed' });

      // The index sees them and the calendar places them.
      const scope: Scope = { members: [{ available: true, root: dir, vault }] };
      const listed = unwrap(await listEntries(deps, scope));
      expect(listed.map((entry) => entry.path).sort()).toEqual([...paths].sort());
      const range = unwrap(parseDateRange('2026-10-27'));
      const bound = unwrap(await boundDates(deps, scope, range));
      expect(bound.map((hit) => hit.entry.path).sort()).toEqual([...paths].sort());

      // No plugin owns their types, so none finds fault with their fields.
      const registry = unwrap(buildRegistry(firstPartyPlugins, scope));
      expect(unwrap(await diagnose(deps, scope, registry)).findings).toEqual([]);

      // One daily file per date.
      expect(await captureEntry(deps, vault, { title: 'Again', template: 'daily' })).toMatchObject({
        ok: false,
        error: { code: 'CONFLICT' },
      });
    },
  );
});

const run = promisify(execFile);
const tsx = resolve(import.meta.dirname, '../../node_modules/.bin/tsx');
const main = resolve(import.meta.dirname, '../../src/interfaces/cli/main.ts');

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

describe('ofl init --plugins --templates', () => {
  it('makes a vault whose plugins and templates work at once', async () => {
    const dir = join(base, 'cli');
    await mkdir(dir);
    const init = await ofl(
      dir,
      'init',
      '--dir',
      'notes',
      '--plugins',
      'todos,goals',
      '--templates',
      'meeting',
    );
    expect(init.code).toBe(0);
    expect(init.stdout).toContain('Plugins enabled: todos, goals');
    expect(init.stdout).toContain('Templates added to .ofl/templates/: meeting');
    expect(await readdir(join(dir, '.ofl', 'templates'))).toEqual(['meeting.md']);
    expect(await readFile(join(dir, '.ofl', 'config.yaml'), 'utf8')).toContain('todos:');

    const meeting = await ofl(dir, 'capture', '--template', 'meeting', '--title', 'Sync', '--json');
    expect(JSON.parse(meeting.stdout)).toMatchObject({ path: 'notes/meetings/sync.md' });
    expect((await ofl(dir, 'todos', 'list')).code).toBe(0);
  });

  it('leaves no trace of a vault when a name is unknown', async () => {
    const dir = join(base, 'unknown');
    await mkdir(dir);
    for (const args of [
      ['--plugins', 'todos,nope'],
      ['--templates', 'meeting,nope'],
    ]) {
      const result = await ofl(dir, 'init', ...args, '--json');
      expect(result.code).toBe(3);
      expect(JSON.parse(result.stdout)).toMatchObject({
        error: { code: 'NOT_FOUND', details: { unknown: ['nope'] } },
      });
    }
    expect(await readdir(dir)).toEqual([]);
  });

  it('keeps the vault, and a template that was there, when one cannot be added', async () => {
    const dir = join(base, 'partial');
    const file = join(dir, '.ofl', 'templates', 'meeting.md');
    await mkdir(join(dir, '.ofl', 'templates'), { recursive: true });
    await writeFile(file, 'mine');
    const init = await ofl(dir, 'init', '--templates', 'meeting,idea', '--json');
    expect(init.code).toBe(5);
    expect(JSON.parse(init.stdout)).toMatchObject({
      root: dir,
      templates: { written: ['idea'], failed: [{ name: 'meeting', error: { code: 'CONFLICT' } }] },
    });
    expect(await readFile(file, 'utf8')).toBe('mine');
    expect((await ofl(dir, 'list')).code).toBe(0);
  });
});
