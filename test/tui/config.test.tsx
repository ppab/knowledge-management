import { afterEach, describe, expect, it } from 'vitest';
import { loadScope } from '../../src/application/vault/vault.js';
import { notFound, unavailable, validation } from '../../src/domain/errors.js';
import { err } from '../../src/domain/result.js';
import { entryScreen, type Screen } from '../../src/interfaces/tui/model.js';
import { todosPlugin } from '../../src/plugins/todos/plugin.js';
import { coursesPlugin } from '../../src/plugins/courses/plugin.js';
import type { Fixture } from '../fakes/index.js';
import { fakeEditor, harness, KEYS, type Harness, type Terminal } from './harness.js';

let term: Terminal | undefined;
afterEach(() => term?.unmount());

const CONFIG = '/vault/.ofl/config.yaml';
const USER_CONFIG = '/home/user/.config/ofl/config.yaml';
const LAST_VALID = 'Still running on the last valid configuration';

const onConfig = (cursor = 0): Screen[] => [
  { kind: 'list', cursor: 0 },
  { kind: 'config', cursor },
];

const invalid = (path: string, message: string) =>
  validation('Invalid vault configuration', { issues: [{ path, message }], file: CONFIG });

/** The line under the cursor. */
const current = (frame: string): string => frame.split('\n').find((l) => l.startsWith('▸')) ?? '';

/** A harness whose editor runs the current `edit` on the fixture, as a person at the file would. */
const editable = (
  options: Omit<Parameters<typeof harness>[1] & object, 'editor'> = {},
  setup: (f: Fixture) => void = () => undefined,
): Harness & { edit: (next: (f: Fixture) => void) => void } => {
  const state: { f?: Fixture; edit: (f: Fixture) => void } = { edit: () => undefined };
  const editor = fakeEditor(() => {
    if (state.f) state.edit(state.f);
  });
  const h = harness(setup, { ...options, editor });
  state.f = h.f;
  return Object.assign(h, {
    edit: (next: (f: Fixture) => void) => {
      state.edit = next;
    },
  });
};

const rename = (name: string) => (f: Fixture) => {
  f.vaults.set('/vault', { ...f.vaults.get('/vault')!, name });
};

describe('config screen', () => {
  it('opens with Space , from a screen, lists the sections, and goes back', async () => {
    const h = harness(
      (f) => {
        f.vaults.set('/vault', {
          ...f.vaults.get('/vault')!,
          publications: {
            site: {
              name: 'site',
              destination: { kind: 'html', options: {} },
              output: './dist',
              route: '/{{slug}}/',
              include: [],
              exclude: [],
              references: 'fail',
            },
          },
        });
        f.userConfig.scopes.work = { vaults: ['/vault', '/other'] };
      },
      { plugins: [todosPlugin] },
    );
    term = h.start([{ kind: 'list', cursor: 0 }], { rows: 50 });
    await term.waitFor('No notes.');
    await term.press(' ');
    await term.waitFor(',  config');
    await term.press(',');
    const frame = await term.waitFor('work (2 vaults)');
    expect(frame).toContain('Config · monitor');
    expect(frame.split('\n')[0]).toContain('.ofl/config.yaml');
    expect(current(frame)).toMatch(/^▸ name +monitor/);
    expect(frame).toMatch(/ {2}id +V1 +read-only/);
    expect(frame).toMatch(/ {2}include +\*\*\/\*\.md +default/);
    expect(frame).toMatch(/ {2}strategy +ulid +default/);
    expect(frame).toMatch(/ {2}todos +on/);
    expect(frame).toMatch(/ {2}site +html → \.\/dist +edit in file/);
    expect(frame).toContain(`User · ${USER_CONFIG}`);
    expect(frame).not.toContain('v vault'); // one vault: nothing to pick

    await term.press(' ');
    expect(await term.waitFor('b  back')).not.toContain(',  config');
    await term.press(KEYS.escape, KEYS.escape);
    await term.waitFor('notes · ');
  });

  it('moves over the rows only, showing the description of the one under the cursor', async () => {
    const h = harness(() => undefined);
    term = h.start(onConfig());
    await term.waitFor('Display name of the vault');
    await term.press('j');
    await term.waitFor('Permanent identity of the vault');
    await term.press('j', 'j', 'j', 'j'); // over the Entries heading
    expect(current(term.frame())).toContain('include');
    await term.press('k');
    expect(current(term.frame())).toContain('inherit');
    await term.press('G');
    await term.waitFor('Named sets of vaults');
    expect(term.frame().split('\n')[0]).toContain(USER_CONFIG);
    await term.press('j');
    expect(current(term.frame())).toContain('scopes');
    await term.press('g');
    expect(current(term.frame())).toContain('name');
  });

  it('scrolls to keep the cursor visible on a 40×8 terminal', async () => {
    const h = harness(() => undefined);
    term = h.start(onConfig(), { columns: 40, rows: 8 });
    await term.waitFor('▸ name');
    await term.press('G');
    const frame = await term.waitFor('▸ scopes');
    expect(frame).not.toContain('Vault\n');
    for (const line of frame.split('\n')) expect(line.length).toBeLessThanOrEqual(40);
  });

  it('picks the vault with v under a composite scope', async () => {
    const h = harness(
      (f) => {
        f.addVault('/work', 'work', { editor: 'work-editor' });
      },
      { scope: (f) => f.scopeOf('/vault', '/work') },
    );
    term = h.start(onConfig(1));
    await term.waitFor('Config · monitor');
    expect(term.frame()).toContain('v vault');
    await term.press('v');
    await term.waitFor('▸ monitor  /vault');
    await term.press('j', KEYS.enter);
    const frame = await term.waitFor('Config · work');
    expect(current(frame)).toMatch(/name +work/);

    // Each vault's rows open its own file, with its own editor.
    await term.press('o');
    await term.waitFor(() => h.editor.calls.length === 1);
    expect(h.editor.calls).toEqual([{ file: '/work/.ofl/config.yaml', command: 'work-editor' }]);
    await term.waitFor('Config · work');
  });
});

