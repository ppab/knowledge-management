import {
  AGENT_ACTIONS,
  DEFAULT_VERIFY_POLICY,
  PERMISSIONS,
  REVIEWABLE,
  VERIFY_POLICIES,
  type AgentAction,
} from '../../domain/agents/permissions.js';
import type { UserConfig } from '../ports.js';
import { absoluteEntryPath, vaultConfigPath } from '../../domain/vault/paths.js';
import { VAULT_DIR, type OpenVault, type VaultConfig } from '../../domain/vault/vault.js';
import { ASTRO_THEME_FILE, ASTRO_THEMES_DIR } from '../../domain/publishing/astro-theme.js';

/*
 * The settings catalog: what a person can configure, as plain data. The config screen and
 * `ofl config` read this one list instead of naming fields themselves. Nested structures that no
 * single value can express (publications, scopes, themes) are listed beside it as
 * `FileSetting`s: shown as a summary, edited in their file.
 */

export type SettingValue = string | boolean | readonly string[];

/**
 * When a change asks first: `when-entries` only in a vault that already has entries, `when-removed`
 * only when an item of the list, or what a switch turns off, goes.
 */
export type ConfirmCase = 'always' | 'when-entries' | 'when-removed';

export interface SettingSpec {
  /** Dotted path in the file: `vault.name`, `entries.include`. */
  readonly key: string;
  readonly scope: 'vault' | 'user';
  /** The heading it is listed under: `Vault`, `Entries`, `Plugins`, … */
  readonly section: string;
  readonly type: 'string' | 'boolean' | 'enum' | 'string-list';
  /** Allowed values when `type` is `enum`. */
  readonly values?: readonly string[];
  /** What applies when the file does not set it; absent: nothing does. */
  readonly default?: SettingValue;
  readonly readOnly?: boolean;
  /** Must not be empty; without a `default` it cannot be unset either. */
  readonly required?: boolean;
  /** Shown only while another setting has this value: `identity.format` ← `identity.strategy`. */
  readonly when?: { readonly key: string; readonly equals: string };
  readonly description: string;
  /** Asked before a change is written, in the cases `ask` names. */
  readonly confirm?: { readonly message: string; readonly ask: ConfirmCase };
}

/** What the catalog needs to know of a plugin. */
export interface PluginSummary {
  readonly name: string;
  readonly description: string;
}

const VERIFY = 'agents.verify';
/** A limit of the vault on one action: `agents.delete`. */
export const LIMIT_PREFIX = 'agents.';
const isAction = (name: string): name is AgentAction =>
  (AGENT_ACTIONS as readonly string[]).includes(name);

