import { describe, expect, it } from 'vitest';
import { fixture } from '../../../test/fakes/index.js';
import { notFound, validation } from '../../domain/errors.js';
import { err, ok } from '../../domain/result.js';
import { availableVaults } from '../../domain/scope/scope.js';
import type { CliIo, TuiLaunch } from './context.js';
import { buildProgram } from './program.js';

/** Runs `ofl` with no subcommand, and returns what the TUI was launched with and what was said. */
const bare = async (
  args: readonly string[],
  { cwd = '/vault', terminal = true, f = fixture() } = {},
) => {
  f.addVault('/work', 'work');
  f.userConfig.scopes.all = { vaults: ['/vault', '/work'] };
  const launches: TuiLaunch[] = [];
  const said: string[] = [];
  let code = -1;
  const io: CliIo = {
    deps: f.deps,
    editor: { open: () => Promise.reject(new Error('no editor in this test')) },
    cwd,
    out: (text) => said.push(text),
    errOut: (text) => said.push(text),
    ...(terminal && {
      tui: (launch: TuiLaunch) => {
        launches.push(launch);
        return Promise.resolve(ok(undefined));
      },
    }),
  };
  await buildProgram(io, (c) => {
    code = c;
  }).parseAsync(args, { from: 'user' });
  return { f, launches, said: said.join('\n'), code };
};

describe('ofl without a subcommand', () => {
  it.each([
    { args: [], roots: ['/vault'] },
    { args: ['--vault', '/work'], roots: ['/work'] },
    { args: ['--scope', 'all'], roots: ['/vault', '/work'] },
    { args: ['--cwd', '/work'], roots: ['/work'] },
  ])('gives the TUI a reload that honours $args', async ({ args, roots }) => {
    const { f, launches } = await bare(args);
    const [launch] = launches;
    if (!launch || !('scope' in launch)) throw new Error('not launched on a scope');
    expect(availableVaults(launch.scope).map((v) => v.root)).toEqual(roots);
    for (const root of roots) f.vaults.set(root, { ...f.vaults.get(root)!, name: `new ${root}` });
    const again = await launch.loadScope();
    expect(again.ok && availableVaults(again.value).map((v) => [v.root, v.config.name])).toEqual(
      roots.map((root) => [root, `new ${root}`]),
    );
  });
});

describe('ofl where there is no vault', () => {
  it.each([
    { args: [], cwd: '/fresh', setupIn: '/fresh' },
    { args: ['--cwd', '/other'], cwd: '/vault', setupIn: '/other' },
    { args: ['--cwd', 'sub'], cwd: '/fresh', setupIn: '/fresh/sub' },
  ])('makes one in $setupIn at a terminal, and loads it after', async (example) => {
    const { f, launches, code } = await bare(example.args, { cwd: example.cwd });
    expect(code).toBe(0);
    expect(launches).toHaveLength(1);
    expect(launches[0]).toMatchObject({ setupIn: example.setupIn });
    expect(launches[0]).not.toHaveProperty('scope');
    expect(await launches[0]?.loadScope()).toMatchObject({ ok: false });
    f.addVault(example.setupIn === '/fresh/sub' ? 'sub' : example.setupIn, 'made');
    expect(await launches[0]?.loadScope()).toMatchObject({ ok: true });
  });

  it.each([
    { what: 'without a terminal', args: [], terminal: false },
    { what: 'with --json', args: ['--json'], terminal: true },
  ])('stays an error $what, and says what to run', async ({ args, terminal }) => {
    const { launches, code, said } = await bare(args, { cwd: '/fresh', terminal });
    expect(launches).toEqual([]);
    expect(code).toBe(3);
    expect(said).toContain('No vault found: no .ofl/ directory in /fresh or its ancestors');
    expect(said).toContain('run `ofl init`');
  });

  it('leaves any other failure alone', async () => {
    const scope = await bare(['--scope', 'nope'], { cwd: '/fresh' });
    expect(scope).toMatchObject({ launches: [], code: 3 });
    const { launches, said } = await bare(['--vault', '/nope'], { cwd: '/fresh' });
    expect(launches[0]).toHaveProperty('scope');
    expect(scope.said + said).not.toContain('ofl init');

    const f = fixture();
    f.configFailures.vaults.set('/vault', validation('bad file'));
    const broken = await bare([], { cwd: '/vault/deep', f });
    expect(broken).toMatchObject({ launches: [], code: 6 });
    expect(broken.said).toContain('bad file');
  });

  it('does not take a directory that is not there for a new vault', async () => {
    const f = fixture();
    Object.assign(f.deps.vaults, {
      survey: () => Promise.resolve(err(notFound('No directory /typo'))),
    });
    const { launches, code, said } = await bare(['--cwd', '/typo'], { f });
    expect(launches).toEqual([]);
    expect(code).toBe(3);
    expect(said).toContain('No directory /typo');
  });
});

describe('ofl config set at a terminal', () => {
  it.each([
    { answer: 'y', include: ['x/**'], said: 'entries.include = x/**' },
    { answer: '', include: ['**/*.md'], said: 'Nothing was changed.' },
    { answer: null, include: ['**/*.md'], said: 'Nothing was changed.' }, // Ctrl-C or Ctrl-D
  ])('asks before entries go out of sight, and minds "$answer"', async (example) => {
    const f = fixture();
    const questions: string[] = [];
    const output: string[] = [];
    const io: CliIo = {
      deps: f.deps,
      editor: { open: () => Promise.reject(new Error('no editor in this test')) },
      cwd: '/vault',
      out: (text) => output.push(text),
      errOut: (text) => output.push(text),
      ask: (question) => {
        questions.push(question);
        return Promise.resolve(example.answer);
      },
    };
    const codes: number[] = [];
    await buildProgram(io, (code) => codes.push(code)).parseAsync(
      ['config', 'set', 'entries.include', 'x/**'],
      { from: 'user' },
    );
    expect(codes).toEqual([0]);
    expect(questions).toEqual([expect.stringContaining('disappear from lists')]);
    expect(f.vaults.get('/vault')?.include).toEqual(example.include);
    expect(output.join('\n')).toContain(example.said);
  });
});
