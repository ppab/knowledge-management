import type { Command } from 'commander';
import { resolve } from 'node:path';
import { verifyEntry, type Verified } from '../../../application/agents/verify-entry.js';
import { writeBody } from '../../../application/entries/write-body.js';
import { readRevision } from '../../../application/history/history.js';
import { adoptEntry, type AdoptedEntry } from '../../../application/entries/adopt-entry.js';
import { captureEntry } from '../../../application/entries/capture-entry.js';
import { classifyEntry } from '../../../application/entries/classify-entry.js';
import { deleteEntry, type DeletedEntry } from '../../../application/entries/delete-entry.js';
import { listEntries } from '../../../application/entries/list-entries.js';
import { showEntry } from '../../../application/entries/show-entry.js';
import type { PluginRegistry } from '../../../application/plugin/plugin.js';
import {
  describeFields,
  type FieldDescription,
} from '../../../application/plugin/validate-fields.js';
import { extractFields } from '../../../domain/entry/fields.js';
import { isEntry, type AnyEntry } from '../../../domain/entry/entry.js';
import { usage, type AppError } from '../../../domain/errors.js';
import { err, ok, type Result } from '../../../domain/result.js';
import { abbreviate, type Revision } from '../../../domain/revision/revision.js';
import type { VaultHandle } from '../../../application/vault/vault.js';
import { isComposite, resolveWriteTarget, type Scope } from '../../../domain/scope/scope.js';
import { absoluteEntryPath } from '../../../domain/vault/paths.js';
import type { Exit } from '../commands.js';
import {
  contextFor,
  inScope,
  inScopeWithPlugins,
  type CliContext,
  type CliIo,
} from '../context.js';
import { emit, entryToJson, mutationText, summaryRow, table } from '../output.js';
import { revisionDate } from './history.js';
import { parseVar } from './mutations.js';

/** Declared fields of a note whose type an enabled plugin owns; `null` for every other note. */
const fieldsOf = (registry: PluginRegistry, entry: AnyEntry): FieldDescription | null => {
  if (!isEntry(entry) || entry.type === undefined) return null;
  const owner = registry.ownerOf(entry.type);
  return owner
    ? describeFields(registry.fieldsFor(entry.type), extractFields(entry.frontmatter))
    : null;
};

const fieldLines = (fields: FieldDescription): string[] => {
  const lines = ['fields:'];
  for (const f of fields.declared) {
    const value =
      f.value === undefined ? '-' : typeof f.value === 'string' ? f.value : JSON.stringify(f.value);
    lines.push(`  ${f.name}: ${value} (${f.type})${f.issue ? `  ! ${f.issue.message}` : ''}`);
  }
  if (fields.undeclared.length) lines.push(`  undeclared: ${fields.undeclared.join(', ')}`);
  return lines;
};

const showText = (
  vault: string,
  entry: AnyEntry,
  fields: FieldDescription | null,
  raw: boolean,
  composite: boolean,
  revision?: Revision,
): string => {
  if (raw) return entry.source;
  const lines = [`title: ${entry.title}`, `path: ${entry.path}`];
  if (composite) lines.push(`vault: ${vault}`);
  if (revision) {
    lines.push(
      `revision: ${abbreviate(revision.id)} (${revisionDate(revision)}) ${revision.summary}`,
    );
  }
  if (isEntry(entry)) {
    lines.unshift(`id: ${entry.id}`);
    if (entry.type !== undefined) lines.push(`type: ${entry.type}`);
    if (entry.created !== undefined) lines.push(`created: ${entry.created}`);
    if (entry.aliases.length) lines.push(`aliases: ${entry.aliases.join(', ')}`);
    if (entry.dates.length) lines.push(`dates: ${entry.dates.join(', ')}`);
    if (entry.tags.length) lines.push(`tags: ${entry.tags.join(', ')}`);
    lines.push(`visibility: ${entry.visibility}`);
  }
  if (fields) lines.push(...fieldLines(fields));
  if (entry.references.length) {
    lines.push(`references: ${entry.references.map((r) => r.target).join(', ')}`);
  }
  return `${lines.join('\n')}\n\n${entry.source.slice(entry.body.start)}`;
};

