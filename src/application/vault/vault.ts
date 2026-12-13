import { notFound, usage, validation, type AppError } from '../../domain/errors.js';
import { validateIdentityConfig, type IdentityConfig } from '../../domain/identity/identity.js';
import { err, ok, type Result } from '../../domain/result.js';
import type { Scope, ScopeMember } from '../../domain/scope/scope.js';
import { normalizeVaultPath } from '../../domain/vault/paths.js';
import {
  asVaultId,
  defaultVaultConfig,
  VAULT_DIR,
  type OpenVault,
  type VaultConfig,
} from '../../domain/vault/vault.js';
import type { PluginSummary } from '../config/settings.js';
import type { AppDeps } from '../ports.js';

/** An opened vault: its absolute root plus validated configuration. */
export type VaultHandle = OpenVault;

export interface InitVaultInput {
  readonly dir: string;
  readonly name?: string;
  readonly identity?: IdentityConfig;
  /**
   * Directory for notes, relative to the vault root: becomes the single `include` glob
   * (`<dir>/**\/*.md`) and the default location of `capture`. `.` or absent: the whole vault.
   */
  readonly entriesDir?: string;
  /** Plugins to enable, by name, with their default settings. */
  readonly plugins?: readonly string[];
}

/** The names as a vault enables them, each once; one that `available` lacks fails them all. */
export const resolvePlugins = (
  available: readonly PluginSummary[],
  names: readonly string[],
): Result<readonly string[], AppError> => {
  const wanted = [...new Set(names)];
  const unknown = wanted.filter((name) => !available.some((plugin) => plugin.name === name));
  return unknown.length === 0
    ? ok(wanted)
    : err(
        notFound(`No plugin ${unknown.map((name) => `"${name}"`).join(', ')}`, {
          unknown,
          available: available.map((plugin) => plugin.name),
        }),
      );
};

/** `include` for a notes directory; `null` keeps the default (every `.md` under the root). */
export const includeFor = (entriesDir: string | undefined): Result<string[] | null, AppError> => {
  const trimmed = entriesDir?.trim().replace(/[\\/]+$/, '');
  if (trimmed === undefined || trimmed === '' || trimmed === '.') return ok(null);
  const normalized = normalizeVaultPath(trimmed);
  if (!normalized.ok) return normalized;
  return ok([`${normalized.value}/**/*.md`]);
};

/** The last part of a path: what a vault made there is called unless it is given a name. */
export const lastSegment = (dir: string): string =>
  dir
    .replace(/[\\/]+$/, '')
    .split(/[\\/]/)
    .pop() ?? 'vault';

/**
 * Makes `input.dir` a vault. Everything is checked before anything is written. `available` is every
 * plugin there is: a vault that names another one does not open.
 */
export const initVault = async (
  deps: Pick<AppDeps, 'vaults' | 'unique'>,
  input: InitVaultInput,
  available: readonly PluginSummary[] = [],
): Promise<Result<VaultHandle, AppError>> => {
  if (await deps.vaults.exists(input.dir)) {
    return err(validation(`${input.dir} is already a vault (${VAULT_DIR}/ exists)`));
  }
  const name = input.name ?? lastSegment(input.dir);
  if (name.trim() === '') return err(validation('vault.name: must not be empty'));
  const identity = input.identity ?? { strategy: 'ulid' };
  const valid = validateIdentityConfig(identity);
  if (!valid.ok) return valid;
  const include = includeFor(input.entriesDir);
  if (!include.ok) return include;
  const plugins = resolvePlugins(available, input.plugins ?? []);
  if (!plugins.ok) return plugins;

  const config: VaultConfig = {
    ...defaultVaultConfig(asVaultId(deps.unique.ulid()), name),
    identity,
    ...(include.value !== null && { include: include.value }),
    ...(plugins.value.length > 0 && {
      plugins: Object.fromEntries(plugins.value.map((name) => [name, {}])),
    }),
  };
  const created = await deps.vaults.create(input.dir, config);
  if (!created.ok) return created;
  return ok({ root: input.dir, config });
};

export interface OpenVaultInput {
  readonly cwd: string;
  /** Explicit vault root; skips ancestor discovery. */
  readonly root?: string;
}

export const openVault = async (
  deps: AppDeps,
  input: OpenVaultInput,
): Promise<Result<VaultHandle, AppError>> => {
  let root: string;
  if (input.root !== undefined) {
    if (!(await deps.vaults.exists(input.root))) {
      return err(notFound(`No vault at ${input.root} (missing ${VAULT_DIR}/config.yaml)`));
    }
    root = input.root;
  } else {
    const nearest = await deps.vaults.findNearest(input.cwd);
    if (nearest === null) {
      return err(
        notFound(`No vault found: no ${VAULT_DIR}/ directory in ${input.cwd} or its ancestors`),
      );
    }
    root = nearest;
  }
  const config = await deps.vaults.load(root);
  if (!config.ok) return config;
  return ok({ root, config: config.value });
};

export interface LoadScopeInput {
  readonly cwd: string;
  /** A named scope from the user config. */
  readonly scope?: string;
  /** Explicit vault roots (`--vault`, repeatable); one root is a single-vault scope. */
  readonly vaults?: readonly string[];
}

const openMember = async (deps: AppDeps, root: string): Promise<ScopeMember> => {
  if (!(await deps.vaults.exists(root))) {
    return { available: false, root, reason: `no ${VAULT_DIR}/config.yaml` };
  }
  const config = await deps.vaults.load(root);
  if (!config.ok) {
    return { available: false, root, reason: config.error.message, error: config.error };
  }
  const realRoot = await deps.vaults.realRoot(root);
  const vault = { root, ...(realRoot !== root && { realRoot }), config: config.value };
  return { available: true, root, vault };
};

/**
 * Scope resolution order: explicit `--vault` roots, then a named scope, then the nearest vault
 * from `cwd`. Members that cannot be opened stay in the scope as unavailable (decision A11), so
 * reads of the other members keep working and misses can be reported honestly (A6).
 */
export const loadScope = async (
  deps: AppDeps,
  input: LoadScopeInput,
): Promise<Result<Scope, AppError>> => {
  const roots = input.vaults ?? [];
  if (roots.length > 0 && input.scope !== undefined) {
    return err(usage('Pass either --scope or --vault, not both'));
  }
  if (roots.length > 0) {
    return ok({ members: await Promise.all(roots.map((root) => openMember(deps, root))) });
  }
  if (input.scope !== undefined) {
    const config = await deps.userConfig.load();
    if (!config.ok) return config;
    const definition = config.value.scopes[input.scope];
    if (!definition) {
      return err(
        notFound(`No scope "${input.scope}" in ${deps.userConfig.path()}`, {
          scopes: Object.keys(config.value.scopes),
        }),
      );
    }
    return ok({
      name: input.scope,
      members: await Promise.all(definition.vaults.map((root) => openMember(deps, root))),
    });
  }
  const nearest = await openVault(deps, { cwd: input.cwd });
  if (!nearest.ok) return nearest;
  return ok({ members: [{ available: true, root: nearest.value.root, vault: nearest.value }] });
};
