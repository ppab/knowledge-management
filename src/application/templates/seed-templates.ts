import { notFound, type AppError } from '../../domain/errors.js';
import { err, ok, type Result } from '../../domain/result.js';
import type { AppDeps } from '../ports.js';
import type { StarterTemplate } from './starters.js';

/** The starters of these names, each once and in the order given; an unknown name fails them all. */
export const resolveStarters = async (
  deps: Pick<AppDeps, 'starters'>,
  names: readonly string[],
): Promise<Result<readonly StarterTemplate[], AppError>> => {
  if (names.length === 0) return ok([]);
  const listed = await deps.starters.list();
  if (!listed.ok) return listed;
  const byName = new Map(listed.value.map((starter) => [starter.name, starter]));
  const wanted = [...new Set(names)];
  const unknown = wanted.filter((name) => !byName.has(name));
  if (unknown.length > 0) {
    return err(
      notFound(`No starter template ${unknown.map((name) => `"${name}"`).join(', ')}`, {
        unknown,
        available: [...byName.keys()],
      }),
    );
  }
  return ok(wanted.flatMap((name) => byName.get(name) ?? []));
};

/** What became of each chosen starter. */
export interface SeedOutcome {
  /** Names now in the vault because of this call. */
  readonly written: readonly string[];
  /** Names that were not written, and why: `CONFLICT` when the vault has a template so called. */
  readonly failed: readonly { readonly name: string; readonly error: AppError }[];
}

/**
 * Copies starters into the vault's `.ofl/templates/`. Nothing is written when a name is unknown.
 * After that each file stands alone: one that cannot be written does not hold back the others, and
 * the outcome tells them apart. A template the vault already has is never replaced.
 */
export const seedTemplates = async (
  deps: Pick<AppDeps, 'starters' | 'templates'>,
  root: string,
  names: readonly string[],
): Promise<Result<SeedOutcome, AppError>> => {
  const starters = await resolveStarters(deps, names);
  if (!starters.ok) return starters;
  const written: string[] = [];
  const failed: { name: string; error: AppError }[] = [];
  for (const { name, source } of starters.value) {
    const result = await deps.templates.writeTemplate(root, name, source);
    if (result.ok) written.push(name);
    else failed.push({ name, error: result.error });
  }
  return ok({ written, failed });
};

/** The outcome in one short line of names, those that were not written first. */
export const seedReport = ({ written, failed }: SeedOutcome): string => {
  if (failed.length === 0) {
    return written.length === 0 ? 'No template added' : `Added ${written.join(', ')}`;
  }
  return [
    `Not added: ${failed.map(({ name }) => name).join(', ')}`,
    ...(written.length > 0 ? [`added: ${written.join(', ')}`] : []),
  ].join('; ');
};
