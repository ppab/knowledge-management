import { describe, expect, it } from 'vitest';
import { fixture } from '../../../test/fakes/index.js';
import { conflict, validation } from '../../domain/errors.js';
import { err, unwrap } from '../../domain/result.js';
import type { OpenVault, VaultConfig } from '../../domain/vault/vault.js';
import type { SettingValue } from './settings.js';
import {
  changeConfirmations,
  confirmationsFor,
  resolveChanges,
  updateSettings,
  type SettingChange,
} from './update-settings.js';

const plugins = [
  { name: 'todos', description: 'Tasks' },
  { name: 'goals', description: 'Goals' },
];

const set = (key: string, value: SettingValue): SettingChange => ({ key, value });
const unset = (key: string): SettingChange => ({ key, unset: true });

const setup = (overrides: Partial<VaultConfig> = {}) => {
  const f = fixture(overrides);
  return {
    f,
    /** Applies changes to the vault as it is now. */
    update: (...changes: SettingChange[]) =>
      updateSettings(f.deps, { root: '/vault', config: config(f) }, plugins, changes),
    now: () => config(f),
  };
};
const config = (f: ReturnType<typeof fixture>): VaultConfig => f.vaults.get('/vault')!;

describe('updateSettings', () => {
  it('writes values and takes them away again', async () => {
    const { update, now } = setup();
    const result = unwrap(
      await update(set('vault.name', 'work'), set('editor', 'vi'), set('snapshot.push', true)),
    );
    expect(result).toEqual({ vault: { root: '/vault', config: now() }, written: true });
    expect(now()).toMatchObject({ name: 'work', editor: 'vi', snapshot: { push: true } });
    unwrap(await update(unset('editor'), unset('snapshot.push'), unset('entries.include')));
    expect(now()).not.toHaveProperty('editor');
    expect(now()).not.toHaveProperty('snapshot');
    expect(now().include).toEqual(['**/*.md']);
  });

  it('takes text without surrounding spaces, and an optional one left empty as unset', async () => {
    const { update, now } = setup({ editor: 'vi' });
    unwrap(await update(set('vault.name', '  hi '), set('entries.exclude', [' a/** ', 'b'])));
    expect(now()).toMatchObject({ name: 'hi', exclude: ['a/**', 'b'] });
    expect(unwrap(await update(set('vault.name', 'hi '))).written).toBe(false);
    unwrap(await update(set('editor', ' ')));
    expect(now()).not.toHaveProperty('editor');
  });

  it('turns plugins on with no settings and off with all of them', async () => {
    const { update, now } = setup({ plugins: { todos: { view: 'week' } } });
    unwrap(await update(set('plugins.goals', true)));
    expect(now().plugins).toEqual({ todos: { view: 'week' }, goals: {} });
    // Already on: its settings stay.
    expect(unwrap(await update(set('plugins.todos', true))).written).toBe(false);
    unwrap(await update(set('plugins.todos', false), unset('plugins.goals')));
    expect(now()).not.toHaveProperty('plugins');
  });

  it('turns a plugin of the outer vault off with false, and on again by taking that away', async () => {
    const f = fixture();
    const sent: unknown[] = [];
    const vaults = {
      ...f.deps.vaults,
      update: (root: string, changes: readonly unknown[]) => {
        sent.push(...changes);
        return f.deps.vaults.update(root, []);
      },
    };
    const inherited = { from: '/outer', keys: ['plugins.todos'], plugins: ['todos', 'goals'] };
    const having = (names: string[]): OpenVault => ({
      root: '/vault',
      config: {
        ...config(f),
        plugins: Object.fromEntries(names.map((name) => [name, {}])),
        inherited,
      },
    });
    const change = async (vault: OpenVault, ...changes: SettingChange[]) => {
      vaults.load = () => Promise.resolve({ ok: true, value: vault.config });
      unwrap(await updateSettings({ vaults }, vault, plugins, changes));
    };
    await change(having(['todos']), set('plugins.todos', false), set('plugins.goals', true));
    expect(sent).toEqual([
      { key: 'plugins.todos', value: false },
      { key: 'plugins.goals', unset: true },
    ]);
  });

  it('sets and lifts a limit on agents, one action at a time', async () => {
    const { update, now } = setup();
    unwrap(await update(set('agents.delete', 'deny'), set('agents.edit', 'review')));
    expect(now().agents).toEqual({ limits: { edit: 'review', delete: 'deny' } });
    unwrap(await update(unset('agents.delete'), set('agents.verify', 'never')));
    expect(now().agents).toEqual({ limits: { edit: 'review' }, verify: 'never' });
    expect(await update(set('agents.read', 'review'))).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
  });

  it('does not write a value that is already there', async () => {
    const { f, update } = setup();
    let writes = 0;
    Object.assign(f.deps.vaults, { update: () => (writes += 1) });
    const result = await update(
      set('vault.name', 'monitor'),
      set('entries.include', ['**/*.md']),
      set('plugins.todos', false),
    );
    expect(unwrap(result).written).toBe(false);
    expect(writes).toBe(0);
  });

  it.each<[string, SettingChange, string, string]>([
    ['an unknown key', set('nope', 'x'), 'NOT_FOUND', 'nope'],
    ['an unknown plugin', set('plugins.nope', true), 'NOT_FOUND', 'plugins.nope'],
    ['a read-only key', set('vault.id', 'x'), 'VALIDATION', 'read-only'],
    ['unsetting a read-only key', unset('vault.id'), 'VALIDATION', 'read-only'],
    ['unsetting a required key', unset('vault.name'), 'VALIDATION', 'required'],
    ['an empty string', set('vault.name', ' '), 'VALIDATION', 'must not be empty'],
    ['text for a list', set('entries.include', 'a'), 'VALIDATION', 'must be a list'],
    ['an empty required list', set('entries.include', []), 'VALIDATION', 'at least one'],
    ['an empty item', set('entries.exclude', ['']), 'VALIDATION', 'empty item'],
    ['text for a switch', set('snapshot.push', 'true'), 'VALIDATION', 'true or false'],
    ['a switch for text', set('editor', true), 'VALIDATION', 'must be text'],
    ['a value not in the enum', set('identity.strategy', 'serial'), 'VALIDATION', 'ulid, uuidv7'],
    ['a format without a unique part', set('identity.format', 'x'), 'VALIDATION', '{ulid}'],
  ])('refuses %s', async (_name, change, code, message) => {
    const { update, now } = setup();
    const before = now();
    const result = await update(set('editor', 'vi'), change);
    expect(result).toMatchObject({ ok: false, error: { code } });
    expect(result.ok || result.error.message).toContain(message);
    expect(now()).toBe(before);
  });

  it('never writes over a file that does not load', async () => {
    const { f, update, now } = setup();
    const failure = validation('Invalid vault configuration');
    f.configFailures.vaults.set('/vault', failure);
    expect(await update(set('vault.name', 'x'))).toEqual(err(failure));
    expect(now().name).toBe('monitor');
  });

  it('is a conflict when the setting got another value since it was shown', async () => {
    const { f, now } = setup({ plugins: { todos: {} } });
    const seen: OpenVault = { root: '/vault', config: now() };
    f.vaults.set('/vault', { ...now(), exclude: ['x/**'], plugins: { todos: { view: 'week' } } });
    for (const change of [set('entries.exclude', ['y/**']), set('plugins.todos', false)]) {
      expect(await updateSettings(f.deps, seen, plugins, [change])).toMatchObject({
        ok: false,
        error: { code: 'CONFLICT', details: { key: change.key } },
      });
    }
    // Another setting is no obstacle, and what changed meanwhile stays.
    unwrap(await updateSettings(f.deps, seen, plugins, [set('vault.name', 'x')]));
    expect(now()).toMatchObject({ name: 'x', exclude: ['x/**'] });
  });

  it('passes on what the repository refuses', async () => {
    const { f, update } = setup();
    const refusal = conflict('modified');
    Object.assign(f.deps.vaults, { update: () => Promise.resolve(err(refusal)) });
    expect(await update(set('vault.name', 'x'))).toEqual(err(refusal));
  });

  it('keeps the themes, which are not in the file', async () => {
    const { f, now } = setup();
    f.vaults.set('/vault', { ...now(), astroThemes: {} });
    const vault = { root: '/vault', config: now() };
    const result = await updateSettings(f.deps, vault, plugins, [set('editor', 'vi')]);
    expect(unwrap(result).vault.config).toHaveProperty('astroThemes');
  });
});

