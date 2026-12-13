import { CommanderError } from 'commander';
import { readFile } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { guardAgent } from '../../application/agents/guard.js';
import { isActorName } from '../../domain/agents/permissions.js';
import { unavailable, type AppError } from '../../domain/errors.js';
import { err, ok, type Result } from '../../domain/result.js';
import { createDeps, createInterfaceDeps } from '../../infrastructure/deps.js';
import { firstPartyPlugins } from '../../plugins/index.js';
import { runTui } from '../tui/tui.js';
import type { CliIo, TuiLauncher } from './context.js';
import { EXIT_CODES } from './output.js';
import { buildProgram } from './program.js';

/*
 * Composition root. This is the one place that knows every adapter and both interfaces; the
 * TUI is only offered when there is a terminal to draw on.
 */
const real = createDeps();
const { editor, watcher } = createInterfaceDeps();

// A caller that names itself is an agent, and reaches the vaults only through the guard.
const actorName = process.env.OFL_ACTOR?.trim();
if (actorName !== undefined && actorName !== '' && !isActorName(actorName)) {
  process.stderr.write(
    'error: OFL_ACTOR must be a short name of letters, digits and . @ + - _, such as claude-code\n',
  );
  process.exit(EXIT_CODES.USAGE);
}
const agent =
  actorName === undefined || actorName === ''
    ? undefined
    : guardAgent(real, { kind: 'agent', name: actorName }, process.cwd());
const deps = agent?.deps ?? real;
const sessionVault = process.env.OFL_VAULT?.trim();

const readText = async (file: string): Promise<Result<string, AppError>> => {
  try {
    if (file !== '-') return ok(await readFile(file, 'utf8'));
    process.stdin.setEncoding('utf8');
    let text = '';
    for await (const chunk of process.stdin) text += String(chunk);
    return ok(text);
  } catch (cause) {
    const from = file === '-' ? 'standard input' : file;
    return err(unavailable(`Cannot read ${from}`, { cause: String(cause) }));
  }
};

const tui: TuiLauncher = (launch) =>
  runTui({
    deps,
    editor,
    watcher,
    plugins: firstPartyPlugins,
    ...launch,
    stdin: process.stdin,
    stdout: process.stdout,
    env: process.env,
  });

const interactive = process.stdout.isTTY && process.stdin.isTTY;

const ask = async (question: string): Promise<string | null> => {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await rl.question(question);
  } catch (error) {
    if (!(error instanceof Error && error.name === 'AbortError')) throw error;
    process.stdout.write('\n'); // the cursor is still behind the question
    return null;
  } finally {
    rl.close();
  }
};

const io: CliIo = {
  deps,
  editor,
  cwd: process.cwd(),
  out: (text) => {
    if (text !== '') process.stdout.write(text + '\n');
  },
  errOut: (text) => {
    process.stderr.write(text + '\n');
  },
  readText,
  ...(agent !== undefined && { agent }),
  ...(sessionVault !== undefined && sessionVault !== '' && { sessionVault }),
  ...(interactive && { tui, ask }),
};

try {
  await buildProgram(io, (code) => {
    process.exitCode = code;
  }).parseAsync();
} catch (error) {
  if (error instanceof CommanderError) {
    // `--help`/`--version` exit 0; help shown because of a usage mistake carries exitCode 1.
    process.exitCode = error.exitCode === 0 ? 0 : EXIT_CODES.USAGE;
  } else {
    io.errOut(`error: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}`);
    process.exitCode = EXIT_CODES.INTERNAL;
  }
}
