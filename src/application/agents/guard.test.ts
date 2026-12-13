import { describe, expect, it } from 'vitest';
import { fixture } from '../../../test/fakes/index.js';
import { unwrap } from '../../domain/result.js';
import type { AgentSettings } from '../../domain/vault/vault.js';
import { captureEntry } from '../entries/capture-entry.js';
import { deleteEntry } from '../entries/delete-entry.js';
import { listEntries } from '../entries/list-entries.js';
import { writeBody } from '../entries/write-body.js';
import { updateSettings } from '../config/update-settings.js';
import { loadScope } from '../vault/vault.js';
import { agentScope } from './agent-scope.js';
import { updateGrants } from './grants.js';
import { guardAgent, markUnverified } from './guard.js';
import { verifyEntry } from './verify-entry.js';

const actor = { kind: 'agent', name: 'claude-code' } as const;
const NOTE = '---\nid: N1\ntitle: Note\n---\n\nBy a person.\n';

/** A vault with history, one entry a person wrote, and an agent started in `cwd`. */
const setup = (cwd = '/vault', agents?: AgentSettings) => {
  const f = fixture(agents ? { agents } : {});
  f.revisions.enable('/vault');
  f.fs.files.set('note.md', NOTE);
  f.revisions.seed('/vault', 'note.md', NOTE);
  const guard = guardAgent(f.deps, actor, cwd);
  const scope = async () => unwrap(await loadScope(guard.deps, { cwd: '/vault' }));
  return { f, guard, deps: guard.deps, scope };
};
const FORBIDDEN = { ok: false, error: { code: 'FORBIDDEN' } };

