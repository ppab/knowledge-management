import { Text, type Key } from 'ink';
import { useRef, useState, type ReactNode } from 'react';
import { cellWidth } from '../../cells.js';

/** Text being typed, by character, with the cursor before `at`. */
interface Line {
  readonly chars: readonly string[];
  readonly at: number;
}

const lineOf = (text: string): Line => {
  const chars = Array.from(text);
  return { chars, at: chars.length };
};

/**
 * Keys typed faster than they are read arrive as one input: `Enter` is then its last character and
 * no key of its own. A line pasted with its line break reads the same.
 */
export const endsWithEnter = (input: string): boolean => input.length > 1 && input.endsWith('\r');

/** What a paste may carry that a single line cannot: line breaks and control characters. */
const printable = (input: string): string[] =>
  Array.from(input.replace(/[\r\n]+$/, '').replace(/[\r\n\t]+/g, ' ')).filter(
    (c) => c >= ' ' && c !== '\u007F',
  );

const edit = (line: Line, input: string, key: Key): Line => {
  const { chars, at } = line;
  if (key.leftArrow) return { chars, at: Math.max(0, at - 1) };
  if (key.rightArrow) return { chars, at: Math.min(chars.length, at + 1) };
  if (key.home || (key.ctrl && input === 'a')) return { chars, at: 0 };
  if (key.end || (key.ctrl && input === 'e')) return { chars, at: chars.length };
  if (key.ctrl && input === 'u') return { chars: chars.slice(at), at: 0 };
  // Terminals send DEL for the Backspace key, which Ink may report as either.
  if (key.backspace || key.delete) {
    return at === 0 ? line : { chars: [...chars.slice(0, at - 1), ...chars.slice(at)], at: at - 1 };
  }
  if (key.ctrl || key.meta || key.tab || key.upArrow || key.downArrow) return line;
  const typed = printable(input);
  return { chars: [...chars.slice(0, at), ...typed, ...chars.slice(at)], at: at + typed.length };
};

export interface LineInput {
  readonly text: string;
  /** Takes one key event and answers the new text; the caller keeps `Enter` and `Esc` to itself. */
  readonly type: (input: string, key: Key) => string;
  readonly reset: (text: string) => void;
  /** The text with its cursor, scrolled sideways to fit `width` cells. */
  readonly view: (width: number) => ReactNode;
}

/** The characters around the cursor that fit `width` cells, as a range. */
const visible = ({ chars, at }: Line, width: number): readonly [start: number, end: number] => {
  const cells = chars.map(cellWidth);
  let room = width - Math.max(1, cells[at] ?? 1);
  let start = at;
  while (start > 0 && (cells[start - 1] ?? 0) <= room) room -= cells[(start -= 1)] ?? 0;
  while (start < at && cells[start] === 0) start += 1; // a mark whose letter did not fit
  let end = at + 1;
  while (end < chars.length && (cells[end] ?? 0) <= room) room -= cells[end++] ?? 0;
  return [start, end];
};

/**
 * The state behind a one-line text field. It reads no keys itself, so that the widget around it
 * stays the only reader of the keyboard.
 */
export const useLineInput = (initial: string): LineInput => {
  const [line, setLine] = useState(() => lineOf(initial));
  /** The line after the last key, which may not have been rendered yet. */
  const latest = useRef(line);
  const put = (next: Line) => {
    latest.current = next;
    setLine(next);
  };
  return {
    text: line.chars.join(''),
    type: (input, key) => {
      const next = edit(latest.current, input, key);
      put(next);
      return next.chars.join('');
    },
    reset: (text) => {
      put(lineOf(text));
    },
    view: (width) => {
      const [start, end] = visible(line, width);
      const { chars, at } = line;
      return (
        <Text wrap="truncate">
          {chars.slice(start, at).join('')}
          <Text inverse>{chars[at] ?? ' '}</Text>
          {chars.slice(at + 1, end).join('')}
        </Text>
      );
    },
  };
};
