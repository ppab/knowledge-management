import { Box, Text, useInput } from 'ink';
import { useState } from 'react';
import { configErrorFile, configIssues } from '../../../application/config/issues.js';
import { listVaultTemplates } from '../../../application/templates/list-templates.js';
import { type SeedOutcome } from '../../../application/templates/seed-templates.js';
import { failureReason, type AppError } from '../../../domain/errors.js';
import { ok } from '../../../domain/result.js';
import { availableVaults, resolveWriteTarget, type Scope } from '../../../domain/scope/scope.js';
import { absoluteEntryPath } from '../../../domain/vault/paths.js';
import type { OpenVault } from '../../../domain/vault/vault.js';
import { wrapLines } from '../cells.js';
import { screenChords, useLeader } from '../chords.js';
import { ChoiceDialog, choiceDialogHeight } from '../components/ChoiceDialog.js';
import { Frame, useBodyHeight, type Hint } from '../components/Frame.js';
import { CURSOR_MARK } from '../components/Rows.js';
import { ScrollText, useScrollKeys, type TextLine } from '../components/ScrollText.js';
import {
  configLines,
  configRows,
  STARTERS_ROW,
  TEMPLATE_PREFIX,
  type ConfigLine,
  type ConfigRow,
} from '../config-rows.js';
import { useLoad, useTui } from '../context.js';
import { isBack, isDown, isUp } from '../keys.js';
import { clamp, windowStart, type Screen } from '../model.js';
import { readGrants } from '../../../application/agents/grants.js';
import { useSettingEdit } from './setting-edit.js';
import { useStartersFlow } from './starters-flow.js';

type ConfigScreen = Extract<Screen, { kind: 'config' }>;

/** The vault the screen shows: the picked one, else where a write would go, else the first. */
const shownVault = (scope: Scope, picked: string | undefined, cwd: string) => {
  const open = availableVaults(scope);
  const target = resolveWriteTarget(scope, { cwd });
  return open.find((v) => v.root === picked) ?? (target.ok ? target.value : open[0]);
};

/** A file inside the vault by its vault-relative path, as the header shows it. */
const shortPath = (file: string, vault: OpenVault | undefined): string => {
  const prefix = vault ? absoluteEntryPath(vault.root, '') : '';
  return prefix !== '' && file.startsWith(prefix) ? file.slice(prefix.length) : file;
};

/** The end of a path, which tells files apart, in at most `width` cells; empty when too few. */
const pathEnd = (path: string, width: number): string => {
  if (path.length <= width) return path;
  return width < MIN_PATH_WIDTH ? '' : `…${path.slice(1 - width)}`;
};

const MIN_PATH_WIDTH = 12;

/** A load error as lines: what failed and in which file, then each issue by its key. */
const errorLines = (error: AppError, vault: OpenVault | undefined): TextLine[] => {
  const file = configErrorFile(error);
  const short = file === undefined ? '' : shortPath(file, vault);
  const message =
    file === undefined
      ? error.message
      : error.message.includes(file)
        ? error.message.replace(file, () => short)
        : `${error.message} in ${short}`;
  return [
    { text: message, role: 'error' },
    ...configIssues(error).map(({ path, message }) => ({
      text: `  ${path === undefined ? '' : `${path}: `}${message}`,
    })),
  ];
};

const cell = (text: string, width: number): string =>
  text.length > width ? `${text.slice(0, Math.max(0, width - 1))}…` : text.padEnd(width);

const MARKER_WIDTH = 'edit in file'.length;

/**
 * Headings and rows in three columns: label, value and marker. A long name is cut to leave the
 * values room; a row that is an action is its label alone and takes no part in the columns.
 */