describe('reload', () => {
  it('reloads the scope and registry after an edit, keeping the screens below', async () => {
    const h = editable({ plugins: [todosPlugin] }, (f) => {
      f.fs.files.set('a.md', '---\nid: A\ntitle: Alpha\n---\n\nbody\n');
      f.fs.files.set('notes/b.md', '---\nid: B\ntitle: Beta\n---\n\nbody\n');
    });
    const stack: Screen[] = [
      { kind: 'list', cursor: 1 },
      { kind: 'panel', id: 'todos.home', cursor: 0 },
      { kind: 'config', cursor: 1 },
    ];
    term = h.start(stack, { rows: 40 });
    await term.waitFor('Config · monitor');
    h.edit((f) => {
      const { plugins: _plugins, ...config } = f.vaults.get('/vault')!;
      f.vaults.set('/vault', { ...config, name: 'renamed' });
    });
    await term.press('o');
    const frame = await term.waitFor('Config · renamed');
    expect(h.editor.calls).toEqual([{ file: CONFIG }]);
    expect(frame).toMatch(/todos +off/);
    expect(current(frame)).toContain('id'); // the cursor stayed

    // The panel below belonged to the plugin that is now off: it says so and can be left.
    await term.press(KEYS.escape);
    await term.waitFor('No panel todos.home');
    await term.press(KEYS.escape);
    await term.waitFor('▸ Beta');
    await term.press(' ');
    expect(await term.waitFor('c  calendar')).not.toContain('T  todos');
  });

  it('keeps the cursor on its setting when rows appear above it', async () => {
    const h = editable({ plugins: [todosPlugin] });
    term = h.start(
      [
        { kind: 'list', cursor: 0 },
        { kind: 'config', cursor: 0, row: 'plugins.todos' },
      ],
      { rows: 30 },
    );
    await term.waitFor('Config · monitor');
    expect(current(term.frame())).toContain('todos');
    h.edit((f) => {
      f.vaults.set('/vault', {
        ...f.vaults.get('/vault')!,
        identity: { strategy: 'formatted', format: '{vault}-{ulid}' },
      });
    });
    await term.press('o');
    expect(current(await term.waitFor('{vault}-{ulid}'))).toContain('todos');
  });

  it('reloads on request, and not after an edit made elsewhere', async () => {
    const h = editable({}, (f) => {
      f.fs.files.set('e.md', '---\nid: E\ntitle: Entry\n---\n\nbody\n');
    });
    term = h.start([{ kind: 'list', cursor: 0 }, entryScreen({ query: 'E' })]);
    await term.waitFor('Entry · monitor');
    h.edit(rename('second'));
    await term.press('o');
    await term.waitFor(() => h.editor.calls.length === 1);
    await term.waitFor('Entry · monitor');

    h.services.requestReload();
    await term.waitFor('Entry · second');
  });

  it('survives an entry screen whose entry the new configuration no longer indexes', async () => {
    const h = editable({}, (f) => {
      f.fs.files.set('e.md', '# Plain\n');
    });
    const locator = { vault: 'monitor', path: 'e.md' };
    term = h.start([
      ...onConfig().slice(0, 1),
      entryScreen(locator),
      { kind: 'config', cursor: 0 },
    ]);
    await term.waitFor('Config · monitor');
    h.edit(rename('renamed'));
    await term.press('o');
    await term.waitFor('Config · renamed');
    await term.press(KEYS.escape);
    await term.waitFor('monitor'); // the locator still names the old vault
    await term.press(KEYS.escape);
    await term.waitFor('notes · renamed');
  });

  it('falls back to another vault when the one shown left the scope', async () => {
    const members = ['/vault', '/work'];
    const h = editable(
      {
        scope: (f) => f.scopeOf('/vault', '/work'),
        loadScope: (f) => loadScope(f.deps, { cwd: '/vault', vaults: members }),
      },
      (f) => {
        f.addVault('/work', 'work');
      },
    );
    term = h.start([
      { kind: 'list', cursor: 0 },
      { kind: 'config', cursor: 0, vault: '/work' },
    ]);
    await term.waitFor('Config · work');
    h.edit(() => {
      members.pop();
    });
    await term.press('o');
    await term.waitFor('Config · monitor');
  });
});

