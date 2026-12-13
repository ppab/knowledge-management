import { Box, Text, useApp, useInput, useWindowSize } from 'ink';
import { useEffect, useRef, useState } from 'react';
import { settingsFor, type SettingSpec } from '../../../application/config/settings.js';
import { settingProblem } from '../../../application/config/update-settings.js';
import type { EntryPlugin } from '../../../application/plugin/plugin.js';
import type { StarterTemplate } from '../../../application/templates/starters.js';
import {
  setUpReport,
  setUpVault,
  type SetUpVaultInput,
} from '../../../application/vault/set-up-vault.js';
import {
  entriesDirProblem,
  entriesDirsFor,
  suggestEntriesDirs,
  type EntriesDirOption,
  type EntriesDirSuggestions,
} from '../../../application/vault/suggest-entries-dirs.js';
import { lastSegment } from '../../../application/vault/vault.js';
import { failureReason, unavailable, type AppError } from '../../../domain/errors.js';
import type { IdentityConfig } from '../../../domain/identity/identity.js';
import { VAULT_DIR } from '../../../domain/vault/vault.js';
import { wrapLines } from '../cells.js';
import { isDown, isUp } from '../keys.js';
import { clamp } from '../model.js';
import { EnumField } from '../components/form/EnumField.js';
import { FieldDialog, useFieldRoom } from '../components/form/FieldDialog.js';
import { MultiSelect, type SelectItem } from '../components/form/MultiSelect.js';
import { TextField } from '../components/form/TextField.js';
import { Frame, useBodyHeight, type Hint } from '../components/Frame.js';
import { TuiContext, useTui, type StatusMessage, type TuiServices } from '../context.js';
import { starterItems } from './starters-flow.js';

/*
 * Making a vault: one question at a time, then a review. It runs before there is a scope, as an Ink
 * root of its own (see `runTui`), and ends by unmounting itself. Each step is one form widget that
 * has the keyboard; going back keeps what each one held. Nothing is written before the review is
 * confirmed. What could not be added to the vault is shown before it is opened.
 */

type Step =
  | 'name'
  | 'entriesDir'
  /** The directory typed in, when none of those suggested was chosen. */
  | 'otherDir'
  | 'strategy'
  /** Asked under the `formatted` strategy. */
  | 'format'
  | 'plugins'
  | 'templates'
  /** Asked when the directory is in no repository. */
  | 'git'
  | 'review';

/** Two questions on one subject count as one step. */
const PART_OF: Partial<Record<Step, Step>> = { otherDir: 'entriesDir', format: 'strategy' };

/** Steps where every letter is text. */
const TYPING: readonly Step[] = ['name', 'otherDir', 'format'];

/** The choice that asks for a directory; no directory is called this. */
const OTHER = '';

interface Answers {
  readonly name: string;
  /** Absent until the suggestions are known and one is chosen. */
  readonly entriesDir?: string | undefined;
  readonly otherDir: string;
  readonly strategy: string;
  readonly format: string;
  readonly plugins: readonly string[];
  readonly templates: readonly string[];
  readonly git: boolean;
}

/** What the questions depend on, looked up while the first one is being answered. */
interface Facts {
  readonly dirs: EntriesDirSuggestions;
  readonly askGit: boolean;
  readonly starters: readonly StarterTemplate[];
  /** Templates already in an `.ofl/` without a configuration. */
  readonly files: readonly string[];
}

const NO_FACTS: Facts = { dirs: entriesDirsFor(null), askGit: false, starters: [], files: [] };

const lookUp = async ({ deps }: TuiServices, dir: string): Promise<Facts> => {
  const [dirs, versioned, starters, files] = await Promise.all([
    suggestEntriesDirs(deps, dir),
    deps.revisions.isRepository(dir),
    deps.starters.list(),
    deps.templates.templateFiles(dir),
  ]);
  return {
    dirs,
    // Without an answer (git is not installed, say) there is nothing to offer.
    askGit: versioned.ok && !versioned.value,
    starters: starters.ok ? starters.value : [],
    files: files.ok ? files.value : [],
  };
};

