import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { unwrap } from '../../domain/result.js';
import { surveyDirectory } from './survey.js';

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'notes-survey-'));
});
afterEach(() => rm(root, { recursive: true, force: true }));

const put = async (...paths: string[]) => {
  for (const path of paths) {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), '');
  }
};

describe('surveyDirectory', () => {
  it('finds nothing in an empty directory, hidden files and node_modules aside', async () => {
    await put('.git/a.md', '.gitignore', 'node_modules/x/README.md');
    expect(unwrap(await surveyDirectory(root))).toEqual({
      markdown: 0,
      others: false,
      partial: false,
      directories: [],
    });
  });

  it('counts Markdown in all and per top-level directory', async () => {
    await put('a.md', 'docs/b.md', 'docs/deep/c.md', 'docs/node_modules/d.md', 'empty/.x');
    expect(unwrap(await surveyDirectory(root))).toEqual({
      markdown: 3,
      others: false,
      partial: false,
      directories: [
        { name: 'docs', markdown: 2, partial: false },
        { name: 'empty', markdown: 0, partial: false },
      ],
    });
    await put('docs/deep/pic.png');
    expect(unwrap(await surveyDirectory(root)).others).toBe(true);
  });

  it('does not follow a link to a directory, a loop included', async () => {
    await put('docs/a.md', 'real.md');
    await symlink(root, join(root, 'docs', 'loop'));
    await symlink(join(root, 'docs'), join(root, 'notes'));
    await symlink(join(root, 'real.md'), join(root, 'alias.md'));
    await symlink(join(root, 'gone'), join(root, 'dangling'));
    expect(unwrap(await surveyDirectory(root))).toEqual({
      markdown: 3,
      others: false,
      partial: true,
      directories: [
        { name: 'docs', markdown: 1, partial: true },
        { name: 'notes', markdown: 0, partial: true },
      ],
    });
  });

  it('stops at its bounds and says what it did not see to the end', async () => {
    await put('a/1.md', 'a/2.md', 'a/3.md', 'b/1.md', 'c/x/y/1.md');
    const few = unwrap(await surveyDirectory(root, { entries: 4 }));
    expect(few.partial).toBe(true);
    expect(few.directories.map(({ name }) => name)).toEqual(['a', 'b', 'c']);
    expect(few.markdown).toBeLessThanOrEqual(1);

    const shallow = unwrap(await surveyDirectory(root, { depth: 2 }));
    expect(shallow).toMatchObject({ markdown: 4, partial: true });
    expect(shallow.directories).toEqual([
      { name: 'a', markdown: 3, partial: false },
      { name: 'b', markdown: 1, partial: false },
      { name: 'c', markdown: 0, partial: true },
    ]);
  });

  it('passes over a directory it may not read, but not over the one asked for', async () => {
    await put('open/a.md', 'shut/b.md');
    await chmod(join(root, 'shut'), 0o000);
    try {
      expect(unwrap(await surveyDirectory(root)).directories).toEqual([
        { name: 'open', markdown: 1, partial: false },
        { name: 'shut', markdown: 0, partial: true },
      ]);
      expect(await surveyDirectory(join(root, 'shut'))).toMatchObject({
        ok: false,
        error: { code: 'UNAVAILABLE' },
      });
    } finally {
      await chmod(join(root, 'shut'), 0o755);
    }
    for (const path of ['none', 'open/a.md']) {
      expect(await surveyDirectory(join(root, path))).toMatchObject({
        ok: false,
        error: { code: 'NOT_FOUND' },
      });
    }
  });
});
