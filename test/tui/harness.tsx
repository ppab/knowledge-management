import { EventEmitter } from 'node:events';
import { render } from 'ink';
import type { ReactElement } from 'react';
import {
  buildTuiRegistry,
  reloadEnvironment,
  type TuiEnvironment,
} from '../../src/interfaces/tui/tui.js';
import { createTheme } from '../../src/interfaces/tui/theme.js';
import { App } from '../../src/interfaces/tui/App.js';
import type { ChangeFeed, StatusMessage, TuiServices } from '../../src/interfaces/tui/context.js';
import type { Screen } from '../../src/interfaces/tui/model.js';
import type { EntryPlugin } from '../../src/application/plugin/plugin.js';
import type { ExternalEditor } from '../../src/application/ports.js';
import { loadScope } from '../../src/application/vault/vault.js';
import type { AppError } from '../../src/domain/errors.js';
import { ok, type Result } from '../../src/domain/result.js';
import { fixture, type Fixture } from '../fakes/index.js';

/*
 * Drives the real Ink runtime with injected streams, like ink-testing-library does, but with a
 * configurable terminal size and a stdin that records raw-mode changes (needed to prove the
 * editor handoff restores the terminal).
 */

export class FakeStdout extends EventEmitter {
  readonly frames: string[] = [];
  isTTY = false;
  constructor(
    public columns: number,
    public rows: number,
  ) {
    super();
  }
  // Ink waits for write callbacks before it settles `waitUntilExit`.
  write = (frame: string, ...rest: unknown[]): boolean => {
    this.frames.push(frame);
    const callback = rest.find((r) => typeof r === 'function') as (() => void) | undefined;
    callback?.();
    return true;
  };
  lastFrame = (): string => this.frames[this.frames.length - 1] ?? '';
}

export class FakeStdin extends EventEmitter {
  isTTY = true;
  readonly rawMode: boolean[] = [];
  private data: string | null = null;
  setRawMode = (on: boolean): void => {
    this.rawMode.push(on);
  };
  setEncoding = (): void => undefined;
  resume = (): void => undefined;
  pause = (): void => undefined;
  ref = (): void => undefined;
  unref = (): void => undefined;
  read = (): string | null => {
    const d = this.data;
    this.data = null;
    return d;
  };
  write = (data: string): void => {
    this.data = data;
    this.emit('readable');
    this.emit('data', data);
  };
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001B\[[0-9;?]*[A-Za-z]/g;
const stripAnsi = (text: string): string => text.replace(ANSI, '');

export const KEYS = {
  enter: '\r',
  escape: '\u001B',
  tab: '\t',
  shiftTab: '\u001B[Z',
  backspace: '\u007F',
  up: '\u001B[A',
  down: '\u001B[B',
  right: '\u001B[C',
  left: '\u001B[D',
  pageDown: '\u001B[6~',
  pageUp: '\u001B[5~',
  ctrlO: '\u000F',
  ctrlD: '\u0004',
  ctrlU: '\u0015',
  ctrlF: '\u0006',
  ctrlB: '\u0002',
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Lets React run the effects of the frame just painted. `useInput` subscribes in one, so on a busy
 * machine a key sent as soon as its frame shows would find no listener. React schedules them with
 * `setImmediate`, possibly over several turns.
 */
export const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 5; turn += 1) await new Promise((r) => setImmediate(r));
};

export interface Terminal {
  readonly stdin: FakeStdin;
  readonly stdout: FakeStdout;
  /** The latest frame without colours. */
  frame(): string;
  /** Sends keys one at a time, yielding to the event loop in between. */
  press(...keys: string[]): Promise<void>;
  /** Types `text` character by character. */
  type(text: string): Promise<void>;
  /** Waits until the frame satisfies `predicate` (or contains the text). */
  waitFor(what: string | ((frame: string) => boolean), timeoutMs?: number): Promise<string>;
  waitUntilExit(): Promise<void>;
  unmount(): void;
}

export interface TerminalOptions {
  readonly columns?: number;
  readonly rows?: number;
  /** Forces Ink's interactive mode (frames then carry escape codes). */
  readonly interactive?: boolean;
}

type InkInstance = ReturnType<typeof render>;

const mountInk = (
  element: ReactElement,
  stdout: FakeStdout,
  stdin: FakeStdin,
  interactive: boolean,
): InkInstance =>
  render(element, {
    stdout: stdout as unknown as NodeJS.WriteStream,
    stdin: stdin as unknown as NodeJS.ReadStream,
    stderr: new FakeStdout(80, 20) as unknown as NodeJS.WriteStream,
    debug: !interactive,
    exitOnCtrlC: false,
    patchConsole: false,
    interactive,
  });

/** Builds the Terminal façade over persistent streams; `box.instance` may be swapped (remount). */
const makeTerminal = (
  stdout: FakeStdout,
  stdin: FakeStdin,
  interactive: boolean,
  box: { instance: InkInstance },
): Terminal => {
  // Interactive mode writes incremental updates, so only the whole output is meaningful there.
  const frame = () =>
    interactive ? stripAnsi(stdout.frames.join('')) : stripAnsi(stdout.lastFrame());
  const press = async (...keys: string[]) => {
    for (const key of keys) {
      stdin.write(key);
      await sleep(40); // above Ink's 20 ms escape-sequence flush delay
    }
  };
  return {
    stdin,
    stdout,
    frame,
    press,
    type: (text) => press(...Array.from(text)),
    waitFor: async (what, timeoutMs = 4000) => {
      const test = typeof what === 'string' ? (f: string) => f.includes(what) : what;
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (test(frame())) {
          await settle();
          return frame();
        }
        await sleep(10);
      }
      throw new Error(
        `Timed out waiting for ${typeof what === 'string' ? JSON.stringify(what) : 'predicate'}.\nLast frame:\n${frame()}`,
      );
    },
    waitUntilExit: () => box.instance.waitUntilExit().then(() => undefined),
    unmount: () => {
      box.instance.unmount();
    },
  };
};

