import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { Document, isMap, isNode, isScalar, parse as parseYaml, parseDocument } from 'yaml';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { AgentAction, Permission } from '../../domain/agents/permissions.js';
import { unavailable, validation, type AppError } from '../../domain/errors.js';
import { err, ok, type Result } from '../../domain/result.js';
import type { UserConfig, UserConfigRepository } from '../../application/ports.js';
import { replaceFile } from '../filesystem/vault-repository.js';
import { agentRulesSchema, toAgentRules } from './vault-config.js';

/*
 * `$XDG_CONFIG_HOME/ofl/config.yaml` (default `~/.config/ofl/config.yaml`):
 *
 *   scopes:
 *     work:
 *       vaults: [~/vaults/work, ~/vaults/team]
 *
 *   agents:                       # what agents may do, per vault (decision 0013)
 *     vaults:
 *       ~/vaults/work: { read: allow, create: allow, edit: allow }
 *
 * Vault paths may be absolute, `~`-relative, or relative to the config file's directory.
 */

const schema = z.object({
  scopes: z
    .record(z.string().min(1), z.object({ vaults: z.array(z.string().min(1)).min(1) }))
    .default({}),
  agents: z
    .strictObject({ vaults: z.record(z.string().min(1), agentRulesSchema.nullable()).default({}) })
    .optional(),
});

const errno = (cause: unknown): string | undefined =>
  typeof cause === 'object' && cause !== null && 'code' in cause ? String(cause.code) : undefined;

export const userConfigPath = (env: NodeJS.ProcessEnv, home: string): string =>
  join(env.XDG_CONFIG_HOME ?? join(home, '.config'), 'ofl', 'config.yaml');

export const parseUserConfig = (
  data: unknown,
  configDir: string,
  home: string,
): Result<UserConfig, AppError> => {
  const parsed = schema.safeParse(data ?? {});
  if (!parsed.success) {
    return err(
      validation('Invalid user configuration', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      }),
    );
  }
  const expand = (path: string): string => expandPath(path, configDir, home);
  const scopes = Object.fromEntries(
    Object.entries(parsed.data.scopes).map(([name, scope]) => [
      name,
      { vaults: scope.vaults.map(expand) },
    ]),
  );
  const { agents } = parsed.data;
  return ok({
    scopes,
    ...(agents !== undefined && {
      agents: {
        vaults: Object.fromEntries(
          Object.entries(agents.vaults).map(([path, rules]) => [
            expand(path),
            toAgentRules(rules ?? {}),
          ]),
        ),
      },
    }),
  });
};

const expandPath = (path: string, configDir: string, home: string): string => {
  if (path === '~' || path.startsWith('~/')) return join(home, path.slice(1));
  return isAbsolute(path) ? path : resolve(configDir, path);
};

const SECTION = 'agents';

const real = (path: string): Promise<string> => realpath(path).catch(() => path);

