import type { Command } from 'commander';
import {
  readSettings,
  settingsFor,
  readUserFileSettings,
  readVaultFileSettings,
  type FileSetting,
  type SettingReading,
  type SettingSpec,
  type SettingValue,
} from '../../../application/config/settings.js';
import {
  changeConfirmations,
  updateSettings,
  type SettingChange,
} from '../../../application/config/update-settings.js';
import { unavailable, usage, validation, type AppError } from '../../../domain/errors.js';
import { err, ok, type Result } from '../../../domain/result.js';
import { availableVaults, resolveWriteTarget } from '../../../domain/scope/scope.js';
import type { OpenVault } from '../../../domain/vault/vault.js';
import { vaultConfigPath } from '../../../domain/vault/paths.js';
import { firstPartyPlugins } from '../../../plugins/index.js';
import type { Exit } from '../commands.js';
import { contextFor, inScope, type CliContext, type CliIo } from '../context.js';
import { emit, table } from '../output.js';

/** The settings of one file, and the nested parts that are only summarized. */
interface ConfigListing {
  readonly file: string;
  readonly settings: readonly SettingReading[];
  readonly nested: readonly FileSetting[];
}

interface VaultListing extends ConfigListing {
  readonly vault: string;
  readonly root: string;
}

const valueText = (value: SettingValue | undefined): string => {
  const text = typeof value === 'object' ? value.join(', ') : String(value ?? '');
  return text === '' ? '-' : text;
};

const listingText = ({ file, settings, nested }: ConfigListing): string =>
  [
    `file: ${file}`,
    table([
      ...settings.map(({ spec, value, isDefault, inherited }) => [
        spec.key,
        valueText(value),
        spec.readOnly === true
          ? 'read-only'
          : inherited !== undefined
            ? `inherited from ${inherited}`
            : isDefault
              ? 'default'
              : '',
      ]),
      ...nested.map((entry) => [
        entry.key,
        entry.summary === '' ? '-' : entry.summary,
        'edit in file',
      ]),
    ]),
  ].join('\n');

const listingJson = ({ settings, nested, ...rest }: ConfigListing) => ({
  ...rest,
  settings: settings.map(({ spec, value, isDefault, inherited }) => ({
    ...spec,
    ...(value !== undefined && { value }),
    isDefault,
    ...(inherited !== undefined && { inherited }),
  })),
  nested: nested.map(({ key, section, summary, file, description }) => ({
    key,
    section,
    summary,
    file,
    description,
  })),
});

/** The arguments of `config set` as the setting's type; the catalog's rules come after. */
const parseValue = (
  key: string,
  spec: SettingSpec | undefined,
  args: readonly string[],
): Result<SettingValue, AppError> => {
  // One empty argument is how a shell says "nothing": a list without items.
  if (spec?.type === 'string-list') return ok(args.length === 1 && args[0] === '' ? [] : args);
  const [value = '', ...more] = args;
  if (more.length > 0) {
    return err(usage(`${key} takes one value; quote it if it has spaces`, { values: args }));
  }
  if (spec?.type !== 'boolean') return ok(value);
  if (value === 'true' || value === 'on') return ok(true);
  if (value === 'false' || value === 'off') return ok(false);
  return err(validation(`${key}: must be true or false`, { key, value }));
};

interface ConfigWrite {
  readonly vault: OpenVault;
  readonly written: boolean;
  readonly setting: SettingReading | undefined;
}

interface WriteOptions {
  readonly in?: string;
  readonly yes?: boolean;
}

/** Asks what must be confirmed, then writes one change to the vault a write would go to. */
const writeSetting = (
  io: CliIo,
  ctx: CliContext,
  opts: WriteOptions,
  key: string,
  changeFor: (spec: SettingSpec | undefined) => Result<SettingChange, AppError>,
): (() => Promise<Result<ConfigWrite | null, AppError>>) =>
  inScope(ctx, async (scope) => {
    const target = resolveWriteTarget(scope, {
      ...(opts.in !== undefined && { vault: opts.in }),
      cwd: ctx.cwd,
    });
    if (!target.ok) return target;
    const vault = target.value;
    const change = changeFor(settingsFor(vault, firstPartyPlugins).find((s) => s.key === key));
    if (!change.ok) return change;
    const questions = await changeConfirmations(ctx.deps, vault, firstPartyPlugins, [change.value]);
    if (!questions.ok) return questions;
    if (questions.value.length > 0 && opts.yes !== true) {
      const question = questions.value.join(' ');
      if (!io.ask || ctx.json) {
        return err(usage(`${question} Pass --yes to change ${key} anyway.`, { key }));
      }
      const answer = await io.ask(`${question} Change ${key}? [y/N] `);
      if (!/^y(es)?$/i.test(answer?.trim() ?? '')) return ok(null);
    }
    const updated = await updateSettings(ctx.deps, vault, firstPartyPlugins, [change.value]);
    if (!updated.ok) return updated;
    return ok({
      ...updated.value,
      setting: readSettings(updated.value.vault, firstPartyPlugins).find((s) => s.spec.key === key),
    });
  });

