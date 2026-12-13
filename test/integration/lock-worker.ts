/*
 * A second `ofl` process for vault-lock.test.ts. `hold <root>` takes the vault's lock, says so and
 * keeps it until its stdin closes. `count <root> <times>` adds one to the number in counter.md that
 * many times, reading it again after every CONFLICT.
 */
import { realpath } from 'node:fs/promises';
import { ok } from '../../src/domain/result.js';
import { createEntryStore } from '../../src/infrastructure/filesystem/entry-store.js';
import { withVaultLock } from '../../src/infrastructure/lock/vault-lock.js';

const [mode, root = '', times = '0'] = process.argv.slice(2);

if (mode === 'hold') {
  await withVaultLock(await realpath(root), async () => {
    process.stdout.write('held\n');
    await new Promise((resolve) => process.stdin.on('end', resolve).resume());
    return ok(undefined);
  });
} else {
  const store = createEntryStore();
  let conflicts = 0;
  for (let done = 0; done < Number(times);) {
    const current = await store.read(root, 'counter.md');
    if (!current.ok) throw new Error(current.error.message);
    const written = await store.write(
      root,
      'counter.md',
      String(Number(current.value.source) + 1),
      {
        expectedVersion: current.value.version,
      },
    );
    if (written.ok) done++;
    else if (written.error.code === 'CONFLICT') conflicts++;
    else throw new Error(written.error.message);
  }
  process.stdout.write(`${String(conflicts)}\n`);
}