describe('the identity settings', () => {
  it('move together', async () => {
    const { update, now } = setup();
    unwrap(await update(set('identity.format', 'a-{ulid}')));
    expect(now().identity).toEqual({ strategy: 'formatted', format: 'a-{ulid}' });
    unwrap(await update(set('identity.format', 'b-{ulid}')));
    expect(now().identity).toEqual({ strategy: 'formatted', format: 'b-{ulid}' });
    unwrap(await update(set('identity.strategy', 'uuidv7')));
    expect(now().identity).toEqual({ strategy: 'uuidv7' });
    unwrap(await update(set('identity.strategy', 'formatted'), set('identity.format', '{ulid}')));
    expect(now().identity).toEqual({ strategy: 'formatted', format: '{ulid}' });
    expect(unwrap(await update(set('identity.strategy', 'formatted'))).written).toBe(false);
    unwrap(await update(unset('identity.strategy')));
    expect(now().identity).toEqual({ strategy: 'ulid' });
    expect(unwrap(await update(unset('identity.format'))).written).toBe(false);
  });

  it('cannot contradict each other', async () => {
    const { update } = setup();
    expect(await update(set('identity.strategy', 'formatted'))).toMatchObject({
      error: {
        code: 'VALIDATION',
        message: expect.stringContaining('set identity.format') as string,
      },
    });
    expect(
      await update(set('identity.strategy', 'ulid'), set('identity.format', '{ulid}')),
    ).toMatchObject({ error: { code: 'VALIDATION' } });
    unwrap(await update(set('identity.format', '{ulid}')));
    expect(await update(unset('identity.format'))).toMatchObject({
      error: {
        code: 'VALIDATION',
        message: expect.stringContaining('identity.strategy') as string,
      },
    });
  });
});

