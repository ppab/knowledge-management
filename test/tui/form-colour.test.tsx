import { afterEach, expect, it, vi } from 'vitest';

// Without a terminal Ink drops every colour, so they are forced on before it loads.
vi.hoisted(() => {
  process.env.FORCE_COLOR = '1';
  delete process.env.NO_COLOR;
});

import { EnumField } from '../../src/interfaces/tui/components/form/EnumField.js';
import { ListField } from '../../src/interfaces/tui/components/form/ListField.js';
import { MultiSelect } from '../../src/interfaces/tui/components/form/MultiSelect.js';
import { TextField } from '../../src/interfaces/tui/components/form/TextField.js';
import { TuiContext, type TuiState } from '../../src/interfaces/tui/context.js';
import { createTheme } from '../../src/interfaces/tui/theme.js';
import { KEYS, renderTerminal, type Terminal } from './harness.js';

let term: Terminal | undefined;
afterEach(() => term?.unmount());

const on = { onSubmit: () => undefined, onCancel: () => undefined };
const problem = () => 'not this one';

const widgets = {
  TextField: <TextField title="t" height={10} problem={problem} {...on} />,
  EnumField: <EnumField title="t" values={['a', 'b']} initial="b" height={10} {...on} />,
  ListField: <ListField title="t" initial={['a']} height={10} problem={problem} {...on} />,
  MultiSelect: <MultiSelect title="t" items={[{ id: 'a' }, { id: 'b' }]} height={10} {...on} />,
};

/** Everything drawn, with `Enter` pressed so that a problem shows too. */
const output = async (name: keyof typeof widgets, env: Record<string, string>) => {
  const state = { columns: 80, rows: 24, theme: createTheme(env) } as unknown as TuiState;
  term = renderTerminal(<TuiContext.Provider value={state}>{widgets[name]}</TuiContext.Provider>);
  await term.waitFor('╭');
  await term.press(KEYS.enter);
  return term.stdout.frames.join('');
};

// eslint-disable-next-line no-control-regex
const COLOUR = /\u001B\[(3|4|9|10)[0-7]m/;

it.each(Object.keys(widgets) as (keyof typeof widgets)[])(
  'draws %s in colour, and without any under NO_COLOR',
  async (name) => {
    expect(await output(name, {})).toMatch(COLOUR);
    term?.unmount();
    expect(await output(name, { NO_COLOR: '1' })).not.toMatch(COLOUR);
  },
);
