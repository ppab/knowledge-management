import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unwrap } from '../../domain/result.js';
import { createUserConfigRepository, parseUserConfig } from './user-config.js';

describe('user config', () => {
  it('expands ~ and resolves relative vault paths against the config directory', () => {
    const config = unwrap(
      parseUserConfig(
        { scopes: { work: { vaults: ['~/notes', '../team', '/abs'] } } },
        '/home/u/.config/ofl',
        '/home/u',
      ),
    );
    expect(config.scopes.work?.vaults).toEqual(['/home/u/notes', '/home/u/.config/team', '/abs']);
    expect(unwrap(parseUserConfig(null, '/c', '/h'))).toEqual({ scopes: {} });
    expect(parseUserConfig({ scopes: { bad: { vaults: [] } } }, '/c', '/h')).toMatchObject({
      ok: false,
      error: { code: 'VALIDATION' },
    });
  });

  it('reads what agents may do per vault, with the paths expanded', () => {
    const parse = (agents: unknown) =>
      parseUserConfig({ agents }, '/home/u/.config/ofl', '/home/u');
    expect(unwrap(parseUserConfig({}, '/c', '/h'))).not.toHaveProperty('agents');
    expect(
      unwrap(
        parse({
          vaults: { '~/notes/work': { read: 'allow', edit: 'review' }, '/abs/team': null },
        }),
      ).agents,
    ).toEqual({
      vaults: { '/home/u/notes/work': { read: 'allow', edit: 'review' }, '/abs/team': {} },
    });
    // A section that lists nothing reaches nothing, which is not the same as no section.
    expect(unwrap(parse({})).agents).toEqual({ vaults: {} });
    for (const rules of [
      { read: 'review' },
      { publish: 'review' },
      { edit: 'yes' },
      { save: 'allow' },
    ]) {
      expect(parse({ vaults: { '/v': rules } })).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION' },
      });
    }
  });

  describe('repository', () => {
    let home: string;
    beforeEach(async () => {
      home = await mkdtemp(join(tmpdir(), 'ofl-cfg-'));
    });
    afterEach(() => rm(home, { recursive: true, force: true }));

    it('writes what agents may do in a vault, keeping the rest of the file', async () => {
      const repo = createUserConfigRepository({ XDG_CONFIG_HOME: join(home, 'xdg') }, home);
      const notes = join(home, 'notes');
      // No file yet: it is made, and a vault under the home directory is written with `~`.
      expect(unwrap(await repo.setAgentRules(notes, { read: 'allow', edit: 'allow' }))).toEqual({
        written: true,
      });
      expect(await readFile(repo.path(), 'utf8')).toBe(
        'agents:\n  vaults:\n    ~/notes:\n      read: allow\n      edit: allow\n',
      );

      await writeFile(
        repo.path(),
        `# mine
scopes:
  all:
    vaults: [~/a, ~/b] # two

agents:
  vaults:
    # the notes
    ~/notes:
      read: allow
      edit: allow
    /abs/team: { read: allow }
`,
      );
      unwrap(await repo.setAgentRules(notes, { edit: null, delete: 'review' }));
      const text = await readFile(repo.path(), 'utf8');
      for (const kept of ['# mine', 'vaults: [~/a, ~/b] # two', '# the notes', '/abs/team:']) {
        expect(text).toContain(kept);
      }
      expect(unwrap(await repo.load()).agents?.vaults).toEqual({
        [notes]: { read: 'allow', delete: 'review' },
        '/abs/team': { read: 'allow' },
      });
      expect(unwrap(await repo.setAgentRules(notes, { read: 'allow' })).written).toBe(false);
      // Another vault is added beside it; one outside the home directory keeps its path.
      unwrap(await repo.setAgentRules('/srv/vault', { read: 'allow' }));
      expect(unwrap(await repo.load()).agents?.vaults['/srv/vault']).toEqual({ read: 'allow' });
    });

    it('leaves a file it cannot change safely as it is', async () => {
      const repo = createUserConfigRepository({ XDG_CONFIG_HOME: join(home, 'xdg') }, home);
      await mkdir(join(home, 'xdg', 'ofl'), { recursive: true });
      for (const broken of ['scopes: [', '- a list\n', 'scopes:\n  bad: { vaults: [] }\n']) {
        await writeFile(repo.path(), broken);
        expect((await repo.setAgentRules('/v', { read: 'allow' })).ok).toBe(false);
        expect(await readFile(repo.path(), 'utf8')).toBe(broken);
      }
    });

    it('reads $XDG_CONFIG_HOME/ofl/config.yaml and treats a missing file as empty', async () => {
      const repo = createUserConfigRepository({ XDG_CONFIG_HOME: join(home, 'xdg') }, home);
      expect(repo.path()).toBe(join(home, 'xdg', 'ofl', 'config.yaml'));
      expect(unwrap(await repo.load())).toEqual({ scopes: {} });

      await mkdir(join(home, 'xdg', 'ofl'), { recursive: true });
      await writeFile(repo.path(), 'scopes:\n  all:\n    vaults: [~/a, b]\n');
      expect(unwrap(await repo.load())).toEqual({
        scopes: { all: { vaults: [join(home, 'a'), join(home, 'xdg', 'ofl', 'b')] } },
      });

      await writeFile(repo.path(), 'scopes: [not, a, map]\n');
      expect(await repo.load()).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
      await writeFile(repo.path(), 'scopes: {a: {vaults: [x]}\n');
      expect(await repo.load()).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    });

    it('makes the directory for an editor without creating the file', async () => {
      const repo = createUserConfigRepository({ XDG_CONFIG_HOME: join(home, 'new', 'xdg') }, home);
      expect(await repo.ensureDir()).toMatchObject({ ok: true });
      expect(await repo.ensureDir()).toMatchObject({ ok: true });
      expect(await readdir(join(home, 'new', 'xdg', 'ofl'))).toEqual([]);
    });

    it('defaults to ~/.config when XDG_CONFIG_HOME is unset', () => {
      expect(createUserConfigRepository({}, '/home/u').path()).toBe(
        '/home/u/.config/ofl/config.yaml',
      );
    });
  });
});
