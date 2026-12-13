import { configErrorFile } from '../../application/config/issues.js';
import {
  readSettings,
  readUserFileSettings,
  readVaultFileSettings,
  type FileSetting,
  type PluginSummary,
  type SettingReading,
  type SettingValue,
} from '../../application/config/settings.js';
import type { UserConfig } from '../../application/ports.js';
import type { TemplateListing } from '../../application/templates/list-templates.js';
import type { AppError } from '../../domain/errors.js';
import { TEMPLATES_DIR, VAULT_DIR } from '../../domain/vault/vault.js';
import { vaultConfigPath } from '../../domain/vault/paths.js';
import type { OpenVault } from '../../domain/vault/vault.js';

/** One selectable line of the config screen. Rows of a section are contiguous. */
export interface ConfigRow {
  readonly key: string;
  /** The heading the row stands under. */
  readonly section: string;
  readonly label: string;
  readonly value: string;
  /**
   * `default`, `inherited`, `read-only`, `edit in file`, `no file`, or empty for what the vault
   * sets itself.
   */
  readonly marker: string;
  readonly description: string;
  /** Absolute path of the file `o` opens; absent when there is none behind the row. */
  readonly file?: string;
  /** Why there is nothing to open, said when a row without a file is asked to. */
  readonly noFile?: string;
  /** The catalog entry behind the row; absent on rows edited in their file only. */
  readonly setting?: SettingReading;
  /** Set on a row that is a thing to do, with a label and no value: what `Enter` starts. */
  readonly action?: 'add-starters';
}

const NOTHING = '—';

const settingText = (value: SettingValue | undefined): string => {
  if (value === undefined) return NOTHING;
  if (typeof value === 'boolean') return value ? 'on' : 'off';
  if (typeof value === 'string') return value;
  return value.length === 0 ? NOTHING : value.join(', ');
};

/** A key without its first segment, which the section says; a name after it may hold dots. */
const labelOf = (key: string): string => key.slice(key.indexOf('.') + 1);

const settingRow = (setting: SettingReading, file: string): ConfigRow => ({
  key: setting.spec.key,
  section: setting.spec.section,
  label: labelOf(setting.spec.key),
  value: settingText(setting.value),
  marker:
    setting.spec.readOnly === true
      ? 'read-only'
      : setting.inherited !== undefined
        ? 'inherited'
        : setting.isDefault
          ? 'default'
          : '',
  description:
    setting.inherited === undefined
      ? setting.spec.description
      : `${setting.spec.description} · from the vault at ${setting.inherited}`,
  file,
  setting,
});

const fileRow = (entry: FileSetting): ConfigRow => ({
  key: entry.key,
  section: entry.section,
  label: labelOf(entry.key),
  value: entry.summary === '' ? NOTHING : entry.summary,
  marker: 'edit in file',
  description: entry.description,
  file: entry.file,
});

const TEMPLATES = 'Templates';
/** What the key of a template's row starts with; its name follows. */
export const TEMPLATE_PREFIX = 'templates.';
export const STARTERS_ROW = 'starters.add';

const templateRow = ({ name, origin, plugin, file, from }: TemplateListing): ConfigRow => {
  const row = { key: `${TEMPLATE_PREFIX}${name}`, section: TEMPLATES, label: name };
  if (origin === 'inherited') {
    return {
      ...row,
      value: 'outer vault',
      marker: 'inherited',
      description: `A file of the vault at ${from ?? ''}; a file ${VAULT_DIR}/${TEMPLATES_DIR}/${name}.md here replaces it`,
      ...(file !== undefined && { file }),
    };
  }
  if (origin === 'vault') {
    const replaced =
      plugin !== undefined
        ? `the one of the ${plugin} plugin`
        : name === 'default' && 'the built-in one';
    return {
      ...row,
      value: 'this vault',
      marker: 'edit in file',
      description:
        replaced !== false
          ? `Used in place of ${replaced}`
          : name.includes('/')
            ? `Not offered when creating an entry; use it with: ofl capture --template ${name}`
            : 'A template of this vault, to choose when creating an entry',
      ...(file !== undefined && { file }),
    };
  }
  const own = `${VAULT_DIR}/${TEMPLATES_DIR}/${name}.md`;
  const source = origin === 'plugin' ? `the ${plugin ?? ''} plugin` : 'ofl';
  return {
    ...row,
    value: origin === 'plugin' ? `${plugin ?? ''} plugin` : 'built in',
    marker: 'no file',
    description: `Comes with ${source}; a file ${own} replaces it`,
    noFile: `${name} comes with ${source} and has no file; create ${own} to replace it`,
  };
};

