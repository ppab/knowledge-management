import type { AppError } from '../../domain/errors.js';
import { ok, type Result } from '../../domain/result.js';
import { templatePath } from '../../domain/vault/paths.js';
import type { PluginRegistry } from '../plugin/plugin.js';
import type { AppDeps } from '../ports.js';

const DEFAULT = 'default';

/** A template a vault can capture with, and where it comes from. */
export interface TemplateListing {
  readonly name: string;
  /**
   * `vault`: a file of its own. `inherited`: a file of a vault this one is inside. `plugin`: comes
   * with an enabled one. `builtin`: ships with ofl.
   */
  readonly origin: 'vault' | 'inherited' | 'plugin' | 'builtin';
  /** The plugin it comes from or, for a file, whose template it replaces. */
  readonly plugin?: string;
  /** Absolute path, for a template that is a file. */
  readonly file?: string;
  /** The root of the vault an inherited template is a file of. */
  readonly from?: string;
}

/**
 * The templates of one vault: its files, those of the vaults it inherits from, those of the
 * plugins it enables, and the built-in `default`. A file takes the place of the plugin or built-in
 * template it is named after, and the vault's own that of an inherited one. In the
 * order `availableTemplates` gives: `default` first, then alphabetical.
 */
export const listVaultTemplates = async (
  deps: Pick<AppDeps, 'templates'>,
  registry: Pick<PluginRegistry, 'enabled'>,
  root: string,
): Promise<Result<readonly TemplateListing[], AppError>> => {
  const files = await deps.templates.templateFiles(root);
  if (!files.ok) return files;
  const byName = new Map<string, TemplateListing>([
    [DEFAULT, { name: DEFAULT, origin: 'builtin' }],
  ]);
  for (const { plugin, scope } of registry.enabled) {
    if (!scope.members.some((m) => m.available && m.root === root)) continue;
    for (const template of Object.keys(plugin.templates ?? {})) {
      const name = `${plugin.name}/${template}`;
      byName.set(name, { name, origin: 'plugin', plugin: plugin.name });
    }
  }
  for (const { name, root: from } of await deps.templates.inheritedTemplates(root)) {
    const plugin = byName.get(name)?.plugin;
    byName.set(name, {
      name,
      origin: 'inherited',
      ...(plugin !== undefined && { plugin }),
      file: templatePath(from, name),
      from,
    });
  }
  for (const name of files.value) {
    const plugin = byName.get(name)?.plugin;
    byName.set(name, {
      name,
      origin: 'vault',
      ...(plugin !== undefined && { plugin }),
      file: templatePath(root, name),
    });
  }
  return ok(
    [...byName.values()].sort((a, b) =>
      a.name === DEFAULT ? -1 : b.name === DEFAULT ? 1 : a.name.localeCompare(b.name),
    ),
  );
};
