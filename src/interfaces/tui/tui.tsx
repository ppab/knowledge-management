import { render } from 'ink';
import type { EntryPlugin, PluginRegistry } from '../../application/plugin/plugin.js';
import { buildRegistry } from '../../application/plugin/registry.js';
import type { AppDeps, ExternalEditor, FileWatcher } from '../../application/ports.js';
import { unavailable, type AppError } from '../../domain/errors.js';
import { ok, type Result } from '../../domain/result.js';
import { availableVaults, type Scope } from '../../domain/scope/scope.js';
import { App } from './App.js';
import { createChangeDispatcher } from './change-feed.js';
import { Splash } from './components/Splash.js';
import { errorText, type StatusMessage } from './context.js';
import { checkReservedChords, corePanels } from './core-panels.js';
import type { Screen } from './model.js';
import { Setup } from './screens/Setup.js';
import { createTheme, type Theme } from './theme.js';

/*
 * The TUI's composition: the registry with the core panels in it, the watcher adapted to a
 * change feed, and Ink on the alternate screen. The CLI's `main.ts` calls `runTui` when
 * `notes` is given no subcommand.
 */

/** The registry the TUI runs on: core panels first, then the enabled plugins' (plugins.md §4). */
export const buildTuiRegistry = (
  deps: AppDeps,
  scope: Scope,
  plugins: readonly EntryPlugin[],
): Result<PluginRegistry, AppError> => {
  const holder: { registry?: PluginRegistry } = {};
  const core = corePanels({
    deps,
    scope,
    registry: () => {
      if (!holder.registry) throw new Error('registry used before it was built');
      return holder.registry;
    },
  });
  const built = buildRegistry(plugins, scope, { core });
  if (!built.ok) return built;
  holder.registry = built.value;
  const reserved = checkReservedChords(built.value);
  if (!reserved.ok) return reserved;
  return ok(built.value);
};

/** What the TUI builds from the configuration, replaced as a whole by a reload. */
export interface TuiEnvironment {
  readonly scope: Scope;
  readonly registry: PluginRegistry;
  /** Set while the configuration on disk is not the one `scope` and `registry` came from. */
  readonly configError: AppError | null;
}

export interface ReloadOptions {
  readonly deps: AppDeps;
  readonly plugins: readonly EntryPlugin[];
  readonly loadScope: () => Promise<Result<Scope, AppError>>;
}

/**
 * `loadScope` keeps a vault it cannot open as an unavailable member, which is right at startup.
 * On a reload, a vault that was open and whose configuration no longer loads is a mistake to
 * fix, not a vault to drop; so is ending up with no vault at all.
 */
const lostVault = (before: Scope, after: Scope): AppError | null => {
  const open = new Set(availableVaults(before).map((v) => v.root));
  for (const member of after.members) {
    if (!member.available && member.error && open.has(member.root)) return member.error;
  }
  if (open.size === 0 || availableVaults(after).length > 0) return null;
  const reasons = after.members.flatMap((m) => (m.available ? [] : [`${m.root}: ${m.reason}`]));
  return unavailable('No vault in this scope is available', { cause: reasons.join('; ') });
};

/**
 * Reads the configuration again. When any part of it fails (a file, a vault, the plugin registry)
 * the current scope and registry stay in use and `configError` says why.
 */
export const reloadEnvironment = async (
  current: TuiEnvironment,
  { deps, plugins, loadScope }: ReloadOptions,
): Promise<TuiEnvironment> => {
  const scope = await loadScope();
  if (!scope.ok) return { ...current, configError: scope.error };
  const lost = lostVault(current.scope, scope.value);
  if (lost) return { ...current, configError: lost };
  const registry = buildTuiRegistry(deps, scope.value, plugins);
  if (!registry.ok) return { ...current, configError: registry.error };
  return { scope: scope.value, registry: registry.value, configError: null };
};

/** What the TUI starts on: a loaded scope, or a directory to make a vault in. */
export type TuiStart = { readonly scope: Scope } | { readonly setupIn: string };

