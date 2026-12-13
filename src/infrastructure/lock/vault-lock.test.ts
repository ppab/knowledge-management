import { mkdir, mkdtemp, readdir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ok } from '../../domain/result.js';
import { withVaultLock } from './vault-lock.js';

let root: string;
beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'vault-lock-')));
  await mkdir(join(root, '.ofl'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

describe('vault lock', () => {
  it('runs one step at a time, each through a connection of its own', async () => {
    let running = 0;
    let most = 0;
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) =>
        withVaultLock(root, async () => {
          most = Math.max(most, ++running);
          await sleep(5);
          running--;
          return ok(i);
        }),
      ),
    );
    expect(most).toBe(1);
    expect(results).toEqual([0, 1, 2, 3, 4, 5].map((value) => ({ ok: true, value })));
    expect(await readdir(join(root, '.ofl', 'cache'))).toEqual(['lock.sqlite']);
  });

  it('gives up as UNAVAILABLE when the lock stays taken, without running the step', async () => {
    let ran = false;
    const waiting = await withVaultLock(root, () =>
      withVaultLock(
        root,
        () => {
          ran = true;
          return Promise.resolve(ok(undefined));
        },
        { timeoutMs: 30 },
      ),
    );
    expect(waiting).toMatchObject({ ok: false, error: { code: 'UNAVAILABLE' } });
    expect(ran).toBe(false);
  });

  it('lets go of the lock when the step throws', async () => {
    await expect(
      withVaultLock(root, () => Promise.reject(new Error('broken step'))),
    ).rejects.toThrow('broken step');
    expect(await withVaultLock(root, () => Promise.resolve(ok('next')))).toEqual(ok('next'));
  });

  it('runs the step without a lock where there is no vault', async () => {
    await rm(join(root, '.ofl'), { recursive: true });
    expect(await withVaultLock(root, () => Promise.resolve(ok('plain')))).toEqual(ok('plain'));
    expect(await readdir(root)).toEqual([]);
  });
});
