import { describe, expect, it } from 'vitest';
import { unwrap } from '../../domain/result.js';
import type { OpenVault, VaultConfig } from '../../domain/vault/vault.js';
import { parseVaultConfig } from '../../infrastructure/config/vault-config.js';
import {
  readSettings,
  readUserFileSettings,
  readVaultFileSettings,
  settingsFor,
} from './settings.js';

const plugins = [
  { name: 'todos', description: 'Tasks' },
  { name: 'goals', description: 'Goals' },
];

/** A vault as its file parses, so defaults are the ones the schema fills in. */
const vaultOf = (file: Record<string, unknown> = {}): OpenVault => ({
  root: '/v',
  config: unwrap(parseVaultConfig({ vault: { id: 'V', name: 'v' }, ...file })),
});

const keysOf = (vault: OpenVault) => readSettings(vault, plugins).map((r) => r.spec.key);
const reading = (vault: OpenVault, key: string) =>
  readSettings(vault, plugins).find((r) => r.spec.key === key);

describe('settings catalog', () => {
  it('lists the static settings and one switch per plugin, as serializable data', () => {
    const catalog = settingsFor(vaultOf(), plugins);
    expect(catalog.map((s) => s.key)).toEqual([
      'vault.name',
      'vault.id',
      'vault.description',
      'editor',
      'inherit',
      'entries.include',
      'entries.exclude',
      'identity.strategy',
      'identity.format',
      'snapshot.push',
      'agents.verify',
      'agents.read',
      'agents.create',
      'agents.edit',
      'agents.delete',
      'agents.publish',
      'plugins.todos',
      'plugins.goals',
    ]);
    expect(JSON.parse(JSON.stringify(catalog))).toEqual(catalog);
    expect(new Set(catalog.map((s) => s.key)).size).toBe(catalog.length);
    expect(catalog.filter((s) => s.readOnly).map((s) => s.key)).toEqual(['vault.id']);
  });

  it('warns that turning a plugin off drops its settings, only when it has some', () => {
    const vault = vaultOf({ plugins: { todos: { view: 'week' }, goals: null } });
    const confirmOf = (key: string) =>
      settingsFor(vault, plugins).find((s) => s.key === key)?.confirm;
    expect(confirmOf('plugins.todos')).toMatchObject({ ask: 'when-removed' });
    expect(confirmOf('plugins.goals')).toBeUndefined();
  });

  it('warns that another name breaks the publications that list the vault by it', () => {
    const site = { destination: 'html', output: './dist' };
    const confirmOf = (publications: Record<string, unknown>) =>
      settingsFor(vaultOf({ publications }), plugins).find((s) => s.key === 'vault.name')?.confirm;
    expect(confirmOf({ site: { ...site, vaults: ['v', 'w'] }, own: site })).toEqual({
      message: 'Publications that list the vault by its name stop working until edited: site.',
      ask: 'always',
    });
    expect(confirmOf({ site: { ...site, vaults: ['w'] }, own: site })).toBeUndefined();
  });
});

describe('readSettings', () => {
  it('reads a minimal file as defaults: the catalog and the schema agree on them', () => {
    const vault = vaultOf();
    for (const { spec, value, isDefault } of readSettings(vault, plugins)) {
      const own = spec.key === 'vault.name' || spec.key === 'vault.id';
      expect([spec.key, isDefault]).toEqual([spec.key, !own]);
      if (!own) expect(value).toEqual(spec.default);
    }
    expect(reading(vault, 'editor')).not.toHaveProperty('value');
  });

  it('reads set values and tells them from defaults', () => {
    const vault = vaultOf({
      entries: { include: ['notes/**/*.md'], exclude: [] },
      editor: 'code --wait',
      snapshot: { push: true },
      plugins: { todos: null },
    });
    expect(reading(vault, 'vault.name')).toMatchObject({ value: 'v', isDefault: false });
    expect(reading(vault, 'entries.include')).toMatchObject({
      value: ['notes/**/*.md'],
      isDefault: false,
    });
    expect(reading(vault, 'entries.exclude')).toMatchObject({ value: [], isDefault: true });
    expect(reading(vault, 'editor')).toMatchObject({ value: 'code --wait', isDefault: false });
    expect(reading(vault, 'snapshot.push')).toMatchObject({ value: true, isDefault: false });
    // A bare key is an enabled plugin.
    expect(reading(vault, 'plugins.todos')).toMatchObject({ value: true, isDefault: false });
    expect(reading(vault, 'plugins.goals')).toMatchObject({ value: false, isDefault: true });
  });

  it('says which values come from the vault around this one', () => {
    const { root, config } = vaultOf({ editor: 'vi', plugins: { todos: null, goals: null } });
    const inherited = {
      from: '/outer',
      keys: ['identity', 'editor', 'plugins.todos'],
      plugins: [],
    };
    const vault = { root, config: { ...config, inherited } };
    const from = (key: string) => reading(vault, key)?.inherited;
    expect(from('editor')).toBe('/outer');
    expect(from('identity.strategy')).toBe('/outer');
    expect(from('plugins.todos')).toBe('/outer');
    expect(from('plugins.goals')).toBeUndefined();
    expect(from('snapshot.push')).toBeUndefined();
    expect(from('vault.name')).toBeUndefined();
    expect(reading(vault, 'inherit')).toMatchObject({ value: true, isDefault: true });
    expect(reading(vaultOf({ inherit: false }), 'inherit')).toMatchObject({ value: false });
  });

  it('shows identity.format only under the formatted strategy', () => {
    expect(keysOf(vaultOf())).not.toContain('identity.format');
    const formatted = vaultOf({ identity: { strategy: 'formatted', format: 'n-{ulid}' } });
    expect(reading(formatted, 'identity.format')).toMatchObject({
      value: 'n-{ulid}',
      isDefault: false,
    });
  });
});

describe('settings edited in their file', () => {
  it('summarizes publications and astro themes with the file that holds them', () => {
    const vault = vaultOf({
      publications: { site: { destination: 'html', output: './dist' } },
    });
    const astroThemes: VaultConfig['astroThemes'] = {
      blog: {
        name: 'blog',
        version: '0.1.0',
        contentDir: 'src/content',
        collections: {
          posts: { route: '/p/{{slug}}/', images: 'allow', fields: [], frontmatter: {} },
          pages: { route: '/{{slug}}/', images: 'allow', fields: [], frontmatter: {} },
        },
      },
    };
    const entries = readVaultFileSettings({ ...vault, config: { ...vault.config, astroThemes } });
    expect(entries.map((e) => [e.key, e.summary, e.file])).toEqual([
      ['publications.site', 'html → ./dist', '/v/.ofl/config.yaml'],
      ['astro-themes.blog', 'posts, pages', '/v/.ofl/astro-themes/blog/theme.yaml'],
    ]);
    expect(readVaultFileSettings(vaultOf())).toEqual([]);
  });

  it('always has a scopes entry for the user file, empty when none are defined', () => {
    const file = '/home/u/.config/ofl/config.yaml';
    expect(readUserFileSettings(file, { scopes: {} })).toMatchObject([
      { key: 'scopes', summary: '', file },
    ]);
    const scopes = { work: { vaults: ['/a', '/b'] }, home: { vaults: ['/c'] } };
    expect(readUserFileSettings(file, { scopes })[0]?.summary).toBe(
      'work (2 vaults), home (1 vault)',
    );
  });
});