export type RunTuiOptions = TuiStart & {
  readonly deps: AppDeps;
  readonly editor: ExternalEditor;
  readonly watcher: FileWatcher;
  readonly plugins: readonly EntryPlugin[];
  /** Loads the scope after its vault was made, and again after its configuration changed. */
  readonly loadScope: () => Promise<Result<Scope, AppError>>;
  readonly cwd: string;
  readonly stdin: NodeJS.ReadStream;
  readonly stdout: NodeJS.WriteStream;
  /** For `NO_COLOR`; the process environment in production. */
  readonly env: Readonly<Record<string, string | undefined>>;
};

/** How every render here uses the terminal. */
const inkOptions = ({ stdin, stdout }: RunTuiOptions) => ({
  stdin,
  stdout,
  alternateScreen: true,
  exitOnCtrlC: true,
  patchConsole: false,
});

/**
 * The boot wordmark, played once on the alternate screen before the TUI. It answers whether to go on:
 * true when the splash finishes on its own or the user presses a key to skip it, false after
 * `Ctrl-C`, which ends the render without the splash hearing of it. With `NO_COLOR` or no tty there
 * is nothing to animate, so `Splash` paints the mark once and resolves straight away. `OFL_NO_SPLASH`
 * opts out entirely (scripts, demos). Kept separate from the main loop so it never replays across an
 * editor handoff.
 */
const playSplash = async (options: RunTuiOptions, theme: Theme): Promise<boolean> => {
  if ((options.env.OFL_NO_SPLASH ?? '') !== '') return true;
  const animate = theme.colors && options.stdout.isTTY;
  let done = false;
  const instance = render(
    <Splash
      theme={theme}
      animate={animate}
      onDone={() => {
        done = true;
      }}
    />,
    inkOptions(options),
  );
  await instance.waitUntilExit();
  return done;
};

const environmentFor = (
  { deps, plugins }: RunTuiOptions,
  scope: Scope,
): Result<TuiEnvironment, AppError> => {
  const registry = buildTuiRegistry(deps, scope, plugins);
  return registry.ok ? ok({ scope, registry: registry.value, configError: null }) : registry;
};

/**
 * The setup flow, as a render of its own over a scope with no vault in it. Answers the status to
 * open the new vault with, or `null` when it was cancelled. `Ctrl-C` cancels too; pressed while the
 * vault is being written it only leaves, and the writing ends on its own.
 */
const runSetup = async (
  options: RunTuiOptions,
  dir: string,
  theme: Theme,
): Promise<Result<StatusMessage | null, AppError>> => {
  const none = environmentFor(options, { members: [] });
  if (!none.ok) return none;
  let created: StatusMessage | null = null;
  const instance = render(
    <Setup
      services={{
        ...none.value,
        deps: options.deps,
        plugins: options.plugins,
        requestEdit: () => undefined,
        requestReload: () => undefined,
        cwd: options.cwd,
        theme,
      }}
      dir={dir}
      onCreated={(status) => {
        created = status;
      }}
    />,
    inkOptions(options),
  );
  await instance.waitUntilExit();
  return ok(created);
};

interface Started {
  readonly environment: TuiEnvironment;
  readonly status: StatusMessage | null;
}

/** What the first screen runs on, after the splash and the setup flow; `null` if either was cancelled. */
const start = async (
  options: RunTuiOptions,
  theme: Theme,
): Promise<Result<Started | null, AppError>> => {
  if ('scope' in options) {
    const environment = environmentFor(options, options.scope);
    if (!environment.ok) return environment;
    return ok(
      (await playSplash(options, theme)) ? { environment: environment.value, status: null } : null,
    );
  }
  if (!(await playSplash(options, theme))) return ok(null);
  const status = await runSetup(options, options.setupIn, theme);
  if (!status.ok) return status;
  if (status.value === null) return ok(null);
  const scope = await options.loadScope();
  if (!scope.ok) return scope;
  const environment = environmentFor(options, scope.value);
  return environment.ok
    ? ok({ environment: environment.value, status: status.value })
    : environment;
};

/**
 * Stops this process reading the terminal, so that every key reaches the editor; the next render
 * reclaims it. Ink's teardown drops raw mode but leaves the read running. `pause()` ends it, though
 * only from the tick after Ink's listener went: until then the stream still counts as paused, so the
 * call does nothing, and Bun, which lets go of the terminal on the `pause` event, goes on taking keys
 * from the editor. The second turn lets that release happen before the editor starts.
 */