/** Every `#` comment of a YAML text, to tell whether an edit lost one. */
const comments = (text: string): string[] =>
  text.split('\n').flatMap((line) => /(?:^|\s)(#.*)$/.exec(line)?.[1]?.trim() ?? []);

/**
 * `text` with the rules of one vault changed, the rest of the document kept. The vault keeps the
 * path the file already names it by; a new one is written with `~` for the home directory.
 */
export const editAgentRules = async (
  text: string,
  root: string,
  rules: Readonly<Partial<Record<AgentAction, Permission | null>>>,
  configDir: string,
  home: string,
): Promise<Result<string, AppError>> => {
  const doc = parseDocument(text);
  if (doc.errors.length > 0) return err(validation('The user configuration is not valid YAML'));
  if (doc.contents !== null && !isMap(doc.contents)) {
    return err(validation('The user configuration is not a YAML mapping'));
  }
  // Where the section is now, before the document is changed.
  const before = isMap(doc.contents)
    ? doc.contents.items.find(({ key }) => isScalar(key) && key.value === SECTION)
    : undefined;
  const span =
    before && isNode(before.key) && isNode(before.value)
      ? { start: before.key.range[0], end: before.value.range[2] }
      : undefined;

  const listed: unknown = doc.getIn([SECTION, 'vaults']);
  const keys = isMap(listed)
    ? listed.items.flatMap(({ key }) => (isScalar(key) ? [String(key.value)] : []))
    : [];
  const wanted = await real(root);
  let name: string | undefined;
  for (const key of keys) {
    if ((await real(expandPath(key, configDir, home))) === wanted) name = key;
  }
  name ??= root === home || root.startsWith(`${home}/`) ? `~${root.slice(home.length)}` : root;
  const at = [SECTION, 'vaults', name];
  // A key with nothing after it (`agents:`, `~/notes:`) is null, not a mapping to set keys in.
  for (const depth of [1, 2, 3]) {
    const path = at.slice(0, depth);
    if (!isMap(doc.getIn(path))) doc.setIn(path, doc.createNode({}));
  }
  for (const [action, value] of Object.entries(rules)) {
    if (value === null) doc.deleteIn([...at, action]);
    else doc.setIn([...at, action], value);
  }

  // Only the section is written anew: serializing the whole document would respace the rest.
  const section = new Document({});
  section.set(SECTION, doc.get(SECTION, true));
  const block = section.toString({ lineWidth: 0 });
  let next: string;
  if (span) {
    // The blank lines after the section are part of its span, and stay.
    const tail = /\s*$/.exec(text.slice(span.start, span.end))?.[0] ?? '';
    next =
      text.slice(0, span.start) +
      block.trimEnd() +
      (tail === '' ? '\n' : tail) +
      text.slice(span.end);
  } else if (before) {
    next = doc.toString({ lineWidth: 0 }); // a section with nothing in it has no place to splice at
  } else {
    const head = text === '' || text.endsWith('\n') ? text : `${text}\n`;
    next = head + (head.trim() === '' ? '' : '\n') + block;
  }
  let reread: unknown;
  try {
    reread = parseYaml(next);
  } catch {
    reread = undefined;
  }
  const kept = comments(next);
  if (
    !isDeepStrictEqual(reread, doc.toJS()) ||
    comments(text).some((comment) => !kept.includes(comment))
  ) {
    return err(
      validation('The agents section is written in a way only an editor can change safely'),
    );
  }
  return ok(next);
};

export const createUserConfigRepository = (
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): UserConfigRepository => {
  const path = userConfigPath(env, home);
  return {
    path: () => path,
    async ensureDir() {
      try {
        await mkdir(dirname(path), { recursive: true });
      } catch (cause) {
        return err(unavailable(`Cannot create ${dirname(path)}`, { cause: String(cause) }));
      }
      return ok(undefined);
    },
    async load() {
      let text: string;
      try {
        text = await readFile(path, 'utf8');
      } catch (cause) {
        return errno(cause) === 'ENOENT'
          ? ok({ scopes: {} })
          : err(unavailable(`Cannot read ${path}`, { cause: String(cause) }));
      }
      let data: unknown;
      try {
        data = parseYaml(text);
      } catch (cause) {
        return err(validation(`Invalid YAML in ${path}`, { cause: String(cause) }));
      }
      const parsed = parseUserConfig(data, dirname(path), home);
      return parsed.ok
        ? parsed
        : err({ ...parsed.error, message: `${parsed.error.message} in ${path}` });
    },
    async setAgentRules(root, rules) {
      try {
        const text = await readFile(path, 'utf8').catch((cause: unknown) => {
          if (errno(cause) === 'ENOENT') return null;
          throw cause;
        });
        const next = await editAgentRules(text ?? '', root, rules, dirname(path), home);
        if (!next.ok) return err({ ...next.error, details: { ...next.error.details, file: path } });
        const valid = parseUserConfig(parseYaml(next.value), dirname(path), home);
        if (!valid.ok) return err({ ...valid.error, message: `${valid.error.message} in ${path}` });
        if (next.value === text) return ok({ written: false });
        if (text === null) {
          await mkdir(dirname(path), { recursive: true });
          await writeFile(path, next.value, { encoding: 'utf8', flag: 'wx' });
          return ok({ written: true });
        }
        const replaced = await replaceFile(path, text, next.value);
        return replaced.ok ? ok({ written: true }) : replaced;
      } catch (cause) {
        return err(unavailable(`Cannot update ${path}`, { cause: String(cause) }));
      }
    },
  };
};