describe('a configuration that does not load', () => {
  it('keeps the last valid one and shows the issues until the file is fixed', async () => {
    const h = editable({ plugins: [todosPlugin] });
    term = h.start(onConfig(), { rows: 30 });
    await term.waitFor('Config · monitor');
    h.edit((f) => {
      rename('broken')(f);
      f.configFailures.vaults.set('/vault', invalid('entries.include', 'Too small'));
    });
    await term.press('o');
    const frame = await term.waitFor(LAST_VALID);
    expect(frame).toContain('Invalid vault configuration in .ofl/config.yaml');
    expect(frame).toContain('entries.include: Too small');
    expect(frame).toContain('Config · monitor');
    expect(frame).toMatch(/todos/);

    // The rest of the app still runs on the previous scope and registry.
    await term.press(' ', 'T');
    await term.waitFor('d Mark done');
    await term.press(KEYS.escape);
    await term.waitFor(LAST_VALID);

    h.edit((f) => {
      f.configFailures.vaults.delete('/vault');
      rename('fixed')(f);
    });
    await term.press('o');
    expect(await term.waitFor('Config · fixed')).not.toContain(LAST_VALID);
  });

  it('treats a registry that cannot be built the same way', async () => {
    const h = editable({ plugins: [todosPlugin] });
    term = h.start(onConfig(), { rows: 30 });
    await term.waitFor('Config · monitor');
    h.edit((f) => {
      f.vaults.set('/vault', { ...f.vaults.get('/vault')!, plugins: { nope: {} } });
    });
    await term.press('o');
    expect(await term.waitFor(LAST_VALID)).toContain('enables unknown plugin "nope"');
    expect(term.frame()).toMatch(/todos +on/);
  });

  it('does not drop a vault of a composite scope because its file broke', async () => {
    const h = editable(
      {
        scope: (f) => f.scopeOf('/vault', '/work'),
        loadScope: (f) => loadScope(f.deps, { cwd: '/vault', vaults: ['/vault', '/work'] }),
      },
      (f) => {
        f.addVault('/work', 'work');
      },
    );
    term = h.start([
      { kind: 'list', cursor: 0 },
      { kind: 'config', cursor: 0, vault: '/work' },
    ]);
    await term.waitFor('Config · work');
    h.edit((f) => {
      f.configFailures.vaults.set('/work', invalid('vault.name', 'Required'));
    });
    await term.press('o');
    const frame = await term.waitFor(LAST_VALID);
    expect(frame).toContain('vault.name: Required');
    expect(frame).toContain('Config · work');
  });

  it('keeps running when the vault itself is gone', async () => {
    const h = editable({
      loadScope: () => Promise.resolve(err(notFound('No vault found'))),
    });
    term = h.start(onConfig());
    await term.waitFor('Config · monitor');
    await term.press('o');
    expect(await term.waitFor(LAST_VALID)).toContain('No vault found');
  });
});

describe('the problems on a small terminal', () => {
  const many = validation('Invalid vault configuration', {
    issues: ['vault.name', 'editor', 'entries.include', 'snapshot.push'].map((path) => ({
      path,
      message: 'Too small',
    })),
    file: CONFIG,
  });

  const broken = async (columns: number, rows: number) => {
    const h = editable(
      {
        scope: (f) => f.scopeOf('/vault', '/work'),
        loadScope: (f) => loadScope(f.deps, { cwd: '/vault', vaults: ['/vault', '/work'] }),
      },
      (f) => {
        f.addVault('/work', 'work');
      },
    );
    const started = h.start(onConfig(), { columns, rows });
    term = started;
    await started.waitFor('Config · monitor');
    h.edit((f) => {
      f.configFailures.vaults.set('/vault', many);
    });
    await started.press('o');
    await started.waitFor(LAST_VALID.slice(0, 20));
    return started;
  };

  it('says how many lines are left out, and shows them all with e', async () => {
    const t = await broken(60, 10);
    expect(t.frame()).toContain('… 3 more lines: e shows all');
    expect(t.frame()).not.toContain('snapshot.push');
    await t.press('e');
    const all = await t.waitFor('snapshot.push: Too small');
    expect(all).toContain('vault.name: Too small');
    await t.press(KEYS.escape);
    await t.waitFor('▸ name');
  });

  it('stays readable under the leader menu', async () => {
    const t = await broken(80, 24);
    await t.press(' ');
    const lines = (await t.waitFor('b  back')).split('\n').map((l) => l.trimEnd());
    expect(lines).toContain(`${LAST_VALID}:`);
    expect(lines).toContain('  snapshot.push: Too small');
    expect(lines).toContain('Vault');
  });

  it('stays readable under the vault picker', async () => {
    const t = await broken(60, 10);
    await t.press('v');
    const lines = (await t.waitFor('▸ monitor')).split('\n').map((l) => l.trimEnd());
    expect(lines).toHaveLength(10);
    expect(lines).toContain('… 6 more lines: e shows all');
    expect(lines).toContainEqual(expect.stringMatching(/^▸ name +monitor/));
    expect(lines).toContain('Display name of the vault');
  });
});

