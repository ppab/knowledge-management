import { describe, expect, it } from 'vitest';
import { fixture } from '../../../test/fakes/index.js';
import { unwrap } from '../../domain/result.js';
import type { UserConfig } from '../ports.js';
import { grantConfirmations, grantsFor, readGrants, updateGrants } from './grants.js';

const vault = { root: '/vault' };
const values = (user: UserConfig, at = vault) =>
  Object.fromEntries(readGrants(at, user).map((r) => [r.spec.key.slice(7), r.value]));

describe('what a person allows agents in a vault', () => {
  it('is the built-in rules while there is no agents section', () => {
    const user = { scopes: {} };
    expect(grantsFor(vault, user).source).toEqual({ kind: 'builtin' });
    expect(values(user)).toEqual({
      read: 'allow',
      create: 'allow',
      edit: 'allow',
      delete: 'deny',
      publish: 'deny',
    });
    expect(readGrants(vault, user).every((r) => r.isDefault)).toBe(true);
  });

  it('is what the section says for the vault, or for the nearest one listed around it', () => {
    const user = {
      scopes: {},
      agents: { vaults: { '/vault': { read: 'allow', delete: 'review' }, '/other': {} } },
    } as const;
    expect(values(user)).toMatchObject({ read: 'allow', edit: 'deny', delete: 'review' });
    const inner = { root: '/vault/projects/x' };
    expect(grantsFor(inner, user).source).toEqual({ kind: 'above', root: '/vault' });
    expect(readGrants(inner, user)[0]).toMatchObject({ value: 'allow', inherited: '/vault' });
    expect(grantsFor({ root: '/elsewhere' }, user).source).toEqual({ kind: 'unlisted' });
    expect(values(user, { root: '/elsewhere' }).read).toBe('deny');
    // A vault reached through a link is the one listed by its real path.
    expect(grantsFor({ root: '/link', realRoot: '/vault' }, user).source).toEqual({
      kind: 'listed',
    });
  });

  it('offers review only for what can wait for it', () => {
    const [read, create] = readGrants(vault, { scopes: {} });
    expect(read?.spec.values).toEqual(['allow', 'deny']);
    expect(create?.spec.values).toEqual(['allow', 'review', 'deny']);
  });
});

describe('updateGrants', () => {
  it('lists a vault with all that applied to it, so that only the change changes', async () => {
    const f = fixture();
    expect(grantConfirmations(f.deps, vault, f.userConfig)).toHaveLength(1);
    const done = unwrap(
      await updateGrants(f.deps, vault, [{ key: 'grants.delete', value: 'allow' }]),
    );
    expect(done.written).toBe(true);
    expect(f.userConfig.agents).toEqual({
      vaults: { '/vault': { read: 'allow', create: 'allow', edit: 'allow', delete: 'allow' } },
    });
    expect(grantConfirmations(f.deps, vault, f.userConfig)).toEqual([]);
  });

  it('changes one action of a listed vault, and takes a denied one out of the file', async () => {
    const f = fixture();
    f.userConfig.agents = {
      vaults: { '/vault': { read: 'allow', edit: 'allow' }, '/b': { read: 'allow' } },
    };
    unwrap(
      await updateGrants(f.deps, vault, [
        { key: 'grants.edit', value: 'deny' },
        { key: 'grants.create', value: 'review' },
      ]),
    );
    expect(f.userConfig.agents.vaults).toEqual({
      '/vault': { read: 'allow', create: 'review' },
      '/b': { read: 'allow' },
    });
    const same = await updateGrants(f.deps, vault, [{ key: 'grants.read', value: 'allow' }]);
    expect(unwrap(same).written).toBe(false);
  });

  it('gives an inner vault rules of its own, starting from those around it', async () => {
    const f = fixture();
    f.userConfig.agents = { vaults: { '/vault': { read: 'allow', edit: 'allow' } } };
    const inner = { root: '/vault/projects/x' };
    expect(grantConfirmations(f.deps, inner, f.userConfig)[0]).toContain('/vault');
    unwrap(await updateGrants(f.deps, inner, [{ key: 'grants.edit', value: 'deny' }]));
    expect(f.userConfig.agents.vaults).toEqual({
      '/vault': { read: 'allow', edit: 'allow' },
      '/vault/projects/x': { read: 'allow' },
    });
  });

  it('refuses a value the action cannot have', async () => {
    const f = fixture();
    for (const change of [
      { key: 'grants.read', value: 'review' },
      { key: 'grants.edit', value: 'maybe' },
      { key: 'grants.save', value: 'allow' },
    ]) {
      expect(await updateGrants(f.deps, vault, [change])).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION' },
      });
    }
    expect(f.userConfig).not.toHaveProperty('agents');
  });
});
