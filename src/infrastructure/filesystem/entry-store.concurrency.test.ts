import type * as FsPromises from 'node:fs/promises';
import { mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unwrap } from '../../domain/result.js';
import { createEntryStore } from './entry-store.js';

/** Runs right after the store has staged its temporary file: where another program gets in. */
const hook = vi.hoisted(() => ({ staged: undefined as (() => Promise<void>) | undefined }));

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof FsPromises>();
  return {
    ...fs,
    writeFile: async (...args: Parameters<typeof fs.writeFile>) => {
      await fs.writeFile(...args);
      if (typeof args[0] === 'string' && args[0].endsWith('.tmp')) await hook.staged?.();
    },
  };
});

let root: string;
let file: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'entries-race-'));
  file = join(root, 'n.md');
});
afterEach(async () => {
  hook.staged = undefined;
  await rm(root, { recursive: true, force: true });
});

const CONFLICT = { ok: false, error: { code: 'CONFLICT' } };

describe('entry store — concurrent writers', () => {
  const store = createEntryStore();
  const text = () => readFile(file, 'utf8');

  it('keeps a change another program makes while the new content is staged', async () => {
    const { version } = unwrap(await store.write(root, 'n.md', 'base'));
    hook.staged = () => writeFile(file, 'from an editor');
    expect(await store.write(root, 'n.md', 'ours', { expectedVersion: version })).toMatchObject(
      CONFLICT,
    );
    expect(await text()).toBe('from an editor');
    expect(await readdir(root)).toEqual(['n.md']);
  });

  it('does not bring back a file deleted while the new content is staged', async () => {
    const { version } = unwrap(await store.write(root, 'n.md', 'base'));
    hook.staged = () => rm(file);
    expect(await store.write(root, 'n.md', 'ours', { expectedVersion: version })).toMatchObject(
      CONFLICT,
    );
    expect(await readdir(root)).toEqual([]);
  });

  it('lets one of several writers on the same version win, and tells the others', async () => {
    const { version } = unwrap(await store.write(root, 'n.md', 'base'));
    // Two stores: what is shared is the vault, not the instance.
    const stores = [store, createEntryStore()];
    const results = await Promise.all(
      Array.from({ length: 8 }, (_, i) =>
        (stores[i % 2] ?? store).write(root, 'n.md', `w${String(i)}`, { expectedVersion: version }),
      ),
    );
    const winner = results.findIndex((r) => r.ok);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    for (const r of results) if (!r.ok) expect(r).toMatchObject(CONFLICT);
    expect(await text()).toBe(`w${String(winner)}`);
    expect(await readdir(root)).toEqual(['n.md']);
  });

  it('sees that two paths are one file through a symlink', async () => {
    const { version } = unwrap(await store.write(root, 'n.md', 'base'));
    await symlink(file, join(root, 'alias.md'));
    const results = await Promise.all([
      store.write(root, 'n.md', 'direct', { expectedVersion: version }),
      store.write(root, 'alias.md', 'through the link', { expectedVersion: version }),
    ]);
    expect(results.filter((r) => r.ok)).toHaveLength(1);
    expect(results.find((r) => !r.ok)).toMatchObject(CONFLICT);
  });

  it('does not let a write and a delete on the same version both succeed', async () => {
    for (let i = 0; i < 20; i++) {
      const { version } = unwrap(await store.write(root, 'n.md', `base ${String(i)}`));
      const [written, deleted] = await Promise.all([
        store.write(root, 'n.md', 'next', { expectedVersion: version }),
        store.delete(root, 'n.md', { expectedVersion: version }),
      ]);
      expect([written.ok, deleted.ok].filter(Boolean)).toHaveLength(1);
      expect(written.ok ? deleted : written).toMatchObject(CONFLICT);
      expect(await readdir(root)).toEqual(written.ok ? ['n.md'] : []);
    }
  });

  it('goes on after a write that failed, and leaves no temporary file', async () => {
    await writeFile(join(root, 'taken.md'), 'mine');
    const results = await Promise.all([
      store.write(root, 'taken.md', 'theirs', { createOnly: true }),
      store.write(root, 'n.md', 'fine'),
    ]);
    expect(results[0]).toMatchObject(CONFLICT);
    expect(results[1]).toMatchObject({ ok: true });
    expect((await readdir(root)).sort()).toEqual(['n.md', 'taken.md']);
  });
});