describe('the header path', () => {
  it('is cut at its start when the title leaves too little room', async () => {
    const h = harness(() => undefined);
    term = h.start(onConfig(), { columns: 40, rows: 15 });
    await term.waitFor('Config · monitor');
    await term.press('G');
    await term.waitFor('▸ scopes');
    expect(term.frame().split('\n')[0]).toBe('Config · monitor  …onfig/ofl/config.yaml');
  });
});

describe('a vault that did not load at launch', () => {
  it('is on the screen with its problems, and its file opens', async () => {
    const failure = validation('Invalid vault configuration', {
      issues: [{ path: 'vault', message: 'Expected object' }],
      file: '/work/.ofl/config.yaml',
    });
    const h = editable({
      scope: (f) => {
        const { members } = f.scopeOf('/vault');
        return {
          members: [
            ...members,
            { available: false, root: '/work', reason: failure.message, error: failure },
          ],
        };
      },
    });
    term = h.start(onConfig(), { rows: 30 });
    const frame = await term.waitFor('vault: Expected object');
    expect(frame).toContain('Invalid vault configuration in /work/.ofl/config.yaml');
    expect(frame).toContain('Vaults that did not load');
    await term.press('G', 'k', 'k', 'k', 'k', 'k', 'k'); // above the five permissions
    expect(current(term.frame())).toMatch(/work +\/work +edit in file/);
    await term.press('o');
    await term.waitFor(() => h.editor.calls.length === 1);
    expect(h.editor.calls[0]?.file).toBe('/work/.ofl/config.yaml');
  });
});

describe('the user configuration', () => {
  it('opens a file that does not exist yet, after making its directory', async () => {
    const h = editable();
    term = h.start(onConfig());
    await term.waitFor('Config · monitor');
    await term.press('G', 'o');
    await term.waitFor(() => h.editor.calls.length === 1);
    expect(h.editor.calls).toEqual([{ file: USER_CONFIG }]);
    expect(h.f.userDirRequests()).toBe(1);
  });

  it('shows what is wrong with it without holding back the vault', async () => {
    const h = editable();
    term = h.start(onConfig());
    await term.waitFor('Config · monitor');
    h.edit((f) => {
      f.configFailures.user = validation(`Invalid user configuration in ${USER_CONFIG}`, {
        issues: [{ path: 'scopes.work', message: 'Expected object' }],
      });
      rename('renamed')(f);
    });
    await term.press('G', 'o');
    const frame = await term.waitFor('Config · renamed');
    await term.waitFor('scopes.work: Expected object');
    expect(current(term.frame())).toMatch(/scopes +not valid/);
    expect(frame).not.toContain(LAST_VALID);
  });
});

