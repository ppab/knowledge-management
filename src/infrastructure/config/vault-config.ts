import { z } from 'zod';
import {
  PERMISSIONS,
  strictestRules,
  VERIFY_POLICIES,
  type AgentRules,
} from '../../domain/agents/permissions.js';
import { validation, type AppError } from '../../domain/errors.js';
import { validateIdentityConfig } from '../../domain/identity/identity.js';
import { err, ok, type Result } from '../../domain/result.js';
import { asVaultId, INHERITED_SECTIONS, type VaultConfig } from '../../domain/vault/vault.js';
import {
  DEFAULT_ROUTE,
  REFERENCE_POLICIES,
  type DestinationRef,
  type Publication,
  type ReferencePolicy,
} from '../../domain/publishing/publication.js';

/**
 * A destination is either a bare kind (`destination: markdown`) or a kind plus arbitrary options
 * the destination itself validates (`destination: { kind: astro, theme: modular }`). Unknown
 * keys are kept — they are the options.
 */
const destinationSchema = z.union([z.string().min(1), z.looseObject({ kind: z.string().min(1) })]);

const publicationSchema = z.object({
  destination: destinationSchema,
  output: z.string().min(1),
  route: z.string().min(1).default(DEFAULT_ROUTE),
  include: z.array(z.string().min(1)).default([]),
  exclude: z.array(z.string().min(1)).default([]),
  vaults: z.array(z.string().min(1)).min(1).optional(),
  references: z
    .string()
    .default('fail')
    .refine(
      (value): value is ReferencePolicy =>
        (REFERENCE_POLICIES as readonly string[]).includes(value),
      {
        message: `references must be one of: ${REFERENCE_POLICIES.join(', ')}`,
      },
    ),
});

const permission = z.enum(PERMISSIONS);
/** Reading and publishing are done or not: nothing of them can wait for review. */
const unreviewable = permission.refine((value) => value !== 'review', {
  message: 'must be allow or deny: only create, edit and delete can require review',
});

/** What an agent may do, per action; the same shape grants in the user's file and limits here. */
export const agentRulesSchema = z.strictObject({
  read: unreviewable.optional(),
  create: permission.optional(),
  edit: permission.optional(),
  delete: permission.optional(),
  publish: unreviewable.optional(),
});

/** The rules a file sets, without the actions it leaves out. */
export const toAgentRules = (raw: z.output<typeof agentRulesSchema>): AgentRules =>
  Object.fromEntries(Object.entries(raw).filter(([, value]) => value !== undefined));

/** On-disk shape of `.ofl/config.yaml`. */
const schema = z.object({
  vault: z.object({
    id: z.string().min(1),
    name: z.string().min(1),
    description: z.string().min(1).optional(),
  }),
  agents: agentRulesSchema.extend({ verify: z.enum(VERIFY_POLICIES).optional() }).optional(),
  entries: z
    .object({
      include: z.array(z.string().min(1)).min(1).default(['**/*.md']),
      exclude: z.array(z.string().min(1)).default([]),
    })
    .default({ include: ['**/*.md'], exclude: [] }),
  identity: z
    .discriminatedUnion('strategy', [
      z.object({ strategy: z.literal('ulid') }),
      z.object({ strategy: z.literal('uuidv7') }),
      z.object({ strategy: z.literal('formatted'), format: z.string().min(1) }),
    ])
    .default({ strategy: 'ulid' }),
  editor: z.string().min(1).optional(),
  snapshot: z.object({ push: z.boolean().default(false) }).optional(),
  // `todos:` with nothing after it parses as null; it means "enabled, default settings".
  plugins: z.record(z.string().min(1), z.unknown()).optional(),
  publications: z.record(z.string().min(1), publicationSchema).optional(),
  inherit: z.boolean().optional(),
});

export type VaultConfigFile = z.input<typeof schema>;

/** Splits a parsed destination into `{ kind, options }`; the string form carries no options. */
const toDestinationRef = (raw: z.output<typeof destinationSchema>): DestinationRef => {
  if (typeof raw === 'string') return { kind: raw, options: {} };
  const { kind, ...options } = raw;
  return { kind, options };
};

/** Serializes a destination back to its config shape: a bare string when it has no options. */
const fromDestinationRef = (
  destination: DestinationRef,
): string | { kind: string; [key: string]: unknown } => {
  const options = (destination.options ?? {}) as Record<string, unknown>;
  return Object.keys(options).length === 0
    ? destination.kind
    : { kind: destination.kind, ...options };
};

