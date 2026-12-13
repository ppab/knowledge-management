import type { Command } from 'commander';
import { agentScope } from '../../application/agents/agent-scope.js';
import type { AgentGuard } from '../../application/agents/guard.js';
import type { PluginRegistry } from '../../application/plugin/plugin.js';
import { buildRegistry } from '../../application/plugin/registry.js';
import type { AppDeps, ExternalEditor } from '../../application/ports.js';
import { loadScope } from '../../application/vault/vault.js';
import type { AppError } from '../../domain/errors.js';
import { err, type Result } from '../../domain/result.js';
import type { Scope } from '../../domain/scope/scope.js';
import { firstPartyPlugins } from '../../plugins/index.js';

export interface GlobalOptions {
  readonly json?: boolean;
  readonly cwd?: string;
  readonly scope?: string;
  readonly vault?: string[];
}

export interface CliContext {
  readonly deps: AppDeps;
  readonly cwd: string;
  readonly json: boolean;
  readonly scopeName?: string;
  readonly vaultRoots: readonly string[];
  readonly out: (text: string) => void;
  readonly errOut: (text: string) => void;
  readonly agent?: AgentGuard;
  readonly sessionVault?: string;
}

/** The TUI on a loaded scope or, where there is no vault, on making one in the directory `setupIn`. */
export type TuiLaunch = ({ readonly scope: Scope } | { readonly setupIn: string }) & {
  readonly cwd: string;
  /** Loads the scope from the same options and directory: again, or once the vault is made. */
  readonly loadScope: () => Promise<Result<Scope, AppError>>;
};

/** Launches the TUI; wired by the composition root (`main.ts`). */
export type TuiLauncher = (launch: TuiLaunch) => Promise<Result<void, AppError>>;

export interface CliIo {
  readonly deps: AppDeps;
  readonly editor: ExternalEditor;
  readonly cwd: string;
  readonly out: (text: string) => void;
  readonly errOut: (text: string) => void;
  /** Absent where there is no terminal to draw on (tests, pipes). */
  readonly tui?: TuiLauncher;
  /**
   * Asks the person at the terminal one question; `null` when they leave it with Ctrl-C or Ctrl-D.
   * Absent when not interactive.
   */
  readonly ask?: (question: string) => Promise<string | null>;
  /**
   * Set when the caller says it is an agent (`OFL_ACTOR`): what it may do, and `deps` above are
   * then the guarded ones (decision 0013).
   */
  readonly agent?: AgentGuard;
  /** The vault set for the session or by a skill (`OFL_VAULT`): a path or a name. */
  readonly sessionVault?: string;
  /** The text of a file, or of standard input for `-`; absent where there is neither (tests). */
  readonly readText?: (file: string) => Promise<Result<string, AppError>>;
}

export const contextFor = (io: CliIo, command: Command): CliContext => {
  const options = command.optsWithGlobals<GlobalOptions>();
  return {
    deps: io.deps,
    cwd: options.cwd ?? io.cwd,
    json: options.json ?? false,
    ...(options.scope !== undefined && { scopeName: options.scope }),
    vaultRoots: options.vault ?? [],
    out: io.out,
    errOut: io.errOut,
    ...(io.agent !== undefined && { agent: io.agent }),
    ...(io.sessionVault !== undefined && { sessionVault: io.sessionVault }),
  };
};

/**
 * `--vault` roots, else `--scope`, else the nearest vault from the working directory. An agent
 * that names neither gets the vault of its session, or those the person listed for agents.
 */
export const currentScope = async (ctx: CliContext): Promise<Result<Scope, AppError>> => {
  if (!ctx.agent) {
    return loadScope(ctx.deps, {
      cwd: ctx.cwd,
      ...(ctx.scopeName !== undefined && { scope: ctx.scopeName }),
      vaults: ctx.vaultRoots,
    });
  }
  const named = ctx.scopeName !== undefined || ctx.vaultRoots.length > 0;
  const scope = named
    ? await loadScope(ctx.deps, {
        cwd: ctx.cwd,
        ...(ctx.scopeName !== undefined && { scope: ctx.scopeName }),
        vaults: ctx.vaultRoots,
      })
    : await agentScope(ctx.deps, {
        cwd: ctx.cwd,
        ...(ctx.sessionVault !== undefined && { vault: ctx.sessionVault }),
      });
  if (!scope.ok) return scope;
  // A vault the agent may not read is left out of a scope like any that does not open. Asked
  // for by its path, or when nothing else is left, that is said instead of an empty answer.
  const [refused] = scope.value.members.flatMap((member) =>
    !member.available && member.within === undefined && member.error?.code === 'FORBIDDEN'
      ? [member.error]
      : [],
  );
  const nothingLeft = scope.value.members.every((member) => !member.available);
  return refused && (ctx.vaultRoots.length > 0 || nothingLeft) ? err(refused) : scope;
};

/** Whether the scope is the nearest vault (no `--vault`, no `--scope`) and there is none. */
export const hasNoVault = async (ctx: CliContext): Promise<boolean> =>
  ctx.scopeName === undefined &&
  ctx.vaultRoots.length === 0 &&
  (await ctx.deps.vaults.findNearest(ctx.cwd)) === null;

/** The plugins the scope's vaults enable; a conflicting configuration fails here (exit 6). */
export const registryFor = (scope: Scope): Result<PluginRegistry, AppError> =>
  buildRegistry(firstPartyPlugins, scope);

/**
 * Wraps a use case that needs the current scope. The plugin registry is built every time so
 * that a broken `plugins:` configuration is an error at vault open, whatever the command.
 */
export const inScopeWithPlugins =
  <T>(
    ctx: CliContext,
    work: (scope: Scope, registry: PluginRegistry) => Promise<Result<T, AppError>>,
  ) =>
  async (): Promise<Result<T, AppError>> => {
    const scope = await currentScope(ctx);
    if (!scope.ok) return scope;
    const registry = registryFor(scope.value);
    if (!registry.ok) return registry;
    return work(scope.value, registry.value);
  };

export const inScope = <T>(
  ctx: CliContext,
  work: (scope: Scope) => Promise<Result<T, AppError>>,
): (() => Promise<Result<T, AppError>>) => inScopeWithPlugins(ctx, (scope) => work(scope));
