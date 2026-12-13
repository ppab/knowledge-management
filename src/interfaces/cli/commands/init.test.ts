import { describe, expect, it } from 'vitest';
import { fixture } from '../../../../test/fakes/index.js';
import { unavailable } from '../../../domain/errors.js';
import { err } from '../../../domain/result.js';
import { buildProgram } from '../program.js';
import type { CliIo } from '../context.js';

/** Drives the commander program in-process with fake adapters and a scripted terminal. */
const cli = (answers: (string | null)[] | null) => {
  const f = fixture();
  const out: string[] = [];
  const asked: string[] = [];
  const io: CliIo = {
    deps: f.deps,
    editor: { open: () => Promise.reject(new Error('no editor in this test')) },
    cwd: '/fresh',
    out: (text) => out.push(text),
    errOut: (text) => out.push(`! ${text}`),
    ...(answers && {
      ask: (question: string) => {
        asked.push(question);
        return Promise.resolve(answers.shift() ?? null);
      },
    }),
  };
  let code = -1;
  const program = buildProgram(io, (c) => {
    code = c;
  });
  return {
    f,
    out,
    asked,
    run: async (...args: string[]) => {
      await program.parseAsync(args, { from: 'user' });
      return code;
    },
  };
};

describe('ofl init', () => {
  it('asks for the notes directory when interactive and no --dir was given', async () => {
    const t = cli(['notes']);
    expect(await t.run('init', '--name', 'demo')).toBe(0);
    expect(t.asked).toEqual(['Directory for notes, relative to the vault root [.]: ']);
    expect(t.f.vaults.get('/fresh')?.include).toEqual(['notes/**/*.md']);
    expect(t.out.join('\n')).toContain('New notes go to notes/ (include: notes/**/*.md)');
  });

  it('keeps the whole vault on an empty answer and says so', async () => {
    const t = cli(['']);
    expect(await t.run('init')).toBe(0);
    expect(t.f.vaults.get('/fresh')?.include).toEqual(['**/*.md']);
    expect(t.out.join('\n')).toContain('New notes go to the vault root (include: **/*.md)');
  });

  it('makes nothing when the question is left with Ctrl-C or Ctrl-D', async () => {
    const t = cli([null]);
    expect(await t.run('init')).toBe(0);
    expect(t.out).toEqual(['No vault was created.']);
    expect(t.f.vaults.has('/fresh')).toBe(false);
  });

  it('never asks with --dir, with --json, or without a terminal', async () => {
    const flagged = cli(['ignored']);
    expect(await flagged.run('init', '--dir', 'docs/')).toBe(0);
    expect(flagged.asked).toEqual([]);
    expect(flagged.f.vaults.get('/fresh')?.include).toEqual(['docs/**/*.md']);

    const json = cli(['ignored']);
    expect(await json.run('init', '--json')).toBe(0);
    expect(json.asked).toEqual([]);
    expect(JSON.parse(json.out[0] ?? '')).toMatchObject({ include: ['**/*.md'] });

    const piped = cli(null);
    expect(await piped.run('init')).toBe(0);
    expect(piped.f.vaults.get('/fresh')?.include).toEqual(['**/*.md']);
  });

  it('enables plugins and copies templates, saying which', async () => {
    const t = cli(['notes']);
    const args = ['--plugins', 'todos, goals', '--plugins', 'courses', '--templates', 'idea,'];
    expect(await t.run('init', ...args)).toBe(0);
    expect(t.asked).toHaveLength(1); // only for the directory
    expect(t.f.vaults.get('/fresh')?.plugins).toEqual({ todos: {}, goals: {}, courses: {} });
    expect([...t.f.writtenTemplates.keys()]).toEqual(['/fresh/idea']);
    expect(t.out.join('\n')).toContain('Plugins enabled: todos, goals, courses');
    expect(t.out.join('\n')).toContain('Templates added to .ofl/templates/: idea');
  });

  it('says nothing of plugins and templates when none is asked for', async () => {
    const t = cli(null);
    expect(await t.run('init', '--json')).toBe(0);
    const printed = JSON.parse(t.out[0] ?? '') as object;
    expect(printed).not.toHaveProperty('plugins');
    expect(printed).not.toHaveProperty('templates');
  });

  it.each(['--plugins', '--templates'])('refuses an unknown name in %s first', async (flag) => {
    const t = cli(['notes']);
    expect(await t.run('init', flag, 'nope')).toBe(3);
    expect(t.asked).toEqual([]);
    expect(t.f.vaults.has('/fresh')).toBe(false);
    expect(t.f.writtenTemplates.size).toBe(0);
  });

  it('reports a template that cannot be added after the vault it made', async () => {
    const t = cli(null);
    t.f.templates.set('meeting', 'mine');
    expect(await t.run('init', '--templates', 'meeting,idea')).toBe(5);
    expect(t.f.vaults.has('/fresh')).toBe(true);
    expect(t.out[0]).toContain('Templates added to .ofl/templates/: idea');
    expect(t.out[1]).toBe(
      '! error: template meeting was not added: .ofl/templates/meeting.md already exists',
    );
  });

  it('gives the reason the system had for a template it could not write', async () => {
    const t = cli(null);
    const cause = "Error: EACCES: permission denied, open '/fresh/x.tmp'";
    Object.assign(t.f.deps.templates, {
      writeTemplate: () => Promise.resolve(err(unavailable('Cannot write', { cause }))),
    });
    expect(await t.run('init', '--templates', 'idea')).toBe(7);
    expect(t.out[1]).toBe(
      '! error: template idea was not added: Cannot write: EACCES: permission denied',
    );
  });

  it('rejects a directory outside the vault with exit 6', async () => {
    const t = cli(null);
    expect(await t.run('init', '--dir', '../up')).toBe(6);
    expect(t.f.vaults.has('/fresh')).toBe(false);
  });
});

describe('ofl capabilities', () => {
  it('lists the settings and the starter templates as data', async () => {
    const t = cli(null);
    expect(await t.run('capabilities', '--json')).toBe(0);
    const caps = JSON.parse(t.out[0] ?? '') as {
      settings: { key: string }[];
      starterTemplates: unknown[];
    };
    expect(caps).toMatchObject({ commands: expect.any(Array) as unknown, plugins: [{}, {}, {}] });
    expect(caps.settings.map((s) => s.key)).toEqual(
      expect.arrayContaining(['vault.name', 'identity.format', 'plugins.todos']),
    );
    expect(caps.settings.find((s) => s.key === 'identity.strategy')).toMatchObject({
      section: 'Identity',
      type: 'enum',
      values: ['ulid', 'uuidv7', 'formatted'],
      default: 'ulid',
    });
    expect(caps.starterTemplates).toContainEqual({
      name: 'meeting',
      description: 'Agenda, notes and actions, with attendees',
    });
    expect(await t.run('capabilities')).toBe(0);
    expect(t.out[1]).toMatch(/starter templates:\n {2}meeting {2}/);
  });
});
