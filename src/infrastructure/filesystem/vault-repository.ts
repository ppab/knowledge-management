import { randomBytes } from 'node:crypto';
import {
  access,
  chmod,
  constants,
  mkdir,
  open,
  readdir,
  readFile,
  realpath,
  rename,
  rmdir,
  stat,
  unlink,
  writeFile,
} from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { glob } from 'tinyglobby';
import { parse as parseYaml, stringify as stringifyYaml } from 'yaml';
import { conflict, unavailable, validation, type AppError } from '../../domain/errors.js';
import {
  ASTRO_THEME_FILE,
  ASTRO_THEMES_DIR,
  type AstroThemeSpec,
} from '../../domain/publishing/astro-theme.js';
import { err, ok, type Result } from '../../domain/result.js';
import {
  globStaticPrefix,
  VAULT_CONFIG_FILE,
  VAULT_DIR,
  type VaultConfig,
} from '../../domain/vault/vault.js';
import type { ConfigChange, VaultRepository } from '../../application/ports.js';
import { parseAstroTheme } from '../config/astro-theme-file.js';
import { inheritConfig, parseVaultConfig, toVaultConfigFile } from '../config/vault-config.js';
import { isFoundFrom, vaultAbove } from './outer-vault.js';
import { withVaultLock } from '../lock/vault-lock.js';
import { surveyDirectory } from './survey.js';
import { editYaml, type YamlEdit } from '../yaml/edit-yaml.js';

const configPath = (root: string): string => join(root, VAULT_DIR, VAULT_CONFIG_FILE);

const isFile = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
};

const isDirectory = async (path: string): Promise<boolean> => {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
};

/**
 * The Astro themes a vault defines: every `.ofl/astro-themes/<name>/theme.yaml`, in name order.
 * No directory means no themes; a directory without the file is not a theme and is skipped. A
 * theme that cannot be read or does not validate fails the load, naming its file — like the
 * config itself, a broken theme blocks the vault from opening.
 */
const loadAstroThemes = async (
  root: string,
): Promise<Result<Record<string, AstroThemeSpec>, AppError>> => {
  const dir = join(root, VAULT_DIR, ASTRO_THEMES_DIR);
  let names: string[];
  try {
    const entries = await readdir(dir, { withFileTypes: true });
    names = entries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch {
    return ok({});
  }
  const themes: Record<string, AstroThemeSpec> = {};
  for (const name of names) {
    const file = join(dir, name, ASTRO_THEME_FILE);
    if (!(await isFile(file))) continue;
    let data: unknown;
    try {
      data = parseYaml(await readFile(file, 'utf8'));
    } catch (cause) {
      return err(validation(`Invalid YAML in ${file}`, { cause: String(cause), file }));
    }
    const theme = parseAstroTheme(name, data);
    if (!theme.ok) {
      return err(validation(`${theme.error.message} (${file})`, { ...theme.error.details, file }));
    }
    themes[name] = theme.value;
  }
  return ok(themes);
};

/** A dotted key as a path in the file: the section, then the rest as one name. */
export const toYamlEdit = (change: ConfigChange): YamlEdit => {
  const dot = change.key.indexOf('.');
  const path: YamlEdit['path'] =
    dot < 0 ? [change.key] : [change.key.slice(0, dot), change.key.slice(dot + 1)];
  return 'unset' in change ? { path, unset: true } : { path, value: change.value };
};

/** The text of a file as UTF-8; `null` when its bytes are not, since writing it back would lose them. */
const decoded = (bytes: Uint8Array): string | null => {
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return null;
  }
};