const writeText =
  (key: string) =>
  (write: ConfigWrite | null): string => {
    if (!write) return 'Nothing was changed.';
    const file = vaultConfigPath(write.vault.root);
    const value = `${key} = ${valueText(write.setting?.value)}`;
    return write.written ? `${value} (${file})` : `${value}, as it already was`;
  };

const writeJson =
  (key: string) =>
  (write: ConfigWrite | null): unknown =>
    write && {
      vault: write.vault.config.name,
      root: write.vault.root,
      file: vaultConfigPath(write.vault.root),
      key,
      ...(write.setting?.value !== undefined && { value: write.setting.value }),
      isDefault: write.setting?.isDefault ?? true,
      ...(write.setting?.inherited !== undefined && { inherited: write.setting.inherited }),
      written: write.written,
    };

const IN_HELP = 'vault (name or path) to configure when the scope has several';
const YES_HELP = 'do not ask, even when the change hides entries or removes settings';

export const registerConfigCommands = (program: Command, io: CliIo, exit: Exit): void => {
  const config = program.command('config').description('show and change the configuration');
  config
    .command('show')
    .description("list the vault's settings with their values, and which are defaults")
    .option('--user', "show the user's own configuration instead of the vault's")
    .action(async (opts: { user?: boolean }, cmd: Command) => {
      const ctx = contextFor(io, cmd);
      if (opts.user === true) {
        exit(
          await emit(
            ctx,
            async () => {
              const loaded = await ctx.deps.userConfig.load();
              if (!loaded.ok) return loaded;
              const file = ctx.deps.userConfig.path();
              return ok({ file, settings: [], nested: readUserFileSettings(file, loaded.value) });
            },
            listingText,
            listingJson,
          ),
        );
        return;
      }
      exit(
        await emit(
          ctx,
          inScope(ctx, (scope) => {
            const open = availableVaults(scope);
            const missing = scope.members.flatMap((m) =>
              m.available ? [] : [{ root: m.root, reason: m.reason }],
            );
            if (open.length === 0) {
              return Promise.resolve(
                err(unavailable('No vault in this scope is available', { vaults: missing })),
              );
            }
            const vaults = open.map((vault): VaultListing => ({
              vault: vault.config.name,
              root: vault.root,
              file: vaultConfigPath(vault.root),
              settings: readSettings(vault, firstPartyPlugins),
              nested: readVaultFileSettings(vault),
            }));
            return Promise.resolve(ok({ vaults, unavailable: missing }));
          }),
          ({ vaults, unavailable: missing }) =>
            [
              ...vaults.map((v) =>
                vaults.length + missing.length === 1
                  ? listingText(v)
                  : `[${v.vault}]\n${listingText(v)}`,
              ),
              ...missing.map((m) => `[${m.root}]\nunavailable: ${m.reason}`),
            ].join('\n\n'),
          ({ vaults, unavailable: missing }) => ({
            vaults: vaults.map(listingJson),
            unavailable: missing,
          }),
        ),
      );
    });

  config
    .command('set')
    .description("change one of the vault's settings, keeping the rest of the file as it is")
    .argument('<key>', 'a key `config show` lists')
    .argument('<value...>', "the value; several for a list, '' for an empty one")
    .option('--in <vault>', IN_HELP)
    .option('--yes', YES_HELP)
    .action(async (key: string, values: string[], opts: WriteOptions, cmd: Command) => {
      const ctx = contextFor(io, cmd);
      exit(
        await emit(
          ctx,
          writeSetting(io, ctx, opts, key, (spec) => {
            const value = parseValue(key, spec, values);
            return value.ok ? ok({ key, value: value.value }) : value;
          }),
          writeText(key),
          writeJson(key),
        ),
      );
    });
  config
    .command('unset')
    .description("remove one of the vault's settings, back to its default")
    .argument('<key>', 'a key `config show` lists')
    .option('--in <vault>', IN_HELP)
    .option('--yes', YES_HELP)
    .action(async (key: string, opts: WriteOptions, cmd: Command) => {
      const ctx = contextFor(io, cmd);
      exit(
        await emit(
          ctx,
          writeSetting(io, ctx, opts, key, () => ok({ key, unset: true })),
          writeText(key),
          writeJson(key),
        ),
      );
    });
};
