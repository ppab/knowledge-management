import { execFile, spawn } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/** The real CLI (through tsx) called by an agent, in a vault with Git history (decision 0013). */
const run = promisify(execFile);
const tsx = resolve(import.meta.dirname, '../../node_modules/.bin/tsx');
const main = resolve(import.meta.dirname, '../../src/interfaces/cli/main.ts');

let base: string;
let notes: string;
let work: string;
let repo: string;
let userFile: string;

interface Outcome {
  readonly code: number;
  readonly json: Record<string, unknown> & { error?: { code: string; message: string } };
}

/** Runs `ofl --json`, as the agent when `actor` is given, with `stdin` as its input. */
const ofl = (
  who: { actor?: string; vault?: string; stdin?: string },
  cwd: string,
  ...args: string[]
): Promise<Outcome> =>
  new Promise((done, fail) => {
    const { OFL_ACTOR: _actor, OFL_VAULT: _vault, ...clean } = process.env;
    const env = {
      ...clean,
      XDG_CONFIG_HOME: join(base, 'xdg'),
      ...(who.actor !== undefined && { OFL_ACTOR: who.actor }),
      ...(who.vault !== undefined && { OFL_VAULT: who.vault }),
    };
    const child = spawn(tsx, [main, ...args, '--json'], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
    child.on('error', fail);
    child.on('close', (code) => {
      try {
        done({ code: code ?? -1, json: JSON.parse(stdout) as Outcome['json'] });
      } catch {
        fail(new Error(`ofl ${args.join(' ')} (exit ${String(code)}): ${stderr || stdout}`));
      }
    });
    child.stdin.end(who.stdin ?? '');
  });

const person = {};
const agent = { actor: 'claude-code' };
const git = async (cwd: string, ...args: string[]) => (await run('git', args, { cwd })).stdout;
const log = async (cwd: string, path: string) =>
  (await git(cwd, 'log', '--format=%s', '--', path)).trim().split('\n');

beforeAll(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'notes-agents-')));
  notes = join(base, 'notes');
  work = join(base, 'work');
  repo = join(base, 'code');
  userFile = join(base, 'xdg', 'ofl', 'config.yaml');
  for (const dir of [notes, work, repo, join(base, 'xdg', 'ofl')]) {
    await mkdir(dir, { recursive: true });
  }
  for (const [dir, name] of [
    [notes, 'notes'],
    [work, 'work'],
  ] as const) {
    expect((await ofl(person, dir, 'init', '--name', name)).code).toBe(0);
    await git(dir, 'init', '--quiet');
    await git(dir, 'config', 'user.name', 'Tester');
    await git(dir, 'config', 'user.email', 'tester@example.invalid');
  }
  expect((await ofl(person, notes, 'capture', '--title', 'By a person')).code).toBe(0);
  expect((await ofl(person, notes, 'snapshot', 'By a person')).code).toBe(0);
});
afterAll(() => rm(base, { recursive: true, force: true }));