describe('what is confirmed', () => {
  const vault: OpenVault = {
    root: '/vault',
    config: fixture({
      include: ['notes/**', 'log/**'],
      plugins: { todos: { view: 'week' }, goals: {} },
    }).vault.config,
  };
  const asked = (change: SettingChange, hasEntries = true): number =>
    confirmationsFor(vault, plugins, unwrap(resolveChanges(vault, plugins, [change])), hasEntries)
      .length;

  it.each<[string, SettingChange, number]>([
    ['a glob added', set('entries.include', ['x/**', 'log/**', 'notes/**']), 0],
    ['a glob removed', set('entries.include', ['notes/**']), 1],
    ['a glob changed', set('entries.include', ['notes/*', 'log/**']), 1],
    ['the globs unset', unset('entries.include'), 1],
    ['a glob excluded', set('entries.exclude', ['x/**']), 0],
    ['a plugin with settings off', set('plugins.todos', false), 1],
    ['a plugin with settings unset', unset('plugins.todos'), 1],
    ['a plugin with settings on', set('plugins.todos', true), 0],
    ['a plugin without settings off', set('plugins.goals', false), 0],
    ['another strategy', set('identity.strategy', 'uuidv7'), 1],
    ['a format, which changes the strategy', set('identity.format', '{ulid}'), 1],
    ['the same strategy', set('identity.strategy', 'ulid'), 0],
    ['a name', set('vault.name', 'x'), 0],
  ])('%s', (_name, change, count) => {
    expect(asked(change)).toBe(count);
  });

  it('asks about the strategy only in a vault with entries', async () => {
    const change = set('identity.strategy', 'uuidv7');
    expect(asked(change, false)).toBe(0);
    const f = fixture();
    const ask = async () => unwrap(await changeConfirmations(f.deps, f.vault, plugins, [change]));
    expect(await ask()).toEqual([]);
    f.fs.files.set('a.md', '# A\n');
    expect(await ask()).toHaveLength(1);
  });
});
