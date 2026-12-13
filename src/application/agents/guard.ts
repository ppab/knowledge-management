import {
  DEFAULT_AGENT_RULES,
  DEFAULT_VERIFY_POLICY,
  effectiveRules,
  forbidden,
  type Actor,
  type AgentAction,
  type AgentRules,
  type VerifyPolicy,
} from '../../domain/agents/permissions.js';
import type { AppError } from '../../domain/errors.js';
import { splitFrontmatter } from '../../domain/entry/frontmatter.js';
import { err, ok, type Result } from '../../domain/result.js';
import { isUnsaved } from '../../domain/revision/revision.js';
import type { AgentPort, AppDeps } from '../ports.js';

/*
 * What an agent may do, enforced in one place (decision 0013): the ports themselves. Every use
 * case reaches a vault through them, so a command that exists today and one added later are
 * covered alike, with no check of its own. It is a guardrail for callers that say they are
 * agents, not a security boundary.
 *
 * The same place marks what an agent saved as unverified (decision 0016) and records each of its
 * changes as a revision, with what was not yet recorded going first as a revision of its own.
 */

/** Frontmatter key of an entry an agent saved and no person has verified yet. */
export const VERIFIED_KEY = 'verified';

export interface VaultAccess {
  /** The vault's name, for messages. */
  readonly vault: string;
  /** Every action with what applies: the person's grant under the vault's own limits. */
  readonly rules: Required<AgentRules>;
  readonly verify: VerifyPolicy;
  /** No `agents` section in the user configuration: the rules are the built-in ones. */
  readonly byDefault: boolean;
}

export interface AgentGuard extends AgentPort {
  /** `deps` with every port that reaches a vault checked first. */
  readonly deps: AppDeps;
  /** What the agent may do in the vault at `root`. */
  access(root: string): Promise<Result<VaultAccess, AppError>>;
}

const DOING: Readonly<Record<AgentAction, string>> = {
  read: 'read',
  create: 'create entries in',
  edit: 'edit entries in',
  delete: 'delete entries in',
  publish: 'publish from',
};

const isInside = (root: string, dir: string): boolean =>
  dir === root || dir.startsWith(root.endsWith('/') ? root : `${root}/`);

/**
 * `source` with `verified: false` in its frontmatter, under the vault's policy. A file without
 * frontmatter is not an entry and is left as it is, as is one that is already marked.
 */
export const markUnverified = (
  deps: Pick<AppDeps, 'frontmatter'>,
  source: string,
  policy: VerifyPolicy,
  creating: boolean,
): string => {
  if (policy === 'never' || (policy === 'on-creation' && !creating)) return source;
  const block = splitFrontmatter(source);
  if (!block) return source;
  const parsed = deps.frontmatter.parse(block.yaml);
  if (!parsed.ok || parsed.value[VERIFIED_KEY] === false) return source;
  const yaml = deps.frontmatter.update(block.yaml, { set: { [VERIFIED_KEY]: false } });
  if (!yaml.ok) return source;
  return source.slice(0, block.yamlRange.start) + yaml.value + source.slice(block.yamlRange.end);
};

/**
 * The guard for one agent. `cwd` is the directory the process was started in, not `--cwd`: it
 * decides which vault the built-in rules apply to, and an option could name any.
 */
