import { forbidden } from '../../domain/agents/permissions.js';
import { appError, type AppError } from '../../domain/errors.js';
import { splitFrontmatter } from '../../domain/entry/frontmatter.js';
import { err, ok, type Result } from '../../domain/result.js';
import type { Revision } from '../../domain/revision/revision.js';
import type { Scope } from '../../domain/scope/scope.js';
import { replaceRange } from '../../domain/text/text-edit.js';
import { REVISION_SCOPE } from '../history/snapshot-entry.js';
import { checkVersion, mutateEntry } from '../mutations/mutate.js';
import type { AppDeps } from '../ports.js';
import { readEntryInScope, withScope } from '../scope/session.js';
import { VERIFIED_KEY } from './guard.js';

export interface VerifyInput {
  /** Entry to verify: id, title or alias. */
  readonly query: string;
  /** The version the person read. A different one on disk is a `CONFLICT`. */
  readonly expectedVersion?: string;
}

export interface Verified {
  readonly vault: string;
  readonly path: string;
  readonly id: string;
  /** `false` when the entry was not waiting to be verified. */
  readonly verified: boolean;
  /** The entry's version now. */
  readonly version: string;
  /** Recorded in a vault with history. */
  readonly revision?: Revision;
}

/** Whether a person still has to verify what an agent saved in this entry (decision 0016). */
export const isUnverified = (frontmatter: Readonly<Record<string, unknown>>): boolean =>
  frontmatter[VERIFIED_KEY] === false;

/**
 * A person says they have read what an agent saved: the mark goes, and nothing else of the entry
 * changes. It is a write like any other, so it gives the entry a new version, and one who read
 * the entry before gets `CONFLICT`. Only a person verifies.
 */
export const verifyEntry = (
  deps: AppDeps,
  scope: Scope,
  input: VerifyInput,
): Promise<Result<Verified, AppError>> => {
  if (deps.agent) {
    const { name } = deps.agent.actor;
    return Promise.resolve(
      err(forbidden(`${name} may not verify entries: only a person may`, { actor: name })),
    );
  }
  return withScope<Verified>(deps, scope, async (session) => {
    const located = await readEntryInScope(deps, session, input.query);
    if (!located.ok) return located;
    const { vault, index, note } = located.value;
    const current = checkVersion(note, input.expectedVersion);
    if (!current.ok) return current;
    const result = { vault: vault.config.name, path: note.path, id: note.id };
    if (!isUnverified(note.frontmatter)) {
      return ok({ ...result, verified: false, version: note.version });
    }
    const block = splitFrontmatter(note.source);
    if (!block) {
      return err(appError('INTERNAL', `${note.path} has an id but no frontmatter block`));
    }
    const yaml = deps.frontmatter.update(block.yaml, { remove: [VERIFIED_KEY] });
    if (!yaml.ok) return yaml;
    const written = await mutateEntry(
      deps,
      vault,
      index,
      note,
      [replaceRange(block.yamlRange, yaml.value)],
      { referenceDelta: 0, frontmatter: 'changed' },
    );
    if (!written.ok) return written;
    const version = written.value.version ?? note.version;
    const status = await deps.revisions.status(vault.root, note.path);
    if (!status.ok || status.value.kind === 'unversioned') {
      return ok({ ...result, verified: true, version });
    }
    // The file is verified whether or not this is recorded.
    const recorded = await deps.revisions.record(
      vault.root,
      note.path,
      `${REVISION_SCOPE}: verify ${note.title}`,
    );
    return ok({
      ...result,
      verified: true,
      version,
      ...(recorded.ok && { revision: recorded.value }),
    });
  });
};
