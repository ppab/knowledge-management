import type { Command } from 'commander';
import {
  resolveStarters,
  type SeedOutcome,
} from '../../../application/templates/seed-templates.js';
import { setUpVault, type VaultSetUp } from '../../../application/vault/set-up-vault.js';
import { resolvePlugins } from '../../../application/vault/vault.js';
import { globStaticPrefix, TEMPLATES_DIR, VAULT_DIR } from '../../../domain/vault/vault.js';
import { failureReason, usage, type AppError } from '../../../domain/errors.js';
import type { IdentityConfig } from '../../../domain/identity/identity.js';
import { err, ok, type Result } from '../../../domain/result.js';
import { firstPartyPlugins } from '../../../plugins/index.js';
import type { Exit } from '../commands.js';
import { contextFor, type CliIo } from '../context.js';
import { emit, EXIT_CODES } from '../output.js';

const identityFrom = (
  strategy: string | undefined,
  format: string | undefined,
): Result<IdentityConfig | undefined, AppError> => {
  if (strategy === undefined) {
    return format === undefined
      ? ok(undefined)
      : err(usage('--format requires --identity formatted'));
  }
  if (strategy === 'ulid' || strategy === 'uuidv7') return ok({ strategy });
  if (strategy === 'formatted') {
    return format === undefined
      ? err(usage('--identity formatted requires --format'))
      : ok({ strategy, format });
  }
  return err(usage(`Unknown identity strategy "${strategy}" (ulid, uuidv7, formatted)`));
};

/** `a,b` as names; a repeated option adds to the ones before it. */
const names = (value: string, previous: readonly string[] = []): readonly string[] => [
  ...previous,
  ...value
    .split(',')
    .map((name) => name.trim())
    .filter((name) => name !== ''),
];

interface InitOptions {
  readonly name?: string;
  readonly dir?: string;
  readonly identity?: string;
  readonly format?: string;
  readonly plugins?: readonly string[];
  readonly templates?: readonly string[];
}

const initText = (made: VaultSetUp | null): string => {
  if (!made) return 'No vault was created.';
  const {
    vault: { root, config },
    templates,
  } = made;
  const entriesDir = globStaticPrefix(config.include[0] ?? '');
  const plugins = Object.keys(config.plugins ?? {});
  return [
    `Initialized vault "${config.name}" (${config.id}) at ${root}`,
    `New notes go to ${entriesDir === '' ? 'the vault root' : `${entriesDir}/`} (include: ${config.include.join(', ')})`,
    ...(plugins.length > 0 ? [`Plugins enabled: ${plugins.join(', ')}`] : []),
    ...(templates && templates.written.length > 0
      ? [`Templates added to ${VAULT_DIR}/${TEMPLATES_DIR}/: ${templates.written.join(', ')}`]
      : []),
  ].join('\n');
};

export const registerInitCommand = (program: Command, io: CliIo, exit: Exit): void => {
  program
    .command('init')
    .description('initialize a vault in the current directory')
    .option('--name <name>', 'vault name (defaults to the directory name)')
    .option(
      '--dir <directory>',
      'directory for notes, relative to the vault root (default: the whole vault; asked for when interactive)',
    )
    .option('--identity <strategy>', 'id strategy: ulid | uuidv7 | formatted')
    .option(
      '--format <format>',
      'id format for the formatted strategy, e.g. "{vault}-{date}-{ulid}"',
    )
    .option('--plugins <names>', 'plugins to enable, separated by commas', names)
    .option(
      '--templates <names>',
      'starter templates to copy into the vault, separated by commas (`capabilities` lists both)',
      names,
    )
    .action(async (opts: InitOptions, cmd: Command) => {
      const ctx = contextFor(io, cmd);
      const { plugins = [], templates = [] } = opts;
      let failed: SeedOutcome['failed'] = [];
      const code = await emit(
        ctx,
        async (): Promise<Result<VaultSetUp | null, AppError>> => {
          const identity = identityFrom(opts.identity, opts.format);
          if (!identity.ok) return identity;
          // A name that does not exist is refused before the question and before any file.
          const known = resolvePlugins(firstPartyPlugins, plugins);
          if (!known.ok) return known;
          const starters = await resolveStarters(ctx.deps, templates);
          if (!starters.ok) return starters;
          // Only a person at a terminal is asked; scripts and `--json` get the default.
          const entriesDir =
            opts.dir ??
            (io.ask && !ctx.json
              ? await io.ask('Directory for notes, relative to the vault root [.]: ')
              : undefined);
          if (entriesDir === null) return ok(null);
          const made = await setUpVault(
            ctx.deps,
            {
              dir: ctx.cwd,
              ...(opts.name !== undefined && { name: opts.name }),
              ...(identity.value !== undefined && { identity: identity.value }),
              ...(entriesDir !== undefined && { entriesDir }),
              plugins,
              templates,
            },
            firstPartyPlugins,
          );
          if (made.ok) failed = made.value.templates?.failed ?? [];
          return made;
        },
        initText,
        (made) =>
          made && {
            root: made.vault.root,
            ...made.vault.config,
            ...(made.templates && { templates: made.templates }),
          },
      );
      const [first] = failed;
      if (first && !ctx.json) {
        for (const { name, error } of failed) {
          ctx.errOut(`error: template ${name} was not added: ${failureReason(error)}`);
        }
      }
      exit(first ? EXIT_CODES[first.error.code] : code);
    });
};
