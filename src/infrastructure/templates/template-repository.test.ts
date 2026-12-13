import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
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

describe('an inner vault', () => {
  const put = async (vault: string, kind: string, name: string, text: string) => {
    await mkdir(join(vault, '.ofl', kind, name, '..'), { recursive: true });
    await writeFile(join(vault, '.ofl', kind, `${name}.md`), text);
  };
  const vault = async (path: string, yaml = '') => {
    await mkdir(join(path, '.ofl'), { recursive: true });
    await writeFile(join(path, '.ofl', 'config.yaml'), `vault: { id: V, name: v }\n${yaml}`);
  };
  let inner: string;
  let deep: string;
  beforeEach(async () => {
    inner = join(root, 'projects', 'x');
    deep = join(inner, 'deep');
    await vault(root);
    await vault(inner);
    await vault(deep);
    await put(root, 'templates', 'idea', 'outer idea');
    await put(root, 'templates', 'meeting', 'outer meeting');
    await put(root, 'templates', 'todos/task', 'outer task');
    await put(root, 'snippets', 'sign', 'outer sign');
    await put(inner, 'templates', 'idea', 'inner idea');
  });

  it('uses its own template, else that of the nearest vault above', async () => {
    const source = async (at: string, name: string) =>
      unwrap(await templates.getTemplate(at, name)).source;
    expect(await source(inner, 'idea')).toBe('inner idea');
    expect(await source(inner, 'meeting')).toBe('outer meeting');
    expect(await source(deep, 'idea')).toBe('inner idea');
    expect(await source(deep, 'todos/task')).toBe('outer task');
    expect(unwrap(await templates.getSnippet(deep, 'sign')).source).toBe('outer sign');
    expect(await templates.getTemplate(deep, 'none')).toMatchObject({
      ok: false,
      error: { code: 'NOT_FOUND' },
    });
    expect(await templates.listTemplates(deep)).toEqual(['default', 'idea', 'meeting']);
  });

  it('says where each inherited template is, and keeps its own files apart', async () => {
    const real = await realpath(root);
    expect(await templates.inheritedTemplates(deep)).toEqual([
      { name: 'idea', root: join(real, 'projects', 'x') },
      { name: 'meeting', root: real },
      { name: 'todos/task', root: real },
    ]);
    expect(unwrap(await templates.templateFiles(deep))).toEqual([]);
    expect(await templates.inheritedTemplates(root)).toEqual([]);
  });

  it('takes none with inherit: false, and none past a vault that says so', async () => {
    await vault(inner, 'inherit: false\n');
    expect(await templates.listTemplates(inner)).toEqual(['default', 'idea']);
    expect((await templates.getTemplate(inner, 'meeting')).ok).toBe(false);
    expect(await templates.listTemplates(deep)).toEqual(['default', 'idea']);
    expect((await templates.getSnippet(deep, 'sign')).ok).toBe(false);
  });

  it('takes none from a vault that excludes where it is', async () => {
    await vault(root, "entries: { exclude: ['projects/**'] }\n");
    expect(await templates.listTemplates(inner)).toEqual(['default', 'idea']);
  });
});