const SettingLines = ({
  lines,
  cursor,
  height,
}: {
  readonly lines: readonly ConfigLine[];
  readonly cursor: number;
  readonly height: number;
}) => {
  const { columns, theme } = useTui();
  const rows = lines.flatMap((line) =>
    line.kind === 'row' && line.row.action === undefined ? [line.row] : [],
  );
  const labelWidth = Math.min(
    Math.max(0, ...rows.map((r) => r.label.length)),
    Math.max(8, Math.floor(columns / 3)),
  );
  const room = columns - CURSOR_MARK.length - labelWidth - MARKER_WIDTH - 4;
  const valueWidth = Math.max(1, Math.min(room, Math.max(0, ...rows.map((r) => r.value.length))));
  const start = windowStart(
    lines.findIndex((line) => line.kind === 'row' && line.index === cursor),
    height,
  );
  return (
    <>
      {lines.slice(start, start + height).map((line) => {
        if (line.kind === 'heading') {
          return (
            <Text key={`# ${line.text}`} bold {...theme.paint('heading')} wrap="truncate">
              {line.text}
            </Text>
          );
        }
        const { row } = line;
        const text =
          row.action === undefined
            ? `${cell(row.label, labelWidth)}  ${cell(row.value, valueWidth)}  `
            : row.label;
        return line.index === cursor ? (
          <Text key={row.key} bold {...theme.paint('accent')} wrap="truncate">
            {CURSOR_MARK}
            {`${text}${row.marker}`}
          </Text>
        ) : (
          <Text key={row.key} wrap="truncate">
            {' '.repeat(CURSOR_MARK.length)}
            {text}
            <Text {...theme.paint('muted')}>{row.marker}</Text>
          </Text>
        );
      })}
    </>
  );
};

/** Every problem line, scrollable, for when the rows leave no room for all of them. */
const ProblemsView = ({
  lines,
  onBack,
}: {
  readonly lines: readonly TextLine[];
  readonly onBack: () => void;
}) => {
  const height = useBodyHeight();
  const [offset, setOffset] = useState(0);
  const scroll = clamp(offset, lines.length - height);
  useScrollKeys(scroll, lines.length, height, setOffset, onBack);
  return (
    <Frame
      title="Config · problems"
      hints={[
        ['j/k', 'scroll'],
        ['Ctrl-d/u', 'half page'],
        ['Esc', 'back'],
      ]}
    >
      <ScrollText lines={lines} scroll={scroll} height={height} empty="" />
    </Frame>
  );
};

/**
 * The configuration of one vault and of the user, read from the settings catalog. `Enter` changes
 * the setting under the cursor (see `useSettingEdit`); `o` opens the file behind the row, for what
 * the screen only summarizes. The runner reloads after either. While that file is not valid the
 * rows keep showing the last configuration that was, under the problems.
 *
 * Starter templates can be added even then (see `useStartersFlow`): that writes new files beside the
 * configuration, never the configuration, so there is nothing in it the copies could lose.
 */
