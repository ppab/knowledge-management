import type { ReactElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { settingsFor, type SettingValue } from '../../src/application/config/settings.js';
import { EnumField } from '../../src/interfaces/tui/components/form/EnumField.js';
import { ListField } from '../../src/interfaces/tui/components/form/ListField.js';
import { MultiSelect } from '../../src/interfaces/tui/components/form/MultiSelect.js';
import { SettingEditor } from '../../src/interfaces/tui/components/form/SettingEditor.js';
import { TextField } from '../../src/interfaces/tui/components/form/TextField.js';
import { TuiContext, type TuiState } from '../../src/interfaces/tui/context.js';
import { createTheme } from '../../src/interfaces/tui/theme.js';
import { fixture } from '../fakes/index.js';
import { KEYS, renderTerminal, type Terminal } from './harness.js';

/** The widgets on their own, with no screen around them: only a theme and a size. */
let term: Terminal | undefined;
afterEach(() => term?.unmount());

const draw = async (element: ReactElement, size = { columns: 80, rows: 24 }) => {
  const state = { ...size, theme: createTheme({}) } as unknown as TuiState;
  const started = renderTerminal(
    <TuiContext.Provider value={state}>{element}</TuiContext.Provider>,
    size,
  );
  term = started;
  await started.waitFor('╭');
  return started;
};

const handlers = () => ({ onSubmit: vi.fn(), onCancel: vi.fn() });
/** The lines inside the box, without its border. */
const inside = (t: Terminal): string[] =>
  t
    .frame()
    .split('\n')
    .filter((l) => l.startsWith('│'))
    .map((l) => l.slice(2, -2).trimEnd());

const NARROW = { columns: 40, rows: 15 };

describe('TextField', () => {
  it('takes every character, edits in the middle, and submits trimmed', async () => {
    const on = handlers();
    const t = await draw(<TextField title="name" description="What" height={10} {...on} />);
    await t.type(' jkq, a?');
    expect(inside(t)).toEqual(['name', ' jkq, a?', 'What', 'Enter save  Esc cancel']);
    await t.press(KEYS.left, KEYS.left, KEYS.backspace, 'ñ', KEYS.enter);
    expect(on.onSubmit).toHaveBeenCalledExactlyOnceWith('jkq,ña?');
    await t.press('\u0015', 'x', KEYS.enter); // Ctrl-u clears back to the start
    expect(on.onSubmit).toHaveBeenLastCalledWith('xa?');
    await t.press(KEYS.escape);
    expect(on.onCancel).toHaveBeenCalledOnce();
  });

  it('ignores control keys and takes a paste as one line', async () => {
    const on = handlers();
    const t = await draw(<TextField title="name" initial="a" height={10} {...on} />);
    await t.press(KEYS.ctrlD, KEYS.tab, KEYS.up, 'one\ntwo', KEYS.enter);
    expect(on.onSubmit).toHaveBeenCalledExactlyOnceWith('aone two');
  });

  it('takes an Enter that arrives together with the text', async () => {
    const on = handlers();
    const t = await draw(<TextField title="name" initial="a" height={10} {...on} />);
    await t.press(`bc${KEYS.enter}`);
    expect(on.onSubmit).toHaveBeenCalledExactlyOnceWith('abc');
  });

  it('scrolls by cells, not characters', async () => {
    const on = handlers();
    const wide = '日本語'.repeat(10);
    const t = await draw(<TextField title="name" initial={wide} height={10} {...on} />, NARROW);
    expect(t.frame()).toContain(wide.slice(-17));
    expect(t.frame()).not.toContain(wide.slice(-18));
    await t.press(KEYS.backspace);
    expect(t.frame()).toContain(wide.slice(-18, -1));
    await t.press('\u0001');
    expect(t.frame()).toContain(wide.slice(0, 18));
    expect(t.frame()).not.toContain('…');
  });

  it('shows a long description whole when there are rows for it', async () => {
    const text = 'Variables: {ulid} or {uuidv7} (one required), {vault}, {type}, {date}';
    const t = await draw(
      <TextField title="format" description={text} height={13} {...handlers()} />,
      NARROW,
    );
    expect(inside(t).slice(2, 4).join(' ')).toBe(text);
    term?.unmount();
    const low = await draw(
      <TextField title="format" description={text} height={6} {...handlers()} />,
      NARROW,
    );
    expect(low.frame().split('\n')).toHaveLength(6);
    expect(inside(low)[2]).toMatch(/^Variables: .*…$/);
  });

  it('stays open on a problem until the text changes', async () => {
    const on = handlers();
    const problem = (text: string) => (text === '' ? 'must not be empty' : null);
    const t = await draw(
      <TextField title="name" description="What" height={10} problem={problem} {...on} />,
    );
    await t.press(KEYS.enter);
    await t.waitFor('must not be empty');
    expect(on.onSubmit).not.toHaveBeenCalled();
    await t.press('x');
    expect(t.frame()).not.toContain('must not be empty');
    await t.press(KEYS.enter);
    expect(on.onSubmit).toHaveBeenCalledExactlyOnceWith('x');
  });

  it('scrolls a long value sideways to keep the cursor in sight', async () => {
    const long = `${'a'.repeat(30)}-${'b'.repeat(30)}`;
    const t = await draw(
      <TextField title="name" initial={long} height={10} {...handlers()} />,
      NARROW,
    );
    expect(inside(t)[1]).toBe('b'.repeat(30).padStart(35, '-').replace(/^-{4}/, 'aaaa'));
    await t.press('\u0001');
    expect(inside(t)[1]).toBe(long.slice(0, 36));
  });
});

describe('EnumField', () => {
  it('starts on the value in force and chooses another', async () => {
    const on = handlers();
    const t = await draw(
      <EnumField
        title="strategy"
        values={['ulid', 'uuidv7', 'x']}
        initial="uuidv7"
        height={10}
        {...on}
      />,
    );
    expect(inside(t).slice(1, 4)).toEqual(['  ulid', '▸ uuidv7  current', '  x']);
    await t.press('j', 'j', KEYS.enter);
    expect(on.onSubmit).toHaveBeenCalledExactlyOnceWith('x');
    await t.press(KEYS.escape);
    expect(on.onCancel).toHaveBeenCalledOnce();
  });
});

describe('ListField', () => {
  it('adds, edits, reorders and removes, and saves the result', async () => {
    const on = handlers();
    const t = await draw(<ListField title="include" initial={['a', 'b']} height={12} {...on} />);
    await t.press('a');
    await t.type('j k,q*');
    expect(inside(t).slice(1, 4)).toEqual(['  a', '▸ j k,q*', '  b']);
    await t.press(KEYS.enter);
    expect(on.onSubmit).not.toHaveBeenCalled(); // that Enter was the item's
    await t.press('J');
    expect(inside(t).slice(1, 4)).toEqual(['  a', '  b', '▸ j k,q*']);
    await t.press('K', 'K', 'K');
    await t.press('e', KEYS.backspace, `!${KEYS.enter}`); // in one read, as when typed fast
    await t.press('j', 'd', KEYS.enter);
    expect(on.onSubmit).toHaveBeenCalledExactlyOnceWith(['j k,q!', 'b']);
  });

  it('leaves an item with Esc without leaving the list', async () => {
    const on = handlers();
    const t = await draw(<ListField title="include" initial={['a']} height={12} {...on} />);
    await t.press('e', 'x', KEYS.escape);
    expect(on.onCancel).not.toHaveBeenCalled();
    expect(inside(t)[1]).toBe('▸ a');
    await t.press(KEYS.escape);
    expect(on.onCancel).toHaveBeenCalledOnce();
  });

  it('refuses empty and repeated items, and what the caller refuses', async () => {
    const on = handlers();
    const problem = (items: readonly string[]) => (items.length === 0 ? 'needs one' : null);
    const t = await draw(
      <ListField title="include" initial={['a', 'b']} height={12} problem={problem} {...on} />,
    );
    await t.press('e', KEYS.backspace, KEYS.enter);
    await t.waitFor('must not be empty');
    await t.press('b', KEYS.enter);
    await t.waitFor('already in the list');
    await t.press(KEYS.escape, 'd', 'd');
    expect(inside(t)[1]).toBe('Nothing in the list.');
    await t.press('d', 'e', 'J', KEYS.enter);
    await t.waitFor('needs one');
    await t.press('a', 'c', KEYS.enter, KEYS.enter);
    expect(on.onSubmit).toHaveBeenCalledExactlyOnceWith(['c']);
  });

  it('scrolls a list longer than its room, in a 40-column terminal', async () => {
    const items = Array.from({ length: 30 }, (_, i) => `item-${String(i)}/${'x'.repeat(40)}`);
    const t = await draw(
      <ListField title="include" initial={items} height={13} {...handlers()} />,
      NARROW,
    );
    await t.press(...Array<string>(12).fill('j'));
    expect(t.frame()).toContain('▸ item-12/');
    await t.press('a', 'n', 'e', 'w');
    expect(t.frame()).toContain('▸ new');
    const lines = t.frame().split('\n');
    expect(lines.length).toBeLessThanOrEqual(13);
    for (const line of lines) expect(line.length).toBeLessThanOrEqual(40);
  });
});

describe('MultiSelect', () => {
  const items = [
    { id: 'meeting', description: 'Agenda and actions' },
    { id: 'daily', description: 'One file per date', present: 'in the vault' },
    { id: 'idea', label: 'Idea', description: 'A paragraph' },
  ];

  it('marks with Space, skips what is present, and answers in order', async () => {
    const on = handlers();
    const t = await draw(
      <MultiSelect title="templates" items={items} initial={['daily']} height={12} {...on} />,
    );
    expect(inside(t).slice(1, 4)).toEqual([
      '▸ [ ] meeting  Agenda and actions',
      '  [·] daily    in the vault · One file per date',
      '  [ ] Idea     A paragraph',
    ]);
    await t.press('j', ' ');
    await t.waitFor('daily: in the vault');
    await t.press('j', ' ', 'k', 'k', ' ');
    await t.waitFor('2 selected');
    await t.press(KEYS.enter);
    expect(on.onSubmit).toHaveBeenCalledExactlyOnceWith(['meeting', 'idea']);
    await t.press(' ', KEYS.enter);
    expect(on.onSubmit).toHaveBeenLastCalledWith(['idea']);
    await t.press(KEYS.escape);
    expect(on.onCancel).toHaveBeenCalledOnce();
  });

  it('shows the whole description of the item under the cursor in 40 columns', async () => {
    const plugins = [
      { id: 'todos', description: 'tasks with a status, a due date and a priority' },
      { id: 'goals', description: 'short' },
      { id: 'courses', description: 'an online course as chapters, lessons and study sessions' },
    ];
    const t = await draw(
      <MultiSelect title="plugins" items={plugins} height={13} {...handlers()} />,
      NARROW,
    );
    const message = () => inside(t).slice(4, -1).join(' ').trim();
    const rows = inside(t).length;
    expect(message()).toBe(`0 selected · ${plugins[0]?.description ?? ''}`);
    expect(inside(t).at(-1)).toBe('Space mark  Enter done  Esc cancel');
    await t.press('j');
    expect(message()).toBe('0 selected · short');
    await t.press('j');
    expect(message()).toBe(`0 selected · ${plugins[2]?.description ?? ''}`);
    expect(inside(t)).toHaveLength(rows); // it does not resize as the cursor moves
  });

  it('scrolls, and gives up its extra lines before its rows on a low terminal', async () => {
    const many = Array.from({ length: 20 }, (_, i) => ({ id: `t${String(i)}` }));
    const t = await draw(<MultiSelect title="t" items={many} height={4} {...handlers()} />, {
      columns: 40,
      rows: 6,
    });
    await t.press('j', 'j');
    expect(inside(t)).toEqual(['t', '▸ [ ] t2']);
  });
});

describe('SettingEditor', () => {
  const catalog = settingsFor(fixture().vault, []);
  const editor = (key: string, value?: SettingValue) => {
    const on = handlers();
    const spec = catalog.find((s) => s.key === key)!;
    return {
      on,
      element: <SettingEditor spec={spec} value={value} catalog={catalog} height={12} {...on} />,
    };
  };

  it('asks for the format after the formatted strategy and answers both', async () => {
    const { on, element } = editor('identity.strategy', 'ulid');
    const t = await draw(element);
    await t.press('j', 'j', KEYS.enter);
    await t.waitFor('identity.format');
    await t.press(KEYS.escape); // back to the strategies
    await t.waitFor('ulid');
    await t.press('j', 'j', KEYS.enter);
    await t.type('x');
    await t.press(KEYS.enter);
    await t.waitFor('must contain {ulid}');
    await t.type('-{ulid}');
    await t.press(KEYS.enter);
    expect(on.onSubmit).toHaveBeenCalledExactlyOnceWith([
      { key: 'identity.strategy', value: 'formatted' },
      { key: 'identity.format', value: 'x-{ulid}' },
    ]);
    expect(on.onCancel).not.toHaveBeenCalled();
  });

  it('unsets an optional text that is emptied, and refuses to empty a required one', async () => {
    const optional = editor('editor', 'v');
    await (await draw(optional.element)).press(KEYS.backspace, KEYS.enter);
    expect(optional.on.onSubmit).toHaveBeenCalledExactlyOnceWith([{ key: 'editor', unset: true }]);
    term?.unmount();
    const required = editor('vault.name', 'v');
    const t = await draw(required.element);
    await t.press(KEYS.backspace, KEYS.enter);
    await t.waitFor('must not be empty');
    expect(required.on.onSubmit).not.toHaveBeenCalled();
  });

  it('edits a list in place', async () => {
    const { on, element } = editor('entries.include', ['a/**']);
    const t = await draw(element);
    await t.press('a', 'b', KEYS.enter, KEYS.enter);
    expect(on.onSubmit).toHaveBeenCalledExactlyOnceWith([
      { key: 'entries.include', value: ['a/**', 'b'] },
    ]);
  });
});