const deleteText = (deleted: DeletedEntry): string => {
  const path = deleted.entry.path;
  switch (deleted.record.kind) {
    case 'recorded':
      return `Deleted ${path} and recorded revision ${abbreviate(deleted.record.revision.id)}: ${deleted.record.revision.summary}`;
    case 'unrecorded':
      return `Deleted ${path} (it had no recorded revision)`;
    case 'unversioned':
      return `Deleted ${path} (not under version control)`;
  }
};

/** What `show` prints: the working file, or the note as it was at `revision`. */
interface Shown {
  readonly composite: boolean;
  readonly fields: FieldDescription | null;
  readonly vault: VaultHandle;
  readonly note: AnyEntry;
  readonly revision?: Revision;
}

/** Writes need one vault: the scope's only one, `--in`, or the one containing the cwd. */
const writeTarget = (ctx: CliContext, scope: Scope, inVault: string | undefined) =>
  resolveWriteTarget(scope, { ...(inVault !== undefined && { vault: inVault }), cwd: ctx.cwd });

const IN_HELP = 'vault (name or path) to write in when the scope has several';
const BODY_HELP = 'file with the text as Markdown, without frontmatter; - reads standard input';

/** The text `--body-file` names; a path is taken from the directory the command runs in. */
const bodyFrom = (io: CliIo, ctx: CliContext, file: string): Promise<Result<string, AppError>> =>
  io.readText
    ? io.readText(file === '-' ? file : resolve(ctx.cwd, file))
    : Promise.resolve(err(usage('--body-file needs a file or standard input to read')));

const verifyText = (done: Verified): string =>
  done.verified
    ? `Verified ${done.path}${done.revision ? ` and recorded revision ${abbreviate(done.revision.id)}` : ''}`
    : `${done.path} was not waiting to be verified`;

interface ListOptions {
  readonly unidentified?: boolean;
  readonly unverified?: boolean;
  readonly tag?: string;
  readonly date?: string;
}

interface BodyOptions {
  readonly bodyFile: string;
  readonly expect?: string;
  readonly dryRun?: boolean;
}

/** `write` and `append`: the text of an entry from a file, for a caller that has it whole. */
const registerBodyCommands = (program: Command, io: CliIo, exit: Exit): void => {
  const run =
    (mode: 'replace' | 'append') =>
    async (query: string, opts: BodyOptions, cmd: Command): Promise<void> => {
      const ctx = contextFor(io, cmd);
      exit(
        await emit(
          ctx,
          inScope(ctx, async (scope) => {
            const body = await bodyFrom(io, ctx, opts.bodyFile);
            if (!body.ok) return body;
            return writeBody(ctx.deps, scope, {
              query,
              body: body.value,
              mode,
              ...(opts.expect !== undefined && { expectedVersion: opts.expect }),
              ...(opts.dryRun !== undefined && { dryRun: opts.dryRun }),
            });
          }),
          mutationText,
        ),
      );
    };
  program
    .command('write')
    .description(
      "replace an entry's text, keeping its frontmatter; refused if it changed since read",
    )
    .argument('<query>', 'entry id, title or alias')
    .requiredOption('--body-file <file>', BODY_HELP)
    .requiredOption('--expect <version>', 'the version that was read, as `show --json` gives it')
    .option('--dry-run', 'print the change as a diff and write nothing')
    .action(run('replace'));
  program
    .command('append')
    .description('add text at the end of an entry, keeping what is there')
    .argument('<query>', 'entry id, title or alias')
    .requiredOption('--body-file <file>', BODY_HELP)
    .option('--expect <version>', 'refuse unless the entry still has this version')
    .option('--dry-run', 'print the change as a diff and write nothing')
    .action(run('append'));
  program
    .command('verify')
    .description('say that you have read what an agent saved in an entry; only a person can')
    .argument('<query>', 'entry id, title or alias')
    .option('--expect <version>', 'the version that was read; refused if the entry changed since')
    .action(async (query: string, opts: { expect?: string }, cmd: Command) => {
      const ctx = contextFor(io, cmd);
      exit(
        await emit(
          ctx,
          inScope(ctx, (scope) =>
            verifyEntry(ctx.deps, scope, {
              query,
              ...(opts.expect !== undefined && { expectedVersion: opts.expect }),
            }),
          ),
          verifyText,
        ),
      );
    });
};