export const renderTerminal = (element: ReactElement, options: TerminalOptions = {}): Terminal => {
  const stdout = new FakeStdout(options.columns ?? 80, options.rows ?? 20);
  const stdin = new FakeStdin();
  const interactive = options.interactive ?? false;
  if (interactive) stdout.isTTY = true;
  const box = { instance: mountInk(element, stdout, stdin, interactive) };
  return makeTerminal(stdout, stdin, interactive, box);
};

export interface FakeEditor extends ExternalEditor {
  readonly calls: { file: string; command?: string }[];
}

/** Records calls and runs `onOpen` so a test can play the user editing the file. */
export const fakeEditor = (onOpen?: (file: string) => void | Promise<void>): FakeEditor => {
  const calls: { file: string; command?: string }[] = [];
  return {
    calls,
    open: async (file, options = {}) => {
      calls.push({ file, ...(options.command !== undefined && { command: options.command }) });
      await onOpen?.(file);
      return ok(undefined);
    },
  };
};

export const fakeChanges = (): ChangeFeed & { fire(): void } => {
  const listeners = new Set<() => void>();
  return {
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    fire: () => {
      listeners.forEach((l) => {
        l();
      });
    },
  };
};

export interface Harness {
  readonly f: Fixture;
  readonly services: TuiServices;
  readonly changes: ReturnType<typeof fakeChanges>;
  readonly editor: FakeEditor;
  start(initial?: readonly Screen[], options?: TerminalOptions): Terminal;
}

/** A fixture vault plus TUI services; `start` renders the app on a fake terminal. */
export const harness = (
  setup: (f: Fixture) => void,
  options: {
    plugins?: readonly EntryPlugin[];
    editor?: FakeEditor;
    scope?: (f: Fixture) => Fixture['scope'];
    /** How a reload finds the scope; by default `scope` again, else the nearest vault. */
    loadScope?: (f: Fixture) => Promise<Result<Fixture['scope'], AppError>>;
  } = {},
): Harness => {
  const f = fixture(
    options.plugins && options.plugins.length > 0
      ? { plugins: Object.fromEntries(options.plugins.map((p) => [p.name, {}])) }
      : {},
  );
  setup(f);
  // Re-read the scope after setup so a test can change the vault config (e.g. its editor).
  const scope = options.scope ? options.scope(f) : f.scopeOf('/vault');
  const registry = buildTuiRegistry(f.deps, scope, options.plugins ?? []);
  if (!registry.ok) throw new Error(registry.error.message);
  const editor = options.editor ?? fakeEditor();
  // `requestEdit` delegates to the live session's handoff, wired by `start`; before then it is a
  // no-op (tests that never render cannot edit).
  const editControl: { request: (file: string, command?: string) => void } = {
    request: () => undefined,
  };
  const reloadControl: { request: (status?: StatusMessage) => void } = {
    request: () => undefined,
  };
  const { scope: scopeOption } = options;
  const loadAgain =
    options.loadScope ??
    (scopeOption
      ? () => Promise.resolve(ok(scopeOption(f)))
      : () => loadScope(f.deps, { cwd: '/vault' }));
  const plugins = options.plugins ?? [];
  const services: TuiServices = {
    deps: f.deps,
    scope,
    registry: registry.value,
    plugins,
    configError: null,
    requestReload: (status) => {
      reloadControl.request(status);
    },
    requestEdit: (file, command) => {
      editControl.request(file, command);
    },
    cwd: '/vault',
    theme: createTheme({}),
  };
  const changes = fakeChanges();
  return {
    f,
    services,
    changes,
    editor,
    start: (initial, terminal = {}) => {
      // Mirror `runTui`: the TUI unmounts for the editor handoff and renders again after it, and a
      // reload replaces the app within the render, so the session tracks the screen stack. An edit
      // started on the config screen reloads too.
      const stdout = new FakeStdout(terminal.columns ?? 80, terminal.rows ?? 20);
      const stdin = new FakeStdin();
      const interactive = terminal.interactive ?? false;
      if (interactive) stdout.isTTY = true;
      let stack = initial;
      let status: StatusMessage | null = null;
      let environment: TuiEnvironment = { scope, registry: registry.value, configError: null };
      const reload = async () => {
        environment = await reloadEnvironment(environment, {
          deps: f.deps,
          plugins,
          loadScope: () => loadAgain(f),
        });
      };
      let generation = 0;
      const element = () => (
        <App
          key={(generation += 1)}
          services={{ ...services, ...environment }}
          changes={changes}
          {...(stack && { initial: stack })}
          initialStatus={status}
          onStackChange={(next) => {
            stack = next;
          }}
        />
      );
      const box = { instance: mountInk(element(), stdout, stdin, interactive) };
      editControl.request = (file, command) => {
        void (async () => {
          box.instance.unmount();
          await box.instance.waitUntilExit();
          stdin.pause();
          const result = await editor.open(file, command === undefined ? {} : { command });
          status = result.ok
            ? null
            : {
                text: `${result.error.code.toLowerCase()}: ${result.error.message}`,
                level: 'error',
              };
          if (stack?.at(-1)?.kind === 'config') await reload();
          box.instance = mountInk(element(), stdout, stdin, interactive);
        })();
      };
      reloadControl.request = (requested) => {
        void (async () => {
          status = requested ?? null;
          await reload();
          box.instance.rerender(element());
        })();
      };
      return makeTerminal(stdout, stdin, interactive, box);
    },
  };
};
