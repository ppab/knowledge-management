import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unwrap } from '../../domain/result.js';
import { createTemplateRepository } from './template-repository.js';

const templates = createTemplateRepository();
let root: string;
let dir: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'notes-templates-'));
  dir = join(root, '.ofl', 'templates');
  await mkdir(join(root, '.ofl'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

describe('writeTemplate', () => {
  it('creates the file, and the directories a clone may lack, leaving nothing else', async () => {
    unwrap(await templates.writeTemplate(root, 'idea', 'one\n'));
    unwrap(await templates.writeTemplate(root, 'tasks/task', 'two\n'));
    expect((await readdir(dir)).sort()).toEqual(['idea.md', 'tasks']);
    expect(await readdir(join(dir, 'tasks'))).toEqual(['task.md']);
    expect(unwrap(await templates.getTemplate(root, 'tasks/task')).source).toBe('two\n');
    expect(unwrap(await templates.templateFiles(root))).toEqual(['idea', 'tasks/task']);
    expect(await templates.listTemplates(root)).toEqual(['default', 'idea']);
  });

  it('never replaces what is there, a dangling link included', async () => {
    await mkdir(dir);
    await writeFile(join(dir, 'idea.md'), 'mine');
    await symlink(join(root, 'gone.md'), join(dir, 'daily.md'));
    for (const name of ['idea', 'daily']) {
      expect(await templates.writeTemplate(root, name, 'new')).toMatchObject({
        ok: false,
        error: { code: 'CONFLICT', message: `.ofl/templates/${name}.md already exists` },
      });
    }
    expect(await readFile(join(dir, 'idea.md'), 'utf8')).toBe('mine');
    expect((await readdir(dir)).sort()).toEqual(['daily.md', 'idea.md']);
    expect(await readdir(root)).toEqual(['.ofl']);
  });

  it('refuses a name that leaves the directory', async () => {
    for (const name of ['../config', '..', 'a/b/c', '/abs', '', 'two words']) {
      expect(await templates.writeTemplate(root, name, 'x')).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION' },
      });
    }
    expect(await readdir(join(root, '.ofl'))).toEqual([]);
  });

  it('does not make a vault where there is none, nor mistake a file for the directory', async () => {
    const elsewhere = join(root, 'elsewhere');
    await mkdir(elsewhere);
    const unavailable = { ok: false, error: { code: 'UNAVAILABLE' } };
    expect(await templates.writeTemplate(elsewhere, 'idea', 'x')).toMatchObject(unavailable);
    expect(await readdir(elsewhere)).toEqual([]);
    await writeFile(dir, 'a file');
    expect(await templates.writeTemplate(root, 'idea', 'x')).toMatchObject(unavailable);
    expect(await templates.templateFiles(root)).toMatchObject(unavailable);
  });
});

describe('templateFiles', () => {
  it('lists files only: no built-in default, no other extension, one directory down', async () => {
    expect(unwrap(await templates.templateFiles(root))).toEqual([]);
    await mkdir(join(dir, 'a', 'b'), { recursive: true });
    for (const file of ['z.md', 'notes.txt', 'a/one.md', 'a/b/deep.md']) {
      await writeFile(join(dir, file), '');
    }
    expect(unwrap(await templates.templateFiles(root))).toEqual(['a/one', 'z']);
  });

  it('follows links, as reading a template does', async () => {
    const shared = join(root, 'shared');
    await mkdir(shared);
    await mkdir(dir);
    await writeFile(join(shared, 'task.md'), 'mine');
    await symlink(shared, join(dir, 'todos'));
    await symlink(join(shared, 'task.md'), join(dir, 'adr.md'));
    expect(unwrap(await templates.templateFiles(root))).toEqual(['adr', 'todos/task']);
    expect(unwrap(await templates.getTemplate(root, 'todos/task')).source).toBe('mine');
  });
});
