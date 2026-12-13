import { describe, expect, it } from 'vitest';
import { fixture } from '../../../test/fakes/index.js';
import { unwrap } from '../../domain/result.js';
import type { EntryPlugin } from '../plugin/plugin.js';
import { buildRegistry } from '../plugin/registry.js';
import { listVaultTemplates } from './list-templates.js';

const tasks: EntryPlugin = {
  name: 'tasks',
  description: 'Tasks',
  types: ['task'],
  fields: [],
  templates: { task: '# {{title}}\n', step: '# {{title}}\n' },
};

describe('listVaultTemplates', () => {
  it('says where each template comes from, files taking the place of others', async () => {
    const f = fixture({ plugins: { tasks: {} } });
    f.writtenTemplates.set('/vault/tasks/task', 'mine');
    f.writtenTemplates.set('/vault/adr', 'mine');
    const registry = unwrap(buildRegistry([tasks], f.scope));
    expect(unwrap(await listVaultTemplates(f.deps, registry, '/vault'))).toEqual([
      { name: 'default', origin: 'builtin' },
      { name: 'adr', origin: 'vault', file: '/vault/.ofl/templates/adr.md' },
      { name: 'tasks/step', origin: 'plugin', plugin: 'tasks' },
      {
        name: 'tasks/task',
        origin: 'vault',
        plugin: 'tasks',
        file: '/vault/.ofl/templates/tasks/task.md',
      },
    ]);
    f.writtenTemplates.set('/vault/default', 'mine');
    expect(unwrap(await listVaultTemplates(f.deps, registry, '/vault'))[0]).toEqual({
      name: 'default',
      origin: 'vault',
      file: '/vault/.ofl/templates/default.md',
    });
  });

  it('lists the templates of the vaults it inherits from, its own file first', async () => {
    const f = fixture({ plugins: { tasks: {} } });
    f.writtenTemplates.set('/vault/adr', 'mine');
    const registry = unwrap(buildRegistry([tasks], f.scope));
    const deps = {
      templates: {
        ...f.deps.templates,
        inheritedTemplates: () =>
          Promise.resolve([
            { name: 'adr', root: '/outer' },
            { name: 'meeting', root: '/outer' },
            { name: 'tasks/step', root: '/outer' },
          ]),
      },
    };
    const listed = unwrap(await listVaultTemplates(deps, registry, '/vault'));
    expect(listed.map(({ name, origin }) => [name, origin])).toEqual([
      ['default', 'builtin'],
      ['adr', 'vault'],
      ['meeting', 'inherited'],
      ['tasks/step', 'inherited'],
      ['tasks/task', 'plugin'],
    ]);
    expect(listed[2]).toEqual({
      name: 'meeting',
      origin: 'inherited',
      file: '/outer/.ofl/templates/meeting.md',
      from: '/outer',
    });
    expect(listed[3]).toMatchObject({ plugin: 'tasks', from: '/outer' });
  });

  it('leaves out what only another vault of the scope has', async () => {
    const f = fixture({ plugins: { tasks: {} } });
    f.addVault('/work', 'work');
    f.writtenTemplates.set('/vault/adr', 'mine');
    const registry = unwrap(buildRegistry([tasks], f.scopeOf('/vault', '/work')));
    expect(unwrap(await listVaultTemplates(f.deps, registry, '/work'))).toEqual([
      { name: 'default', origin: 'builtin' },
    ]);
  });
});
