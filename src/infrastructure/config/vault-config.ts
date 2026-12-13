import { z } from 'zod';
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

/** On-disk shape of `.ofl/config.yaml`. */
const schema = z.object({
  vault: z.object({ id: z.string().min(1), name: z.string().min(1) }),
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
  // `false` turns off a plugin of the outer vault; in a vault that has none above, it is just off.
  const enabled = Object.entries(parsed.data.plugins ?? {}).filter(([, s]) => s !== false);
  const plugins = parsed.data.plugins === undefined ? undefined : Object.fromEntries(enabled);
  return ok({
    id: asVaultId(vault.id),
    name: vault.name,
    include: entries.include,
    exclude: entries.exclude,
    identity: parsed.data.identity,
    ...(editor !== undefined && { editor }),
    ...(snapshot !== undefined && { snapshot }),
    ...(inherit === false && { inherit }),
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
 */
export const inheritConfig = (
  own: unknown,
  outer: unknown,
): { readonly data: unknown; readonly keys: string[]; readonly plugins: string[] } => {
  if (!isRecord(own) || !isRecord(outer)) return { data: own, keys: [], plugins: [] };
  const data: Record<string, unknown> = { ...own };
  const keys: string[] = [];
  for (const section of INHERITED_SECTIONS) {
    if (own[section] !== undefined || outer[section] === undefined) continue;
    data[section] = outer[section];
    keys.push(section);
  }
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
  vault: { id: config.id, name: config.name },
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
