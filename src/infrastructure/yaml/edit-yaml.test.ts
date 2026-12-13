import { parse } from 'yaml';
import { describe, expect, it } from 'vitest';
import { unwrap } from '../../domain/result.js';
import { applyYamlEdit, editYaml, type YamlEdit } from './edit-yaml.js';

const set = (path: string, value: unknown): YamlEdit => ({ path: pathOf(path), value });
const unset = (path: string): YamlEdit => ({ path: pathOf(path), unset: true });
const pathOf = (path: string): [string, string?] => path.split('.') as [string, string?];

/** The edited text, after checking that it says what the edits say and nothing else. */
const edited = (text: string, ...edits: YamlEdit[]): string => {
  const next = unwrap(editYaml(text, edits));
  const before = parse(text) as Record<string, unknown>;
  expect(parse(next)).toEqual(edits.reduce<Record<string, unknown>>(applyYamlEdit, before));
  return next;
};

const FILE = `# My vault

vault:
    id:    "V1"     # never edit
    name:  personal # mine


entries:
    include:
        # the good ones
        - notes/**/*.md    # everything

        # a diary
        - 'log/*.md'
    exclude: [ a,b ]
# how ids are made
identity: {strategy: ulid}
plugins:
    todos:
    # goals: {}
    courses:   # with a theme
        theme: dark   # easy on the eyes
    # the end of plugins
snapshot:
    push: true
# the end
`;