describe('ofl CLI — called by an agent', () => {
  it('writes text from standard input, marked unverified and recorded with its name', async () => {
    const created = await ofl(
      { ...agent, stdin: 'What we found.\n' },
      notes,
      'capture',
      '--title',
      'Further study',
      '--body-file',
      '-',
    );
    expect(created).toMatchObject({ code: 0, json: { vault: 'notes', path: 'further-study.md' } });
    expect(created.json.frontmatter).toMatchObject({ verified: false });
    const file = await readFile(join(notes, 'further-study.md'), 'utf8');
    expect(file).toContain('verified: false');
    expect(file).toMatch(/# Further study\n\nWhat we found\.\n$/);
    expect(await log(notes, 'further-study.md')).toEqual([
      'note: create further-study.md (claude-code)',
    ]);
  });

  it('replaces the text only for the version it read, and appends without one', async () => {
    const shown = await ofl(agent, notes, 'show', 'Further study');
    const version = String(shown.json.version);
    const stale = await ofl(
      { ...agent, stdin: 'x' },
      notes,
      'write',
      'Further study',
      '--expect',
      'not-the-version',
      '--body-file',
      '-',
    );
    expect(stale).toMatchObject({ code: 5, json: { error: { code: 'CONFLICT' } } });
    const written = await ofl(
      { ...agent, stdin: '# Further study\n\nRewritten.\n' },
      notes,
      'write',
      'Further study',
      '--expect',
      version,
      '--body-file',
      '-',
    );
    expect(written).toMatchObject({ code: 0, json: { written: true } });
    const body = join(base, 'more.md');
    await writeFile(body, 'One more thing.\n');
    expect(
      (await ofl(agent, notes, 'append', 'Further study', '--body-file', body)).json,
    ).toMatchObject({ written: true });
    const file = await readFile(join(notes, 'further-study.md'), 'utf8');
    expect(file).toMatch(/---\n\n# Further study\n\nRewritten\.\n\nOne more thing\.\n$/);
    expect(file).toContain('id: ');
  });

  it("records a person's unrecorded changes first, then marks the entry it edits", async () => {
    const path = join(notes, 'by-a-person.md');
    await writeFile(path, (await readFile(path, 'utf8')) + 'Typed in an editor.\n');
    const edited = await ofl(
      { ...agent, stdin: 'From the agent.' },
      notes,
      'append',
      'By a person',
      '--body-file',
      '-',
    );
    expect(edited.code).toBe(0);
    expect((await log(notes, 'by-a-person.md')).slice(0, 2)).toEqual([
      'note: edit by-a-person.md (claude-code)',
      'note: snapshot by-a-person.md before claude-code edits it',
    ]);
    const before = await git(notes, 'show', 'HEAD~1:by-a-person.md');
    expect(before).toContain('Typed in an editor.');
    expect(before).not.toContain('From the agent.');
    expect(before).not.toContain('verified');
  });

  it('lists what is unverified, which only a person verifies', async () => {
    interface Listed {
      entries: { path: string }[];
    }
    const unverified = async () =>
      ((await ofl(person, notes, 'list', '--unverified')).json as unknown as Listed).entries
        .map((e) => e.path)
        .sort();
    expect(await unverified()).toEqual(['by-a-person.md', 'further-study.md']);
    expect(await ofl(agent, notes, 'verify', 'Further study')).toMatchObject({
      code: 8,
      json: { error: { code: 'FORBIDDEN' } },
    });
    const done = await ofl(person, notes, 'verify', 'Further study');
    expect(done).toMatchObject({ code: 0, json: { verified: true } });
    expect(await unverified()).toEqual(['by-a-person.md']);
    expect(await readFile(join(notes, 'further-study.md'), 'utf8')).not.toContain('verified');
    expect((await log(notes, 'further-study.md'))[0]).toBe('note: verify Further study');
  });

  it('is refused what the built-in rules do not allow, with an exit code of its own', async () => {
    const deleted = await ofl(agent, notes, 'delete', 'Further study');
    expect(deleted).toMatchObject({
      code: 8,
      json: {
        error: {
          code: 'FORBIDDEN',
          details: { actor: 'claude-code', vault: 'notes', action: 'delete' },
        },
      },
    });
    expect((await ofl(agent, notes, 'config', 'set', 'vault.name', 'mine')).code).toBe(8);
    // Another vault is not reached from here, even when it is named.
    const elsewhere = await ofl(agent, notes, '--vault', work, 'list');
    expect(elsewhere).toMatchObject({
      code: 8,
      json: { error: { code: 'FORBIDDEN', details: { vault: 'work', action: 'read' } } },
    });
    // A person is not limited.
    expect((await ofl(person, notes, '--vault', work, 'list')).code).toBe(0);
  });

  it('reaches from another folder the vaults the person listed, each with what it may do', async () => {
    await writeFile(
      userFile,
      `agents:\n  vaults:\n    ${notes}: { read: allow, create: allow, edit: allow }\n    ${work}: { read: allow }\n`,
    );
    expect((await ofl(person, work, 'config', 'set', 'vault.description', 'Work notes')).code).toBe(
      0,
    );
    const scope = await ofl(agent, repo, 'scope', 'show');
    expect(scope.json).toMatchObject({
      actor: 'claude-code',
      members: [
        { name: 'notes', permissions: { read: 'allow', create: 'allow', delete: 'deny' } },
        { name: 'work', description: 'Work notes', permissions: { read: 'allow', create: 'deny' } },
      ],
    });
    // It does not guess where to write: the error names the vaults, and what each is for.
    const unsure = await ofl(agent, repo, 'capture', '--title', 'Where');
    expect(unsure).toMatchObject({ code: 2, json: { error: { code: 'USAGE' } } });
    expect(unsure.json.error).toMatchObject({
      details: { choices: [{ name: 'notes' }, { name: 'work', description: 'Work notes' }] },
    });
    const named = await ofl(agent, repo, 'capture', '--title', 'From the repo', '--in', 'notes');
    expect(named).toMatchObject({ code: 0, json: { vault: 'notes' } });
    const session = await ofl(
      { ...agent, vault: 'notes' },
      repo,
      'capture',
      '--title',
      'In session',
    );
    expect(session).toMatchObject({ code: 0, json: { vault: 'notes' } });
    const denied = await ofl(agent, repo, 'capture', '--title', 'Not here', '--in', 'work');
    expect(denied).toMatchObject({ code: 8, json: { error: { details: { action: 'create' } } } });
  });

  it('is limited by the vault itself, whatever the person allowed', async () => {
    const file = join(notes, '.ofl', 'config.yaml');
    await writeFile(
      file,
      (await readFile(file, 'utf8')) + 'agents:\n  create: deny\n  verify: never\n',
    );
    const refused = await ofl(agent, repo, 'capture', '--title', 'Limited', '--in', 'notes');
    expect(refused).toMatchObject({ code: 8, json: { error: { code: 'FORBIDDEN' } } });
    const edited = await ofl(
      { ...agent, stdin: 'Untracked.' },
      repo,
      '--vault',
      notes,
      'append',
      'From the repo',
      '--body-file',
      '-',
    );
    expect(edited.code).toBe(0);
  });

  it('refuses a name that is not one', async () => {
    const { OFL_ACTOR: _actor, ...clean } = process.env;
    const failed = await run(tsx, [main, 'list'], {
      cwd: notes,
      env: { ...clean, OFL_ACTOR: 'two words' },
    }).catch((error: unknown) => error as { code: number; stderr: string });
    expect(failed).toMatchObject({ code: 2 });
  });
});
