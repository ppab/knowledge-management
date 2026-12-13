import type { AppError } from '../../domain/errors.js';
import { ok, type Result } from '../../domain/result.js';
import type { Scope } from '../../domain/scope/scope.js';
import { unifiedDiff } from '../../domain/text/diff.js';
import { refreshIndex } from '../index/refresh-index.js';
import { checkVersion, type MutationOutcome } from '../mutations/mutate.js';
import type { AppDeps } from '../ports.js';
import { readEntryInScope, withScope } from '../scope/session.js';
import { appendText } from './capture-entry.js';

export interface WriteBodyInput {
  /** Entry to write: id, title or alias. */
  readonly query: string;
  /** Markdown, without frontmatter: that part of the entry is never touched here. */
  readonly body: string;
  /** `replace`: the text becomes the whole body. `append`: it goes after what is there. */
  readonly mode: 'replace' | 'append';
  /** The version the caller read. A different one on disk is a `CONFLICT`. */
  readonly expectedVersion?: string;
  readonly dryRun?: boolean;
}

/** `text` as the whole body of an entry: a blank line after the frontmatter, one newline at the end. */
const asBody = (text: string): string => (text.trim() === '' ? '' : `\n${text.trim()}\n`);

/**
 * Writes the text of an entry, for a caller that has it whole: an agent (decision 0012). The
 * frontmatter stays byte for byte, so the entry keeps its id and everything said about it.
 * Replacing is for one who read the entry first and says which version; a caller that read
 * another gets `CONFLICT`, reads again and decides anew.
 */
export const writeBody = (
  deps: AppDeps,
  scope: Scope,
  input: WriteBodyInput,
): Promise<Result<MutationOutcome, AppError>> =>
  withScope<MutationOutcome>(deps, scope, async (session) => {
    const located = await readEntryInScope(deps, session, input.query);
    if (!located.ok) return located;
    const { vault, index, note } = located.value;
    const current = checkVersion(note, input.expectedVersion);
    if (!current.ok) return current;

    const head = note.source.slice(0, note.body.start);
    const body = note.source.slice(note.body.start);
    const source =
      head + (input.mode === 'replace' ? asBody(input.body) : appendText(body, input.body));
    const dryRun = input.dryRun ?? false;
    if (source === note.source) return ok({ path: note.path, written: false, dryRun });
    if (dryRun) {
      const diff = unifiedDiff(note.source, source, note.path);
      return ok({ path: note.path, written: false, dryRun, diff });
    }
    const written = await deps.entries.write(vault.root, note.path, source, {
      expectedVersion: note.version,
    });
    if (!written.ok) return written;
    // The file is the truth; if this refresh fails the next read refreshes anyway.
    await refreshIndex(deps, vault, index, { paths: [note.path] });
    return ok({ path: note.path, written: true, dryRun, version: written.value.version });
  });