describe('the guard — without an agents section', () => {
  it('lets the agent read, create and edit in the vault it was started in', async () => {
    const { f, deps, scope } = setup();
    const created = unwrap(await captureEntry(deps, f.vault, { title: 'Found', body: 'Text.' }));
    expect(created.frontmatter).toMatchObject({ verified: false });
    expect(f.fs.files.get('found.md')).toContain('verified: false');
    expect(f.fs.files.get('found.md')).toMatch(/# Found\n\nText\.\n$/);
    const edited = await writeBody(deps, await scope(), {
      query: 'N1',
      body: 'More.',
      mode: 'append',
    });
    expect(unwrap(edited).written).toBe(true);
    expect(unwrap(await listEntries(deps, await scope())).map((e) => e.path)).toEqual([
      'found.md',
      'note.md',
    ]);
  });

  it('refuses to delete, to push and to change the configuration', async () => {
    const { f, deps, scope } = setup();
    const refused = await deleteEntry(deps, await scope(), { query: 'N1' });
    expect(refused).toMatchObject({
      ok: false,
      error: {
        code: 'FORBIDDEN',
        details: { actor: 'claude-code', vault: 'monitor', action: 'delete', permission: 'deny' },
      },
    });
    expect(f.fs.files.has('note.md')).toBe(true);
    expect(await deps.revisions.push('/vault')).toMatchObject(FORBIDDEN);
    expect(await deps.releases.tag('/vault', 'v1', 'm')).toMatchObject(FORBIDDEN);
    expect(
      await updateSettings(deps, f.vault, [], [{ key: 'vault.name', value: 'mine' }]),
    ).toMatchObject(FORBIDDEN);
    expect(await deps.templates.writeTemplate('/vault', 'x', 'y')).toMatchObject(FORBIDDEN);
    // Least of all what it is itself allowed.
    expect(
      await updateGrants(deps, f.vault, [{ key: 'grants.delete', value: 'allow' }]),
    ).toMatchObject(FORBIDDEN);
    expect(f.userConfig).not.toHaveProperty('agents');
    expect(f.vaults.get('/vault')?.name).toBe('monitor');
  });

  it('reaches no other vault, which is then a member that is not available', async () => {
    const { f, guard, deps } = setup();
    f.addVault('/other', 'other');
    const scope = unwrap(await loadScope(deps, { cwd: '/vault', vaults: ['/vault', '/other'] }));
    expect(scope.members.map((m) => [m.root, m.available])).toEqual([
      ['/vault', true],
      ['/other', false],
    ]);
    const [, other] = scope.members;
    expect(other && !other.available && other.reason).toContain('may not read');
    expect(await deps.entries.read('/other', 'a.md')).toMatchObject(FORBIDDEN);
    expect(await deps.entries.list('/other', ['**/*.md'], [])).toEqual([]);
    expect(await deps.entries.write('/other', 'a.md', 'x', { createOnly: true })).toMatchObject(
      FORBIDDEN,
    );
    expect(unwrap(await guard.access('/other')).rules.read).toBe('deny');
  });

  it('reaches the vaults inside the one it was started in, and nothing from elsewhere', async () => {
    const { f, guard } = setup();
    f.addVault('/vault/projects/x', 'x');
    expect(unwrap(await guard.access('/vault/projects/x')).rules.edit).toBe('allow');
    const outside = guardAgent(f.deps, actor, '/code/repo');
    expect(unwrap(await outside.access('/vault')).rules.read).toBe('deny');
    const inner = guardAgent(f.deps, actor, '/vault/projects/x');
    expect(unwrap(await inner.access('/vault')).rules.read).toBe('deny');
  });

  it('does not edit where there is no history, since nothing could be undone', async () => {
    const f = fixture();
    f.fs.files.set('note.md', NOTE);
    const { deps } = guardAgent(f.deps, actor, '/vault');
    const scope = unwrap(await loadScope(deps, { cwd: '/vault' }));
    const refused = await writeBody(deps, scope, { query: 'N1', body: 'x', mode: 'append' });
    expect(refused).toMatchObject(FORBIDDEN);
    expect(!refused.ok && refused.error.message).toContain('no history');
    expect(f.fs.files.get('note.md')).toBe(NOTE);
    expect((await captureEntry(deps, f.vault, { title: 'New' })).ok).toBe(true);
  });
});

describe('the guard — with an agents section', () => {
  it('applies the rules of the nearest listed vault, and denies what is not listed', async () => {
    const { f, guard } = setup('/code/repo');
    f.addVault('/vault/projects/x', 'x');
    f.addVault('/other', 'other');
    f.userConfig.agents = {
      vaults: {
        '/vault': { read: 'allow', create: 'allow', edit: 'allow', delete: 'allow' },
        '/vault/projects/x': { read: 'allow' },
      },
    };
    const rules = async (root: string) => unwrap(await guard.access(root)).rules;
    expect(await rules('/vault')).toMatchObject({
      edit: 'allow',
      delete: 'allow',
      publish: 'deny',
    });
    expect(await rules('/vault/projects/x')).toMatchObject({ read: 'allow', edit: 'deny' });
    expect(await rules('/other')).toMatchObject({ read: 'deny' });
  });

  it('lets a vault limit what the person granted, never add to it', async () => {
    const { f, guard, deps, scope } = setup('/vault', {
      limits: { edit: 'deny', delete: 'allow', create: 'review' },
    });
    f.userConfig.agents = {
      vaults: { '/vault': { read: 'allow', create: 'allow', edit: 'allow' } },
    };
    expect(unwrap(await guard.access('/vault')).rules).toEqual({
      read: 'allow',
      create: 'review',
      edit: 'deny',
      delete: 'deny',
      publish: 'deny',
    });
    expect(
      await writeBody(deps, await scope(), { query: 'N1', body: 'x', mode: 'append' }),
    ).toMatchObject(FORBIDDEN);
    // Review is not held yet: nothing is saved, and the agent is told why.
    const pending = await captureEntry(deps, f.vault, { title: 'Later' });
    expect(pending).toMatchObject(FORBIDDEN);
    expect(!pending.ok && pending.error.message).toContain('requires review');
    expect(f.fs.files.has('later.md')).toBe(false);
  });

  it('edits without history when the person allowed it', async () => {
    const f = fixture();
    f.fs.files.set('note.md', NOTE);
    f.userConfig.agents = { vaults: { '/vault': { read: 'allow', edit: 'allow' } } };
    const { deps } = guardAgent(f.deps, actor, '/elsewhere');
    const scope = unwrap(await loadScope(deps, { cwd: '/vault' }));
    expect((await writeBody(deps, scope, { query: 'N1', body: 'x', mode: 'append' })).ok).toBe(
      true,
    );
    expect(f.revisions.recorded).toEqual([]);
  });
});

describe('the guard — every change is recorded', () => {
  it('records what was not yet recorded first, then the change with who made it', async () => {
    const { f, deps, scope } = setup();
    f.fs.files.set('note.md', NOTE + 'Unrecorded.\n');
    unwrap(
      await writeBody(deps, await scope(), { query: 'N1', body: 'By the agent.', mode: 'append' }),
    );
    expect(f.revisions.recorded.map((r) => r.message)).toEqual([
      'note: snapshot note.md before claude-code edits it',
      'note: edit note.md (claude-code)',
    ]);
    unwrap(await captureEntry(deps, f.vault, { title: 'Fresh' }));
    expect(f.revisions.recorded.at(-1)?.message).toBe('note: create fresh.md (claude-code)');
    expect(f.revisions.recorded).toHaveLength(3);
  });

  it('writes nothing when what was there cannot be recorded first', async () => {
    const { f, deps, scope } = setup();
    const before = NOTE + 'Unrecorded.\n';
    f.fs.files.set('note.md', before);
    f.revisions.rejectNext('hook says no');
    const refused = await writeBody(deps, await scope(), {
      query: 'N1',
      body: 'x',
      mode: 'append',
    });
    expect(refused.ok).toBe(false);
    expect(f.fs.files.get('note.md')).toBe(before);
  });
});

describe('the guard — what an agent saved is unverified', () => {
  const marked = (policy: 'always' | 'on-creation' | 'never', creating: boolean, source = NOTE) =>
    markUnverified(fixture().deps, source, policy, creating).includes('verified: false');

  it('follows the policy of the vault', () => {
    expect([marked('always', true), marked('always', false)]).toEqual([true, true]);
    expect([marked('on-creation', true), marked('on-creation', false)]).toEqual([true, false]);
    expect([marked('never', true), marked('never', false)]).toEqual([false, false]);
    expect(marked('always', false, 'No frontmatter.\n')).toBe(false);
    const once = markUnverified(fixture().deps, NOTE, 'always', false);
    expect(markUnverified(fixture().deps, once, 'always', false)).toBe(once);
    expect(once.endsWith('\n---\n\nBy a person.\n')).toBe(true);
  });

  it('marks an entry a person wrote when an agent edits it, and lists it', async () => {
    const { f, deps, scope } = setup();
    unwrap(await writeBody(deps, await scope(), { query: 'N1', body: 'Added.', mode: 'append' }));
    expect(f.fs.files.get('note.md')).toContain('verified: false');
    const listed = unwrap(await listEntries(f.deps, f.scope, { unverified: true }));
    expect(listed.map((e) => e.path)).toEqual(['note.md']);
  });

  it('leaves a verified entry verified under on-creation, and tracks nothing under never', async () => {
    const onCreation = setup('/vault', { verify: 'on-creation' });
    unwrap(
      await writeBody(onCreation.deps, await onCreation.scope(), {
        query: 'N1',
        body: 'x',
        mode: 'append',
      }),
    );
    expect(onCreation.f.fs.files.get('note.md')).not.toContain('verified');
    const created = await captureEntry(onCreation.deps, onCreation.f.vault, { title: 'New' });
    expect(unwrap(created).frontmatter).toMatchObject({ verified: false });

    const never = setup('/vault', { verify: 'never' });
    expect(
      unwrap(await captureEntry(never.deps, never.f.vault, { title: 'New' })).frontmatter,
    ).not.toHaveProperty('verified');
  });

  it('is verified by a person only, for the version they read', async () => {
    const { f, deps, scope } = setup();
    unwrap(await writeBody(deps, await scope(), { query: 'N1', body: 'Added.', mode: 'append' }));
    expect(await verifyEntry(deps, await scope(), { query: 'N1' })).toMatchObject(FORBIDDEN);

    const stale = await verifyEntry(f.deps, f.scope, { query: 'N1', expectedVersion: 'old' });
    expect(stale).toMatchObject({ ok: false, error: { code: 'CONFLICT' } });
    expect(f.fs.files.get('note.md')).toContain('verified: false');

    const done = unwrap(await verifyEntry(f.deps, f.scope, { query: 'N1' }));
    expect(done).toMatchObject({
      verified: true,
      path: 'note.md',
      revision: { summary: 'note: verify Note' },
    });
    expect(f.fs.files.get('note.md')).toBe(NOTE + '\nAdded.\n');
    expect(unwrap(await listEntries(f.deps, f.scope, { unverified: true }))).toEqual([]);
    expect(unwrap(await verifyEntry(f.deps, f.scope, { query: 'N1' })).verified).toBe(false);
  });
});

describe('agentScope', () => {
  it('is the vault around the working directory, else the vaults listed for agents', async () => {
    const { f, deps } = setup('/code/repo');
    f.addVault('/work', 'work', { description: 'Work notes' });
    f.userConfig.agents = { vaults: { '/vault': { read: 'allow' }, '/work': { read: 'allow' } } };
    const roots = async (cwd: string, vault?: string) =>
      unwrap(await agentScope(deps, { cwd, ...(vault !== undefined && { vault }) })).members.map(
        (m) => m.root,
      );
    expect(await roots('/code/repo')).toEqual(['/vault', '/work']);
    expect(await roots('/vault/sub')).toEqual(['/vault']);
    expect(await roots('/code/repo', '/work')).toEqual(['/work']);
    expect(await roots('/vault', 'work')).toEqual(['/work']);
    expect(await agentScope(deps, { cwd: '/code/repo', vault: 'nope' })).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
  });

  it('is no vault at all outside every vault when none is listed', async () => {
    const { deps } = setup('/code/repo');
    expect(await agentScope(deps, { cwd: '/code/repo' })).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
  });
});
