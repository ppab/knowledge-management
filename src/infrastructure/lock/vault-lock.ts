import { mkdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { unavailable, type AppError } from '../../domain/errors.js';
import { err, type Result } from '../../domain/result.js';
import { VAULT_DIR } from '../../domain/vault/vault.js';
import { openSqlite, type SqliteDriver } from '../sqlite/driver.js';

export const LOCK_FILE = 'lock.sqlite';

const SQLITE_BUSY = 5;
/** The primary result code is the low byte; the rest says which kind of busy it is. */
const isBusy = (cause: unknown): boolean =>
  typeof cause === 'object' &&
  cause !== null &&
  'errcode' in cause &&
  (Number(cause.errcode) & 0xff) === SQLITE_BUSY;

const isDirectory = (path: string): Promise<boolean> =>
  stat(path).then(
    (s) => s.isDirectory(),
    () => false,
  );

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export interface VaultLockOptions {
  /** How long to wait for another process to finish its step before giving up. */
  readonly timeoutMs?: number;
}

/**
 * Runs `step` while no other `ofl` process runs one in the same vault: the last step of a write,
 * where the version is compared and the file replaced. Nothing is locked while an entry is merely
 * open.
 *
 * The lock is a write transaction on a database that holds nothing, under `.ofl/cache/`. The
 * operating system releases it when the process that holds it dies, so there is no stale lock to
 * clean up. A directory that is not a vault has no `.ofl` and is not locked. Other programs do not
 * take the lock (docs/architecture.md §4).
 */
export const withVaultLock = async <T>(
  realRoot: string,
  step: () => Promise<Result<T, AppError>>,
  options: VaultLockOptions = {},
): Promise<Result<T, AppError>> => {
  const vaultDir = join(realRoot, VAULT_DIR);
  if (!(await isDirectory(vaultDir))) return step();

  const file = join(vaultDir, 'cache', LOCK_FILE);
  const deadline = Date.now() + (options.timeoutMs ?? 5000);
  let db: SqliteDriver | undefined;
  try {
    await mkdir(join(vaultDir, 'cache'), { recursive: true });
    db = openSqlite(file);
    for (let wait = 2; ; wait = Math.min(wait * 2, 50)) {
      try {
        db.exec('BEGIN IMMEDIATE');
        break;
      } catch (cause) {
        if (!isBusy(cause)) throw cause;
        if (Date.now() >= deadline) {
          db.close();
          return err(
            unavailable(`Another ofl process is writing in ${realRoot}; try again`, { file }),
          );
        }
        await sleep(wait);
      }
    }
  } catch (cause) {
    db?.close();
    return err(unavailable(`Cannot lock the vault at ${realRoot}`, { file, cause: String(cause) }));
  }
  try {
    return await step();
  } finally {
    // Closing ends the transaction, which is what releases the lock.
    db.close();
  }
};