/** The steps the answers so far lead through. */
const stepsFor = ({ entriesDir, strategy }: Answers, facts: Facts | null): readonly Step[] => [
  'name',
  'entriesDir',
  ...(entriesDir === OTHER ? (['otherDir'] as const) : []),
  'strategy',
  ...(strategy === 'formatted' ? (['format'] as const) : []),
  'plugins',
  'templates',
  ...(facts?.askGit === true ? (['git'] as const) : []),
  'review',
];

const chosenDir = ({ entriesDir, otherDir }: Answers): string =>
  entriesDir === undefined || entriesDir === OTHER ? otherDir : entriesDir;

const identityOf = ({ strategy, format }: Answers): IdentityConfig =>
  strategy === 'formatted'
    ? { strategy, format }
    : { strategy: strategy === 'uuidv7' ? 'uuidv7' : 'ulid' };

const dirRow = ({ dir, exists, markdown, more }: EntriesDirOption): readonly [string, string] => {
  const count =
    markdown === undefined || (markdown === 0 && more)
      ? ''
      : `${String(markdown)}${more ? '+' : ''} file${markdown === 1 && !more ? '' : 's'}`;
  return [dir === '.' ? '. (everything)' : `${dir}/`, exists ? count : 'new directory'];
};

const STRATEGY_NOTES: Readonly<Record<string, string>> = {
  ulid: 'sorts by time, 26 characters',
  uuidv7: 'a UUID that sorts by time',
  formatted: 'a format of your own',
};

/** Templates that need no copying: they come with the plugins chosen. */
const includedTemplates = (
  plugins: readonly EntryPlugin[],
  chosen: readonly string[],
): readonly SelectItem[] =>
  plugins
    .filter(({ name }) => chosen.includes(name))
    .flatMap(({ name, templates }) =>
      Object.keys(templates ?? {}).map((template) => ({
        id: `${name}/${template}`,
        present: `included with ${name}`,
      })),
    );

/** The system's reason goes first: the message names the directory, which the review shows anyway. */
const refusal = (error: AppError): string =>
  error.details?.cause === undefined
    ? error.message
    : failureReason({ ...error, message: 'Not created' });

/**
 * Values as at most `height` rows, when there is one for each: the longest give up theirs first,
 * and end in a row that is cut.
 */
const fitValues = (
  values: readonly string[],
  width: number,
  height: number,
): readonly (readonly string[])[] => {
  const fitted = values.map((value) => wrapLines(value, width));
  for (let spare = height - fitted.flat().length; spare < 0; spare += 1) {
    const longest = fitted.reduce((a, b) => (b.length > a.length ? b : a));
    if (longest.length < 2) break;
    longest.push(longest.splice(-2).join(' '));
  }
  return fitted;
};

/** The answers once more, and the one key that acts on them. */
const Review = ({
  rows,
  message,
  error,
  height,
  onConfirm,
  onBack,
}: {
  readonly rows: readonly (readonly [label: string, value: string])[];
  readonly message: string;
  readonly error: string | null;
  readonly height: number;
  readonly onConfirm: () => void;
  readonly onBack: () => void;
}) => {
  const { columns } = useWindowSize();
  const labels = Math.max(...rows.map(([label]) => label.length)) + 2;
  const width = Math.max(1, columns - 4 - labels);
  const values = rows.map(([, value]) => value);
  const room = useFieldRoom(height, {
    hintRows: 1,
    bodyRows: values.flatMap((value) => wrapLines(value, width)).length,
    messages: [error ?? message],
  });
  const lines = fitValues(values, width, room.body).flatMap((value, row) =>
    value.map((line, i) => [i === 0 ? (rows[row]?.[0] ?? '') : '', line] as const),
  );
  useInput((input, key) => {
    if (key.escape) onBack();
    else if (key.return || input === 'y') onConfirm();
  });
  return (
    <FieldDialog
      title="Create this vault?"
      room={room}
      message={message}
      error={error}
      hints={[
        [
          ['Enter', 'create'],
          ['Esc', 'back'],
        ],
      ]}
    >
      <Box flexDirection="column">
        {lines.slice(0, room.body).map(([label, line], i) => (
          <Text key={i} wrap="truncate">
            <Text dimColor>{label.padEnd(labels)}</Text>
            {line}
          </Text>
        ))}
      </Box>
    </FieldDialog>
  );
};

