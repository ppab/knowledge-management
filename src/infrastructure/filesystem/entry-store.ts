import { createHash, randomBytes } from 'node:crypto';
import {
  link,
  lstat,
  mkdir,
  readFile,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { glob } from 'tinyglobby';
import { conflict, notFound, unavailable, validation, type AppError } from '../../domain/errors.js';
import { err, ok, type Result } from '../../domain/result.js';
import { VAULT_DIR } from '../../domain/vault/vault.js';
import type { EntryDocument, EntryFile, EntryStore } from '../../application/ports.js';
import { withVaultLock } from '../lock/vault-lock.js';

export const contentVersion = (source: string): string =>
  createHash('sha256').update(source).digest('hex');

const errno = (cause: unknown): string | undefined =>
  typeof cause === 'object' && cause !== null && 'code' in cause ? String(cause.code) : undefined;

/** Defense in depth: the domain already normalizes paths, but never trust a caller. */
const resolveInside = (root: string, path: string): Result<string, AppError> => {
  const absoluteRoot = resolve(root);
  const absolute = resolve(absoluteRoot, path);
  const rel = relative(absoluteRoot, absolute);
  if (rel === '' || rel.startsWith('..') || rel.split(sep)[0] === VAULT_DIR) {
    return err(validation(`Path ${path} is outside the vault's note area`, { path }));
  }
  return ok(absolute);
};

/**
 * Whether a resolved real path lies outside the vault's note area — either beyond the real root
 * or inside the reserved `.ofl` directory. `allowRoot` lets a parent directory *be* the root;
 * a file target may not.
 */
const outside = (realRoot: string, real: string, allowRoot: boolean): boolean => {
  const rel = relative(realRoot, real);
  if (rel === '') return !allowRoot;
  return rel.startsWith('..') || rel.split(sep)[0] === VAULT_DIR;
};

/** The opaque physical-target key: a vault-relative, POSIX-normalized real path. */
const toKey = (realRoot: string, real: string): string =>
  relative(realRoot, real).split(sep).join('/');

/** The real vault root, with every symlink in the root path itself resolved. */
const realRootOf = (root: string): Promise<string> => realpath(root).catch(() => resolve(root));

/** Climbs to the deepest existing ancestor of `absolute` and returns its real path. */
const realAncestor = async (absolute: string): Promise<Result<string, AppError>> => {
  let probe = dirname(absolute);
  for (;;) {
    try {
      return ok(await realpath(probe));
    } catch (cause) {
      const code = errno(cause);
      if (code === 'ELOOP') return err(validation(`Path ${absolute} is a symlink loop`));
      if (code !== 'ENOENT') {
        return err(unavailable(`Cannot resolve ${absolute}`, { cause: String(cause) }));
      }
      const up = dirname(probe);
      if (up === probe) return err(unavailable(`Cannot resolve ${absolute}`));
      probe = up;
    }
  }
};

interface Located {
  /** The lexical absolute path, used for reads and for creating new files. */
  readonly absolute: string;
  /** Set when the target exists and is contained; the canonical real path to write through. */
  readonly physicalKey?: string;
  /** The final component is a symlink whose target does not exist. */
  readonly dangling: boolean;
}

/**
 * Resolves a vault-relative path against the *real* vault root, defeating symlink escape. The
 * lexical check runs first; then the real target (or, when missing, the deepest existing
 * ancestor) must stay inside the vault and out of `.ofl`. A symlink loop is a `VALIDATION`
 * failure, never treated as missing.
 */
const locate = async (
  realRoot: string,
  root: string,
  path: string,
): Promise<Result<Located, AppError>> => {
  const lexical = resolveInside(root, path);
  if (!lexical.ok) return lexical;
  const absolute = lexical.value;
  try {
    const real = await realpath(absolute);
    if (outside(realRoot, real, false)) {
      return err(validation(`Path ${path} resolves outside the vault's note area`, { path }));
    }
    return ok({ absolute, physicalKey: toKey(realRoot, real), dangling: false });
  } catch (cause) {
    const code = errno(cause);
    if (code === 'ELOOP') return err(validation(`Path ${path} is a symlink loop`, { path }));
    if (code !== 'ENOENT') {
      return err(unavailable(`Cannot resolve ${path}`, { path, cause: String(cause) }));
    }
    // The target itself is missing. Tell a dangling symlink apart from a plain missing file,
    // and validate the deepest existing ancestor so creation cannot reach outside the vault.
    let dangling = false;
    try {
      dangling = (await lstat(absolute)).isSymbolicLink();
    } catch {
      // Not even a dir entry: a plain missing path.
    }
    const ancestor = await realAncestor(absolute);
    if (!ancestor.ok) return ancestor;
    if (outside(realRoot, ancestor.value, true)) {
      return err(validation(`Path ${path} resolves outside the vault's note area`, { path }));
    }
    return ok({ absolute, dangling });
  }
};

/** The last step of the writers of each vault, by real root; gone once nobody waits. */
const turns = new Map<string, Promise<void>>();

/**
 * Runs `step` after those already queued for the vault. A writer compares the version and replaces
 * or removes the file in one turn, so of two that read the same version the second one sees what the
 * first one did. The turn is the vault's, not the path's: two paths can lead to one file through a
 * symlink. The queue orders the writers of this process, and the vault's lock those of other `ofl`
 * processes (docs/architecture.md §4).
 */
const inTurn = <T>(
  realRoot: string,
  step: () => Promise<Result<T, AppError>>,
): Promise<Result<T, AppError>> => {
  const result = (turns.get(realRoot) ?? Promise.resolve()).then(() =>
    withVaultLock(realRoot, step),
  );
  const settled = result.then(
    () => undefined,
    () => undefined,
  );
  turns.set(realRoot, settled);
  void settled.then(() => {
    if (turns.get(realRoot) === settled) turns.delete(realRoot);
  });
  return result;
};

export const createEntryStore = (): EntryStore => {
  // A vault root is stable for the life of the store, so its real path is resolved once per root
  // and shared across every read/write/list rather than paying a `realpath(root)` syscall each
  // call. The in-flight promise is cached so concurrent callers never resolve it twice.
  const realRoots = new Map<string, Promise<string>>();
  const rootReal = (root: string): Promise<string> => {
    let cached = realRoots.get(root);
    if (!cached) {
      cached = realRootOf(root);
      realRoots.set(root, cached);
    }
    return cached;
  };

  const read = async (root: string, path: string): Promise<Result<EntryDocument, AppError>> => {
    const realRoot = await rootReal(root);
    const located = await locate(realRoot, root, path);
    if (!located.ok) return located;
    try {
      // Fingerprint first: if the file changes between the two calls, the next refresh re-reads.
      const s = await stat(located.value.absolute);
      const source = await readFile(located.value.absolute, 'utf8');
      return ok({
        path,
        source,
        version: contentVersion(source),
        mtime: s.mtimeMs,
        size: s.size,
        ...(located.value.physicalKey !== undefined && {
          physicalKey: located.value.physicalKey,
        }),
      });
    } catch (cause) {
      return errno(cause) === 'ENOENT'
        ? err(notFound(`No file at ${path}`, { path }))
        : err(unavailable(`Cannot read ${path}`, { path, cause: String(cause) }));
    }
  };

  /** `CONFLICT` when the file is no longer the one the caller read; no expectation always holds. */
  const checkUnchanged = async (
    root: string,
    path: string,
    expectedVersion: string | undefined,
  ): Promise<Result<void, AppError>> => {
    if (expectedVersion === undefined) return ok(undefined);
    const current = await read(root, path);
    if (!current.ok) {
      return current.error.code === 'NOT_FOUND'
        ? err(conflict(`${path} was deleted since it was read`, { path }))
        : current;
    }
    return current.value.version === expectedVersion
      ? ok(undefined)
      : err(
          conflict(`${path} was modified since it was read`, {
            path,
            expectedVersion,
            currentVersion: current.value.version,
          }),
        );
  };

  return {
    async list(root, include, exclude) {
      const realRoot = await rootReal(root);
      const paths = await glob([...include], {
        cwd: root,
        ignore: [...exclude, `${VAULT_DIR}/**`],
        onlyFiles: true,
        dot: false,
        // tinyglobby cannot prune only the unsafe symlinked directories (the option is all-or
        // -nothing), so we keep following links and filter escaping targets out of the results
        // below. External directories are still traversed; they just never enter discovery.
      });
      const files: EntryFile[] = [];
      for (const path of paths.sort()) {
        try {
          const real = await realpath(resolve(root, path));
          if (outside(realRoot, real, false)) continue; // a symlink leaving the vault
          const s = await stat(real);
          files.push({ path, mtime: s.mtimeMs, size: s.size, physicalKey: toKey(realRoot, real) });
        } catch {
          // Deleted or dangling between glob and stat: it simply is not there.
        }
      }
      return files;
    },

    read,

    async write(root, path, source, options = {}) {
      const realRoot = await rootReal(root);
      const located = await locate(realRoot, root, path);
      if (!located.ok) return located;
      // A normal write must never create through a dangling symlink (its target could be anywhere).
      // `createOnly` falls through: the link below fails `EEXIST` on the symlink and so conflicts.
      if (located.value.dangling && !options.createOnly) {
        return err(validation(`${path} is a dangling symlink`, { path }));
      }
      // Write through to the canonical real path when the file exists, so an internal symlink is
      // preserved rather than replaced; create new files at the lexical path.
      const target =
        located.value.physicalKey !== undefined
          ? join(realRoot, ...located.value.physicalKey.split('/'))
          : located.value.absolute;
      const version = contentVersion(source);

      // Fail early, before making any directory. The check that counts is the one in the turn below.
      const early = await checkUnchanged(root, path, options.expectedVersion);
      if (!early.ok) return early;

      let temp: string | undefined;
      try {
        await mkdir(dirname(target), { recursive: true });
        // Re-check the parent after creating it: an ancestor swapped for a symlink during `mkdir`
        // must not let the write land outside the vault. A residual window remains between this
        // check and the move below, and directories already created cannot be undone here — both
        // are accepted platform limitations within the stated threat model.
        const parentReal = await realpath(dirname(target));
        if (outside(realRoot, parentReal, true)) {
          return err(validation(`${path} resolves outside the vault's note area`, { path }));
        }
        const staged = `${target}.${randomBytes(6).toString('hex')}.tmp`;
        temp = staged;
        await writeFile(staged, source, 'utf8');
        return await inTurn(realRoot, async () => {
          const unchanged = await checkUnchanged(root, path, options.expectedVersion);
          if (!unchanged.ok) return unchanged;
          // link() fails with EEXIST if the target exists: an atomic create-if-absent.
          if (options.createOnly) await link(staged, target);
          else await rename(staged, target);
          return ok({ version });
        });
      } catch (cause) {
        return errno(cause) === 'EEXIST'
          ? err(conflict(`${path} already exists`, { path }))
          : err(unavailable(`Cannot write ${path}`, { path, cause: String(cause) }));
      } finally {
        // Gone already after a rename; left over by a link, a conflict or a failure.
        if (temp !== undefined) await unlink(temp).catch(() => undefined);
      }
    },

    async delete(root, path, options = {}) {
      const realRoot = await rootReal(root);
      const located = await locate(realRoot, root, path);
      if (!located.ok) return located;
      // Remove the entry at the path the caller named: for an internal symlink that drops the
      // link and leaves its target, mirroring how `capture` writes a real file at that path.
      try {
        return await inTurn(realRoot, async () => {
          const unchanged = await checkUnchanged(root, path, options.expectedVersion);
          if (!unchanged.ok) return unchanged;
          await unlink(located.value.absolute);
          return ok(undefined);
        });
      } catch (cause) {
        return errno(cause) === 'ENOENT'
          ? err(notFound(`No file at ${path}`, { path }))
          : err(unavailable(`Cannot delete ${path}`, { path, cause: String(cause) }));
      }
    },
  };
};