export const ConfigView = ({ screen }: { readonly screen: ConfigScreen }) => {
  const tui = useTui();
  const {
    deps,
    scope,
    registry,
    plugins,
    configError,
    cwd,
    columns,
    revision,
    navigate,
    notify,
    requestEdit,
    report,
  } = tui;
  const [picking, setPicking] = useState(false);
  const [showProblems, setShowProblems] = useState(false);
  const height = useBodyHeight();

  const vaults = availableVaults(scope);
  const vault: OpenVault | undefined = shownVault(scope, screen.vault, cwd);
  const userFile = deps.userConfig.path();
  const user = useLoad(() => deps.userConfig.load(), [revision]);
  const userError = user.state === 'error' ? user.error : null;
  const [seeds, setSeeds] = useState(0);
  /** The starters the last attempt could not add, listed until the next one. */
  const [unseeded, setUnseeded] = useState<SeedOutcome['failed']>([]);
  const listed = useLoad(async () => {
    if (!vault) return ok({ root: '', templates: [] });
    const templates = await listVaultTemplates(deps, registry, vault.root);
    return templates.ok ? ok({ root: vault.root, templates: templates.value }) : templates;
  }, [vault?.root, revision, seeds]);
  // While another vault's list loads, the previous one is not this vault's.
  const templates = listed.value?.root === vault?.root ? listed.value?.templates : undefined;
  const broken = scope.members.flatMap((m) =>
    !m.available && m.error ? [{ root: m.root, error: m.error }] : [],
  );
  const rows = configRows({
    ...(vault && { vault }),
    plugins,
    ...(templates && { templates }),
    broken,
    ...(vault && user.value && { grants: readGrants(vault, user.value) }),
    user: {
      file: userFile,
      config: user.value ?? { scopes: {} },
      ...(userError
        ? { placeholder: 'not valid' }
        : user.value === undefined && { placeholder: 'loading…' }),
    },
  });
  // Rows come and go with a reload, so the key says where the cursor is; its index is for when
  // that row is gone. A template's row is only missing until the list is there.
  const awaited = templates === undefined && screen.row?.startsWith(TEMPLATE_PREFIX) === true;
  const keyed = rows.findIndex((r) => r.key === (awaited ? STARTERS_ROW : screen.row));
  const cursor = keyed >= 0 ? keyed : clamp(screen.cursor, rows.length - 1);
  const row = rows[cursor];

  const update = (patch: Partial<ConfigScreen>) => {
    navigate({ type: 'update', update: (s) => (s.kind === 'config' ? { ...s, ...patch } : s) });
  };

  const moveTo = (index: number) => {
    const next = clamp(index, rows.length - 1);
    const key = rows[next]?.key;
    update({ cursor: next, ...(key !== undefined && { row: key }) });
  };

  /** The user's directory may not exist yet; a vault's always does. */
  const openFile = (file: string) => {
    const command = vault?.config.editor;
    if (file !== userFile) {
      requestEdit(file, command);
      return;
    }
    void deps.userConfig.ensureDir().then((ready) => {
      if (ready.ok) requestEdit(file, command);
      else report(ready.error);
    });
  };

  const problems: TextLine[] = [
    ...(configError
      ? [
          {
            text: 'Still running on the last valid configuration:',
            role: 'warn' as const,
          },
          ...errorLines(configError, vault),
        ]
      : []),
    ...broken.flatMap(({ error }) => errorLines(error, vault)),
    // Under a named scope a broken user file is what failed the reload: say it once.
    ...(userError && userError.message !== configError?.message
      ? errorLines(userError, vault)
      : []),
    ...(listed.state === 'error' ? errorLines(listed.error, vault) : []),
    ...unseeded.map(({ name, error }) => ({
      text: `${name} not added: ${failureReason(error)}`,
      role: 'error' as const,
    })),
  ].flatMap((line) =>
    wrapLines(line.text, Math.max(8, columns), '  ').map((text) => ({ ...line, text })),
  );
  const reading = showProblems && problems.length > 0;
  const edit = useSettingEdit({
    vault,
    editing: rows.find((r) => r.key === screen.editing)?.setting,
    setEditing: (key) => {
      navigate({
        type: 'update',
        update: (s) => {
          if (s.kind !== 'config') return s;
          const { editing: _editing, ...rest } = s;
          return key === undefined ? rest : { ...rest, editing: key };
        },
      });
    },
    height,
  });
  const starters = useStartersFlow({
    height,
    onSeeded: (failed) => {
      setUnseeded(failed);
      setSeeds((n) => n + 1);
    },
  });
  /** The rows have the keyboard: no dialog, full-screen text or write in progress does. */
  const browsing = !picking && !reading && !edit.active && !starters.active;
  const leader = useLeader(screenChords(tui, { back: true, config: false }), browsing);

  const openRow = (target: ConfigRow) => {
    const { setting } = target;
    if (target.action !== undefined) {
      if (!vault) return;
      moveTo(cursor);
      setUnseeded([]);
      starters.start(vault.root);
    } else if (target.noFile !== undefined) notify(target.noFile);
    else if (!setting) notify(`${target.label} is edited in its file: o opens it`);
    else if (setting.spec.readOnly === true) notify(`${setting.spec.key} is read-only`);
    else {
      // The cursor may stand on this row by index alone; after the reload the key finds it.
      moveTo(cursor);
      edit.start(setting);
    }
  };

  useInput(
    (input, key) => {
      if (isBack(input, key)) navigate({ type: 'pop' });
      else if (isDown(input, key)) moveTo(cursor + 1);
      else if (isUp(input, key)) moveTo(cursor - 1);
      else if (key.return && row) openRow(row);
      else if (input === 'g') moveTo(0);
      else if (input === 'G') moveTo(rows.length - 1);
      else if (input === 'o' && row?.file !== undefined) openFile(row.file);
      else if (input === 'o' && row?.noFile !== undefined) notify(row.noFile);
      else if (input === 'v' && vaults.length > 1) setPicking(true);
      else if (input === 'e' && problems.length > 0) setShowProblems(true);
    },
    { isActive: browsing && !leader.pending },
  );

  if (reading) {
    return (
      <ProblemsView
        lines={problems}
        onBack={() => {
          setShowProblems(false);
        }}
      />
    );
  }

  const dialogHeight = picking ? Math.min(height, choiceDialogHeight(vaults.length)) : 0;
  // The rows keep at least half of what the dialog leaves, however much is wrong.
  const room = Math.floor((height - dialogHeight) / 2);
  const shownProblems = problems.slice(0, problems.length > room ? Math.max(0, room - 1) : room);
  const hidden = problems.length - shownProblems.length;
  if (hidden > 0 && room > 0) {
    shownProblems.push({
      text: `… ${String(hidden)} more ${hidden === 1 ? 'line' : 'lines'}: e shows all`,
      role: 'warn',
    });
  }
  const listHeight = height - dialogHeight - shownProblems.length - 1;

  const hints: readonly Hint[] = edit.active
    ? edit.hints
    : starters.active
      ? starters.hints
      : picking
        ? [
            ['j/k', 'move'],
            ['Enter', 'show'],
            ['Esc', 'cancel'],
          ]
        : [
            ['j/k', 'move'],
            ...(row?.action !== undefined
              ? [['Enter', 'add'] as const]
              : row?.setting !== undefined && row.setting.spec.readOnly !== true
                ? [['Enter', 'change'] as const]
                : []),
            ...(row?.file !== undefined ? [['o', 'edit file'] as const] : []),
            ...(problems.length > 0 ? [['e', 'problems'] as const] : []),
            ...(vaults.length > 1 ? [['v', 'vault'] as const] : []),
            ['Space', 'menu'],
            ['Esc', 'back'],
          ];

  const title = `Config${vault ? ` · ${vault.config.name}` : ''}`;
  const path =
    row?.file === undefined ? '' : pathEnd(shortPath(row.file, vault), columns - title.length - 2);
  return (
    <Frame title={title} {...(path !== '' && { meta: path })} hints={hints} overlay={leader.popup}>
      {/* Too tall a body (the leader's menu or an editor above it) is cut at the bottom, not squeezed. */}
      <Box flexDirection="column" flexShrink={0}>
        {edit.view}
        {starters.view}
        {picking && (
          <ChoiceDialog
            title="vault"
            choices={vaults.map((v) => ({ label: v.config.name, detail: v.root }))}
            initial={vaults.findIndex((v) => v.root === vault?.root)}
            height={dialogHeight}
            onCancel={() => {
              setPicking(false);
            }}
            onPick={(index) => {
              const picked = vaults[index];
              setPicking(false);
              setUnseeded([]);
              if (picked) update({ vault: picked.root, cursor: 0, row: 'vault.name' });
            }}
          />
        )}
        {shownProblems.map((line, i) => (
          <Text
            key={i}
            {...(line.role !== undefined && tui.theme.paint(line.role))}
            wrap="truncate"
          >
            {line.text}
          </Text>
        ))}
        {listHeight > 0 && (
          <Box flexDirection="column" height={listHeight} flexShrink={0}>
            <SettingLines lines={configLines(rows)} cursor={cursor} height={listHeight} />
          </Box>
        )}
        {row && (
          <Text dimColor wrap="truncate">
            {row.description}
          </Text>
        )}
      </Box>
    </Frame>
  );
};
