import { describe, expect, it } from 'vitest';
import { unwrap } from '../../domain/result.js';
import { fixture } from '../../../test/fakes/index.js';
import { initVault, openVault } from './vault.js';

describe('initVault / openVault', () => {
  it('initializes with defaults and a generated id, then opens from a nested cwd', async () => {
    const f = fixture();
    const created = unwrap(await initVault(f.deps, { dir: '/proj/monitor-svc' }));
    expect(created.config).toMatchObject({
      id: 'ID1',
      name: 'monitor-svc',
      include: ['**/*.md'],
      identity: { strategy: 'ulid' },
    });
    const opened = unwrap(await openVault(f.deps, { cwd: '/proj/monitor-svc/docs/deep' }));
    expect(opened.root).toBe('/proj/monitor-svc');
  });

  it('takes a notes directory for include, refusing escapes and .ofl', async () => {
    const f = fixture();
    const inDocs = unwrap(await initVault(f.deps, { dir: '/proj/a', entriesDir: 'docs/entries/' }));
    expect(inDocs.config.include).toEqual(['docs/entries/**/*.md']);
    const atRoot = unwrap(await initVault(f.deps, { dir: '/proj/b', entriesDir: '.' }));
    expect(atRoot.config.include).toEqual(['**/*.md']);
    for (const entriesDir of ['../elsewhere', '/abs', '.ofl/x']) {
      expect(await initVault(f.deps, { dir: '/proj/c', entriesDir })).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION' },
      });
    }
    expect(f.vaults.has('/proj/c')).toBe(false);
  });

  it('enables plugins it is told exist, and writes nothing for any other', async () => {
    const f = fixture();
    const available = ['todos', 'goals'].map((name) => ({ name, description: '' }));
    const made = unwrap(
      await initVault(f.deps, { dir: '/proj/a', plugins: ['goals', 'goals'] }, available),
    );
    expect(made.config.plugins).toEqual({ goals: {} });
    expect(f.vaults.get('/proj/a')?.plugins).toEqual({ goals: {} });
    const none = unwrap(await initVault(f.deps, { dir: '/proj/b', plugins: [] }, available));
    expect(none.config).not.toHaveProperty('plugins');

    expect(
      await initVault(f.deps, { dir: '/proj/c', plugins: ['goals', 'nope'] }, available),
    ).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND', details: { unknown: ['nope'], available: ['todos', 'goals'] } },
    });
    expect(f.vaults.has('/proj/c')).toBe(false);
  });

  it('refuses an empty name, which would not open again', async () => {
    const f = fixture();
    for (const input of [
      { dir: '/proj/a', name: '' },
      { dir: '/proj/a', name: ' ' },
      { dir: '/' },
    ]) {
      expect(await initVault(f.deps, input)).toMatchObject({ error: { code: 'VALIDATION' } });
      expect(f.vaults.has(input.dir)).toBe(false);
    }
  });

  it('refuses to re-initialize and validates the identity format', async () => {
    const f = fixture();
    expect(await initVault(f.deps, { dir: '/vault' })).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
    const bad = await initVault(f.deps, {
      dir: '/other',
      identity: { strategy: 'formatted', format: '{vault}-{date}' },
    });
    expect(bad).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    expect(f.vaults.has('/other')).toBe(false);
  });

  it('reports NOT_FOUND when no vault is discoverable or the explicit root is wrong', async () => {
    const f = fixture();
    expect(await openVault(f.deps, { cwd: '/elsewhere' })).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
    expect(await openVault(f.deps, { cwd: '/vault', root: '/nope' })).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
  });
});