/** Replaces `file` in one step, provided it still holds `expected`. */
export const replaceFile = async (
  file: string,
  expected: string,
  text: string,
): Promise<Result<void, AppError>> => {
  // A configuration may be a symlink into a dotfiles repository: its target is what is replaced.
  const target = await realpath(file);
  await access(target, constants.W_OK); // renaming over it would not ask
  const mode = (await stat(target)).mode & 0o7777;
  const temp = `${target}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(temp, text, { encoding: 'utf8', flag: 'wx', mode });
    await chmod(temp, mode); // the mode above is subject to the umask
    if (!(await readFile(file)).equals(Buffer.from(expected))) {
      return err(conflict(`${file} was modified while it was being edited`, { file }));
    }
    await rename(temp, target);
    return ok(undefined);
  } finally {
    await unlink(temp).catch(() => undefined); // gone already when it was renamed
  }
};

/** Makes files and directories, and can take back exactly those it made. */
const tracked = () => {
  const made: (() => Promise<void>)[] = [];
  // One level at a time, so that the parents made for a directory that then fails are known.
  const dir = async (path: string): Promise<void> => {
    if (await isDirectory(path)) return;
    const parent = dirname(path);
    if (parent !== path) await dir(parent);
    await mkdir(path);
    made.push(() => rmdir(path)); // spares one with content
  };
  return {
    make: {
      dir,
      async file(path: string, text: string): Promise<void> {
        const handle = await open(path, 'wx');
        made.push(() => unlink(path));
        try {
          await handle.writeFile(text);
        } finally {
          await handle.close();
        }
      },
    },
    undo: async (): Promise<void> => {
      for (const remove of made.reverse()) await remove().catch(() => undefined);
    },
  };
};

/** A configuration as loaded: validated, and as the data an inner vault inherits from. */
interface LoadedConfig {
  readonly config: VaultConfig;
  readonly data: unknown;
}

/**
 * The configuration `data`, the parsed file of the vault at `root`, makes with what it takes from
 * the vault around it (decision 0014). An outer vault that does not load fails this one too, naming
 * the outer file: what would apply here is not known.
 */
const effectiveConfig = async (
  root: string,
  data: unknown,
): Promise<Result<LoadedConfig, AppError>> => {
  const file = configPath(root);
  const failed = (error: AppError): Result<LoadedConfig, AppError> =>
    err({ ...error, details: { ...error.details, file } });
  const own = parseVaultConfig(data);
  if (!own.ok) return failed(own.error);
  const alone = ok({ config: own.value, data });
  const inherits = own.value.inherit !== false;
  const outerRoot = await vaultAbove(root);
  if (outerRoot === null) return alone;
  const outer = await readConfig(outerRoot);
  if (!outer.ok) {
    // One that stands alone does not need the outer vault to load; its limits are then not known.
    if (!inherits) return alone;
    const { error } = outer;
    return err({
      ...error,
      message: `Cannot inherit from the vault at ${outerRoot}: ${error.message}`,
    });
  }
  if (!(await isFoundFrom(outerRoot, root, outer.value.config.exclude))) return alone;
  const merged = inheritConfig(data, outer.value.data, inherits);
  const config = parseVaultConfig(merged.data);
  if (!config.ok) return failed(config.error);
  const { keys, plugins } = merged;
  return ok({
    config: inherits
      ? { ...config.value, inherited: { from: outerRoot, keys, plugins } }
      : config.value,
    data: merged.data,
  });
};

const readConfig = async (root: string): Promise<Result<LoadedConfig, AppError>> => {
  const file = configPath(root);
  let text: string;
  try {
    text = await readFile(file, 'utf8');
  } catch (cause) {
    return err(unavailable(`Cannot read ${file}`, { cause: String(cause) }));
  }
  let data: unknown;
  try {
    data = parseYaml(text);
  } catch (cause) {
    return err(validation(`Invalid YAML in ${file}`, { cause: String(cause), file }));
  }
  return effectiveConfig(root, data);
};

const loadConfig = async (root: string): Promise<Result<VaultConfig, AppError>> => {
  const loaded = await readConfig(root);
  if (!loaded.ok) return loaded;
  const themes = await loadAstroThemes(root);
  if (!themes.ok) return themes;
  const { config } = loaded.value;
  return ok(
    Object.keys(themes.value).length === 0 ? config : { ...config, astroThemes: themes.value },
  );
};

export const createVaultRepository = (): VaultRepository => ({
  async findNearest(cwd) {
    let dir = resolve(cwd);
    for (;;) {
      if (await isFile(configPath(dir))) return dir;
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  },

  exists: (root) => isFile(configPath(root)),

  realRoot: (root) => realpath(root).catch(() => root),

  async inner(root, exclude) {
    const marker = `/${VAULT_DIR}/${VAULT_CONFIG_FILE}`;
    try {
      // No wildcard matches a name that starts with a dot, so `.git` and the like are not walked.
      const found = await glob([`**${marker}`], {
        cwd: root,
        ignore: [...exclude],
        onlyFiles: true,
        dot: false,
      });
      const dirs = found
        .filter((file) => file.endsWith(marker))
        .map((file) => file.slice(0, -marker.length))
        .sort();
      const direct = dirs.filter((dir) => !dirs.some((other) => dir.startsWith(`${other}/`)));
      // A link may lead out of the vault, or back to it: neither is a vault inside this one.
      const realRoot = await realpath(root);
      const inside: string[] = [];
      for (const dir of direct) {
        const rel = relative(realRoot, await realpath(join(root, dir)));
        if (rel !== '' && !rel.startsWith('..') && !isAbsolute(rel)) inside.push(dir);
      }
      return inside;
    } catch {
      return []; // unreadable: the vault is opened as if it had none
    }
  },

  load: (root) => loadConfig(root),

  survey: (dir) => surveyDirectory(dir),

  async create(root, config) {
    const dir = join(root, VAULT_DIR);
    const { make, undo } = tracked();
    try {
      await make.dir(join(dir, 'templates'));
      await make.dir(join(dir, 'snippets'));
      await make.dir(join(dir, 'cache'));
      // The cache ignores itself, so the project's own .gitignore is never touched.
      const ignore = join(dir, 'cache', '.gitignore');
      if (!(await isFile(ignore))) await make.file(ignore, '*\n');
      // The directory new notes go to exists from the start, so `capture` and editors find it.
      const entriesDir = globStaticPrefix(config.include[0] ?? '');
      if (entriesDir !== '') await make.dir(join(root, entriesDir));
      // Last, because this file is what makes the directory a vault.
      await make.file(join(dir, VAULT_CONFIG_FILE), stringifyYaml(toVaultConfigFile(config)));
    } catch (cause) {
      await undo();
      return err(unavailable(`Cannot initialize vault at ${root}`, { cause: String(cause) }));
    }
    return ok(undefined);
  },

  async update(root, changes) {
    const file = configPath(root);
    try {
      const text = decoded(await readFile(file));
      if (text === null) {
        return err(validation(`${file} is not UTF-8 text; save it as UTF-8 first`, { file }));
      }
      const next = editYaml(text, changes.map(toYamlEdit));
      if (!next.ok) return err({ ...next.error, details: { ...next.error.details, file } });
      const result = await effectiveConfig(root, parseYaml(next.value));
      if (!result.ok) return result;
      const { config } = result.value;
      if (next.value === text) return ok({ config, written: false });
      // The same lock as for entries, so two `ofl` processes cannot both replace the file.
      const replaced = await withVaultLock(await realpath(root), () =>
        replaceFile(file, text, next.value),
      );
      return replaced.ok ? ok({ config, written: true }) : replaced;
    } catch (cause) {
      return err(unavailable(`Cannot update ${file}`, { cause: String(cause) }));
    }
  },
});