const releaseStdin = async (stdin: NodeJS.ReadStream): Promise<void> => {
  const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
  await turn();
  stdin.pause();
  await turn();
};

export const runTui = async (options: RunTuiOptions): Promise<Result<void, AppError>> => {
  const { deps, plugins } = options;
  const theme = createTheme(options.env);
  const started = await start(options, theme);
  if (!started.ok) return started;
  if (started.value === null) return ok(undefined);
  let { environment, status: pendingStatus } = started.value;
  const dispatcher = createChangeDispatcher();

  // State that must outlive a single render: the screen stack (so the cursor, scroll and
  // selection survive an editor handoff), beside `pendingStatus`, shown once the TUI is back.
  let stack: readonly Screen[] | undefined;

  type LoopRequest =
    | { readonly kind: 'edit'; readonly file: string; readonly command?: string }
    | { readonly kind: 'reload'; readonly status?: StatusMessage };
  // Where the app's requests go: to the loop below, while it waits for one.
  const control: { deliver: (request: LoopRequest) => void } = { deliver: () => undefined };
  const requestEdit = (file: string, command?: string): void => {
    control.deliver({ kind: 'edit', file, ...(command !== undefined && { command }) });
  };
  const requestReload = (status?: StatusMessage): void => {
    control.deliver({ kind: 'reload', ...(status && { status }) });
  };
  const nextRequest = () =>
    new Promise<LoopRequest>((resolve) => {
      control.deliver = resolve;
    });

  const watch = async () => {
    const roots = availableVaults(environment.scope).map((v) => v.root);
    const stop = await options.watcher.watch(roots, () => {
      dispatcher.notify();
    });
    return { roots, stop };
  };

  // Each generation is a new <App> on the current environment, over the preserved stack.
  let generation = 0;
  const nextApp = () => (
    <App
      key={(generation += 1)}
      services={{
        deps,
        plugins,
        ...environment,
        requestEdit,
        requestReload,
        cwd: options.cwd,
        theme,
      }}
      changes={dispatcher.feed}
      {...(stack !== undefined && { initial: stack })}
      initialStatus={pendingStatus}
      onStackChange={(next) => {
        stack = next;
      }}
    />
  );

  /*
   * Each pass renders the TUI, then — if the user asked to edit rather than quit — hands the
   * terminal wholly to the editor. We stop the watcher and release stdin so the parent process
   * stays dormant for the duration (no reindexing, no Git, no input contention), which is what
   * keeps a heavy editor session smooth. The next pass re-renders from the preserved stack and
   * reloads from disk. The watcher never reports `.ofl/`, so the configuration is re-read here:
   * on request (the config screen wrote it), and after an edit that started on the config screen.
   * A requested reload needs no terminal of its own, so it replaces the app within the render: the
   * terminal stays in raw mode on the alternate screen, and no key typed meanwhile reaches the shell.
   */
  for (;;) {
    let watching = await watch();
    const instance = render(nextApp(), inkOptions(options));
    const closed = instance.waitUntilExit().then(() => null);
    let taken = await Promise.race([nextRequest(), closed]);
    while (taken?.kind === 'reload') {
      environment = await reloadEnvironment(environment, options);
      pendingStatus = taken.status ?? null;
      const roots = availableVaults(environment.scope).map((v) => v.root);
      if (roots.join('\0') !== watching.roots.join('\0')) {
        await watching.stop();
        watching = await watch();
      }
      const requested = nextRequest();
      instance.rerender(nextApp());
      taken = await Promise.race([requested, closed]);
    }
    pendingStatus = null;
    instance.unmount();
    await closed;
    await watching.stop();
    if (taken === null) break; // the user quit

    await releaseStdin(options.stdin);
    const result = await options.editor.open(
      taken.file,
      taken.command === undefined ? {} : { command: taken.command },
    );
    if (!result.ok) pendingStatus = { text: errorText(result.error), level: 'error' };
    if (stack?.at(-1)?.kind === 'config') {
      environment = await reloadEnvironment(environment, options);
    }
  }
  return ok(undefined);
};
