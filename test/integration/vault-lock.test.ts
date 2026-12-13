import { spawn, type ChildProcess } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unwrap } from '../../src/domain/result.js';
import { asVaultId, defaultVaultConfig } from '../../src/domain/vault/vault.js';
import { createEntryStore } from '../../src/infrastructure/filesystem/entry-store.js';
import { createVaultRepository } from '../../src/infrastructure/filesystem/vault-repository.js';

/** Other `ofl` processes, as real ones: what the lock is for cannot be seen within one process. */
const tsx = resolve(import.meta.dirname, '../../node_modules/.bin/tsx');
const worker = resolve(import.meta.dirname, 'lock-worker.ts');

let root: string;
const children: ChildProcess[] = [];
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'vault-lock-'));
  unwrap(await createVaultRepository().create(root, defaultVaultConfig(asVaultId('V1'), 'test')));
});
afterEach(async () => {
  for (const child of children.splice(0)) child.kill('SIGKILL');
  await rm(root, { recursive: true, force: true });
});

const start = (...args: string[]): ChildProcess => {
  const child = spawn(tsx, [worker, ...args], { stdio: ['pipe', 'pipe', 'inherit'] });
  children.push(child);
  return child;
};

/** Resolves with the first line the process prints. */
const firstLine = (child: ChildProcess): Promise<string> =>
  new Promise((done, fail) => {
    let text = '';
    child.stdout?.on('data', (chunk: Buffer) => {
      text += chunk.toString();
      if (text.includes('\n')) done(text.slice(0, text.indexOf('\n')));
    });
    child.on('exit', (code) => {
      fail(new Error(`the worker exited with ${String(code)} before printing a line`));
    });
  });

const settled = async (promise: Promise<unknown>, withinMs: number): Promise<boolean> =>
  Promise.race([
    promise.then(() => true),
    new Promise<boolean>((done) => {
      setTimeout(() => {
        done(false);
      }, withinMs);
    }),
  ]);

describe('vault lock between processes', () => {
  const store = createEntryStore();

  it('loses no update when several processes count in one entry', async () => {
    await writeFile(join(root, 'counter.md'), '0');
    const workers = Array.from({ length: 4 }, () => start('count', root, '40'));
    const conflicts = await Promise.all(workers.map(firstLine));
    expect(await readFile(join(root, 'counter.md'), 'utf8')).toBe('160');
    // They did get in each other's way: otherwise this would prove nothing.
    expect(conflicts.reduce((sum, n) => sum + Number(n), 0)).toBeGreaterThan(0);
  });

  it('compares the version only once the other process is done', async () => {
    const { version } = unwrap(await store.write(root, 'n.md', 'base'));
    const holder = start('hold', root);
    expect(await firstLine(holder)).toBe('held');

    const write = store.write(root, 'n.md', 'ours', { expectedVersion: version });
    expect(await settled(write, 300)).toBe(false);
    // What the other process does in its turn.
    await writeFile(join(root, 'n.md'), 'theirs');
    holder.stdin?.end();

    expect(await write).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(await readFile(join(root, 'n.md'), 'utf8')).toBe('theirs');
  });

  it('holds back a change of the configuration too', async () => {
    const vaults = createVaultRepository();
    const holder = start('hold', root);
    expect(await firstLine(holder)).toBe('held');

    const update = vaults.update(root, [{ key: 'name', value: 'renamed' }]);
    expect(await settled(update, 300)).toBe(false);
    holder.stdin?.end();
    expect(await update).toMatchObject({ ok: true, value: { written: true } });
  });

  it('is free again when the process that held it is killed', async () => {
    const holder = start('hold', root);
    expect(await firstLine(holder)).toBe('held');
    const write = store.write(root, 'n.md', 'ours');
    expect(await settled(write, 300)).toBe(false);
    holder.kill('SIGKILL');
    expect(await write).toMatchObject({ ok: true });
  });

  it('answers UNAVAILABLE when the other process never finishes', async () => {
    const holder = start('hold', root);
    expect(await firstLine(holder)).toBe('held');
    await mkdir(join(root, 'notes'));
    expect(await store.write(root, 'notes/n.md', 'ours')).toMatchObject({
      ok: false,
      error: { code: 'UNAVAILABLE' },
    });
  }, 20_000);
});