describe('editYaml', () => {
  it.each<[string, YamlEdit[], string, string]>([
    ['a scalar', [set('vault.name', 'work')], 'name:  personal #', 'name:  work #'],
    [
      'a scalar that needs quotes',
      [set('vault.name', 'a: b #c')],
      'name:  personal',
      'name:  "a: b #c"',
    ],
    ['a string like a number', [set('vault.name', '42')], 'name:  personal', 'name:  "42"'],
    [
      'an item appended to a list',
      [set('entries.include', ['notes/**/*.md', 'log/*.md', '**/x.md'])],
      "        - 'log/*.md'\n",
      `        - 'log/*.md'\n        - "**/x.md"\n`,
    ],
    [
      'an item changed in place',
      [set('entries.include', ['notes/**/*.md', 'diary/*.md'])],
      "'log/*.md'",
      "'diary/*.md'",
    ],
    [
      'an item removed',
      [set('entries.include', ['log/*.md'])],
      '        - notes/**/*.md    # everything\n',
      '',
    ],
    [
      'items swapped, each with its comments',
      [set('entries.include', ['log/*.md', 'notes/**/*.md'])],
      `        # the good ones
        - notes/**/*.md    # everything

        # a diary
        - 'log/*.md'
`,
      `
        # a diary
        - 'log/*.md'
        # the good ones
        - notes/**/*.md    # everything
`,
    ],
    ['a flow list', [set('entries.exclude', ['a, b', 'c'])], '[ a,b ]', '["a, b", c]'],
    ['a list emptied', [set('entries.exclude', [])], '[ a,b ]', '[]'],
    [
      'two keys of a flow mapping',
      [set('identity.strategy', 'formatted'), set('identity.format', '{vault}, {ulid}')],
      '{strategy: ulid}',
      '{strategy: formatted, format: "{vault}, {ulid}"}',
    ],
    [
      'a key added to a block mapping',
      [set('plugins.goals', {})],
      '# the end of plugins\n',
      '# the end of plugins\n    goals: {}\n',
    ],
    ['a bare key removed', [unset('plugins.todos')], '    todos:\n', ''],
    [
      'a key removed with what is under it',
      [unset('plugins.courses')],
      '    courses:   # with a theme\n        theme: dark   # easy on the eyes\n',
      '',
    ],
    [
      'the last key of a block mapping removed',
      [unset('snapshot.push')],
      'snapshot:\n    push: true\n',
      '',
    ],
    [
      'the last key of a flow mapping removed',
      [unset('identity.strategy')],
      'identity: {strategy: ulid}\n',
      '',
    ],
    ['a boolean', [set('snapshot.push', false)], 'push: true', 'push: false'],
    ['a key that is not there removed', [unset('editor'), unset('identity.format')], '', ''],
  ])('changes nothing else for %s', (_name, edits, before, after) => {
    expect(FILE).toContain(before);
    expect(edited(FILE, ...edits)).toBe(FILE.replace(before, () => after));
  });

  it('appends what the file does not have, with its indentation', () => {
    expect(edited(FILE, set('editor', 'code --wait'))).toBe(`${FILE}editor: code --wait\n`);
    expect(edited('vault:\n    id: V', set('plugins.todos', {}), set('plugins.goals', {}))).toBe(
      'vault:\n    id: V\nplugins:\n    todos: {}\n    goals: {}\n',
    );
  });

  it('keeps the comments inside a mapping that goes', () => {
    expect(edited('a: 1\nplugins:\n  # todos: {}\n  goals: {}\n', unset('plugins.goals'))).toBe(
      'a: 1\n  # todos: {}\n',
    );
  });

  it('keeps the comments above list items that go', () => {
    const text = 'l:\n  - a\n  # about b\n  - b\n  # about c\n  - c\n';
    expect(edited(text, set('l', ['a', 'c']))).toBe('l:\n  - a\n  # about b\n  # about c\n  - c\n');
    expect(edited(text, set('l', ['a']))).toBe('l:\n  - a\n  # about b\n  # about c\n');
    expect(edited(text, set('l', []))).toBe('l: []\n  # about b\n  # about c\n');
  });

  it('fills a key with nothing after it', () => {
    expect(edited('a: 1\nplugins: # which\nb: 2\n', set('plugins.todos', {}))).toBe(
      'a: 1\nplugins: # which\n  todos: {}\nb: 2\n',
    );
    expect(edited('editor: # mine\n', set('editor', 'vi'))).toBe('editor: vi # mine\n');
  });

  it('works in flow mappings, down to the whole file', () => {
    expect(edited('{a: {b: 1}, c: 2}\n', set('a.d', [1, 2]))).toBe(
      '{a: {b: 1, d: [1, 2]}, c: 2}\n',
    );
    expect(edited('{a: {b: 1}, c: 2}\n', unset('a.b'))).toBe('{c: 2}\n');
    expect(edited('{a: {b: 1}, c: 2}\n', unset('c'), set('e.f', 'x'))).toBe(
      '{a: {b: 1}, e: {f: x}}\n',
    );
    expect(edited('plugins: {}\n', set('plugins.todos', {}))).toBe('plugins: {todos: {}}\n');
    expect(edited('a: {b: 1, c: 2, d: 3}\n', unset('a.d'), unset('a.b'))).toBe('a: {c: 2}\n');
  });

  it('keeps the lines and comments of a flow list with one item per line', () => {
    const text = 'e:\n  include: [ # mine\n    a, # one\n\n    # about b\n    b # two\n  ]\n';
    const list = (...values: string[]) => edited(text, set('e.include', values));
    expect(list('a', 'b', 'c')).toBe(text.replace('b # two\n', 'b, # two\n    c\n'));
    expect(list('a', 'x: y')).toBe(text.replace('b #', '"x: y" #'));
    expect(list('a')).toBe(text.replace('    b # two\n', ''));
    expect(list('b')).toBe(text.replace('    a, # one\n', ''));
    expect(list('b', 'a')).toBe(
      'e:\n  include: [ # mine\n\n    # about b\n    b, # two\n    a, # one\n  ]\n',
    );
    expect(list()).toBe('e:\n  include: [ # mine\n\n    # about b\n  ]\n');
    expect(edited('l: [\n  a,\n  b,\n]\n', set('l', ['a', 'b', 'c']))).toBe(
      'l: [\n  a,\n  b,\n  c,\n]\n',
    );
  });

  it('keeps the comments of a flow mapping when a key goes', () => {
    const text = 'plugins: {\n  todos: {}, # t\n  # about goals\n  goals: {} # g\n}\n';
    expect(edited(text, unset('plugins.goals'))).toBe(text.replace('  goals: {} # g\n', ''));
    expect(edited(text, unset('plugins.todos'))).toBe(text.replace('  todos: {}, # t\n', ''));
  });

  it('refuses an edit that would lose a comment on something else', () => {
    for (const [text, edit] of [
      ['l: [a, # one\n  b]\n', set('l', ['b'])],
      ['l: [ # none yet\n]\n', set('l', ['b'])],
      ['p: {\n  # later: {}\n  a: {}\n}\n', unset('p.a')],
    ] as const) {
      expect(editYaml(text, [edit])).toMatchObject({ ok: false, error: { code: 'VALIDATION' } });
    }
    // What looks like a comment but is not is no obstacle.
    expect(edited('l: [a#b,\n  "# c"]\n', set('l', ['d']))).toBe('l: [d]\n');
  });

  it('leaves anchors and aliases elsewhere as written', () => {
    const text = 'vault: { name: a }\nx: &g [ 1,2 ]\ny: *g # same\n';
    expect(edited(text, set('vault.name', 'b'))).toBe(text.replace('name: a', 'name: b'));
    expect(edited(text, set('y', [3]))).toBe(text.replace('*g', '[3]'));
  });

  it('sets a key in an aliased mapping without touching the one it names', () => {
    const next = edited('base: &p\n  todos: {}\nplugins: *p\n', set('plugins.goals', {}));
    expect(next).toContain('base: &p\n  todos: {}\n');
  });

  it('refuses an edit that would change an alias along with it', () => {
    for (const edit of [set('x', [1]), unset('x')]) {
      expect(editYaml('x: &g [1, 2]\ny: *g\n', [edit])).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION' },
      });
    }
  });

  it('replaces a block scalar', () => {
    expect(parse(edited('a: |\n  one\n  two\nb: 1\n', set('a', 'x')))).toEqual({ a: 'x', b: 1 });
    expect(edited('p:\n  a: |\n    one\n\n  b: 1\nq: 2\n', set('p.c', 1), unset('p.a'))).toContain(
      'b: 1\n  c: 1\nq: 2\n',
    );
  });

  it('keeps CRLF line ends and a byte order mark', () => {
    expect(edited('\uFEFFa: 1 # x\r\nb:\r\n  c: 2\r\n', set('b.d', 3))).toBe(
      '\uFEFFa: 1 # x\r\nb:\r\n  c: 2\r\n  d: 3\r\n',
    );
  });

  it.each(['a: [1\n', 'a: *nowhere\n', '- a\n', '', 'a: 1\n---\nb: 2\n'])(
    'answers VALIDATION for %j',
    (text) => {
      expect(editYaml(text, [set('a', 1)])).toMatchObject({
        ok: false,
        error: { code: 'VALIDATION' },
      });
    },
  );
});