describe('changing a setting on the screen', () => {
  const configOf = (h: Harness) => h.f.vaults.get('/vault')!;
  /** The config screen with the cursor on the row of `key`. */
  const at = (row: string, extra: Partial<Extract<Screen, { kind: 'config' }>> = {}): Screen[] => [
    { kind: 'list', cursor: 0 },
    { kind: 'config', cursor: 0, row, ...extra },
  ];

  it('edits text with the keys of the screen and the leader going into the field', async () => {
    const h = harness(() => undefined);
    term = h.start(at('vault.name'), { rows: 24 });
    await term.waitFor('▸ name');
    await term.press(KEYS.enter);
    await term.waitFor('Enter save');
    await term.type(' jkq,ov');
    expect(term.frame()).toContain('monitor jkq,ov');
    await term.press(KEYS.enter);
    const frame = await term.waitFor('Config · monitor jkq,ov');
    expect(frame).toContain('Saved vault.name');
    expect(frame).not.toContain('Enter save');
    expect(configOf(h).name).toBe('monitor jkq,ov');
    await term.press('j'); // the rows have the keyboard again
    expect(current(term.frame())).toContain('id');
  });

  it('cancels with Esc, writing nothing and staying on the screen', async () => {
    const h = harness(() => undefined);
    const before = configOf(h);
    term = h.start(at('vault.name'));
    await term.waitFor('▸ name');
    await term.press(KEYS.enter, 'x', KEYS.escape);
    await term.waitFor((f) => !f.includes('Enter save'));
    expect(term.frame()).toContain('Config · monitor');
    expect(configOf(h)).toBe(before);
  });

  it('says so when the value is the one there was', async () => {
    const h = harness(() => undefined);
    const before = configOf(h);
    term = h.start(at('vault.name'));
    await term.waitFor('▸ name');
    await term.press(KEYS.enter, KEYS.enter);
    await term.waitFor('vault.name is unchanged');
    expect(configOf(h)).toBe(before);
  });

  it('turns a plugin on and off, and its panels come and go', async () => {
    const h = harness(() => undefined, { plugins: [todosPlugin, coursesPlugin] });
    term = h.start(at('plugins.todos'), { rows: 30 });
    await term.waitFor('▸ todos');
    await term.press(KEYS.enter);
    await term.waitFor('Saved plugins.todos');
    expect(current(term.frame())).toMatch(/todos +off/);
    expect(configOf(h).plugins).toEqual({ courses: {} });
    await term.press(' ');
    expect(await term.waitFor('c  calendar')).not.toContain('T  todos');
    await term.press(KEYS.escape, KEYS.enter);
    await term.waitFor((f) => /▸ todos +on/.test(f));
    await term.press(' ');
    await term.waitFor('T  todos');
    await term.press('T');
    await term.waitFor('d Mark done');
  });

  it('sets a limit of the vault on agents like any other setting', async () => {
    const h = harness(() => undefined);
    term = h.start(at('agents.delete'), { rows: 40 });
    await term.waitFor((f) => /▸ delete +allow +default/.test(f));
    await term.press(KEYS.enter, 'j', 'j', KEYS.enter); // allow, review, deny
    await term.waitFor('Saved agents.delete');
    expect(current(term.frame())).toMatch(/delete +deny/);
    expect(configOf(h).agents).toEqual({ limits: { delete: 'deny' } });
  });

  it('changes what agents may do here in the user file, asking before the first rule', async () => {
    const h = harness(() => undefined);
    term = h.start(at('grants.delete'), { rows: 50 });
    const frame = await term.waitFor((f) => /▸ delete +deny +default/.test(f));
    expect(frame).toContain(`Agent permissions · ${USER_CONFIG}`);
    expect(frame).toMatch(/ {2}edit +allow +default/);
    await term.press(KEYS.enter, 'k', 'k', KEYS.enter); // from deny up to allow
    await term.waitFor('agents reach only the vaults it lists');
    expect(h.f.userConfig).not.toHaveProperty('agents');
    await term.press('y');
    await term.waitFor('Saved grants.delete');
    expect(h.f.userConfig.agents).toEqual({
      vaults: { '/vault': { read: 'allow', create: 'allow', edit: 'allow', delete: 'allow' } },
    });
    expect(current(term.frame())).toMatch(/▸ delete +allow *$/);

    // Listed now: the next change is written without a question.
    await term.press('k', KEYS.enter, 'j', KEYS.enter); // edit: allow → review
    await term.waitFor('Saved grants.edit');
    expect(h.f.userConfig.agents?.vaults['/vault']).toMatchObject({ edit: 'review' });
  });

  it('asks before removing the settings of a plugin', async () => {
    const h = harness(
      (f) => {
        f.vaults.set('/vault', { ...f.vaults.get('/vault')!, plugins: { todos: { view: 'x' } } });
      },
      { plugins: [todosPlugin] },
    );
    term = h.start(at('plugins.todos'), { rows: 30 });
    await term.waitFor('▸ todos');
    await term.press(KEYS.enter);
    await term.waitFor('also removes its settings');
    for (const no of ['n', KEYS.enter]) {
      await term.press(no); // Enter opened the question: pressed twice, it must not answer it
      await term.waitFor((f) => !f.includes('Save it?'));
      expect(configOf(h).plugins).toEqual({ todos: { view: 'x' } });
      await term.press(KEYS.enter);
      await term.waitFor('Save it?');
    }
    await term.press('n');
    await term.press(KEYS.enter);
    await term.waitFor('Save it?');
    await term.press('y');
    await term.waitFor('Saved plugins.todos');
    expect(configOf(h).plugins).toBeUndefined();
  });

  it('asks for the format with the strategy, confirms when there are entries, writes both', async () => {
    const h = harness((f) => {
      f.fs.files.set('a.md', '# A\n');
    });
    term = h.start(at('identity.strategy'), { columns: 40, rows: 15 });
    await term.waitFor('▸ strategy');
    await term.press(KEYS.enter, 'j', 'j', KEYS.enter);
    await term.type('{ulid}');
    await term.press(KEYS.enter);
    const frame = await term.waitFor('Save it?');
    expect(frame.replace(/[│\s]+/g, ' ')).toContain('only new ones use the new strategy.');
    for (const line of frame.split('\n')) expect(line.length).toBeLessThanOrEqual(40);
    await term.press('y');
    await term.waitFor('Saved identity.strategy');
    expect(configOf(h).identity).toEqual({ strategy: 'formatted', format: '{ulid}' });

    await term.press(KEYS.enter, 'k', KEYS.enter);
    await term.waitFor('Save it?');
    await term.press('y');
    await term.waitFor((f) => /▸ strategy +uuidv7/.test(f));
    expect(configOf(h).identity).toEqual({ strategy: 'uuidv7' });
  });

  it('asks only when the include globs lose one', async () => {
    const h = harness(() => undefined);
    term = h.start(at('entries.include'), { rows: 24 });
    await term.waitFor('▸ include');
    await term.press(KEYS.enter, 'a');
    await term.type('b/**');
    await term.press(KEYS.enter, KEYS.enter);
    await term.waitFor('Saved entries.include');
    expect(configOf(h).include).toEqual(['**/*.md', 'b/**']);
    await term.press(KEYS.enter, 'd', KEYS.enter);
    await term.waitFor('Save it?');
    await term.press('y');
    await term.waitFor((f) => /▸ include +b\/\*\*/.test(f));
    expect(configOf(h).include).toEqual(['b/**']);
  });

  it('unsets the editor when it is emptied', async () => {
    const h = harness((f) => {
      f.vaults.set('/vault', { ...f.vaults.get('/vault')!, editor: 'x' });
    });
    term = h.start(at('editor'));
    await term.waitFor('▸ editor');
    await term.press(KEYS.enter, KEYS.backspace, KEYS.enter);
    await term.waitFor('Saved editor');
    expect(configOf(h)).not.toHaveProperty('editor');
  });

  it('opens no editor on rows that have none', async () => {
    const h = harness(() => undefined);
    term = h.start(at('vault.id'));
    expect(await term.waitFor('▸ id')).not.toContain('Enter change');
    await term.press('k');
    expect(await term.waitFor('▸ name')).toContain('Enter change');
    await term.press('j');
    await term.waitFor('▸ id');
    await term.press(KEYS.enter);
    await term.waitFor('vault.id is read-only');
    await term.press('G', KEYS.enter);
    await term.waitFor('scopes is edited in its file: o opens it');
  });

  it('takes no second edit, and no other key, while a write is in flight', async () => {
    const h = harness(() => undefined, { plugins: [todosPlugin] });
    const { vaults } = h.f.deps;
    const update = vaults.update.bind(vaults);
    let finish = (): void => undefined;
    let writes = 0;
    Object.assign(vaults, {
      update: async (...args: Parameters<typeof update>) => {
        writes += 1;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return update(...args);
      },
    });
    term = h.start(at('plugins.todos'), { rows: 30 });
    await term.waitFor('▸ todos');
    await term.press(KEYS.enter);
    await term.waitFor('Saving…');
    await term.press(KEYS.enter, 'k', KEYS.enter, 'o', ' ', ',', KEYS.escape);
    expect(writes).toBe(1);
    expect(h.editor.calls).toEqual([]);
    expect(term.frame()).toContain('Saving…');
    finish();
    const frame = await term.waitFor('Saved plugins.todos');
    expect(frame).not.toContain('Saving…');
    expect(current(frame)).toMatch(/todos +off/);
    expect(writes).toBe(1);
  });

  it('writes nothing over a file that does not load, and shows why', async () => {
    const h = harness(() => undefined);
    term = h.start(at('vault.name'), { rows: 24 });
    await term.waitFor('▸ name');
    h.f.configFailures.vaults.set('/vault', invalid('editor', 'Too small'));
    await term.press(KEYS.enter, 'x', KEYS.enter);
    const frame = await term.waitFor('validation: Invalid vault configuration');
    expect(frame).toContain(LAST_VALID);
    expect(frame).toContain('editor: Too small');
    expect(configOf(h).name).toBe('monitor');
  });

  it('changes nothing while another part of the configuration does not load', async () => {
    // The file itself is valid: only the registry refuses it.
    const h = editable({ plugins: [todosPlugin] });
    term = h.start(at('plugins.todos'), { rows: 30 });
    await term.waitFor('▸ todos');
    h.edit((f) => {
      f.vaults.set('/vault', { ...f.vaults.get('/vault')!, plugins: { todos: {}, nope: {} } });
    });
    await term.press('o');
    await term.waitFor(LAST_VALID);
    const before = configOf(h);
    await term.press(KEYS.enter);
    await term.waitFor('Nothing can be changed until');
    await term.press('g', KEYS.enter);
    expect(term.frame()).not.toContain('Enter save');
    expect(configOf(h)).toBe(before);

    h.edit((f) => {
      f.vaults.set('/vault', { ...before, plugins: { todos: {} } });
    });
    await term.press('o');
    await term.waitFor((f) => !f.includes(LAST_VALID));
    await term.press(KEYS.enter);
    await term.waitFor('Enter save');
  });

  it('refuses to undo a change made in the file meanwhile, and shows it', async () => {
    const h = harness(() => undefined);
    term = h.start(at('vault.name'));
    await term.waitFor('▸ name');
    rename('theirs')(h.f);
    await term.press(KEYS.enter, 'x', KEYS.enter);
    const frame = await term.waitFor('conflict: vault.name was changed');
    expect(frame).toContain('Config · theirs');
  });

  it('writes to the vault the screen shows', async () => {
    const h = harness(
      (f) => {
        f.addVault('/work', 'work');
      },
      {
        scope: (f) => f.scopeOf('/vault', '/work'),
        loadScope: (f) => loadScope(f.deps, { cwd: '/vault', vaults: ['/vault', '/work'] }),
      },
    );
    term = h.start(at('vault.name', { vault: '/work' }));
    await term.waitFor('Config · work');
    await term.press(KEYS.enter, '2', KEYS.enter);
    await term.waitFor('Config · work2');
    expect([...h.f.vaults.values()].map((c) => c.name)).toEqual(['monitor', 'work2']);
  });
});

