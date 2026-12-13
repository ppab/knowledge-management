import { readFile, realpath, stat } from 'node:fs/promises';
import { dirname, join, relative, sep } from 'node:path';
import { escapePath, glob } from 'tinyglobby';
import { parse as parseYaml } from 'yaml';
import { VAULT_CONFIG_FILE, VAULT_DIR } from '../../domain/vault/vault.js';

const MARKER = `${VAULT_DIR}/${VAULT_CONFIG_FILE}`;

const isFile = (path: string): Promise<boolean> =>
  stat(path).then(
    (found) => found.isFile(),
    () => false,
  );

/**
 * The nearest vault above the one at `root`, by real path, or `null`. Where a vault is does not
 * depend on what either file says, so this never reads them.
 */
export const vaultAbove = async (root: string): Promise<string | null> => {
  let dir: string;
  try {
    dir = dirname(await realpath(root));
  } catch {
    return null;
  }
  for (;;) {
    if (await isFile(join(dir, MARKER))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
};

/**
 * Whether the vault at `outer` finds the one at `root` inside it, as `VaultRepository.inner` would:
 * not under a path that `exclude` matches, nor under a directory whose name starts with a dot.
 */
export const isFoundFrom = async (
  outer: string,
  root: string,
  exclude: readonly string[],
): Promise<boolean> => {
  try {
    const path = relative(outer, await realpath(root)).split(sep);
    if (path.some((segment) => segment.startsWith('.'))) return false;
    // The directory, since that is what an `exclude` glob stops the search at.
    const found = await glob([escapePath(path.join('/'))], {
      cwd: outer,
      ignore: [...exclude],
      onlyDirectories: true,
      dot: false,
    });
    return found.length > 0;
  } catch {
    return false;
  }
};

/** What the configuration file at `root` says about `inherit` and `entries.exclude`, unvalidated. */
const glance = async (root: string): Promise<{ inherit: boolean; exclude: string[] } | null> => {
  try {
    const data: unknown = parseYaml(await readFile(join(root, MARKER), 'utf8'));
    if (typeof data !== 'object' || data === null) return null;
    const { inherit, entries } = data as { inherit?: unknown; entries?: { exclude?: unknown } };
    const exclude: unknown = entries?.exclude;
    return {
      inherit: inherit !== false,
      exclude: Array.isArray(exclude) ? exclude.filter((glob) => typeof glob === 'string') : [],
    };
  } catch {
    return null;
  }
};

/**
 * The vaults the one at `root` inherits from, nearest first (decision 0014): each is the nearest
 * vault above the one before, and the list ends at a vault that says `inherit: false`, that the one
 * above it does not find, or whose file cannot be read. For what lives in files beside the
 * configuration, such as templates; the configuration itself is merged where it is loaded.
 */
export const inheritedRoots = async (root: string): Promise<string[]> => {
  const roots: string[] = [];
  let current = root;
  for (;;) {
    const own = await glance(current);
    if (own?.inherit !== true) return roots;
    const outer = await vaultAbove(current);
    if (outer === null) return roots;
    const above = await glance(outer);
    if (above === null || !(await isFoundFrom(outer, current, above.exclude))) return roots;
    roots.push(outer);
    current = outer;
  }
};
