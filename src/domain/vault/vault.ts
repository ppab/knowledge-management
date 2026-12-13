import type { AgentRules, VerifyPolicy } from '../agents/permissions.js';
import type { IdentityConfig } from '../identity/identity.js';
import type { AstroThemeSpec } from '../publishing/astro-theme.js';
import type { Publication } from '../publishing/publication.js';

declare const vaultIdBrand: unique symbol;
export type VaultId = string & { readonly [vaultIdBrand]: true };

export const asVaultId = (raw: string): VaultId => raw as VaultId;

/** The `.ofl` directory identifies a vault; everything the vault needs lives under it. */
export const VAULT_DIR = '.ofl';
/** The vault's configuration, inside `VAULT_DIR`. */
export const VAULT_CONFIG_FILE = 'config.yaml';
/** The vault's own templates, inside `VAULT_DIR`: one `<name>.md` each. */
export const TEMPLATES_DIR = 'templates';

export interface VaultConfig {
  readonly id: VaultId;
  readonly name: string;
  /** What the vault is for, in a line: how an agent tells it from the others (decision 0013). */
  readonly description?: string;
  readonly include: readonly string[];
  readonly exclude: readonly string[];
  readonly identity: IdentityConfig;
  readonly editor?: string;
  /** `push`: a snapshot also sends the branch to its remote; absent = record locally only. */
  readonly snapshot?: { readonly push: boolean };
  /** Enabled plugins by name with their raw settings (`{}` for a bare key); absent = none. */
  readonly plugins?: Readonly<Record<string, unknown>>;
  /** Named publications keyed by name; absent = none defined. */
  readonly publications?: Readonly<Record<string, Publication>>;
  /**
   * Astro themes the vault defines under `.ofl/astro-themes/`, keyed by name; absent = none.
   * Read alongside `config.yaml` but never written back into it.
   */
  readonly astroThemes?: Readonly<Record<string, AstroThemeSpec>>;
  /** What the vault lets agents do, and when what they saved needs verifying; absent = no say. */
  readonly agents?: AgentSettings;
  /** `false`: takes nothing from the vault this one is inside (decision 0014); absent = inherits. */
  readonly inherit?: false;
  /** What this configuration takes from the vault around it; absent when nothing can come from one. */
  readonly inherited?: Inherited;
}

export interface AgentSettings {
  /**
   * Limits on what a person's configuration grants; the stricter applies. Those of the vaults
   * around this one are part of it, whatever `inherit` says: a limit only gets stricter going down.
   */
  readonly limits?: AgentRules;
  /** Absent: `always`. */
  readonly verify?: VerifyPolicy;
}

/** What a vault's configuration takes from the nearest vault above it. */
export interface Inherited {
  /** The root of that vault. */
  readonly from: string;
  /**
   * The parts in effect that the vault's own file does not set: `identity`, `editor`, `snapshot`,
   * `agents.verify`, and `plugins.<name>` for each plugin.
   */
  readonly keys: readonly string[];
  /** Every plugin the outer vault enables, whether or not this one has it its own way. */
  readonly plugins: readonly string[];
}

/** The parts of a configuration an inner vault takes whole from the outer one unless it sets them. */
export const INHERITED_SECTIONS = ['identity', 'editor', 'snapshot'] as const;

/** A vault that has been located and whose configuration validated. */
export interface OpenVault {
  /** As the user wrote it, or as found from the working directory. */
  readonly root: string;
  /** `root` with symlinks resolved; absent when that is the same path. */
  readonly realRoot?: string;
  readonly config: VaultConfig;
  /**
   * The vaults directly inside this one, as paths relative to `root`. What is under them is
   * theirs: an entry belongs to the nearest vault above it (decision 0014).
   */
  readonly inner?: readonly string[];
}

/** The inner vault that a path of `vault` belongs to; `undefined` when it is the vault's own. */
export const innerVaultOf = (vault: Pick<OpenVault, 'inner'>, path: string): string | undefined =>
  vault.inner?.find((dir) => path === dir || path.startsWith(`${dir}/`));

export const defaultVaultConfig = (id: VaultId, name: string): VaultConfig => ({
  id,
  name,
  include: ['**/*.md'],
  exclude: ['**/node_modules/**', '.git/**'],
  identity: { strategy: 'ulid' },
});

/**
 * The literal directory prefix of a glob — `docs/**\/*.md` → `docs`, `**\/*.md` → `` — used
 * as the default location for new notes.
 */
export const globStaticPrefix = (glob: string): string => {
  const segments: string[] = [];
  for (const segment of glob.split('/')) {
    if (/[*?[\]{}]/.test(segment)) break;
    segments.push(segment);
  }
  if (segments.length === glob.split('/').length) segments.pop(); // a literal file, not a directory
  return segments.join('/');
};
