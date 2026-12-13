import { conflict, notFound, validation, type AppError } from '../../domain/errors.js';
import { validateIdentityFormat } from '../../domain/identity/identity.js';
import { err, ok, type Result } from '../../domain/result.js';
import { innerVaultOf, type OpenVault, type VaultConfig } from '../../domain/vault/vault.js';
import type { AppDeps, ConfigChange } from '../ports.js';
import {
  PLUGIN_PREFIX,
  sameValue,
  settingsFor,
  valueOf,
  type PluginSummary,
  type SettingSpec,
  type SettingValue,
} from './settings.js';

/*
 * Changing settings, for the config screen and `ofl config` alike: what a change means (the
 * catalog's rules, the keys that move together), what to ask before it, and the write itself.
 */

/** A change to a setting of the catalog, in the catalog's terms: a plugin is on or off. */
export type SettingChange =
  | { readonly key: string; readonly value: SettingValue }
  /** Back to the default, or to nothing. */
  | { readonly key: string; readonly unset: true };

const STRATEGY = 'identity.strategy';
const FORMAT = 'identity.format';

/** What is wrong with `value` for a setting, as a message; `null` when nothing is. */
export const settingProblem = (spec: SettingSpec, value: SettingValue): string | null => {
  switch (spec.type) {
    case 'boolean':
      return typeof value === 'boolean' ? null : 'must be true or false';
    case 'enum':
      return typeof value === 'string' && spec.values?.includes(value) === true
        ? null
        : `must be one of: ${(spec.values ?? []).join(', ')}`;
    case 'string-list':
      if (typeof value !== 'object') return 'must be a list';
      if (value.some((item) => typeof item !== 'string' || item.trim() === '')) {
        return 'must not have an empty item';
      }
      return spec.required === true && value.length === 0 ? 'needs at least one item' : null;
    case 'string': {
      if (typeof value !== 'string') return 'must be text';
      if (value.trim() === '') return 'must not be empty';
      const format = spec.key === FORMAT ? validateIdentityFormat(value) : ok(undefined);
      return format.ok ? null : format.error.message;
    }
  }
};

const trimmed = (value: SettingValue): SettingValue => {
  if (typeof value === 'boolean') return value;
  return typeof value === 'string' ? value.trim() : value.map((item) => item.trim());
};

/**
 * The change as it will be made, or why it cannot be: text goes without surrounding spaces, and an
 * optional text set to nothing is unset.
 */
const checked = (
  catalog: readonly SettingSpec[],
  change: SettingChange,
): Result<SettingChange, AppError> => {
  const { key } = change;
  const spec = catalog.find((s) => s.key === key);
  if (!spec) {
    return err(
      notFound(`No setting "${key}"; publications, themes and scopes are edited in their file`, {
        settings: catalog.map((s) => s.key),
      }),
    );
  }
  if (spec.readOnly === true) return err(validation(`${key} is read-only`, { key }));
  if ('unset' in change) {
    return spec.required === true && spec.default === undefined && spec.when === undefined
      ? err(validation(`${key} is required and cannot be unset`, { key }))
      : ok(change);
  }
  const value = trimmed(change.value);
  if (spec.type === 'string' && spec.required !== true && value === '') {
    return ok({ key, unset: true });
  }
  const problem = settingProblem(spec, value);
  return problem === null ? ok({ key, value }) : err(validation(`${key}: ${problem}`, { key }));
};

/**
 * `identity.strategy` and `identity.format` are valid only together, so a change to one brings
 * the other along: a format selects the `formatted` strategy, any other strategy drops the format.
 */
const withIdentity = (
  config: VaultConfig,
  changes: readonly SettingChange[],
): Result<readonly SettingChange[], AppError> => {
  const strategy = changes.findLast((c) => c.key === STRATEGY);
  const format = changes.findLast((c) => c.key === FORMAT);
  if (!strategy && !format) return ok(changes);
  const formatted = config.identity.strategy === 'formatted';
  const next = strategy && ('unset' in strategy ? undefined : strategy.value);
  if (format && !('unset' in format)) {
    if (strategy && next !== 'formatted') {
      return err(validation(`${FORMAT} applies only to the formatted strategy`, { key: FORMAT }));
    }
    return ok(
      strategy || formatted ? changes : [{ key: STRATEGY, value: 'formatted' }, ...changes],
    );
  }
  if (strategy && next !== 'formatted') {
    return ok(format ? changes : [...changes, { key: FORMAT, unset: true }]);
  }
  if (format ? formatted || next === 'formatted' : !formatted) {
    return err(
      validation(
        format
          ? `${FORMAT} is required by the formatted strategy; change ${STRATEGY} instead`
          : `The formatted strategy needs a format: set ${FORMAT}, which also selects it`,
        { key: FORMAT },
      ),
    );
  }
  return ok(changes);
};

/** Every key the changes touch, with the ones that must move along; refuses what cannot be set. */
export const resolveChanges = (
  vault: OpenVault,
  plugins: readonly PluginSummary[],
  changes: readonly SettingChange[],
): Result<readonly SettingChange[], AppError> => {
  const catalog = settingsFor(vault, plugins);
  const valid: SettingChange[] = [];
  for (const change of changes) {
    const result = checked(catalog, change);
    if (!result.ok) return result;
    valid.push(result.value);
  }
  return withIdentity(vault.config, valid);
};

