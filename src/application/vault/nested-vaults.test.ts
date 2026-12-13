import { describe, expect, it } from 'vitest';
import { unwrap } from '../../domain/result.js';
import { availableVaults, resolveWriteTarget } from '../../domain/scope/scope.js';
import { fixture } from '../../../test/fakes/index.js';
import { captureEntry } from '../entries/capture-entry.js';
import { listEntries } from '../entries/list-entries.js';
import { refreshIndex } from '../index/refresh-index.js';
import { loadScope } from './vault.js';

const note = (id: string, title: string) => `---\nid: ${id}\ntitle: ${title}\n---\n`;

/** `/vault` with `x` inside it and `y` inside `x`. */
const nested = () => {
  const f = fixture();
  const x = f.addVault('/vault/projects/x', 'x');
  const y = f.addVault('/vault/projects/x/deep/y', 'y');
  return { f, x, y };
};

describe('vaults inside a vault (decision 0014)', () => {
  it('finds the vaults inside the one it opens, each below the one that holds it', async () => {
    const { f } = nested();
    const scope = unwrap(await loadScope(f.deps, { cwd: '/vault/inbox' }));
    expect(scope.members.map((m) => [m.root, m.within])).toEqual([
      ['/vault', undefined],
      ['/vault/projects/x', '/vault'],
      ['/vault/projects/x/deep/y', '/vault/projects/x'],
    ]);
    const [outer, x, y] = availableVaults(scope);
    expect(outer?.inner).toEqual(['projects/x']);
    expect(x?.inner).toEqual(['deep/y']);
    expect(y?.inner).toBeUndefined();
  });

  it('opens only the inner vault, and what is inside it, from within', async () => {
    const { f } = nested();
    const scope = unwrap(await loadScope(f.deps, { cwd: '/vault/projects/x/notes' }));
    expect(scope.members.map((m) => m.root)).toEqual([
      '/vault/projects/x',
      '/vault/projects/x/deep/y',
    ]);
  });

  it('has a vault once when a scope names it and it is also found inside another', async () => {
    const { f } = nested();
    f.userConfig.scopes.all = { vaults: ['/vault', '/vault/projects/x'] };
    const scope = unwrap(await loadScope(f.deps, { cwd: '/', scope: 'all' }));
    expect(scope.members.map((m) => m.root)).toEqual([
      '/vault',
      '/vault/projects/x',
      '/vault/projects/x/deep/y',
    ]);
  });

  it('keeps an inner vault that does not open as unavailable, and its files out', async () => {
    const { f } = nested();
    f.configFailures.vaults.set('/vault/projects/x', {
      code: 'VALIDATION',
      message: 'vault.name: must not be empty',
    });
    const scope = unwrap(await loadScope(f.deps, { cwd: '/vault' }));
    expect(scope.members.map((m) => [m.root, m.available])).toEqual([
      ['/vault', true],
      ['/vault/projects/x', false],
    ]);
    expect(availableVaults(scope)[0]?.inner).toEqual(['projects/x']);
  });

  it('gives each entry to the nearest vault above it', async () => {
    const { f, x } = nested();
    // The same file, seen from both roots.
    f.fs.files.set('inbox/own.md', note('A1', 'Own'));
    f.fs.files.set('projects/x/theirs.md', note('X1', 'Theirs'));
    x.fs.files.set('theirs.md', note('X1', 'Theirs'));

    // Indexed by the outer vault before `x` became a vault.
    const index = unwrap(await f.deps.indexes.open('/vault'));
    unwrap(await refreshIndex(f.deps, f.vault, index));
    expect(index.all().map((e) => e.path)).toEqual(['inbox/own.md', 'projects/x/theirs.md']);

    const scope = unwrap(await loadScope(f.deps, { cwd: '/vault' }));
    const entries = unwrap(await listEntries(f.deps, scope));
    expect(entries.map((e) => [e.vault, e.path])).toEqual([
      ['monitor', 'inbox/own.md'],
      ['x', 'theirs.md'],
    ]);
  });

  it('writes in the innermost vault around the working directory, else in the outer one', async () => {
    const { f } = nested();
    const scope = unwrap(await loadScope(f.deps, { cwd: '/vault' }));
    const target = (cwd: string) => unwrap(resolveWriteTarget(scope, { cwd })).root;
    expect(target('/vault/inbox')).toBe('/vault');
    expect(target('/vault/projects/x/notes')).toBe('/vault/projects/x');
    expect(target('/vault/projects/x/deep/y')).toBe('/vault/projects/x/deep/y');
    expect(target('/elsewhere')).toBe('/vault');
    expect(unwrap(resolveWriteTarget(scope, { vault: 'x' })).root).toBe('/vault/projects/x');
  });

  it('refuses to create an entry of the outer vault inside an inner one', async () => {
    const { f, x } = nested();
    const scope = unwrap(await loadScope(f.deps, { cwd: '/vault' }));
    const [outer] = availableVaults(scope);
    expect(
      await captureEntry(f.deps, outer!, { title: 'Misplaced', path: 'projects/x/misplaced.md' }),
    ).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION', details: { vault: 'projects/x' } },
    });
    expect(f.fs.writes).toEqual([]);
    expect(x.fs.writes).toEqual([]);
  });
});
