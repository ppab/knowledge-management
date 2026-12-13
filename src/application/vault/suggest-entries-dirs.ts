import { includeFor } from './vault.js';
import type { AppDeps, DirectorySurvey } from '../ports.js';

/*
 * Where a new vault could keep its entries: a directory of its own, the whole directory the vault
 * is made in, or a directory that already holds Markdown.
 */

/** A dedicated directory, offered whether or not it is there yet. */
const NOTES = 'notes';
/** Counts stop being of interest here; more than this is shown as this many and a plus. */
const COUNT_LIMIT = 1000;

export interface EntriesDirOption {
  /** What `InitVaultInput.entriesDir` takes; `.` is the whole directory. */
  readonly dir: string;
  readonly exists: boolean;
  /** Markdown files that would become entries; absent when the directory could not be read. */
  readonly markdown?: number;
  /** `markdown` is a lower bound. */
  readonly more: boolean;
}

export interface EntriesDirSuggestions {
  readonly options: readonly EntriesDirOption[];
  /** The `dir` of the option to start from. */
  readonly preselected: string;
}

/** A glob would read these as a pattern, and the directory's own files might not match it. */
const GLOB_SYNTAX = /[*?[\]{}()|]|^!/;

/** What is wrong with a directory someone typed; `null` when a vault can keep its entries there. */
export const entriesDirProblem = (dir: string): string | null => {
  if (dir.trim() === '') return 'Type a directory, or . for the whole one';
  const include = includeFor(dir);
  if (!include.ok) return include.error.message;
  return GLOB_SYNTAX.test(dir.trim())
    ? 'The name must not have any of * ? [ ] { } ( ) | or start with !'
    : null;
};

/** Whether a directory's name, written into `include`, still means that directory. */
const usable = (name: string): boolean => {
  const include = includeFor(name);
  return entriesDirProblem(name) === null && include.ok && include.value?.[0] === `${name}/**/*.md`;
};

const counted = (markdown: number, partial: boolean) => ({
  markdown: Math.min(markdown, COUNT_LIMIT),
  more: partial || markdown > COUNT_LIMIT,
});

/**
 * The options for what a survey found, `null` when there is none. The whole directory is the one to
 * start from only where it is empty or all Markdown: anything else may be a large tree, and slow
 * to index.
 */
export const entriesDirsFor = (survey: DirectorySurvey | null): EntriesDirSuggestions => {
  if (!survey) {
    return {
      options: [
        { dir: NOTES, exists: false, more: false },
        { dir: '.', exists: true, more: false },
      ],
      preselected: NOTES,
    };
  }
  const notes = survey.directories.find(({ name }) => name === NOTES);
  return {
    options: [
      {
        dir: NOTES,
        exists: notes !== undefined,
        ...counted(notes?.markdown ?? 0, notes?.partial ?? false),
      },
      { dir: '.', exists: true, ...counted(survey.markdown, survey.partial) },
      ...survey.directories
        .filter(({ name, markdown }) => name !== NOTES && markdown > 0 && usable(name))
        .map(({ name, markdown, partial }) => ({
          dir: name,
          exists: true,
          ...counted(markdown, partial),
        })),
    ],
    preselected: survey.others || survey.partial ? NOTES : '.',
  };
};

/** Never fails: a directory that cannot be read still gets the two options that need no look. */
export const suggestEntriesDirs = async (
  deps: Pick<AppDeps, 'vaults'>,
  dir: string,
): Promise<EntriesDirSuggestions> => {
  const survey = await deps.vaults.survey(dir);
  return entriesDirsFor(survey.ok ? survey.value : null);
};
