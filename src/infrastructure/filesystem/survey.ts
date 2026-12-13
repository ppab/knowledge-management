import { opendir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { DirectorySurvey } from '../../application/ports.js';
import { notFound, unavailable, type AppError } from '../../domain/errors.js';
import { err, ok, type Result } from '../../domain/result.js';

/*
 * A bounded look at what a directory holds. It goes level by level, so that when the bound is
 * reached every top-level directory has been seen and a large one has not used it up alone.
 */

const MAX_DEPTH = 8;
const MAX_ENTRIES = 5000;

interface Tally {
  markdown: number;
  partial: boolean;
}

const errno = (cause: unknown): string | undefined =>
  typeof cause === 'object' && cause !== null && 'code' in cause ? String(cause.code) : undefined;

/** What a symbolic link leads to; `null` when it leads nowhere. */
const targetOf = async (path: string): Promise<'directory' | 'file' | null> => {
  try {
    return (await stat(path)).isDirectory() ? 'directory' : 'file';
  } catch {
    return null;
  }
};

export const surveyDirectory = async (
  root: string,
  bounds: { readonly depth?: number; readonly entries?: number } = {},
): Promise<Result<DirectorySurvey, AppError>> => {
  const { depth: maxDepth = MAX_DEPTH, entries: maxEntries = MAX_ENTRIES } = bounds;
  const whole: Tally = { markdown: 0, partial: false };
  const directories = new Map<string, Tally>();
  let others = false;
  let seen = 0;

  /** Part of `within` (a top-level directory, or `null` for the root itself) was not looked at. */
  const cut = (within: Tally | null) => {
    whole.partial = true;
    if (within) within.partial = true;
  };

  const queue: { path: string; depth: number; within: Tally | null }[] = [
    { path: root, depth: 1, within: null },
  ];
  // Directories found on the way are appended to the array being iterated.
  for (const { path, depth, within } of queue) {
    if (seen >= maxEntries) {
      cut(within);
      continue;
    }
    try {
      for await (const entry of await opendir(path)) {
        if (seen >= maxEntries) {
          cut(within);
          break;
        }
        seen += 1;
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
        const kind = entry.isSymbolicLink()
          ? await targetOf(join(path, entry.name))
          : entry.isDirectory()
            ? 'directory'
            : 'file';
        if (kind === null) continue;
        if (kind === 'file') {
          if (!entry.name.endsWith('.md')) others = true;
          else {
            whole.markdown += 1;
            if (within) within.markdown += 1;
          }
        } else if (entry.isSymbolicLink()) {
          // It is there, with who knows what in it.
          if (!within) directories.set(entry.name, { markdown: 0, partial: true });
          cut(within);
        } else {
          const tally = within ?? { markdown: 0, partial: false };
          if (!within) directories.set(entry.name, tally);
          if (depth >= maxDepth) cut(tally);
          else queue.push({ path: join(path, entry.name), depth: depth + 1, within: tally });
        }
      }
    } catch (cause) {
      if (path === root) {
        const code = errno(cause);
        return err(
          code === 'ENOENT' || code === 'ENOTDIR'
            ? notFound(`No directory ${root}`)
            : unavailable(`Cannot read ${root}`, { cause: String(cause) }),
        );
      }
      cut(within);
    }
  }
  return ok({
    ...whole,
    others,
    directories: [...directories]
      .map(([name, tally]) => ({ name, ...tally }))
      .sort((a, b) => (a.name < b.name ? -1 : 1)),
  });
};
