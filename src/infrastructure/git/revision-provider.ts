import { posix } from 'node:path';
import type { RevisionProvider } from '../../application/ports.js';
import { appError, notFound, unavailable, type AppError } from '../../domain/errors.js';
import { err, ok, type Result } from '../../domain/result.js';
import { abbreviate, type Revision, type RevisionStatus } from '../../domain/revision/revision.js';
import { output, runGit, type GitOptions } from './run-git.js';

/*
 * Revisions through the user's own `git` binary (docs/architecture.md A4): one file at a time,
 * `log --follow` for history across renames, and `add -- <path> && commit -- <path>` so a
 * save records exactly one note whatever else is staged. Every command runs from the
 * repository's top level with the file's repository-relative path, so a vault nested below the
 * repository root behaves like one at the root. Nothing here reads or writes the repository
 * directly; the user's git, hooks and configuration stay in charge.
 */

export type { GitOptions } from './run-git.js';

const FORMAT = '%x01%H%x00%aI%x00%an%x00%s';

/** Parses `--format=FORMAT --name-status` output: one chunk per revision, newest first. */
const parseLog = (text: string, fallbackPath: string): Revision[] => {
  const revisions: Revision[] = [];
  for (const chunk of text.split('\u0001')) {
    if (chunk.trim() === '') continue;
    const newline = chunk.indexOf('\n');
    const header = newline < 0 ? chunk : chunk.slice(0, newline);
    const [id, timestamp, author, summary] = header.split('\u0000');
    if (id === undefined || timestamp === undefined) continue;
    let path = fallbackPath;
    if (newline >= 0) {
      for (const line of chunk.slice(newline + 1).split('\n')) {
        const fields = line.split('\t');
        const last = fields[fields.length - 1];
        if (fields.length >= 2 && last !== undefined && last !== '') path = last;
      }
    }
    revisions.push({
      id,
      timestamp,
      summary: summary ?? '',
      ...(author !== undefined && author !== '' && { author }),
      path,
    });
    // Later revisions of a renamed file were recorded under the newer name.
    fallbackPath = path;
  }
  return revisions;
};

/**
 * Where a vault sits in its repository. Both come from git: it resolves symlinks, so comparing its
 * top level with the vault's path as the user wrote it would place the vault outside.
 */
interface Worktree {
  readonly top: string;
  /** The vault relative to `top`, with a trailing slash; empty when it is the top level. */
  readonly prefix: string;
}

const NO_COMMITS = /does not have any commits yet|bad default revision|unknown revision/;

