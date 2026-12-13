import {
  AGENT_ACTIONS,
  DEFAULT_AGENT_RULES,
  PERMISSIONS,
  REVIEWABLE,
  type AgentAction,
  type AgentRules,
  type Permission,
} from '../../domain/agents/permissions.js';
import { validation, type AppError } from '../../domain/errors.js';
import { err, ok, type Result } from '../../domain/result.js';
import type { OpenVault } from '../../domain/vault/vault.js';
import type { SettingReading, SettingSpec } from '../config/settings.js';
import { settingProblem, type SettingChange } from '../config/update-settings.js';
import type { AppDeps, UserConfig } from '../ports.js';

/*
 * What a person allows agents in one vault (decision 0013), as settings: the config screen shows
 * and changes them like any other, although they live in the user's file, under the vault's path,
 * and not in the vault's. The vault's own limits are ordinary settings of its catalog.
 */

/** The key of a grant: `grants.delete`. */
export const GRANT_PREFIX = 'grants.';
export const GRANTS_SECTION = 'Agent permissions';

export const isGrantKey = (key: string): boolean => key.startsWith(GRANT_PREFIX);

const actionOf = (key: string): AgentAction | undefined =>
  AGENT_ACTIONS.find((action) => key === `${GRANT_PREFIX}${action}`);

/** Where the rules that apply to a vault come from. */
export type GrantSource =
  /** No `agents` section: the built-in rules, for an agent started in this vault. */
  | { readonly kind: 'builtin' }
  /** The section lists this vault. */
  | { readonly kind: 'listed' }
  /** The section lists a vault around this one, whose rules apply here. */
  | { readonly kind: 'above'; readonly root: string }
  /** There is a section and it does not reach this vault: everything is denied. */
  | { readonly kind: 'unlisted' };

const isInside = (root: string, dir: string): boolean =>
  dir === root || dir.startsWith(root.endsWith('/') ? root : `${root}/`);

/** The rules a person's configuration has for `vault`, and where they come from. */
export const grantsFor = (
  vault: Pick<OpenVault, 'root' | 'realRoot'>,
  user: UserConfig,
): { readonly source: GrantSource; readonly rules: AgentRules } => {
  if (!user.agents) return { source: { kind: 'builtin' }, rules: DEFAULT_AGENT_RULES };
  const here = [vault.root, ...(vault.realRoot === undefined ? [] : [vault.realRoot])];
  const [nearest] = Object.entries(user.agents.vaults)
    .filter(([root]) => here.some((dir) => isInside(root, dir)))
    .sort(([a], [b]) => b.length - a.length);
  if (!nearest) return { source: { kind: 'unlisted' }, rules: {} };
  const [root, rules] = nearest;
  return { source: here.includes(root) ? { kind: 'listed' } : { kind: 'above', root }, rules };
};

const describe = (action: AgentAction, source: GrantSource): string => {
  const what = `Whether an agent may ${action} in this vault`;
  switch (source.kind) {
    case 'builtin':
      return `${what}. No agents section yet: these are the built-in rules, for an agent started here`;
    case 'above':
      return `${what}. From the rules for ${source.root}`;
    case 'unlisted':
      return `${what}. The agents section does not list this vault, so nothing is allowed`;
    case 'listed':
      return `${what}. The vault's own limit applies too`;
  }
};

/** One setting per action, with what the person's configuration says for `vault`. */
export const readGrants = (
  vault: Pick<OpenVault, 'root' | 'realRoot'>,
  user: UserConfig,
): readonly SettingReading[] => {
  const { source, rules } = grantsFor(vault, user);
  return AGENT_ACTIONS.map((action): SettingReading => ({
    spec: {
      key: `${GRANT_PREFIX}${action}`,
      scope: 'user',
      section: GRANTS_SECTION,
      type: 'enum',
      values: REVIEWABLE.includes(action) ? PERMISSIONS : ['allow', 'deny'],
      description: describe(action, source),
    },
    value: rules[action] ?? 'deny',
    isDefault: source.kind === 'builtin',
    ...(source.kind === 'above' && { inherited: source.root }),
  }));
};

export const grantSpecs = (
  vault: Pick<OpenVault, 'root' | 'realRoot'>,
  user: UserConfig,
): readonly SettingSpec[] => readGrants(vault, user).map(({ spec }) => spec);

/** The changes as a value per action; a setting taken away is denied. */
const wanted = (
  specs: readonly SettingSpec[],
  changes: readonly SettingChange[],
): Result<Partial<Record<AgentAction, Permission>>, AppError> => {
  const out: Partial<Record<AgentAction, Permission>> = {};
  for (const change of changes) {
    const action = actionOf(change.key);
    const spec = specs.find((s) => s.key === change.key);
    if (action === undefined || !spec) return err(validation(`No setting "${change.key}"`));
    const value = 'unset' in change ? 'deny' : change.value;
    const problem = settingProblem(spec, value);
    if (problem !== null) return err(validation(`${change.key}: ${problem}`, { key: change.key }));
    out[action] = value as Permission;
  }
  return ok(out);
};

/**
 * What to confirm before the changes are written; empty when nothing needs it. The first rule a
 * person writes replaces the built-in ones for every vault, which nobody would expect of a change
 * to one.
 */
export const grantConfirmations = (
  deps: Pick<AppDeps, 'userConfig'>,
  vault: Pick<OpenVault, 'root' | 'realRoot'>,
  user: UserConfig,
): readonly string[] => {
  const { source } = grantsFor(vault, user);
  if (source.kind === 'builtin') {
    return [
      `${deps.userConfig.path()} gets an agents section that lists this vault. From then on agents reach only the vaults it lists, no longer the one they are started in.`,
    ];
  }
  if (source.kind === 'above') {
    return [`This vault gets rules of its own, in place of those for ${source.root}.`];
  }
  return [];
};

/**
 * Writes what agents may do in `vault` to the user's file. A vault not yet listed is listed with
 * everything that applied to it until now, so that only what was changed changes.
 */
export const updateGrants = async (
  deps: Pick<AppDeps, 'userConfig'>,
  vault: Pick<OpenVault, 'root' | 'realRoot'>,
  changes: readonly SettingChange[],
): Promise<Result<{ readonly written: boolean }, AppError>> => {
  const user = await deps.userConfig.load();
  if (!user.ok) return user;
  const { source, rules } = grantsFor(vault, user.value);
  const next = wanted(grantSpecs(vault, user.value), changes);
  if (!next.ok) return next;
  const changed = AGENT_ACTIONS.filter(
    (action) =>
      next.value[action] !== undefined && next.value[action] !== (rules[action] ?? 'deny'),
  );
  if (changed.length === 0) return ok({ written: false });
  const after = { ...rules, ...next.value };
  const actions = source.kind === 'listed' ? changed : AGENT_ACTIONS;
  const rulesToWrite: Partial<Record<AgentAction, Permission | null>> = {};
  for (const action of actions) {
    const value = after[action] ?? 'deny';
    // What is not written is denied; only a listed vault can have a line to take away.
    if (value !== 'deny') rulesToWrite[action] = value;
    else if (source.kind === 'listed') rulesToWrite[action] = null;
  }
  return deps.userConfig.setAgentRules(vault.root, rulesToWrite);
};
