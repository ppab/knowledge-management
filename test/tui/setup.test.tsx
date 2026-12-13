import { afterEach, describe, expect, it, vi } from 'vitest';

// Without a terminal Ink drops every colour, so they are forced on before it loads.
vi.hoisted(() => {
  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
});

import type { DirectorySurvey } from '../../src/application/ports.js';
import { unavailable } from '../../src/domain/errors.js';
import { err, ok, unwrap } from '../../src/domain/result.js';
import { Setup } from '../../src/interfaces/tui/screens/Setup.js';
import { createTheme } from '../../src/interfaces/tui/theme.js';
import { buildTuiRegistry } from '../../src/interfaces/tui/tui.js';
import { firstPartyPlugins } from '../../src/plugins/index.js';
import { fixture, type Fixture } from '../fakes/index.js';
import { KEYS, renderTerminal, type Terminal, type TerminalOptions } from './harness.js';

/** The setup flow on its own, in `/proj/wiki`; `run-tui.test.ts` has what comes before and after. */
const DIR = '/proj/wiki';

// eslint-disable-next-line no-control-regex
const COLOUR = /\u001B\[(3|4|9|10)[0-7]m/;

let term: Terminal | undefined;
afterEach(() => term?.unmount());

const begin = async (
  arrange: (f: Fixture) => void = () => undefined,
  {
    size = { columns: 80, rows: 24 },
    env = {},
    dir = DIR,
  }: { size?: TerminalOptions; env?: object; dir?: string } = {},
) => {
  const f = fixture();
  arrange(f);
  const scope = { members: [] };
  const onCreated = vi.fn();
  const started = renderTerminal(
    <Setup
      services={{
        deps: f.deps,
        scope,
        registry: unwrap(buildTuiRegistry(f.deps, scope, firstPartyPlugins)),
        plugins: firstPartyPlugins,
        configError: null,
        requestEdit: () => undefined,
        requestReload: () => undefined,
        cwd: DIR,
        theme: createTheme({ ...env }),
      }}
      dir={dir}
      onCreated={onCreated}
    />,
    size,
  );
  term = started;
  await started.waitFor('step 1 of');
  return { f, t: started, onCreated };
};

const ended = async (t: Terminal): Promise<boolean> =>
  Promise.race([
    t.waitUntilExit().then(() => true),
    new Promise<false>((resolve) =>
      setTimeout(() => {
        resolve(false);
      }, 300),
    ),
  ]);

const MIXED: DirectorySurvey = {
  markdown: 1200,
  others: true,
  partial: true,
  directories: [
    { name: 'docs', markdown: 1200, partial: true },
    { name: 'src', markdown: 0, partial: false },
  ],
};

describe('setup', () => {
  it('creates what was chosen, step by step', async () => {
    const { f, t, onCreated } = await begin((f) => f.surveys.set(DIR, MIXED));
    expect(t.stdout.frames.join('')).toMatch(COLOUR);
    expect(t.frame()).toContain('│ wiki ');
    expect(t.frame()).toContain(DIR);
    await t.press(KEYS.backspace, 'q', KEYS.enter); // `q` is a letter here

    const dirs = await t.waitFor('Directory for notes');
    expect(dirs).toContain('step 2 of 7');
    expect(dirs).toMatch(/▸ notes\/ +new directory/);
    expect(dirs).toMatch(/\. \(everything\) +1000\+ files/);
    expect(dirs).toMatch(/docs\/ +1000\+ files/);
    expect(dirs).not.toContain('src/');
    await t.press('j', 'j', KEYS.enter);

    await t.waitFor('Ids of entries');
    await t.press('j', 'j', KEYS.enter);
    await t.waitFor('Format of the ids');
    await t.press(KEYS.ctrlU);
    await t.type('{date}');
    await t.press(KEYS.enter);
    expect(t.frame()).toContain('must contain {ulid}');
    await t.type('-{ulid}');
    await t.press(KEYS.enter);

    const plugins = await t.waitFor('step 4 of 7');
    expect(plugins).not.toContain('[x]');
    for (const { name } of firstPartyPlugins) expect(plugins).toContain(`[ ] ${name}`);
    await t.press(' ', KEYS.enter);

    const templates = await t.waitFor('Starter templates');
    expect(templates).toMatch(/\[·\] todos\/task +included with todos/);
    expect(templates).not.toContain('goals/goal');
    await t.press(' ', 'j', 'j', ' ', KEYS.enter);

    expect(await t.waitFor('step 6 of 7')).toContain('git');
    await t.press(KEYS.enter);

    const review = await t.waitFor('Create this vault?');
    for (const line of [/wikq/, /docs\//, /\{date\}-\{ulid\}/, /todos/, /meeting, daily/]) {
      expect(review).toMatch(line);
    }
    expect(f.vaults.has(DIR)).toBe(false);
    await t.press(KEYS.enter);
    expect(await ended(t)).toBe(true);

    expect(f.vaults.get(DIR)).toMatchObject({
      name: 'wikq',
      include: ['docs/**/*.md'],
      identity: { strategy: 'formatted', format: '{date}-{ulid}' },
      plugins: { todos: {} },
    });
    expect([...f.writtenTemplates.keys()]).toEqual([`${DIR}/meeting`, `${DIR}/daily`]);
    expect(unwrap(await f.deps.revisions.isRepository(DIR))).toBe(true);
    expect(onCreated).toHaveBeenCalledExactlyOnceWith({
      text: 'Created vault "wikq" · plugins: todos · templates: meeting, daily · git repository',
      level: 'info',
    });
  });

  it('makes a plain vault from the answers it suggests', async () => {
    const { f, t } = await begin((f) => {
      f.revisions.enable('/proj');
    });
    await t.press(KEYS.enter);
    expect(await t.waitFor('step 2 of 6')).toContain('▸ . (everything)');
    await t.press(KEYS.enter, KEYS.enter, KEYS.enter, KEYS.enter);
    const review = await t.waitFor('step 6 of 6');
    expect(review).not.toContain('git'); // it is in a repository already
    await t.press(KEYS.enter);
    expect(await ended(t)).toBe(true);
    const config = f.vaults.get(DIR);
    expect(config).toMatchObject({ name: 'wiki', include: ['**/*.md'] });
    expect(config).not.toHaveProperty('plugins');
    expect(f.writtenTemplates.size).toBe(0);
  });

  it('goes back a step at a time, keeping what each one held', async () => {
    const { f, t } = await begin();
    await t.press('i', KEYS.enter, 'G', KEYS.down, KEYS.enter);
    await t.waitFor('A path inside the vault');
    await t.type('../x');
    await t.press(KEYS.enter);
    expect(t.frame()).toContain('Path escapes the vault root');
    await t.press(KEYS.ctrlU, 'n', KEYS.enter, KEYS.enter);
    await t.waitFor('step 4 of 7');
    await t.press('j', ' ', KEYS.escape); // left without Enter
    await t.waitFor('Ids of entries');
    await t.press(KEYS.enter);
    expect(await t.waitFor('step 4 of 7')).toContain('[x] goals');
    await t.press(KEYS.escape, KEYS.escape);
    expect(await t.waitFor('A path inside the vault')).toContain('│ n ');
    await t.press(KEYS.escape);
    expect(await t.waitFor('other…')).toContain('▸ other…');
    await t.press(KEYS.escape);
    expect(await t.waitFor('step 1 of 7')).toContain('│ wikii ');
    await t.press(KEYS.escape);
    expect(await ended(t)).toBe(true);
    expect(f.vaults.has(DIR)).toBe(false);
  });

  it.each([1, 2, 3, 4, 5, 6])('cancels with q after %i steps and leaves no trace', async (n) => {
    const { f, t, onCreated } = await begin();
    const writes = vi.spyOn(f.deps.vaults, 'create');
    for (let i = 0; i < n; i += 1) {
      await t.press(KEYS.enter);
      await t.waitFor(`step ${String(i + 2)} of 7`);
    }
    await t.press('q');
    expect(await ended(t)).toBe(true);
    expect(writes).not.toHaveBeenCalled();
    expect(f.writtenTemplates.size).toBe(0);
    expect(unwrap(await f.deps.revisions.isRepository(DIR))).toBe(false);
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('creates once, whatever is pressed meanwhile', async () => {
    const { f, t, onCreated } = await begin();
    const create = f.deps.vaults.create.bind(f.deps.vaults);
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const slow = vi.fn(async (...args: Parameters<typeof create>) => {
      await held;
      return create(...args);
    });
    Object.assign(f.deps.vaults, { create: slow });
    for (let i = 0; i < 6; i += 1) await t.press(KEYS.enter);
    await t.waitFor('Create this vault?');
    t.stdin.write(KEYS.enter);
    t.stdin.write(KEYS.enter);
    await t.press(KEYS.enter, 'y', 'q', KEYS.escape);
    expect(t.frame()).toContain('Creating…');
    expect(slow).toHaveBeenCalledOnce();
    release();
    expect(await ended(t)).toBe(true);
    expect(onCreated).toHaveBeenCalledOnce();
  });

  it('stays on the review when the vault cannot be made, and can try again', async () => {
    const { f, t, onCreated } = await begin();
    const create = f.deps.vaults.create.bind(f.deps.vaults);
    const cause = "Error: EACCES: permission denied, mkdir '/proj/wiki/.ofl'";
    const failing = () => Promise.resolve(err(unavailable(`Cannot initialize ${DIR}`, { cause })));
    Object.assign(f.deps.vaults, { create: failing });
    for (let i = 0; i < 7; i += 1) await t.press(KEYS.enter);
    const refused = await t.waitFor('Not created: EACCES: permission denied');
    expect(refused).toContain('step 7 of 7');
    expect(f.writtenTemplates.size).toBe(0);
    expect(unwrap(await f.deps.revisions.isRepository(DIR))).toBe(false);

    Object.assign(f.deps.vaults, { create });
    f.vaults.set(DIR, f.vault.config); // made by someone else in the meantime
    await t.press(KEYS.enter);
    await t.waitFor('is already a vault');
    expect(f.vaults.get(DIR)).toBe(f.vault.config);
    f.vaults.delete(DIR);
    await t.press(KEYS.escape);
    expect(await t.waitFor('step 6 of 7')).not.toContain('already a vault');
    await t.press(KEYS.enter, KEYS.enter);
    expect(await ended(t)).toBe(true);
    expect(onCreated).toHaveBeenCalledOnce();
  });

  it('reports what could not be added to the new vault', async () => {
    const { f, t, onCreated } = await begin((f) => {
      f.deps.revisions.init = () => Promise.resolve(err(unavailable('no room')));
    });
    for (let i = 0; i < 7; i += 1) await t.press(KEYS.enter);
    const shown = await t.waitFor('No repository: no room');
    expect(shown).toContain('Created vault "wiki"');
    expect(shown).not.toContain('without a vault');
    expect(f.vaults.has(DIR)).toBe(true);
    expect(onCreated).not.toHaveBeenCalled();
    await t.press(KEYS.enter);
    expect(await ended(t)).toBe(true);
    expect(onCreated).toHaveBeenCalledExactlyOnceWith({
      text: 'Created vault "wiki"',
      level: 'info',
    });
  });

  it('shows every reason in full in 40x15, and can be left there', async () => {
    const size = { columns: 40, rows: 15 };
    const { f, t, onCreated } = await begin(
      (f) => {
        const cause = `Error: EACCES: permission denied, open '${DIR}/.ofl/templates/LAST'`;
        f.deps.templates.writeTemplate = (_root, name) =>
          Promise.resolve(err(unavailable(`Cannot write template "${name}"`, { cause })));
      },
      { size },
    );
    for (let i = 0; i < 4; i += 1) await t.press(KEYS.enter);
    await t.waitFor('Starter templates');
    await t.press(' ', 'j', ' ', 'j', ' ', 'j', ' ', KEYS.enter, KEYS.enter, KEYS.enter);
    const first = await t.waitFor('Created, but not all of it');
    expect(first).toContain('Template meeting not added');
    expect(first).toContain('╰');
    let seen = first;
    for (let i = 0; i < 30; i += 1) {
      await t.press('j');
      seen += t.frame();
    }
    for (const name of ['meeting', 'decision', 'daily', 'idea']) {
      expect(seen).toContain(`Template ${name} not added`);
    }
    expect(t.frame()).toContain("LAST'");
    await t.press('q');
    expect(await ended(t)).toBe(true);
    expect(f.vaults.has(DIR)).toBe(true);
    expect(onCreated).not.toHaveBeenCalled();
  });

  it('keeps every answer on the review in 40x15 when some are long', async () => {
    const { t } = await begin(undefined, {
      size: { columns: 40, rows: 15 },
      dir: '/home/someone/projects/with/a/long/path/to/the/directory/of/the/wiki',
    });
    await t.press(KEYS.enter, KEYS.enter, 'j', 'j', KEYS.enter, KEYS.enter);
    await t.waitFor('[ ] todos');
    await t.press(' ', 'j', ' ', 'j', ' ', KEYS.enter);
    await t.waitFor('[ ] meeting');
    await t.press(' ', 'j', ' ', 'j', ' ', 'j', ' ', KEYS.enter, KEYS.enter);
    const review = await t.waitFor('Create this vault?');
    for (const label of ['name', 'notes', 'ids', 'plugins', 'templates', 'git']) {
      expect(review).toMatch(new RegExp(`│ ${label} `));
    }
    expect(review).toContain('new repository');
    expect(review).toMatch(/meeting.*…/); // and a cut is marked
  });

  it('does without git, and without a look at the directory', async () => {
    const { t } = await begin((f) => {
      const failed = () => Promise.resolve(err(unavailable('no')));
      f.deps.revisions.isRepository = failed;
      Object.assign(f.deps.vaults, { survey: failed });
    });
    await t.press(KEYS.enter);
    const dirs = await t.waitFor('step 2 of 6');
    expect(dirs).toContain('▸ notes/');
    expect(dirs).not.toMatch(/\d files?/);
    await t.press(KEYS.enter, KEYS.enter, KEYS.enter, KEYS.enter);
    expect(await t.waitFor('step 6 of 6')).not.toContain('git');
  });

  it('can be left while the directory is being looked at', async () => {
    const f = fixture();
    let found: (survey: DirectorySurvey) => void = () => undefined;
    f.deps.vaults.survey = () =>
      new Promise((resolve) => {
        found = (survey) => {
          resolve(ok(survey));
        };
      });
    const scope = { members: [] };
    const t = renderTerminal(
      <Setup
        services={{
          deps: f.deps,
          scope,
          registry: unwrap(buildTuiRegistry(f.deps, scope, [])),
          plugins: [],
          configError: null,
          requestEdit: () => undefined,
          requestReload: () => undefined,
          cwd: DIR,
          theme: createTheme({}),
        }}
        dir={DIR}
        onCreated={() => undefined}
      />,
    );
    term = t;
    await t.press(KEYS.enter);
    await t.waitFor('Looking at the directory…');
    await t.press(KEYS.escape);
    await t.waitFor('Name of the vault');
    await t.press(KEYS.enter);
    found(MIXED);
    expect(await t.waitFor('Directory for notes')).toContain('docs/');
  });

  it.each([
    { columns: 80, rows: 24 },
    { columns: 40, rows: 15 },
  ])('shows every step whole in $columns x $rows, without colour', async (size) => {
    const { t } = await begin((f) => f.surveys.set(DIR, MIXED), { size, env: { NO_COLOR: '1' } });
    const steps = [
      { title: 'Name of the vault', keys: [KEYS.enter] },
      {
        title: 'Directory for notes',
        cursor: 'notes/',
        keys: [KEYS.down, KEYS.down, KEYS.down, KEYS.enter],
      },
      { title: 'A path inside', keys: ['d', KEYS.enter] },
      { title: 'Ids of entries', cursor: 'ulid', keys: ['j', 'j', KEYS.enter] },
      { title: 'Format of the ids', keys: [KEYS.enter] },
      { title: 'Plugins', cursor: '[ ] todos', keys: [' ', 'j', ' ', 'j', ' ', KEYS.enter] },
      {
        title: 'Starter templates',
        cursor: '[ ] meeting',
        keys: [' ', 'j', ' ', 'j', ' ', 'j', ' ', KEYS.enter],
      },
      { title: 'Start a git repository here?', cursor: 'yes', keys: [KEYS.enter] },
      { title: 'Create this vault?', keys: [] },
    ];
    for (const { title, cursor, keys } of steps) {
      const frame = await t.waitFor(title);
      const lines = frame.trimEnd().split('\n');
      expect(lines.length).toBeLessThanOrEqual(size.rows);
      expect(Math.max(...lines.map((line) => line.length))).toBeLessThanOrEqual(size.columns);
      expect(frame).toContain('╰'); // the dialog ends on the screen
      expect(frame).toMatch(/Enter (next|create)/);
      expect(frame).toContain('quit without a vault');
      if (cursor !== undefined) expect(frame).toContain(`▸ ${cursor}`);
      expect(t.stdout.frames.join('')).not.toMatch(COLOUR);
      await t.press(...keys);
    }
    const review = t.frame();
    for (const part of ['wiki', 'd/', 'courses', 'idea', 'new repository']) {
      expect(review).toContain(part);
    }
  });
});