export const createGitRevisionProvider = (options: GitOptions = {}): RevisionProvider => {
  // Answers are told apart by their text, which git translates unless the locale is fixed.
  const readEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ...options.env,
    GIT_OPTIONAL_LOCKS: '0',
    LC_ALL: 'C',
  };
  const writeEnv: NodeJS.ProcessEnv = { ...process.env, ...options.env };
  const worktrees = new Map<string, Worktree>();

  /** The repository holding `root`, or `null` when there is none; positive answers are cached. */
  const worktreeOf = async (root: string): Promise<Result<Worktree | null, AppError>> => {
    const cached = worktrees.get(root);
    if (cached !== undefined) return ok(cached);
    const run = await runGit(root, ['rev-parse', '--show-toplevel', '--show-prefix'], readEnv);
    if (!run.ok) return run;
    if (run.value.code !== 0) {
      return /not a git repository/i.test(run.value.stderr)
        ? ok(null)
        : err(unavailable(`git rev-parse failed in ${root}: ${output(run.value)}`));
    }
    const [top = '', prefix = ''] = run.value.stdout.split(/\r?\n/);
    const worktree = { top, prefix };
    worktrees.set(root, worktree);
    return ok(worktree);
  };

  const repoPath = ({ prefix }: Worktree, path: string): string => posix.join(prefix, path);

  const log = async (
    top: string,
    file: string,
    limit?: number,
  ): Promise<Result<Revision[], AppError>> => {
    const run = await runGit(
      top,
      [
        'log',
        '--follow',
        '--name-status',
        `--format=${FORMAT}`,
        ...(limit === undefined ? [] : [`-${String(limit)}`]),
        '--',
        `:(literal)${file}`,
      ],
      readEnv,
    );
    if (!run.ok) return run;
    if (run.value.code !== 0) {
      return NO_COMMITS.test(run.value.stderr)
        ? ok([])
        : err(unavailable(`git log failed for ${file}: ${output(run.value)}`));
    }
    return ok(parseLog(run.value.stdout, file));
  };

  const notVersioned = (root: string): AppError =>
    unavailable(`${root} is not under version control`, { root });

  return {
    async isRepository(dir) {
      const tree = await worktreeOf(dir);
      return tree.ok ? ok(tree.value !== null) : tree;
    },

    async init(dir) {
      const run = await runGit(dir, ['init', '--quiet'], writeEnv);
      if (!run.ok) return run;
      if (run.value.code === 0) return ok(undefined);
      const text = output(run.value);
      return err(
        appError('INTERNAL', `git init exited ${String(run.value.code)}: ${text}`, {
          code: run.value.code,
          output: text,
        }),
      );
    },

    async status(root, path): Promise<Result<RevisionStatus, AppError>> {
      const tree = await worktreeOf(root);
      if (!tree.ok) return tree;
      if (tree.value === null) return ok({ kind: 'unversioned' });
      const file = repoPath(tree.value, path);
      const last = await log(tree.value.top, file, 1);
      if (!last.ok) return last;
      const [revision] = last.value;
      if (!revision) return ok({ kind: 'unrecorded' });
      // The last revision may have removed the file; then the working file is a new one.
      const inHead = await runGit(tree.value.top, ['cat-file', '-e', `HEAD:${file}`], readEnv);
      if (!inHead.ok) return inHead;
      if (inHead.value.code !== 0) return ok({ kind: 'unrecorded' });
      const diff = await runGit(
        tree.value.top,
        ['diff', '--quiet', 'HEAD', '--', `:(literal)${file}`],
        readEnv,
      );
      if (!diff.ok) return diff;
      if (diff.value.code === 0) return ok({ kind: 'clean', last: revision });
      if (diff.value.code === 1) return ok({ kind: 'modified', last: revision });
      return err(unavailable(`git diff failed for ${path}: ${output(diff.value)}`));
    },

    async list(root, path) {
      const tree = await worktreeOf(root);
      if (!tree.ok) return tree;
      if (tree.value === null) return ok([]);
      return log(tree.value.top, repoPath(tree.value, path));
    },

    async read(root, revision) {
      const tree = await worktreeOf(root);
      if (!tree.ok) return tree;
      if (tree.value === null) return err(notVersioned(root));
      const run = await runGit(
        tree.value.top,
        ['show', `${revision.id}:${revision.path}`],
        readEnv,
      );
      if (!run.ok) return run;
      if (run.value.code === 0) return ok(run.value.stdout);
      return err(
        notFound(`No content of ${revision.path} at revision ${abbreviate(revision.id)}`, {
          revision: revision.id,
          path: revision.path,
          output: output(run.value),
        }),
      );
    },

    async record(root, path, message) {
      const tree = await worktreeOf(root);
      if (!tree.ok) return tree;
      if (tree.value === null) return err(notVersioned(root));
      const file = repoPath(tree.value, path);
      const added = await runGit(tree.value.top, ['add', '--', `:(literal)${file}`], writeEnv);
      if (!added.ok) return added;
      if (added.value.code !== 0) {
        return err(
          appError('INTERNAL', `Cannot stage ${path}: ${output(added.value)}`, {
            path,
            output: output(added.value),
          }),
        );
      }
      const committed = await runGit(
        tree.value.top,
        ['commit', '-m', message, '--', `:(literal)${file}`],
        writeEnv,
      );
      if (!committed.ok) return committed;
      if (committed.value.code !== 0) {
        const text = output(committed.value);
        return err(
          appError(
            'INTERNAL',
            `Revision of ${path} was not recorded (git commit exited ${String(committed.value.code)})${text === '' ? '' : `:\n${text}`}`,
            { path, code: committed.value.code, output: text },
          ),
        );
      }
      const recorded = await log(tree.value.top, file, 1);
      if (!recorded.ok) return recorded;
      const [revision] = recorded.value;
      return revision
        ? ok(revision)
        : err(appError('INTERNAL', `Recorded ${path} but cannot read the revision back`));
    },

    // A bare `git push`: the user's upstream and `push.default` decide where the branch goes.
    async push(root) {
      const tree = await worktreeOf(root);
      if (!tree.ok) return tree;
      if (tree.value === null) return err(notVersioned(root));
      const pushed = await runGit(tree.value.top, ['push'], writeEnv);
      if (!pushed.ok) return pushed;
      if (pushed.value.code === 0) return ok(undefined);
      const text = output(pushed.value);
      return err(
        appError('INTERNAL', `git push exited ${String(pushed.value.code)}: ${text}`, {
          code: pushed.value.code,
          output: text,
        }),
      );
    },
  };
};
