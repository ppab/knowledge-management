import { describe, expect, it } from 'vitest';
import { fixture } from '../../../test/fakes/index.js';
import { unavailable } from '../../domain/errors.js';
import { err } from '../../domain/result.js';
import type { DirectorySurvey } from '../ports.js';
import { entriesDirProblem, entriesDirsFor, suggestEntriesDirs } from './suggest-entries-dirs.js';

const survey = (found: Partial<DirectorySurvey> = {}): DirectorySurvey => ({
  markdown: 0,
  others: false,
  partial: false,
  directories: [],
  ...found,
});
const holding = (name: string, markdown: number, partial = false) => ({ name, markdown, partial });

describe('suggestEntriesDirs', () => {
  it('starts from the whole of an empty directory', async () => {
    expect(await suggestEntriesDirs(fixture().deps, '/fresh')).toEqual({
      options: [
        { dir: 'notes', exists: false, markdown: 0, more: false },
        { dir: '.', exists: true, markdown: 0, more: false },
      ],
      preselected: '.',
    });
  });

  it('starts from the whole of one that holds only Markdown, with its directories', async () => {
    const f = fixture();
    const directories = [holding('empty', 0), holding('journal', 3)];
    f.surveys.set('/md', survey({ markdown: 5, directories }));
    const { options, preselected } = await suggestEntriesDirs(f.deps, '/md');
    expect(preselected).toBe('.');
    expect(options.map(({ dir, markdown }) => [dir, markdown])).toEqual([
      ['notes', 0],
      ['.', 5],
      ['journal', 3],
    ]);
  });

  it('starts from notes/ where there are other files, or may be', () => {
    const directories = [holding('docs', 2), holding('notes', 4)];
    const mixed = entriesDirsFor(survey({ markdown: 7, others: true, directories }));
    expect(mixed.preselected).toBe('notes');
    expect(mixed.options).toEqual([
      { dir: 'notes', exists: true, markdown: 4, more: false },
      { dir: '.', exists: true, markdown: 7, more: false },
      { dir: 'docs', exists: true, markdown: 2, more: false },
    ]);
    expect(entriesDirsFor(survey({ markdown: 7, partial: true })).preselected).toBe('notes');
  });

  it('gives a bound for what was not counted to the end', () => {
    const directories = [holding('a', 12, true), holding('b', 1000), holding('c', 1001)];
    const { options } = entriesDirsFor(survey({ markdown: 2013, partial: true, directories }));
    expect(options.slice(1)).toMatchObject([
      { dir: '.', markdown: 1000, more: true },
      { dir: 'a', markdown: 12, more: true },
      { dir: 'b', markdown: 1000, more: false },
      { dir: 'c', markdown: 1000, more: true },
    ]);
  });

  it('knows notes/ is there when it could not be looked into', () => {
    const { options } = entriesDirsFor(
      survey({ partial: true, directories: [holding('notes', 0, true)] }),
    );
    expect(options[0]).toEqual({ dir: 'notes', exists: true, markdown: 0, more: true });
  });

  it('leaves out a directory no glob would find', () => {
    const directories = ['a b', 'a*', 'old (1)', '!x', 'a\\b'].map((name) => holding(name, 1));
    const { options } = entriesDirsFor(survey({ directories }));
    expect(options.map(({ dir }) => dir)).toEqual(['notes', '.', 'a b']);
  });

  it('still answers for a directory that cannot be read', async () => {
    const f = fixture();
    Object.assign(f.deps.vaults, { survey: () => Promise.resolve(err(unavailable('no'))) });
    expect(await suggestEntriesDirs(f.deps, '/x')).toEqual({
      options: [
        { dir: 'notes', exists: false, more: false },
        { dir: '.', exists: true, more: false },
      ],
      preselected: 'notes',
    });
  });
});

describe('entriesDirProblem', () => {
  it.each(['docs/notes/', '.', ' a b ', 'docs\\notes', 'a/../b'])('takes %j', (dir) => {
    expect(entriesDirProblem(dir)).toBeNull();
  });
  it.each([
    ['', 'Type a directory'],
    ['../up', 'escapes'],
    ['/abs', 'relative'],
    ['.ofl/x', '.ofl/'],
    ['a/*', 'must not have'],
  ])('refuses %j', (dir, reason) => {
    expect(entriesDirProblem(dir)).toContain(reason);
  });
});