/** The value the setting has after the change. */
const valueAfter = (spec: SettingSpec, change: SettingChange): SettingValue | undefined =>
  'unset' in change ? spec.default : change.value;

/** An item of a list that is no longer in it, or a switch that goes off. */
const removes = (before: SettingValue | undefined, after: SettingValue | undefined): boolean =>
  typeof before === 'object'
    ? before.some((item) => typeof after !== 'object' || !after.includes(item))
    : before === true && after !== true;

/**
 * What to confirm before writing the changes, one message per setting; empty when nothing needs
 * it. `changes` are resolved ones; `hasEntries` says whether the vault already has any entry.
 */
export const confirmationsFor = (
  vault: OpenVault,
  plugins: readonly PluginSummary[],
  changes: readonly SettingChange[],
  hasEntries: boolean,
): readonly string[] =>
  settingsFor(vault, plugins).flatMap((spec) => {
    const change = changes.findLast((c) => c.key === spec.key);
    if (!change || !spec.confirm) return [];
    const before = valueOf(vault.config, spec.key);
    const after = valueAfter(spec, change);
    if (sameValue(before, after)) return [];
    const { ask, message } = spec.confirm;
    const asks = ask === 'always' || (ask === 'when-entries' ? hasEntries : removes(before, after));
    return asks ? [message] : [];
  });

/** `confirmationsFor` unresolved changes, looking for entries only when a setting asks about them. */
export const changeConfirmations = async (
  deps: Pick<AppDeps, 'entries'>,
  vault: OpenVault,
  plugins: readonly PluginSummary[],
  changes: readonly SettingChange[],
): Promise<Result<readonly string[], AppError>> => {
  const resolved = resolveChanges(vault, plugins, changes);
  if (!resolved.ok) return resolved;
  const ask = (hasEntries: boolean) => confirmationsFor(vault, plugins, resolved.value, hasEntries);
  const withEntries = ask(true);
  if (withEntries.length === ask(false).length) return ok(withEntries);
  const { include, exclude } = vault.config;
  const files = await deps.entries.list(vault.root, include, exclude);
  return ok(ask(files.some((file) => innerVaultOf(vault, file.path) === undefined)));
};

/** What the file says about a setting, with what would be lost with it. */
const detailOf = (config: VaultConfig, key: string): string =>
  JSON.stringify(
    key.startsWith(PLUGIN_PREFIX)
      ? config.plugins?.[key.slice(PLUGIN_PREFIX.length)]
      : valueOf(config, key),
  );

/**
 * A plugin is on when its key is there, so its switch adds or removes the key. One the outer
 * vault enables is on without a key: `false` turns it off here, and removing that turns it on
 * again, with the settings it has there.
 */
const toConfigChange =
  (config: VaultConfig) =>
  (change: SettingChange): ConfigChange => {
    const { key } = change;
    if ('unset' in change || !key.startsWith(PLUGIN_PREFIX)) return change;
    const above = config.inherited?.plugins.includes(key.slice(PLUGIN_PREFIX.length)) === true;
    if (change.value === true) return above ? { key, unset: true } : { key, value: {} };
    return above ? { key, value: false } : { key, unset: true };
  };

export interface SettingsUpdate {
  /** The vault with the configuration as it is now on disk. */
  readonly vault: OpenVault;
  /** `false` when every setting already had its value. */
  readonly written: boolean;
}

/**
 * Writes changes to the vault's configuration file, all or none. `vault` is the one the person
 * saw when choosing them: a file that does not load is never written over, and a setting that has
 * since got another value is a `CONFLICT`.
 */
export const updateSettings = async (
  deps: Pick<AppDeps, 'vaults'>,
  vault: OpenVault,
  plugins: readonly PluginSummary[],
  changes: readonly SettingChange[],
): Promise<Result<SettingsUpdate, AppError>> => {
  const { root } = vault;
  const loaded = await deps.vaults.load(root);
  if (!loaded.ok) return loaded;
  const current = loaded.value;
  const resolved = resolveChanges({ root, config: current }, plugins, changes);
  if (!resolved.ok) return resolved;
  const moved = resolved.value.find(
    ({ key }) => detailOf(current, key) !== detailOf(vault.config, key),
  );
  if (moved) {
    return err(
      conflict(`${moved.key} was changed in the file meanwhile; nothing was written`, {
        key: moved.key,
      }),
    );
  }
  const effective = resolved.value.filter(
    (change) => 'unset' in change || !sameValue(valueOf(current, change.key), change.value),
  );
  if (effective.length === 0) return ok({ vault: { root, config: current }, written: false });
  const updated = await deps.vaults.update(root, effective.map(toConfigChange(current)));
  if (!updated.ok) return updated;
  const { config, written } = updated.value;
  const { astroThemes } = current;
  return ok({
    vault: { root, config: { ...config, ...(astroThemes && { astroThemes }) } },
    written,
  });
};
