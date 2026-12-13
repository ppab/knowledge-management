import type { Command } from 'commander';
import type { EntryPlugin } from '../../../application/plugin/plugin.js';
import { settingsFor } from '../../../application/config/settings.js';
import type { Destination } from '../../../application/publishing/destination.js';
import { builtinDestinations } from '../../../application/publishing/destinations/index.js';
import { ok } from '../../../domain/result.js';
import { firstPartyPlugins } from '../../../plugins/index.js';
import type { Exit } from '../commands.js';
import { contextFor, currentScope, registryFor, type CliIo } from '../context.js';
import { emit, EXIT_CODES } from '../output.js';

/*
 * What an agent reads instead of this repository's docs: every command as commander knows it,
 * the exit codes, the plugins with what they declare, the settings a vault has (`config set`) and
 * the starter templates (`init --templates`). Enablement depends on the scope, so
 * it is reported when a scope can be loaded and left out otherwise.
 */

interface CommandDescription {
  readonly name: string;
  readonly description: string;
  readonly args: readonly { name: string; description: string; required: boolean }[];
  readonly options: readonly { flags: string; description: string }[];
  readonly commands: readonly CommandDescription[];
}

const describeCommand = (command: Command): CommandDescription => ({
  name: command.name(),
  description: command.description(),
  args: command.registeredArguments.map((a) => ({
    name: a.name(),
    description: a.description,
    required: a.required,
  })),
  options: command.options
    .filter((o) => !o.hidden)
    .map((o) => ({ flags: o.flags, description: o.description })),
  commands: command.commands.map(describeCommand),
});

const describeDestination = (d: Destination) => ({
  kind: d.kind,
  description: d.description,
  options: d.options().map((o) => ({
    name: o.name,
    type: o.type,
    ...(o.values !== undefined && { values: o.values }),
    ...(o.default !== undefined && { default: o.default }),
    ...(o.required === true && { required: true }),
    ...(o.description !== undefined && { description: o.description }),
  })),
});

const describePlugin = (plugin: EntryPlugin, enabled: boolean | undefined) => ({
  name: plugin.name,
  description: plugin.description,
  ...(enabled !== undefined && { enabled }),
  types: plugin.types,
  fields: plugin.fields,
  templates: Object.keys(plugin.templates ?? {}).map((name) => `${plugin.name}/${name}`),
  commands: (plugin.commands ?? []).map((c) => ({
    name: `${plugin.name} ${c.name}`,
    description: c.description,
    args: c.args ?? [],
    options: c.options ?? [],
  })),
  checks: (plugin.checks ?? []).map((c) => ({
    kind: `${plugin.name}:${c.kind}`,
    description: c.description,
  })),
  panels: (plugin.panels ?? []).map((p) => ({
    id: p.id,
    title: p.title,
    placement: p.placement,
    ...(p.chord !== undefined && { chord: p.chord }),
    actions: (p.actions ?? []).map((a) => ({ key: a.key, label: a.label })),
  })),
  destinations: (plugin.destinations ?? []).map(describeDestination),
});

export const registerCapabilitiesCommand = (program: Command, io: CliIo, exit: Exit): void => {
  program
    .command('capabilities')
    .description(
      'describe the commands, exit codes, plugins, settings and starter templates this binary offers',
    )
    .action(async (_opts: unknown, cmd: Command) => {
      const ctx = contextFor(io, cmd);
      exit(
        await emit(
          ctx,
          async () => {
            const scope = await currentScope(ctx);
            const registry = scope.ok ? registryFor(scope.value) : undefined;
            if (registry && !registry.ok) return registry;
            const enabledNames = new Set(registry?.value.plugins.map((p) => p.name));
            const starters = await ctx.deps.starters.list();
            if (!starters.ok) return starters;
            return ok({
              version: program.version() ?? '',
              commands: program.commands.map(describeCommand),
              exitCodes: EXIT_CODES,
              destinations: builtinDestinations.map(describeDestination),
              plugins: firstPartyPlugins.map((p) =>
                describePlugin(p, registry ? enabledNames.has(p.name) : undefined),
              ),
              settings: settingsFor(undefined, firstPartyPlugins),
              starterTemplates: starters.value.map(({ name, description }) => ({
                name,
                description,
              })),
            });
          },
          (caps) =>
            [
              'commands:',
              ...caps.commands.map((c) => `  ${c.name}  ${c.description}`),
              'plugins:',
              ...caps.plugins.map(
                (p) =>
                  `  ${p.name}  ${p.description}${p.enabled === undefined ? '' : p.enabled ? ' [enabled]' : ' [disabled]'}`,
              ),
              'settings:',
              ...caps.settings.map((s) => `  ${s.key}  ${s.description}`),
              'starter templates:',
              ...caps.starterTemplates.map((t) => `  ${t.name}  ${t.description}`),
            ].join('\n'),
        ),
      );
    });
};
