import { describe, expect, it } from 'vitest';
import { fixture } from '../../../test/fakes/index.js';
import { unavailable } from '../../domain/errors.js';
import { err, unwrap } from '../../domain/result.js';
import { setUpReport, setUpVault } from './set-up-vault.js';

const available = [{ name: 'todos', description: '' }];

describe('setUpVault', () => {
  it('makes the vault, its templates and its repository, and says so', async () => {
    const f = fixture();
    const made = unwrap(
      await setUpVault(
        f.deps,
        { dir: '/new', plugins: ['todos'], templates: ['idea', 'daily'], repository: true },
        available,
      ),
    );
    expect(f.vaults.get('/new')?.plugins).toEqual({ todos: {} });
    expect([...f.writtenTemplates.keys()]).toEqual(['/new/idea', '/new/daily']);
    expect(unwrap(await f.deps.revisions.isRepository('/new/deep'))).toBe(true);
    expect(setUpReport(made)).toEqual({
      text: 'Created vault "new" · plugins: todos · templates: idea, daily · git repository',
      failures: [],
    });
  });

  it('adds nothing that was not asked for', async () => {
    const f = fixture();
    const made = unwrap(await setUpVault(f.deps, { dir: '/new' }));
    expect(Object.keys(made)).toEqual(['vault']);
    expect(unwrap(await f.deps.revisions.isRepository('/new'))).toBe(false);
    expect(setUpReport(made).text).toBe('Created vault "new"');
  });

  it('keeps the vault when something cannot be added, and says why', async () => {
    const f = fixture();
    f.templates.set('idea', 'mine');
    Object.assign(f.deps.revisions, {
      init: () => Promise.resolve(err(unavailable('git was not found on PATH'))),
    });
    const input = { dir: '/new', templates: ['idea', 'daily'], repository: true };
    const made = unwrap(await setUpVault(f.deps, input));
    expect(f.vaults.has('/new')).toBe(true);
    expect(setUpReport(made)).toEqual({
      text: 'Created vault "new" · templates: daily',
      failures: [
        'Template idea not added: .ofl/templates/idea.md already exists',
        'No repository: git was not found on PATH',
      ],
    });
  });

  it('adds nothing to a vault it could not make', async () => {
    const f = fixture();
    const input = { dir: '/vault', templates: ['idea'], repository: true };
    expect(await setUpVault(f.deps, input)).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
    expect(f.writtenTemplates.size).toBe(0);
    expect(unwrap(await f.deps.revisions.isRepository('/vault'))).toBe(false);
  });
});
