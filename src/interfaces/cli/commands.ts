import type { Command } from 'commander';
import { resolve } from 'node:path';
import { usage, type AppError } from '../../domain/errors.js';
import { err, type Result } from '../../domain/result.js';
import { registerCapabilitiesCommand } from './commands/capabilities.js';
import { registerConfigCommands } from './commands/config.js';
import { registerHistoryCommands } from './commands/history.js';
import { registerInitCommand } from './commands/init.js';
import { registerMaintenanceCommands } from './commands/maintenance.js';
import { registerMutationCommands } from './commands/mutations.js';
import { registerEntryCommands } from './commands/entries.js';
import { registerPluginCommands } from './commands/plugins.js';
import { registerPublishCommand } from './commands/publish.js';
import { registerQueryCommands } from './commands/query.js';
import { registerReleaseCommand } from './commands/release.js';
import {
  contextFor,
  currentScope,
  hasNoVault,
  registryFor,
  type CliContext,
  type CliIo,
} from './context.js';
import { emit } from './output.js';

export type Exit = (code: number) => void;

const openTui = async (io: CliIo, ctx: CliContext): Promise<Result<void, AppError>> => {
  const launch = { cwd: ctx.cwd, loadScope: () => currentScope(ctx) };
  const scope = await currentScope(ctx);
  if (scope.ok) {
    const registry = registryFor(scope.value);
    if (!registry.ok) return registry;
    return io.tui
      ? io.tui({ ...launch, scope: scope.value })
      : err(usage('The TUI needs an interactive terminal; run `ofl --help` for commands'));
  }
  if (!(await hasNoVault(ctx))) return scope;
  if (!io.tui || ctx.json) {
    const { message, ...rest } = scope.error;
    return err({ ...rest, message: `${message}; run \`ofl init\` to make a vault` });
  }
  const setupIn = resolve(io.cwd, ctx.cwd);
  // A directory that does not exist is a mistyped `--cwd`, not a place for a vault.
  const there = await ctx.deps.vaults.survey(setupIn);
  if (!there.ok && there.error.code === 'NOT_FOUND') return there;
  return io.tui({ ...launch, setupIn });
};

export const registerCommands = (program: Command, io: CliIo, exit: Exit): void => {
  // `ofl` alone opens the TUI on the current scope (docs/plan.md M5), or to make a vault.
  program.action(async (_opts: unknown, cmd: Command) => {
    const ctx = contextFor(io, cmd);
    exit(
      await emit(
        ctx,
        () => openTui(io, ctx),
        () => '',
      ),
    );
  });
  registerInitCommand(program, io, exit);
  registerConfigCommands(program, io, exit);
  registerEntryCommands(program, io, exit);
  registerQueryCommands(program, io, exit);
  registerMutationCommands(program, io, exit);
  registerHistoryCommands(program, io, exit);
  registerMaintenanceCommands(program, io, exit);
  registerPublishCommand(program, io, exit);
  registerReleaseCommand(program, io, exit);
  registerPluginCommands(program, io, exit);
  registerCapabilitiesCommand(program, io, exit);
};