export const parseVaultConfig = (data: unknown): Result<VaultConfig, AppError> => {
  const parsed = schema.safeParse(data);
  if (!parsed.success) {
    return err(
      validation('Invalid vault configuration', {
        issues: parsed.error.issues.map((i) => ({ path: i.path.join('.'), message: i.message })),
      }),
    );
  }
  const identity = validateIdentityConfig(parsed.data.identity);
  if (!identity.ok) {
    return err(
      validation('Invalid vault configuration', {
        issues: [{ path: 'identity.format', message: identity.error.message }],
      }),
    );
  }
  const { vault, entries, editor, snapshot, publications, inherit } = parsed.data;
  const { verify, ...rules } = parsed.data.agents ?? {};
  const limits = toAgentRules(rules);
  const agents = {
    ...(Object.keys(limits).length > 0 && { limits }),
    ...(verify !== undefined && { verify }),
  };
  // `false` turns off a plugin of the outer vault; in a vault that has none above, it is just off.
  const enabled = Object.entries(parsed.data.plugins ?? {}).filter(([, s]) => s !== false);
  const plugins = parsed.data.plugins === undefined ? undefined : Object.fromEntries(enabled);
  return ok({
    id: asVaultId(vault.id),
    name: vault.name,
    ...(vault.description !== undefined && { description: vault.description }),
    include: entries.include,
    exclude: entries.exclude,
    identity: parsed.data.identity,
    ...(editor !== undefined && { editor }),
    ...(snapshot !== undefined && { snapshot }),
    ...(inherit === false && { inherit }),
    ...(Object.keys(agents).length > 0 && { agents }),
    ...(plugins !== undefined && {
      plugins: Object.fromEntries(
        Object.entries(plugins).map(([name, settings]) => [name, settings ?? {}]),
      ),
    }),
    ...(publications !== undefined && {
      publications: Object.fromEntries(
        Object.entries(publications).map(([name, pub]): [string, Publication] => [
          name,
          {
            name,
            destination: toDestinationRef(pub.destination),
            output: pub.output,
            route: pub.route,
            include: pub.include,
            exclude: pub.exclude,
            references: pub.references,
            ...(pub.vaults !== undefined && { vaults: pub.vaults }),
          },
        ]),
      ),
    }),
  });
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * The file of an inner vault with what it takes from the outer one (decision 0014), both as parsed
 * YAML, `outer` being the outer vault's own result of this. A section the inner file sets is its
 * own, whole; each plugin is one such part, and `false` turns one of the outer vault off. The name
 * and id, which files are entries, and the publications are never taken.
 *
 * With `inherits` off only the outer vault's limits on agents come down, which nothing turns off:
 * for each action the stricter of the two applies (decision 0013).
 */
export const inheritConfig = (
  own: unknown,
  outer: unknown,
  inherits = true,
): { readonly data: unknown; readonly keys: string[]; readonly plugins: string[] } => {
  if (!isRecord(own) || !isRecord(outer)) return { data: own, keys: [], plugins: [] };
  const data: Record<string, unknown> = { ...own };
  const keys: string[] = [];

  const { verify: outerVerify, ...outerLimits } = isRecord(outer.agents) ? outer.agents : {};
  const { verify: ownVerify, ...ownLimits } = isRecord(own.agents) ? own.agents : {};
  const takesVerify = inherits && ownVerify === undefined && outerVerify !== undefined;
  const agents = {
    ...strictestRules(outerLimits, ownLimits),
    ...(ownVerify !== undefined && { verify: ownVerify }),
    ...(takesVerify && { verify: outerVerify }),
  };
  if (Object.keys(agents).length > 0) data.agents = agents;
  if (!inherits) return { data, keys: [], plugins: [] };

  for (const section of INHERITED_SECTIONS) {
    if (own[section] !== undefined || outer[section] === undefined) continue;
    data[section] = outer[section];
    keys.push(section);
  }
  if (takesVerify) keys.push('agents.verify');
  const above = Object.entries(isRecord(outer.plugins) ? outer.plugins : {}).filter(
    ([, settings]) => settings !== false,
  );
  const mine = isRecord(own.plugins) ? own.plugins : {};
  const taken = above.filter(([name]) => mine[name] === undefined);
  if (taken.length > 0) {
    data.plugins = { ...Object.fromEntries(taken), ...mine };
    keys.push(...taken.map(([name]) => `plugins.${name}`));
  }
  return { data, keys, plugins: above.map(([name]) => name) };
};

export const toVaultConfigFile = (config: VaultConfig): VaultConfigFile => ({
  vault: {
    id: config.id,
    name: config.name,
    ...(config.description !== undefined && { description: config.description }),
  },
  ...(config.agents !== undefined && {
    agents: {
      ...config.agents.limits,
      ...(config.agents.verify !== undefined && { verify: config.agents.verify }),
    },
  }),
  entries: { include: [...config.include], exclude: [...config.exclude] },
  identity: config.identity,
  ...(config.editor !== undefined && { editor: config.editor }),
  ...(config.snapshot !== undefined && { snapshot: { push: config.snapshot.push } }),
  ...(config.plugins !== undefined && { plugins: { ...config.plugins } }),
  ...(config.inherit === false && { inherit: false }),
  ...(config.publications !== undefined && {
    publications: Object.fromEntries(
      Object.entries(config.publications).map(([name, pub]) => [
        name,
        {
          destination: fromDestinationRef(pub.destination),
          output: pub.output,
          route: pub.route,
          include: [...pub.include],
          exclude: [...pub.exclude],
          references: pub.references,
          ...(pub.vaults !== undefined && { vaults: [...pub.vaults] }),
        },
      ]),
    ),
  }),
});