describe('the templates on the screen', () => {
  const STARTERS = 'starters.add';
  const at = (row: string, extra: Partial<Extract<Screen, { kind: 'config' }>> = {}): Screen[] => [
    { kind: 'list', cursor: 0 },
    { kind: 'config', cursor: 0, row, ...extra },
  ];

  it('opens the file of one the vault has, and says why for the others', async () => {
    const h = editable({ plugins: [todosPlugin] }, (f) => {
      f.writtenTemplates.set('/vault/adr', '# {{title}}\n');
    });
    term = h.start(at('templates.adr'), { rows: 34 });
    const frame = await term.waitFor('▸ adr');
    expect(frame).toMatch(/ {2}default +built in +no file/);
    expect(frame).toMatch(/▸ adr +this vault +edit in file/);
    expect(frame).toMatch(/ {2}todos\/task +todos plugin +no file/);
    expect(frame).toContain('  add starter templates');
    expect(frame.split('\n')[0]).toContain('.ofl/templates/adr.md');
    expect(frame).toContain('o edit file');
    expect(frame).not.toContain('Enter change');

    await term.press('j');
    const plugin = await term.waitFor('▸ todos/task');
    expect(plugin).toContain('a file .ofl/templates/todos/task.md replaces it');
    expect(plugin).not.toContain('o edit file');
    expect(plugin).not.toContain('Enter change');
    for (const key of ['o', KEYS.enter]) {
      await term.press(key);
      await term.waitFor('todos/task comes with the todos plugin and has no file');
      await term.press('k', 'j');
    }
    expect(h.editor.calls).toEqual([]);

    await term.press('k');
    h.edit((f) => {
      f.writtenTemplates.set('/vault/todos/task', 'mine');
    });
    await term.press('o');
    const back = await term.waitFor((f) => /todos\/task +this vault/.test(f));
    expect(h.editor.calls).toEqual([{ file: '/vault/.ofl/templates/adr.md' }]);
    expect(current(back)).toContain('adr'); // the cursor stayed, though its row came late
  });

  it('adds the starters that are marked, and lists them', async () => {
    const h = harness((f) => {
      f.writtenTemplates.set('/vault/meeting', 'mine');
    });
    const before = h.f.vaults.get('/vault');
    term = h.start(at(STARTERS), { rows: 34 });
    const hints = await term.waitFor('▸ add starter templates');
    expect(hints).toContain('Enter add');
    expect(hints).not.toContain('o edit file');
    await term.press(KEYS.enter);
    const list = await term.waitFor('[·] meeting');
    expect(list).toContain('in the vault');
    expect(list).toContain('[ ] daily');
    // The one already there cannot be marked; the screen's and the leader's keys stay here.
    await term.press(' ', 'j', ' ', 'j', 'o', ',', 'v', ' ');
    await term.waitFor('2 selected');
    expect(term.frame()).toContain('[·] meeting');
    await term.press(KEYS.enter);
    const after = await term.waitFor('Added decision, daily');
    expect(after).not.toContain('[x]');
    await term.waitFor((f) => / daily +this vault +edit in file/.test(f));
    expect(current(term.frame())).toContain('add starter templates');
    expect([...h.f.writtenTemplates.keys()]).toEqual([
      '/vault/meeting',
      '/vault/decision',
      '/vault/daily',
    ]);
    expect(h.f.writtenTemplates.get('/vault/meeting')).toBe('mine');
    expect(h.f.vaults.get('/vault')).toBe(before);
    expect(h.editor.calls).toEqual([]);

    await term.press(KEYS.enter);
    await term.waitFor('[·] daily');
    await term.press(KEYS.escape, 'k');
    await term.waitFor('▸ meeting');
  });

  it('writes nothing when none is marked or the list is cancelled', async () => {
    const h = harness(() => undefined);
    term = h.start(at(STARTERS), { columns: 40, rows: 15 });
    await term.waitFor('▸ add starter templates');
    await term.press(KEYS.enter);
    const list = await term.waitFor('[ ] meeting');
    for (const line of list.split('\n')) expect(line.length).toBeLessThanOrEqual(40);
    await term.press(KEYS.enter);
    await term.waitFor('No template was selected');
    await term.press(KEYS.enter);
    await term.waitFor('[ ] meeting');
    await term.press(' ', KEYS.escape);
    await term.waitFor((f) => !f.includes('meeting'));
    expect(term.frame()).toContain('Config · monitor');
    expect(h.f.writtenTemplates.size).toBe(0);
  });

  it('says which were added and which were not', async () => {
    const h = harness(() => undefined);
    term = h.start(at(STARTERS), { rows: 34, columns: 120 });
    await term.waitFor('▸ add starter templates');
    await term.press(KEYS.enter);
    await term.waitFor('[ ] meeting');
    h.f.writtenTemplates.set('/vault/meeting', 'theirs'); // made by another program meanwhile
    await term.press(' ', 'j', ' ', KEYS.enter);
    await term.waitFor('Not added: meeting; added: decision');
    await term.waitFor('meeting not added: .ofl/templates/meeting.md already exists');
    expect(h.f.writtenTemplates.get('/vault/meeting')).toBe('theirs');
  });

  it('names every one that failed, and why, on a 40×15 terminal', async () => {
    const h = harness(() => undefined);
    const cause = "Error: EACCES: permission denied, open '/vault/x.tmp'";
    Object.assign(h.f.deps.templates, {
      writeTemplate: (_root: string, name: string) =>
        Promise.resolve(err(unavailable(`Cannot write template "${name}"`, { cause }))),
    });
    term = h.start(at(STARTERS), { columns: 40, rows: 15 });
    await term.waitFor('▸ add starter templates');
    await term.press(KEYS.enter);
    await term.waitFor('[ ] meeting');
    await term.press(' ', 'j', ' ', 'j', 'j', ' ', KEYS.enter);
    await term.waitFor('Not added: meeting, decision, idea');
    await term.press('e');
    const all = (await term.waitFor('Config · problems')).replace(/\s+/g, ' ');
    for (const name of ['meeting', 'decision', 'idea']) {
      expect(all).toContain(
        `${name} not added: Cannot write template "${name}": EACCES: permission denied`,
      );
    }
    await term.press(KEYS.escape, KEYS.enter);
    const list = await term.waitFor('[ ] meeting');
    expect(list).not.toContain('not added');
  });

  it('takes no key while the templates are being written', async () => {
    const h = harness(() => undefined);
    const { templates } = h.f.deps;
    const write = templates.writeTemplate.bind(templates);
    let finish = (): void => undefined;
    let writes = 0;
    Object.assign(templates, {
      writeTemplate: async (...args: Parameters<typeof write>) => {
        writes += 1;
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
        return write(...args);
      },
    });
    term = h.start(at(STARTERS), { rows: 34 });
    await term.waitFor('▸ add starter templates');
    await term.press(KEYS.enter);
    await term.waitFor('[ ] meeting');
    await term.press(' ', KEYS.enter);
    await term.waitFor('Adding…');
    await term.press(KEYS.enter, 'k', 'o', ' ', ',', KEYS.escape);
    expect(term.frame()).toContain('Adding…');
    finish();
    await term.waitFor('Added meeting');
    expect(current(term.frame())).toContain('add starter templates');
    expect(writes).toBe(1);
  });

  it('adds them while the configuration does not load, which it leaves alone', async () => {
    const h = editable();
    term = h.start(at(STARTERS), { rows: 40 });
    await term.waitFor('▸ add starter templates');
    h.f.configFailures.vaults.set('/vault', invalid('editor', 'Too small'));
    h.services.requestReload();
    await term.waitFor(LAST_VALID);
    await term.press(KEYS.enter);
    await term.waitFor('[ ] meeting');
    await term.press(' ', KEYS.enter);
    const frame = await term.waitFor('Added meeting');
    expect(frame).toContain(LAST_VALID);
    await term.waitFor((f) => / meeting +this vault/.test(f));
  });

  it('shows the templates of the vault picked, and adds to that one', async () => {
    const h = harness(
      (f) => {
        f.addVault('/work', 'work');
        f.writtenTemplates.set('/vault/adr', 'x');
      },
      { scope: (f) => f.scopeOf('/vault', '/work') },
    );
    term = h.start(at('vault.name'), { rows: 34 });
    await term.waitFor('  adr');
    await term.press('v', 'j', KEYS.enter);
    await term.waitFor('Config · work');
    await term.waitFor((f) => !f.includes('  adr') && f.includes('  default'));
    while (!current(term.frame()).includes('add starter')) await term.press('j');
    await term.press(KEYS.enter);
    await term.waitFor('[ ] idea');
    await term.press(' ', KEYS.enter);
    await term.waitFor('Added meeting');
    expect([...h.f.writtenTemplates.keys()]).toEqual(['/vault/adr', '/work/meeting']);
  });
});
