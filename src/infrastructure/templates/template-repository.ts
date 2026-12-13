import { randomBytes } from 'node:crypto';
import { link, mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { conflict, notFound, unavailable, validation, type AppError } from '../../domain/errors.js';
import { err, ok, type Result } from '../../domain/result.js';
import { TEMPLATES_DIR, VAULT_DIR } from '../../domain/vault/vault.js';
import type { TemplateRepository, TemplateSource } from '../../application/ports.js';
import { inheritedRoots } from '../filesystem/outer-vault.js';

export const DEFAULT_TEMPLATE_NAME = 'default';

/** Used when the vault has no `.ofl/templates/default.md`. Writes to the first include dir. */
/** Binds every new note to its creation day, so it shows in the calendar (docs/plan.md M7). */
export const BUILTIN_DEFAULT_TEMPLATE = `---
id: "{{id}}"
title: "{{title}}"
dates: ["{{date}}"]
---

# {{title}}

`;

const templatesDir = (root: string): string => join(root, VAULT_DIR, TEMPLATES_DIR);
const snippetsDir = (root: string): string => join(root, VAULT_DIR, 'snippets');

const errno = (cause: unknown): string | undefined =>
  typeof cause === 'object' && cause !== null && 'code' in cause ? String(cause.code) : undefined;

/** One directory level is allowed so a vault can override a plugin's `<plugin>/<name>`. */
const isValidName = (name: string): boolean =>
  /^[\w.-]+(?:\/[\w.-]+)?$/.test(name) &&
  !name.split('/').some((part) => part === '.' || part === '..');

/**
 * What `dir` holds: its `.md` files by name, and its directories, a link to one included. A
 * missing `dir` holds nothing.
 */
const contentsOf = async (dir: string): Promise<{ names: string[]; dirs: string[] }> => {
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    const names: string[] = [];
    const dirs: string[] = [];
    for (const entry of entries) {
      const isDir = entry.isSymbolicLink()
        ? await stat(join(dir, entry.name)).then(
            (target) => target.isDirectory(),
            () => false,
          )
        : entry.isDirectory();
      if (isDir) dirs.push(entry.name);
      else if (entry.name.endsWith('.md')) names.push(entry.name.slice(0, -3));
    }
    return { names, dirs };
  } catch (cause) {
    if (errno(cause) === 'ENOENT') return { names: [], dirs: [] };
    throw cause;
  }
};

const readNamed = async (
  kind: 'template' | 'snippet',
  dir: string,
  name: string,
): Promise<Result<TemplateSource, AppError>> => {
  if (!isValidName(name)) {
    return err(notFound(`Invalid ${kind} name "${name}"`, { name }));
  }
  try {
    return ok({ name, source: await readFile(join(dir, `${name}.md`), 'utf8') });
  } catch (cause) {
    return errno(cause) === 'ENOENT'
      ? err(notFound(`No ${kind} "${name}" in ${VAULT_DIR}/${kind}s/`, { name }))
      : err(unavailable(`Cannot read ${kind} "${name}"`, { name, cause: String(cause) }));
  }
};

/**
 * The vault's own, else that of the nearest vault it inherits from (decision 0014). The error of
 * a miss is the vault's own, since that is where one would be added.
 */
const readInherited = async (
  kind: 'template' | 'snippet',
  dirOf: (root: string) => string,
  root: string,
  name: string,
): Promise<Result<TemplateSource, AppError>> => {
  const own = await readNamed(kind, dirOf(root), name);
  if (own.ok || own.error.code !== 'NOT_FOUND' || !isValidName(name)) return own;
  for (const outer of await inheritedRoots(root)) {
    const read = await readNamed(kind, dirOf(outer), name);
    if (read.ok || read.error.code !== 'NOT_FOUND') return read;
  }
  return own;
};

/** The template files under `dir`, those one directory down as `<dir>/<name>`. */
const filesIn = async (dir: string): Promise<string[]> => {
  const { names, dirs } = await contentsOf(dir);
  for (const sub of dirs) {
    const nested = await contentsOf(join(dir, sub));
    names.push(...nested.names.map((name) => `${sub}/${name}`));
  }
  return names.sort();
};

export const createTemplateRepository = (): TemplateRepository => ({
  async getTemplate(root, name) {
    const read = await readInherited('template', templatesDir, root, name);
    if (!read.ok && read.error.code === 'NOT_FOUND' && name === DEFAULT_TEMPLATE_NAME) {
      return ok({ name, source: BUILTIN_DEFAULT_TEMPLATE });
    }
    return read;
  },

  getSnippet: (root, name) => readInherited('snippet', snippetsDir, root, name),

  async listTemplates(root) {
    const names = new Set([DEFAULT_TEMPLATE_NAME]);
    for (const dir of [root, ...(await inheritedRoots(root))]) {
      try {
        for (const name of (await contentsOf(templatesDir(dir))).names) names.add(name);
      } catch {
        // unreadable: that vault adds none
      }
    }
    return [...names].sort();
  },

  async inheritedTemplates(root) {
    const found = new Map<string, string>();
    for (const outer of await inheritedRoots(root)) {
      const names = await filesIn(templatesDir(outer)).catch(() => []);
      for (const name of names) if (!found.has(name)) found.set(name, outer);
    }
    return [...found].map(([name, from]) => ({ name, root: from }));
  },

  async templateFiles(root) {
    const dir = templatesDir(root);
    try {
      return ok(await filesIn(dir));
    } catch (cause) {
      return err(unavailable(`Cannot list the templates in ${dir}`, { cause: String(cause) }));
    }
  },

  async writeTemplate(root, name, source) {
    if (!isValidName(name)) return err(validation(`Invalid template name "${name}"`, { name }));
    const dir = templatesDir(root);
    const file = join(dir, `${name}.md`);
    const temp = `${file}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      // Git keeps no empty directory, so a cloned vault may lack this one. `.ofl/` itself is not
      // made: without it there is no vault to write to.
      await mkdir(dir).catch((cause: unknown) => {
        if (errno(cause) !== 'EEXIST') throw cause;
      });
      await mkdir(dirname(file), { recursive: true });
      await writeFile(temp, source, { encoding: 'utf8', flag: 'wx' });
      // Unlike a rename, a link does not replace what is there.
      const created = await link(temp, file).then(
        () => true,
        (cause: unknown) => {
          if (errno(cause) === 'EEXIST') return false;
          throw cause;
        },
      );
      return created
        ? ok(undefined)
        : err(conflict(`${VAULT_DIR}/${TEMPLATES_DIR}/${name}.md already exists`, { name, file }));
    } catch (cause) {
      return err(unavailable(`Cannot write template "${name}"`, { name, cause: String(cause) }));
    } finally {
      await unlink(temp).catch(() => undefined);
    }
  },
});
