import { describe, expect, it } from 'vitest';
import { validation } from '../../domain/errors.js';
import { asVaultId, defaultVaultConfig } from '../../domain/vault/vault.js';
import { configLines, configRows } from './config-rows.js';

const vault = { root: '/v', config: defaultVaultConfig(asVaultId('V'), 'v') };
const user = { file: '/u/config.yaml', config: { scopes: {} } };
const plugins = [{ name: 'todos', description: 'Tasks' }];

describe('configRows', () => {
  it('gives each row a short label, a value, a marker and its file', () => {
    const rows = configRows({ vault, plugins, user });
    const cells = (key: string) => {
      const row = rows.find((r) => r.key === key);
      return row && [row.label, row.value, row.marker, row.file];
    };
    expect(cells('vault.name')).toEqual(['name', 'v', '', '/v/.ofl/config.yaml']);
    expect(cells('vault.id')).toEqual(['id', 'V', 'read-only', '/v/.ofl/config.yaml']);
    expect(cells('editor')).toEqual(['editor', '—', 'default', '/v/.ofl/config.yaml']);
    expect(cells('entries.exclude')?.[1]).toBe('**/node_modules/**, .git/**');
    expect(cells('plugins.todos')).toEqual(['todos', 'off', 'default', '/v/.ofl/config.yaml']);
    expect(cells('scopes')).toEqual(['scopes', '—', 'edit in file', '/u/config.yaml']);
    // Only catalog settings carry their spec: the rest is edited in a file, or is an action.
    expect(rows.filter((r) => !r.setting).map((r) => r.key)).toEqual(['starters.add', 'scopes']);
  });

  it('marks what comes from the vault around this one, and opens its template there', () => {
    const inherited = { from: '/outer', keys: ['editor', 'plugins.todos'], plugins: ['todos'] };
    const inner = {
      root: '/outer/x',
      config: { ...vault.config, editor: 'vi', plugins: { todos: {} }, inherited },
    };
    const rows = configRows({
      vault: inner,
      plugins,
      templates: [
        { name: 'adr', origin: 'inherited', file: '/outer/.ofl/templates/adr.md', from: '/outer' },
      ],
      user,
    });
    const row = (key: string) => rows.find((r) => r.key === key);
    expect(row('editor')).toMatchObject({ value: 'vi', marker: 'inherited' });
    expect(row('editor')?.description).toContain('from the vault at /outer');
    expect(row('plugins.todos')).toMatchObject({ value: 'on', marker: 'inherited' });
    expect(row('inherit')).toMatchObject({ value: 'on', marker: 'default' });
    expect(row('templates.adr')).toMatchObject({
      value: 'outer vault',
      marker: 'inherited',
      file: '/outer/.ofl/templates/adr.md',
    });
  });

  it('opens only templates that are files, and says why for the others', () => {
    const rows = configRows({
      vault,
      plugins,
      user,
      templates: [
        { name: 'default', origin: 'builtin' },
        { name: 'adr', origin: 'vault', file: '/v/.ofl/templates/adr.md' },
        { name: 'todos/task', origin: 'plugin', plugin: 'todos' },
      ],
    }).filter((r) => r.section === 'Templates');
    expect(rows.map((r) => [r.label, r.value, r.marker, r.file])).toEqual([
      ['default', 'built in', 'no file', undefined],
      ['adr', 'this vault', 'edit in file', '/v/.ofl/templates/adr.md'],
      ['todos/task', 'todos plugin', 'no file', undefined],
      ['add starter templates', '', '', undefined],
    ]);
    for (const row of rows) expect(row.noFile === undefined).toBe(row.file !== undefined);
  });

  it('says which templates the create flow does not offer', () => {
    const own = (name: string, plugin?: string) => ({
      name,
      origin: 'vault' as const,
      file: `/v/.ofl/templates/${name}.md`,
      ...(plugin !== undefined && { plugin }),
    });
    const templates = [own('adr'), own('todos/task', 'todos'), own('work/adr')];
    const rows = configRows({ vault, plugins, user, templates });
    const described = rows.filter((r) => r.value === 'this vault').map((r) => r.description);
    expect(described).toEqual([
      'A template of this vault, to choose when creating an entry',
      'Used in place of the one of the todos plugin',
      'Not offered when creating an entry; use it with: ofl capture --template work/adr',
    ]);
  });

  it('keeps the user rows without a vault, with a placeholder for an unknown value', () => {
    const rows = configRows({ plugins, user: { ...user, placeholder: 'not valid' } });
    expect(rows.map((r) => [r.key, r.value])).toEqual([['scopes', 'not valid']]);
  });

  it('keeps the dots of a name in its label', () => {
    const publication = (name: string) => ({
      name,
      destination: { kind: 'html', options: {} },
      output: './dist',
      route: '/{{slug}}/',
      include: [],
      exclude: [],
      references: 'fail' as const,
    });
    const publications = { site: publication('site'), 'site.v2': publication('site.v2') };
    const rows = configRows({
      vault: { ...vault, config: { ...vault.config, publications } },
      plugins,
      user,
    });
    expect(rows.filter((r) => r.section === 'Publications').map((r) => r.label)).toEqual([
      'site',
      'site.v2',
    ]);
  });

  it('lists a vault that did not load with the file that is wrong', () => {
    const rows = configRows({
      plugins,
      user,
      broken: [
        { root: '/a/work', error: validation('Invalid vault configuration') },
        { root: '/b', error: validation('Invalid theme', { file: '/b/.ofl/theme.yaml' }) },
      ],
    });
    expect(rows.map((r) => [r.label, r.value, r.file])).toEqual([
      ['work', '/a/work', '/a/work/.ofl/config.yaml'],
      ['b', '/b', '/b/.ofl/theme.yaml'],
      ['scopes', '—', '/u/config.yaml'],
    ]);
  });

  it('puts one heading before each section', () => {
    const lines = configLines(configRows({ vault, plugins, user }));
    expect(lines.flatMap((l) => (l.kind === 'heading' ? [l.text] : []))).toEqual([
      'Vault',
      'Entries',
      'Identity',
      'Snapshots',
      'Agents',
      'Agent limits',
      'Plugins',
      'Templates',
      'User · /u/config.yaml',
    ]);
    expect(lines.flatMap((l) => (l.kind === 'row' ? [l.index] : []))).toEqual(
      configRows({ vault, plugins, user }).map((_, i) => i),
    );
  });
});