const STATIC_SETTINGS: readonly SettingSpec[] = [
  {
    key: 'vault.name',
    scope: 'vault',
    section: 'Vault',
    type: 'string',
    required: true,
    description: 'Display name of the vault',
  },
  {
    key: 'vault.id',
    scope: 'vault',
    section: 'Vault',
    type: 'string',
    readOnly: true,
    description: 'Permanent identity of the vault; never changes',
  },
  {
    key: 'vault.description',
    scope: 'vault',
    section: 'Vault',
    type: 'string',
    description: 'What the vault is for, in a line; how an agent tells it from the others',
  },
  {
    key: 'editor',
    scope: 'vault',
    section: 'Vault',
    type: 'string',
    description: 'Command that opens files; unset: $VISUAL, then $EDITOR, then nvim',
  },
  {
    key: 'inherit',
    scope: 'vault',
    section: 'Vault',
    type: 'boolean',
    default: true,
    description: 'Take templates, plugins and settings from the vault this one is inside',
  },
  {
    key: 'entries.include',
    scope: 'vault',
    section: 'Entries',
    type: 'string-list',
    default: ['**/*.md'],
    required: true,
    description: 'Globs of the files that are entries; new ones go under the first',
    confirm: {
      message: 'Entries these globs no longer match disappear from lists and search.',
      ask: 'when-removed',
    },
  },
  {
    key: 'entries.exclude',
    scope: 'vault',
    section: 'Entries',
    type: 'string-list',
    default: [],
    description: 'Globs left out even when an include glob matches',
  },
  {
    key: 'identity.strategy',
    scope: 'vault',
    section: 'Identity',
    type: 'enum',
    values: ['ulid', 'uuidv7', 'formatted'],
    default: 'ulid',
    description: 'How ids of new entries are made; existing ids never change',
    confirm: {
      message: 'Existing entries keep their ids; only new ones use the new strategy.',
      ask: 'when-entries',
    },
  },
  {
    key: 'identity.format',
    scope: 'vault',
    section: 'Identity',
    type: 'string',
    required: true,
    when: { key: 'identity.strategy', equals: 'formatted' },
    description: 'Variables: {ulid} or {uuidv7} (one required), {vault}, {type}, {date}',
  },
  {
    key: 'snapshot.push',
    scope: 'vault',
    section: 'Snapshots',
    type: 'boolean',
    default: false,
    description: 'A snapshot also pushes the branch to its remote',
  },
  {
    key: VERIFY,
    scope: 'vault',
    section: 'Agents',
    type: 'enum',
    values: VERIFY_POLICIES,
    default: DEFAULT_VERIFY_POLICY,
    description: 'When an entry an agent saved is unverified until a person verifies it',
  },
  ...AGENT_ACTIONS.map((action): SettingSpec => ({
    key: `${LIMIT_PREFIX}${action}`,
    scope: 'vault',
    section: 'Agent limits',
    type: 'enum',
    values: REVIEWABLE.includes(action) ? PERMISSIONS : ['allow', 'deny'],
    default: 'allow',
    description: `The most an agent may be allowed to ${action} here, whatever a person's own file says; an outer vault's limit applies too`,
  })),
];

export const PLUGIN_PREFIX = 'plugins.';

const hasSettings = (raw: unknown): boolean =>
  typeof raw === 'object' && raw !== null && Object.keys(raw).length > 0;

/** The vault's publications that draw from it by name, which another name would break. */
const publicationsNaming = (config: VaultConfig | undefined): readonly string[] =>
  Object.values(config?.publications ?? {})
    .filter(({ vaults }) => config !== undefined && vaults?.includes(config.name) === true)
    .map(({ name }) => name);

/**
 * Every setting of one vault: the static ones plus an on/off switch per plugin. A plugin that has
 * settings of its own asks before it is turned off, since they go with its key; so does the name
 * while a publication lists it under `vaults`. Without a vault: the settings any vault has.
 */
export const settingsFor = (
  vault: OpenVault | undefined,
  plugins: readonly PluginSummary[],
): readonly SettingSpec[] => [
  ...STATIC_SETTINGS.map((spec): SettingSpec => {
    const naming = spec.key === 'vault.name' ? publicationsNaming(vault?.config) : [];
    if (naming.length === 0) return spec;
    return {
      ...spec,
      confirm: {
        message: `Publications that list the vault by its name stop working until edited: ${naming.join(', ')}.`,
        ask: 'always',
      },
    };
  }),
  ...plugins.map((plugin): SettingSpec => ({
    key: `${PLUGIN_PREFIX}${plugin.name}`,
    scope: 'vault',
    section: 'Plugins',
    type: 'boolean',
    default: false,
    description: plugin.description,
    ...(hasSettings(vault?.config.plugins?.[plugin.name]) && {
      confirm: {
        message: `Turning ${plugin.name} off also removes its settings from the file.`,
        ask: 'when-removed' as const,
      },
    }),
  })),
];

/** The value a configuration has for a key of the catalog; `undefined` when nothing is set. */
export const valueOf = (config: VaultConfig, key: string): SettingValue | undefined => {
  switch (key) {
    case 'vault.name':
      return config.name;
    case 'vault.id':
      return config.id;
    case 'vault.description':
      return config.description;
    case VERIFY:
      return config.agents?.verify ?? DEFAULT_VERIFY_POLICY;
    case 'editor':
      return config.editor;
    case 'inherit':
      return config.inherit ?? true;
    case 'entries.include':
      return config.include;
    case 'entries.exclude':
      return config.exclude;
    case 'identity.strategy':
      return config.identity.strategy;
    case 'identity.format':
      return config.identity.strategy === 'formatted' ? config.identity.format : undefined;
    case 'snapshot.push':
      return config.snapshot?.push ?? false;
    default: {
      const action = key.startsWith(LIMIT_PREFIX) ? key.slice(LIMIT_PREFIX.length) : '';
      if (isAction(action)) return config.agents?.limits?.[action] ?? 'allow';
      return key.startsWith(PLUGIN_PREFIX)
        ? config.plugins?.[key.slice(PLUGIN_PREFIX.length)] !== undefined
        : undefined;
    }
  }
};