const STARTERS: ConfigRow = {
  key: STARTERS_ROW,
  section: TEMPLATES,
  label: 'add starter templates',
  value: '',
  marker: '',
  description: `Copies ready-made templates into ${VAULT_DIR}/${TEMPLATES_DIR}/, yours to edit`,
  noFile: 'Nothing to open: Enter chooses templates to add',
  action: 'add-starters',
};

/** A vault of the scope whose configuration did not load. */
export interface BrokenVault {
  readonly root: string;
  readonly error: AppError;
}

const brokenRow = ({ root, error }: BrokenVault): ConfigRow => ({
  key: `broken.${root}`,
  section: 'Vaults that did not load',
  label: root.slice(root.lastIndexOf('/') + 1),
  value: root,
  marker: 'edit in file',
  description: error.message,
  file: configErrorFile(error) ?? vaultConfigPath(root),
});

export interface ConfigRowsInput {
  /** Absent when the scope has no open vault; the user's rows are then all there is. */
  readonly vault?: OpenVault;
  readonly plugins: readonly PluginSummary[];
  /** The vault's templates; empty while they are not known. */
  readonly templates?: readonly TemplateListing[];
  readonly broken?: readonly BrokenVault[];
  /** What the person allows agents in the vault, from the user's file; absent while not known. */
  readonly grants?: readonly SettingReading[];
  readonly user: {
    readonly file: string;
    readonly config: UserConfig;
    /** Replaces the values while `config` is not known: still loading, or not valid. */
    readonly placeholder?: string;
  };
}

/**
 * The config screen's rows, top to bottom: the vault's settings, its templates, its nested parts, the vaults
 * that did not load, what the person allows agents in the vault, the user's.
 */
export const configRows = ({
  vault,
  plugins,
  templates = [],
  broken = [],
  grants = [],
  user,
}: ConfigRowsInput): readonly ConfigRow[] => [
  ...(vault
    ? [
        ...readSettings(vault, plugins).map((s) => settingRow(s, vaultConfigPath(vault.root))),
        ...templates.map(templateRow),
        STARTERS,
        ...readVaultFileSettings(vault).map(fileRow),
      ]
    : []),
  ...broken.map(brokenRow),
  ...grants.map((grant) => ({
    ...settingRow(grant, user.file),
    section: `${grant.spec.section} · ${user.file}`,
  })),
  ...readUserFileSettings(user.file, user.config).map((entry) => ({
    ...fileRow(entry),
    section: `${entry.section} · ${user.file}`,
    ...(user.placeholder !== undefined && { value: user.placeholder }),
  })),
];

/** A line to draw: a section heading, or the row at `index`. */
export type ConfigLine =
  | { readonly kind: 'heading'; readonly text: string }
  | { readonly kind: 'row'; readonly index: number; readonly row: ConfigRow };

/** The rows with a heading before each section. */
export const configLines = (rows: readonly ConfigRow[]): readonly ConfigLine[] =>
  rows.flatMap((row, index): ConfigLine[] => [
    ...(rows[index - 1]?.section === row.section
      ? []
      : [{ kind: 'heading' as const, text: row.section }]),
    { kind: 'row', index, row },
  ]);