/** The vault is there, but not all that was asked for. */
const Shortfall = ({
  failures,
  message,
  height,
  onOpen,
}: {
  readonly failures: readonly string[];
  readonly message: string;
  readonly height: number;
  readonly onOpen: () => void;
}) => {
  const { theme } = useTui();
  const { columns } = useWindowSize();
  const [top, setTop] = useState(0);
  const lines = failures.flatMap((failure) => wrapLines(failure, Math.max(1, columns - 4), '  '));
  const room = useFieldRoom(height, {
    hintRows: 1,
    bodyRows: lines.length,
    messages: [message],
  });
  const last = Math.max(0, lines.length - room.body);
  const start = clamp(top, last);
  useInput((input, key) => {
    if (key.return) onOpen();
    else if (isDown(input, key)) setTop(clamp(start + 1, last));
    else if (isUp(input, key)) setTop(clamp(start - 1, last));
  });
  return (
    <FieldDialog
      title="Created, but not all of it"
      room={room}
      message={message}
      hints={[
        [
          ['Enter', 'open'],
          ...(last > 0
            ? [['j/k', `scroll ${String(start + 1)}/${String(last + 1)}`] as const]
            : []),
        ],
      ]}
    >
      <Box flexDirection="column">
        {lines.slice(start, start + room.body).map((line, i) => (
          <Text key={i} {...theme.paint('error')} wrap="truncate">
            {line}
          </Text>
        ))}
      </Box>
    </FieldDialog>
  );
};

export interface SetupProps {
  /** Over a scope without vaults. */
  readonly services: TuiServices;
  /** The directory that becomes the vault, absolute. */
  readonly dir: string;
  /** Called right before this ends when the new vault is to be opened, and not otherwise. */
  readonly onCreated: (status: StatusMessage) => void;
}