export const guardAgent = (deps: AppDeps, actor: Actor, cwd: string): AgentGuard => {
  const known = new Map<string, Promise<Result<VaultAccess, AppError>>>();

  /** The person's rules for the vault: those of the nearest listed path at or above it. */
  const granted = async (
    real: string,
  ): Promise<Result<{ rules: AgentRules | undefined; byDefault: boolean }, AppError>> => {
    const user = await deps.userConfig.load();
    if (!user.ok) return user;
    if (user.value.agents) {
      let best: { readonly root: string; readonly rules: AgentRules } | undefined;
      for (const [path, rules] of Object.entries(user.value.agents.vaults)) {
        const root = await deps.vaults.realRoot(path);
        if (isInside(root, real) && (!best || root.length > best.root.length)) {
          best = { root, rules };
        }
      }
      return ok({ rules: best?.rules, byDefault: false });
    }
    const nearest = await deps.vaults.findNearest(cwd);
    const around = nearest === null ? null : await deps.vaults.realRoot(nearest);
    const rules = around !== null && isInside(around, real) ? DEFAULT_AGENT_RULES : undefined;
    return ok({ rules, byDefault: true });
  };

  const read = async (root: string): Promise<Result<VaultAccess, AppError>> => {
    const config = await deps.vaults.load(root);
    if (!config.ok) return config;
    const grant = await granted(await deps.vaults.realRoot(root));
    if (!grant.ok) return grant;
    return ok({
      vault: config.value.name,
      rules: effectiveRules(grant.value.rules, config.value.agents?.limits),
      verify: config.value.agents?.verify ?? DEFAULT_VERIFY_POLICY,
      byDefault: grant.value.byDefault,
    });
  };

  const access = (root: string): Promise<Result<VaultAccess, AppError>> => {
    const cached = known.get(root);
    if (cached) return cached;
    const fresh = read(root);
    known.set(root, fresh);
    return fresh;
  };

  const refusal = (
    root: string,
    found: VaultAccess,
    action: AgentAction,
    why: string,
  ): Result<never, AppError> =>
    err(
      forbidden(`${actor.name} may not ${DOING[action]} the vault "${found.vault}": ${why}`, {
        actor: actor.name,
        vault: found.vault,
        root,
        action,
        permission: found.rules[action],
        file: deps.userConfig.path(),
      }),
    );

  const authorize = async (
    root: string,
    action: AgentAction,
    path?: string,
  ): Promise<Result<VaultAccess, AppError>> => {
    const found = await access(root);
    if (!found.ok) return found;
    const permission = found.value.rules[action];
    if (permission === 'deny') {
      return refusal(root, found.value, action, `agents are not allowed to ${action} there`);
    }
    if (permission === 'review') {
      return refusal(
        root,
        found.value,
        action,
        'the change requires review, which this version of ofl cannot hold for one yet',
      );
    }
    // Under the built-in rules an edit must be one that can be undone.
    if (action === 'edit' && found.value.byDefault && path !== undefined) {
      const status = await deps.revisions.status(root, path);
      if (!status.ok) return status;
      if (status.value.kind === 'unversioned') {
        return refusal(
          root,
          found.value,
          action,
          'the vault has no history, so the edit could not be undone',
        );
      }
    }
    return found;
  };

  const check = async (root: string, action: AgentAction): Promise<Result<void, AppError>> => {
    const allowed = await authorize(root, action);
    return allowed.ok ? ok(undefined) : allowed;
  };

  /** `ofl`'s own configuration is never changed by an agent, so it cannot grant itself access. */
  const ownConfiguration = (root: string): Result<never, AppError> =>
    err(
      forbidden(`${actor.name} may not change the configuration of ${root}: only a person may`, {
        actor: actor.name,
        root,
      }),
    );

  const guarded: AppDeps = {
    ...deps,
    agent: { actor, authorize: check },
    vaults: {
      ...deps.vaults,
      // A vault the agent may not read is a member that is not available, with this as the reason.
      load: async (root) => {
        const allowed = await check(root, 'read');
        return allowed.ok ? deps.vaults.load(root) : allowed;
      },
      update: (root) => Promise.resolve(ownConfiguration(root)),
    },
    userConfig: {
      ...deps.userConfig,
      setAgentRules: () => Promise.resolve(ownConfiguration(deps.userConfig.path())),
    },
    templates: {
      ...deps.templates,
      writeTemplate: (root) => Promise.resolve(ownConfiguration(root)),
    },
    entries: {
      list: async (root, include, exclude) =>
        (await check(root, 'read')).ok ? deps.entries.list(root, include, exclude) : [],
      read: async (root, path) => {
        const allowed = await check(root, 'read');
        return allowed.ok ? deps.entries.read(root, path) : allowed;
      },
      write: async (root, path, source, options) => {
        // Without a file there, the write makes an entry whatever the caller meant.
        const creating = options?.createOnly === true || !(await deps.entries.read(root, path)).ok;
        const allowed = await authorize(root, creating ? 'create' : 'edit', path);
        if (!allowed.ok) return allowed;
        const status = await deps.revisions.status(root, path);
        if (!creating && status.ok && isUnsaved(status.value)) {
          const kept = await deps.revisions.record(
            root,
            path,
            `note: snapshot ${path} before ${actor.name} edits it`,
          );
          if (!kept.ok) {
            const message = `Cannot record ${path} as it was before the change: ${kept.error.message}`;
            return err({ ...kept.error, message });
          }
        }
        const marked = markUnverified(deps, source, allowed.value.verify, creating);
        const written = await deps.entries.write(root, path, marked, options);
        if (!written.ok) return written;
        if (status.ok && status.value.kind !== 'unversioned') {
          // What was there before is recorded, so the change can be undone even if this fails.
          const what = `note: ${creating ? 'create' : 'edit'} ${path} (${actor.name})`;
          await deps.revisions.record(root, path, what);
        }
        return ok({ version: written.value.version, ...(marked !== source && { source: marked }) });
      },
      delete: async (root, path, options) => {
        const allowed = await check(root, 'delete');
        return allowed.ok ? deps.entries.delete(root, path, options) : allowed;
      },
    },
    revisions: {
      ...deps.revisions,
      push: async (root) => {
        const allowed = await check(root, 'publish');
        return allowed.ok ? deps.revisions.push(root) : allowed;
      },
    },
    releases: {
      ...deps.releases,
      tag: async (root, name, message) => {
        const allowed = await check(root, 'publish');
        return allowed.ok ? deps.releases.tag(root, name, message) : allowed;
      },
      push: async (root, remote, tag) => {
        const allowed = await check(root, 'publish');
        return allowed.ok ? deps.releases.push(root, remote, tag) : allowed;
      },
    },
  };
  return { actor, authorize: check, access, deps: guarded };
};
