import { appError, type AppError } from '../errors.js';

/*
 * What an agent may do in a vault (decision 0013). A person's configuration grants, a vault's own
 * configuration limits, and the stricter of the two applies. What nobody granted is denied.
 */

export const AGENT_ACTIONS = ['read', 'create', 'edit', 'delete', 'publish'] as const;
export type AgentAction = (typeof AGENT_ACTIONS)[number];

/** In order of strictness. `review`: pending until a person accepts it. */
export const PERMISSIONS = ['allow', 'review', 'deny'] as const;
export type Permission = (typeof PERMISSIONS)[number];

/** The actions a change can wait for review on; reading and publishing are done or not. */
export const REVIEWABLE: readonly AgentAction[] = ['create', 'edit', 'delete'];

export type AgentRules = Readonly<Partial<Record<AgentAction, Permission>>>;

/** When what an agent saved is unverified until a person verifies it (decision 0016). */
export const VERIFY_POLICIES = ['always', 'on-creation', 'never'] as const;
export type VerifyPolicy = (typeof VERIFY_POLICIES)[number];
export const DEFAULT_VERIFY_POLICY: VerifyPolicy = 'always';

/** Whoever makes a change that is not the person at the keyboard. */
export interface Actor {
  readonly kind: 'agent';
  /** As the agent names itself: `claude-code`. */
  readonly name: string;
}

/** A name that is safe in a revision message and in frontmatter. */
export const isActorName = (name: string): boolean => /^[\w][\w.@+-]{0,63}$/.test(name);

export const stricter = (a: Permission, b: Permission): Permission =>
  PERMISSIONS.indexOf(a) >= PERMISSIONS.indexOf(b) ? a : b;

/** Per action, the stricter of the two; an action only one of them names keeps that one's value. */
export const strictestRules = (a: AgentRules = {}, b: AgentRules = {}): AgentRules =>
  Object.fromEntries(
    AGENT_ACTIONS.flatMap((action) => {
      const [x, y] = [a[action], b[action]];
      const value = x !== undefined && y !== undefined ? stricter(x, y) : (x ?? y);
      return value === undefined ? [] : [[action, value]];
    }),
  );

/**
 * What applies without an `agents` section, in the vault around the working directory: reading
 * and writing, but nothing that cannot be taken back.
 */
export const DEFAULT_AGENT_RULES: AgentRules = { read: 'allow', create: 'allow', edit: 'allow' };

/** `granted` is the person's rule for the vault, `limits` the vault's own. */
export const permissionFor = (
  granted: AgentRules | undefined,
  limits: AgentRules | undefined,
  action: AgentAction,
): Permission => stricter(granted?.[action] ?? 'deny', limits?.[action] ?? 'allow');

/** Every action with what applies to it. */
export const effectiveRules = (
  granted: AgentRules | undefined,
  limits: AgentRules | undefined,
): Required<AgentRules> =>
  Object.fromEntries(
    AGENT_ACTIONS.map((action) => [action, permissionFor(granted, limits, action)]),
  ) as Required<AgentRules>;

export const forbidden = (message: string, details?: Record<string, unknown>): AppError =>
  appError('FORBIDDEN', message, details);