export const sameValue = (a: SettingValue | undefined, b: SettingValue | undefined): boolean =>
  typeof a === 'object' && typeof b === 'object'
    ? a.length === b.length && a.every((item, i) => item === b[i])
    : a === b;

export interface SettingReading {
  readonly spec: SettingSpec;
  /** Absent when the setting has neither a value nor a default. */
  readonly value?: SettingValue;
  /** The value is what an absent key gives, whether or not the file spells it out. */
  readonly isDefault: boolean;
  /** The root of the outer vault the value comes from; absent when it is the vault's own. */
  readonly inherited?: string;
}

/** The part of a configuration a setting is inherited with: its section, or the plugin. */
const inheritedPart = (key: string): string =>
  key.startsWith(PLUGIN_PREFIX) || key === VERIFY ? key : key.slice(0, (key + '.').indexOf('.'));

/** Whether the value of a setting comes from the vault around this one. */
export const isInherited = (config: VaultConfig, key: string): boolean =>
  config.inherited?.keys.includes(inheritedPart(key)) === true;

/** The catalog with the vault's current values, leaving out settings whose `when` does not hold. */
export const readSettings = (
  vault: OpenVault,
  plugins: readonly PluginSummary[],
): readonly SettingReading[] =>
  settingsFor(vault, plugins)
    .filter(({ when }) => when === undefined || valueOf(vault.config, when.key) === when.equals)
    .map((spec) => {
      const value = valueOf(vault.config, spec.key);
      const from = vault.config.inherited?.from;
      return {
        spec,
        ...(value !== undefined && { value }),
        isDefault: sameValue(value, spec.default),
        ...(from !== undefined && isInherited(vault.config, spec.key) && { inherited: from }),
      };
    });

/** A nested part of the configuration: summarized here, edited in `file`. */
export interface FileSetting {
  readonly key: string;
  readonly scope: 'vault' | 'user';
  readonly section: string;
  /** One line on what is there; empty when nothing is. */
  readonly summary: string;
  /** Absolute path of the file that holds it. */
  readonly file: string;
  readonly description: string;
}

export const readVaultFileSettings = (vault: OpenVault): readonly FileSetting[] => [
  ...Object.values(vault.config.publications ?? {}).map((publication): FileSetting => ({
    key: `publications.${publication.name}`,
    scope: 'vault',
    section: 'Publications',
    summary: `${publication.destination.kind} → ${publication.output}`,
    file: vaultConfigPath(vault.root),
    description: 'A publication: which public entries go where, and in what form',
  })),
  ...Object.values(vault.config.astroThemes ?? {}).map((theme): FileSetting => ({
    key: `${ASTRO_THEMES_DIR}.${theme.name}`,
    scope: 'vault',
    section: 'Astro themes',
    summary: Object.keys(theme.collections).join(', '),
    file: absoluteEntryPath(
      vault.root,
      `${VAULT_DIR}/${ASTRO_THEMES_DIR}/${theme.name}/${ASTRO_THEME_FILE}`,
    ),
    description: 'An Astro theme this vault declares, with its collections',
  })),
];

/** The user configuration at `file`; a missing file reads as one without scopes. */
export const readUserFileSettings = (file: string, config: UserConfig): readonly FileSetting[] => [
  {
    key: 'scopes',
    scope: 'user',
    section: 'User',
    summary: Object.entries(config.scopes)
      .map(
        ([name, { vaults }]) =>
          `${name} (${String(vaults.length)} ${vaults.length === 1 ? 'vault' : 'vaults'})`,
      )
      .join(', '),
    file,
    description: 'Named sets of vaults, opened together with --scope <name>',
  },
];
