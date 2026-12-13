import { failureReason, type AppError } from '../../domain/errors.js';
import { ok, type Result } from '../../domain/result.js';
import type { PluginSummary } from '../config/settings.js';
import type { AppDeps } from '../ports.js';
import { seedTemplates, type SeedOutcome } from '../templates/seed-templates.js';
import { initVault, type InitVaultInput, type VaultHandle } from './vault.js';

export interface SetUpVaultInput extends InitVaultInput {
  /** Starter templates to copy into the vault, by name. */
  readonly templates?: readonly string[];
  /** Put the directory under version control. */
  readonly repository?: boolean;
}

export interface VaultSetUp {
  readonly vault: VaultHandle;
  /** Absent when no starter was asked for. */
  readonly templates?: SeedOutcome;
  /** Absent when no repository was asked for. */
  readonly repository?: Result<void, AppError>;
}

/**
 * Makes a vault and fills it. An error means there is no vault. Once there is one it stays, and
 * what could not be added to it is part of the outcome.
 */
export const setUpVault = async (
  deps: Pick<AppDeps, 'vaults' | 'unique' | 'starters' | 'templates' | 'revisions'>,
  { templates = [], repository = false, ...input }: SetUpVaultInput,
  available: readonly PluginSummary[] = [],
): Promise<Result<VaultSetUp, AppError>> => {
  const vault = await initVault(deps, input, available);
  if (!vault.ok) return vault;
  const { root } = vault.value;
  let seeded: SeedOutcome | undefined;
  if (templates.length > 0) {
    const result = await seedTemplates(deps, root, templates);
    seeded = result.ok
      ? result.value
      : { written: [], failed: templates.map((name) => ({ name, error: result.error })) };
  }
  return ok({
    vault: vault.value,
    ...(seeded && { templates: seeded }),
    ...(repository && { repository: await deps.revisions.init(root) }),
  });
};

/** What was made, in one line, and what could not be added to it, each with its reason. */
export const setUpReport = ({
  vault: { config },
  templates,
  repository,
}: VaultSetUp): { readonly text: string; readonly failures: readonly string[] } => {
  const failures = [
    ...(templates?.failed ?? []).map(
      ({ name, error }) => `Template ${name} not added: ${failureReason(error)}`,
    ),
    ...(repository && !repository.ok ? [`No repository: ${failureReason(repository.error)}`] : []),
  ];
  const plugins = Object.keys(config.plugins ?? {});
  const made = [
    `Created vault "${config.name}"`,
    ...(plugins.length > 0 ? [`plugins: ${plugins.join(', ')}`] : []),
    ...(templates && templates.written.length > 0
      ? [`templates: ${templates.written.join(', ')}`]
      : []),
    ...(repository?.ok === true ? ['git repository'] : []),
  ];
  return { text: made.join(' · '), failures };
};