export const registerEntryCommands = (program: Command, io: CliIo, exit: Exit): void => {
  registerBodyCommands(program, io, exit);
  program
    .command('capture')
    .description('capture an entry from a template')
    .requiredOption('--title <title>', 'entry title')
    .option(
      '--template <name>',
      'template under .ofl/templates/, or a plugin one as <plugin>/<name> (default: default)',
    )
    .option('--var <name=value>', 'template variable (repeatable)', parseVar)
    .option('--path <path>', 'output path relative to the vault root (must fall under include)')
    .option('--body-file <file>', `${BODY_HELP}; goes where the template says {{body}}, else last`)
    .option('--in <vault>', IN_HELP)
    .action(
      async (
        opts: {
          title: string;
          template?: string;
          var?: Record<string, string>;
          path?: string;
          bodyFile?: string;
          in?: string;
        },
        cmd: Command,
      ) => {
        const ctx = contextFor(io, cmd);
        exit(
          await emit(
            ctx,
            inScopeWithPlugins(ctx, async (scope, registry) => {
              const vault = writeTarget(ctx, scope, opts.in);
              if (!vault.ok) return vault;
              const body =
                opts.bodyFile === undefined ? undefined : await bodyFrom(io, ctx, opts.bodyFile);
              if (body && !body.ok) return body;
              const created = await captureEntry(
                ctx.deps,
                vault.value,
                {
                  title: opts.title,
                  ...(opts.template !== undefined && { template: opts.template }),
                  ...(opts.var !== undefined && { variables: opts.var }),
                  ...(opts.path !== undefined && { path: opts.path }),
                  ...(body && { body: body.value }),
                },
                registry.templates(),
              );
              if (!created.ok) return created;
              return ok({ vault: vault.value.config.name, note: created.value });
            }),
            ({ note }) => `Created ${note.id} at ${note.path}`,
            ({ vault, note }) => ({ vault, ...entryToJson(note) }),
          ),
        );
      },
    );

  program
    .command('list')
    .description('list notes in the scope')
    .option('--unidentified', 'only files without an id')
    .option('--unverified', 'only what an agent saved and no person has verified yet')
    .option('--tag <tag>', 'only notes carrying this tag')
    .option('--date <date>', 'only notes bound to a date: YYYY-MM-DD or FROM..TO')
    .action(async (opts: ListOptions, cmd: Command) => {
      const ctx = contextFor(io, cmd);
      exit(
        await emit(
          ctx,
          inScope(ctx, async (scope) => {
            const entries = await listEntries(ctx.deps, scope, {
              ...(opts.unidentified !== undefined && { unidentified: opts.unidentified }),
              ...(opts.unverified !== undefined && { unverified: opts.unverified }),
              ...(opts.tag !== undefined && { tag: opts.tag }),
              ...(opts.date !== undefined && { date: opts.date }),
            });
            if (!entries.ok) return entries;
            return ok({ composite: isComposite(scope), entries: entries.value });
          }),
          ({ composite, entries }) =>
            entries.length === 0
              ? 'No notes found.'
              : table(
                  entries.map((e) => (composite ? [e.vault, ...summaryRow(e)] : summaryRow(e))),
                ),
          ({ entries }) => ({ entries }),
        ),
      );
    });

  program
    .command('show')
    .description('show a note by id, title or alias')
    .argument('<query>', 'note id, title or alias')
    .option('--raw', 'print the file exactly as stored')
    .option('--at <rev>', 'show the note as it was at this revision (id or prefix)')
    .action(async (query: string, opts: { raw?: boolean; at?: string }, cmd: Command) => {
      const ctx = contextFor(io, cmd);
      exit(
        await emit(
          ctx,
          inScopeWithPlugins(ctx, async (scope, registry): Promise<Result<Shown, AppError>> => {
            const composite = isComposite(scope);
            if (opts.at !== undefined) {
              const historical = await readRevision(ctx.deps, scope, { query }, opts.at);
              if (!historical.ok) return historical;
              const { vault, entry, revision } = historical.value;
              return ok({
                composite,
                fields: fieldsOf(registry, entry),
                vault,
                note: entry,
                revision,
              });
            }
            const located = await showEntry(ctx.deps, scope, query);
            if (!located.ok) return located;
            const { vault, note } = located.value;
            return ok({ composite, fields: fieldsOf(registry, note), vault, note });
          }),
          ({ composite, fields, vault, note, revision }) =>
            showText(vault.config.name, note, fields, opts.raw ?? false, composite, revision),
          ({ fields, vault, note, revision }) => ({
            vault: vault.config.name,
            ...(revision && { revision }),
            ...entryToJson(note),
            ...(fields && { declaredFields: fields }),
          }),
        ),
      );
    });

  program
    .command('edit')
    .description('open a note in the external editor (vault `editor:`, else $VISUAL/$EDITOR)')
    .argument('<query>', 'note id, title or alias')
    .action(async (query: string, _opts: unknown, cmd: Command) => {
      const ctx = contextFor(io, cmd);
      exit(
        await emit(
          ctx,
          inScope(ctx, async (scope) => {
            const located = await showEntry(ctx.deps, scope, query);
            if (!located.ok) return located;
            const { vault, note } = located.value;
            // The editor writes the file itself, past every check a write through `ofl` gets.
            const allowed = await ctx.deps.agent?.authorize(vault.root, 'edit');
            if (allowed && !allowed.ok) return allowed;
            const command = vault.config.editor;
            const edited = await io.editor.open(
              absoluteEntryPath(vault.root, note.path),
              command === undefined ? {} : { command },
            );
            if (!edited.ok) return edited;
            return ok({ vault: vault.config.name, path: note.path });
          }),
          ({ path }) => `Edited ${path}`,
        ),
      );
    });

  program
    .command('adopt')
    .description('assign an id to Markdown files that have none')
    .argument('<paths...>', 'vault-relative file paths')
    .option('--type <type>', 'note type for {type} identity formats (frontmatter "type" wins)')
    .option('--in <vault>', IN_HELP)
    .action(async (paths: string[], opts: { type?: string; in?: string }, cmd: Command) => {
      const ctx = contextFor(io, cmd);
      exit(
        await emit(
          ctx,
          inScope(ctx, async (scope) => {
            const vault = writeTarget(ctx, scope, opts.in);
            if (!vault.ok) return vault;
            const adopted: AdoptedEntry[] = [];
            for (const path of paths) {
              const result = await adoptEntry(ctx.deps, vault.value, {
                path,
                ...(opts.type !== undefined && { type: opts.type }),
              });
              if (!result.ok) return result;
              adopted.push(result.value);
            }
            return ok({ vault: vault.value.config.name, adopted });
          }),
          ({ adopted }) => adopted.map((a) => `Adopted ${a.path} -> ${a.id}`).join('\n'),
        ),
      );
    });

  program
    .command('classify')
    .description('file an entry under a type, or clear it back to the inbox')
    .argument('<query>', 'entry id, title or alias')
    .argument('[type]', 'the type to file it under (omit with --clear)')
    .option('--clear', 'remove the type, returning the entry to the inbox')
    .option('--dry-run', 'print the change as a diff and write nothing')
    .action(
      async (
        query: string,
        type: string | undefined,
        opts: { clear?: boolean; dryRun?: boolean },
        cmd: Command,
      ) => {
        const ctx = contextFor(io, cmd);
        exit(
          await emit(
            ctx,
            inScope(ctx, (scope) =>
              classifyEntry(ctx.deps, scope, {
                query,
                ...(type !== undefined && { type }),
                ...(opts.clear !== undefined && { clear: opts.clear }),
                ...(opts.dryRun !== undefined && { dryRun: opts.dryRun }),
              }),
            ),
            mutationText,
          ),
        );
      },
    );

  program
    .command('delete')
    .description('delete a note, recording the removal in a versioned vault')
    .argument('<query>', 'note id, title or alias')
    .option('--force', 'delete even when other notes link to it, leaving those links dangling')
    .option(
      '-m, --message <message>',
      'revision message, recorded as "note: <message>" (default: "note: delete <title>")',
    )
    .action(async (query: string, opts: { force?: boolean; message?: string }, cmd: Command) => {
      const ctx = contextFor(io, cmd);
      exit(
        await emit(
          ctx,
          inScope(ctx, (scope) =>
            deleteEntry(
              ctx.deps,
              scope,
              { query },
              {
                ...(opts.force !== undefined && { force: opts.force }),
                ...(opts.message !== undefined && { message: opts.message }),
              },
            ),
          ),
          deleteText,
          (deleted) => ({
            vault: deleted.vault.config.name,
            path: deleted.entry.path,
            ...(isEntry(deleted.entry) && { id: deleted.entry.id }),
            record:
              deleted.record.kind === 'recorded'
                ? { kind: 'recorded', revision: deleted.record.revision }
                : deleted.record,
            referrers: deleted.referrers,
          }),
        ),
      );
    });
};
