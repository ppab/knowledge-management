import { Box, Text, useInput } from 'ink';
import { useState } from 'react';
import { useTui } from '../../context.js';
import { isDown, isUp } from '../../keys.js';
import { clamp, windowStart } from '../../model.js';
import { CURSOR_MARK, Rows } from '../Rows.js';
import { FieldDialog, useFieldRoom } from './FieldDialog.js';
import { endsWithEnter, useLineInput } from './line-input.js';

const swapped = (items: readonly string[], a: number, b: number): readonly string[] =>
  items.map((item, i) => (i === a ? (items[b] ?? item) : i === b ? (items[a] ?? item) : item));

/**
 * An ordered list of strings. `a` adds after the cursor, `e` edits, `d` removes and `J/K` move an
 * item; `Enter` saves the list and `Esc` drops every change. While an item is typed, both keys are
 * about that item only.
 */
export const ListField = ({
  title,
  description,
  initial,
  height,
  problem,
  onSubmit,
  onCancel,
}: {
  readonly title: string;
  readonly description?: string;
  readonly initial: readonly string[];
  readonly height: number;
  /** What is wrong with the list; `null` lets it through. The field stays open on a problem. */
  readonly problem?: (items: readonly string[]) => string | null;
  readonly onSubmit: (items: readonly string[]) => void;
  readonly onCancel: () => void;
}) => {
  const { theme } = useTui();
  const [items, setItems] = useState(initial);
  const [cursor, setCursor] = useState(0);
  /** The item being typed: a new one at `index`, or the one there. */
  const [typing, setTyping] = useState<{ index: number; added: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const input = useLineInput('');
  const room = useFieldRoom(height, {
    hintRows: 2,
    bodyRows: items.length + 1, // and the one being added
    messages: [error ?? description],
  });
  const last = items.length - 1;

  const startTyping = (index: number, added: boolean) => {
    input.reset(added ? '' : (items[index] ?? ''));
    setTyping({ index, added });
  };

  const finishTyping = ({ index, added }: { index: number; added: boolean }, text: string) => {
    const value = text.trim();
    if (value === '') {
      if (added) setTyping(null);
      else setError('must not be empty; d removes an item');
      return;
    }
    if (items.some((item, i) => item === value && (added || i !== index))) {
      setError('already in the list');
      return;
    }
    setItems(
      added
        ? [...items.slice(0, index), value, ...items.slice(index)]
        : items.map((item, i) => (i === index ? value : item)),
    );
    setCursor(index);
    setTyping(null);
  };

  const moveItem = (to: number) => {
    if (to < 0 || to > last) return;
    setItems(swapped(items, cursor, to));
    setCursor(to);
  };

  useInput((typed, key) => {
    setError(null);
    if (typing) {
      if (key.escape) setTyping(null);
      else if (key.return) finishTyping(typing, input.text);
      else {
        const text = input.type(typed, key);
        if (endsWithEnter(typed)) finishTyping(typing, text);
      }
      return;
    }
    if (key.escape) onCancel();
    else if (key.return) {
      const wrong = problem?.(items) ?? null;
      if (wrong === null) onSubmit(items);
      else setError(wrong);
    } else if (typed === 'a') startTyping(items.length === 0 ? 0 : cursor + 1, true);
    else if (typed === 'e' && items.length > 0) startTyping(cursor, false);
    else if (typed === 'd' && items.length > 0) {
      setItems(items.filter((_, i) => i !== cursor));
      setCursor(clamp(cursor, last - 1));
    } else if (typed === 'J') moveItem(cursor + 1);
    else if (typed === 'K') moveItem(cursor - 1);
    else if (isDown(typed, key)) setCursor(clamp(cursor + 1, last));
    else if (isUp(typed, key)) setCursor(clamp(cursor - 1, last));
  });

  // The line being typed stands where its item will be.
  const lines = typing?.added
    ? [...items.slice(0, typing.index), '', ...items.slice(typing.index)]
    : items;
  const at = typing?.index ?? cursor;
  const start = typing ? windowStart(at, room.body) : 0;
  const shown = lines.slice(start, start + room.body);
  return (
    <FieldDialog
      title={title}
      room={room}
      message={description}
      error={error}
      hints={
        typing
          ? [
              [
                ['Enter', typing.added ? 'add' : 'change'],
                ['Esc', 'back to the list'],
              ],
              [],
            ]
          : [
              [
                ['Enter', 'save'],
                ['Esc', 'cancel'],
              ],
              [
                ['a', 'add'],
                ['e', 'edit'],
                ['d', 'remove'],
                ['J/K', 'reorder'],
              ],
            ]
      }
    >
      {typing ? (
        shown.map((line, i) =>
          start + i === at ? (
            <Box key={i}>
              <Text {...theme.paint('accent')}>{CURSOR_MARK}</Text>
              {input.view(room.width - CURSOR_MARK.length)}
            </Box>
          ) : (
            <Text key={i} wrap="truncate">
              {' '.repeat(CURSOR_MARK.length)}
              {line}
            </Text>
          ),
        )
      ) : (
        <Rows
          rows={items.map((item) => [item])}
          cursor={cursor}
          height={room.body}
          empty="Nothing in the list."
        />
      )}
    </FieldDialog>
  );
};