const Questions = ({ services, dir, onCreated }: SetupProps) => {
  const { deps, plugins } = services;
  const { exit } = useApp();
  const height = useBodyHeight();
  const [facts, setFacts] = useState<Facts | null>(null);
  const [step, setStep] = useState<Step>('name');
  const [answers, setAnswers] = useState<Answers>({
    name: lastSegment(dir),
    otherDir: '',
    strategy: 'ulid',
    format: '{vault}-{date}-{ulid}',
    plugins: [],
    templates: [],
    git: true,
  });
  const [error, setError] = useState<AppError | null>(null);
  const [creating, setCreating] = useState(false);
  /** Set when something could not be added to the vault, which is there by then. */
  const [report, setReport] = useState<ReturnType<typeof setUpReport> | null>(null);
  /** Set from the keypress on, before the render that takes the review away. */
  const busy = useRef(false);

  useEffect(() => {
    let live = true;
    lookUp(services, dir)
      .catch(() => NO_FACTS)
      .then(
        (found) => {
          if (live) setFacts(found);
        },
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, [services, dir]);

  // The widgets have no use for `q`. This also keeps the terminal in raw mode between two of them.
  useInput((input, key) => {
    if (input === 'q' && !key.ctrl && !creating && !TYPING.includes(step)) exit();
  });

  const steps = stepsFor(answers, facts);
  const forward = (patch: Partial<Answers>) => {
    const next = { ...answers, ...patch };
    const path = stepsFor(next, facts);
    setAnswers(next);
    setStep(path[path.indexOf(step) + 1] ?? 'review');
  };
  const back = (patch: Partial<Answers> = {}) => {
    const previous = steps[steps.indexOf(step) - 1];
    if (!previous) {
      exit();
      return;
    }
    setAnswers({ ...answers, ...patch });
    setError(null);
    setStep(previous);
  };

  const open = (text: string) => {
    onCreated({ text, level: 'info' });
    exit();
  };

  const create = () => {
    if (busy.current) return;
    busy.current = true;
    setCreating(true);
    const input: SetUpVaultInput = {
      dir,
      name: answers.name,
      entriesDir: chosenDir(answers),
      identity: identityOf(answers),
      plugins: answers.plugins,
      templates: answers.templates,
      repository: facts?.askGit === true && answers.git,
    };
    const refuse = (reason: AppError) => {
      busy.current = false;
      setError(reason);
      setCreating(false);
    };
    setUpVault(deps, input, plugins).then(
      (made) => {
        if (!made.ok) {
          refuse(made.error);
          return;
        }
        const done = setUpReport(made.value);
        if (done.failures.length === 0) {
          open(done.text);
          return;
        }
        setReport(done);
        setCreating(false);
      },
      (cause: unknown) => {
        refuse(unavailable('The vault was not created', { cause: String(cause) }));
      },
    );
  };

  const catalog = settingsFor(undefined, plugins);
  const specOf = (key: string): SettingSpec | undefined => catalog.find((s) => s.key === key);
  const problemOf = (key: string) => (text: string) => {
    const spec = specOf(key);
    return spec ? settingProblem(spec, text) : null;
  };
  const labels = { confirmLabel: 'next', cancelLabel: 'back' };

  const view = () => {
    if (report) {
      const { text, failures } = report;
      return (
        <Shortfall
          failures={failures}
          message={text}
          height={height}
          onOpen={() => {
            open(text);
          }}
        />
      );
    }
    switch (step) {
      case 'name':
        return (
          <TextField
            key={step}
            title="Name of the vault"
            description={`There is no vault here yet. This makes one in ${dir}. Nothing is written before the last step.`}
            initial={answers.name}
            height={height}
            problem={problemOf('vault.name')}
            confirmLabel="next"
            onSubmit={(name) => {
              forward({ name });
            }}
            onCancel={() => {
              back();
            }}
          />
        );
      case 'entriesDir': {
        if (!facts) return <Looking onCancel={back} />;
        const { options, preselected } = facts.dirs;
        return (
          <EnumField
            key={step}
            title="Directory for notes"
            description="New entries go here, and only the Markdown files in it are entries. The numbers count those there are now."
            values={[...options.map((option) => option.dir), OTHER]}
            initial={answers.entriesDir ?? preselected}
            rowOf={(value) => {
              const option = options.find((o) => o.dir === value);
              return option ? dirRow(option) : ['other…', 'type a path'];
            }}
            height={height}
            {...labels}
            onSubmit={(entriesDir) => {
              forward({ entriesDir });
            }}
            onCancel={(entriesDir) => {
              back({ entriesDir });
            }}
          />
        );
      }
      case 'otherDir':
        return (
          <TextField
            key={step}
            title="Directory for notes"
            description="A path inside the vault, such as docs/notes. It is created if it is not there."
            initial={answers.otherDir}
            height={height}
            problem={entriesDirProblem}
            {...labels}
            onSubmit={(otherDir) => {
              forward({ otherDir });
            }}
            onCancel={(otherDir) => {
              back({ otherDir });
            }}
          />
        );
      case 'strategy': {
        const spec = specOf('identity.strategy');
        return (
          <EnumField
            key={step}
            title="Ids of entries"
            description={spec?.description ?? ''}
            values={spec?.values ?? []}
            initial={answers.strategy}
            rowOf={(value) => [value, STRATEGY_NOTES[value] ?? '']}
            height={height}
            {...labels}
            onSubmit={(strategy) => {
              forward({ strategy });
            }}
            onCancel={(strategy = answers.strategy) => {
              back({ strategy });
            }}
          />
        );
      }
      case 'format':
        return (
          <TextField
            key={step}
            title="Format of the ids"
            description={specOf('identity.format')?.description ?? ''}
            initial={answers.format}
            height={height}
            problem={problemOf('identity.format')}
            {...labels}
            onSubmit={(format) => {
              forward({ format });
            }}
            onCancel={(format) => {
              back({ format });
            }}
          />
        );
      case 'plugins':
        return (
          <MultiSelect
            key={step}
            title="Plugins"
            items={plugins.map(({ name, description }) => ({ id: name, description }))}
            initial={answers.plugins}
            height={height}
            empty="There are no plugins."
            {...labels}
            onSubmit={(chosen) => {
              forward({ plugins: chosen });
            }}
            onCancel={(chosen) => {
              back({ plugins: chosen });
            }}
          />
        );
      case 'templates':
        return (
          <MultiSelect
            key={step}
            title="Starter templates"
            items={[
              ...starterItems(facts?.starters ?? [], facts?.files),
              ...includedTemplates(plugins, answers.plugins),
            ]}
            initial={answers.templates}
            height={height}
            empty="There are no starter templates."
            {...labels}
            onSubmit={(templates) => {
              forward({ templates });
            }}
            onCancel={(templates) => {
              back({ templates });
            }}
          />
        );
      case 'git':
        return (
          <EnumField
            key={step}
            title="Start a git repository here?"
            description="Snapshots and history need one. Nothing is committed."
            values={['yes', 'no']}
            initial={answers.git ? 'yes' : 'no'}
            rowOf={(value) => [value, value === 'yes' ? 'runs git init' : '']}
            height={height}
            {...labels}
            onSubmit={(value) => {
              forward({ git: value === 'yes' });
            }}
            onCancel={(value) => {
              back({ git: value === 'yes' });
            }}
          />
        );
      case 'review': {
        const entriesDir = chosenDir(answers).replace(/\/+$/, '');
        return (
          <Review
            key={step}
            rows={[
              ['name', answers.name],
              ['notes', entriesDir === '.' ? 'the whole directory' : `${entriesDir}/`],
              ['ids', answers.strategy === 'formatted' ? answers.format : answers.strategy],
              ['plugins', answers.plugins.join(', ') || 'none'],
              ['templates', answers.templates.join(', ') || 'none'],
              ...(facts?.askGit === true
                ? [['git', answers.git ? 'new repository' : 'no repository'] as const]
                : []),
            ]}
            message={`Writes ${VAULT_DIR}/ in ${dir}`}
            error={error && refusal(error)}
            height={height}
            onConfirm={create}
            onBack={back}
          />
        );
      }
    }
  };

  const counted = steps.filter((s) => PART_OF[s] === undefined);
  const position = counted.indexOf(PART_OF[step] ?? step) + 1;
  const hints: readonly Hint[] = creating
    ? [['', 'Creating…']]
    : [[TYPING.includes(step) ? 'Ctrl-C' : 'q', report ? 'quit' : 'quit without a vault']];
  return (
    <Frame
      title="New vault"
      {...(facts && { meta: `step ${String(position)} of ${String(counted.length)}` })}
      hints={hints}
    >
      {creating ? null : view()}
    </Frame>
  );
};

/** The directory is still being looked at; `Esc` need not wait for it. */
const Looking = ({ onCancel }: { readonly onCancel: () => void }) => {
  useInput((_input, key) => {
    if (key.escape) onCancel();
  });
  return <Text dimColor>Looking at the directory…</Text>;
};

const nothing = () => undefined;

export const Setup = (props: SetupProps) => {
  const { rows, columns } = useWindowSize();
  const { exit } = useApp();
  return (
    <TuiContext.Provider
      value={{
        ...props.services,
        revision: 0,
        rows,
        columns,
        status: null,
        notify: nothing,
        report: nothing,
        navigate: nothing,
        quit: exit,
      }}
    >
      <Questions {...props} />
    </TuiContext.Provider>
  );
};
