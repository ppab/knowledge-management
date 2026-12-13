import { Box, Text } from 'ink';
import type { ReactNode } from 'react';
import { wrapLines } from '../../cells.js';
import { useTui } from '../../context.js';
import { Dialog, DIALOG_CHROME } from '../Dialog.js';
import { Hints, type Hint } from '../Frame.js';

/** The room a field has: rows for the whole dialog, and the widest line inside it. */
export interface FieldRoom {
  /** Rows left for the field itself, at least one. */
  readonly body: number;
  readonly width: number;
  /** Rows for the message, zero when there is no room for it. */
  readonly message: number;
  readonly showHints: boolean;
}

/** The rows the message may take from a field that could use them itself. */
const MESSAGE_ROWS = 3;

/**
 * Splits `height` rows: the field first, then a line of message, then the hints. A message that
 * does not fit on its line gets what the field's `bodyRows` leave free, or a few of them. `messages`
 * are all those the field may show now, so that moving between them does not resize it.
 */
export const useFieldRoom = (
  height: number,
  {
    hintRows,
    bodyRows,
    messages,
  }: {
    readonly hintRows: number;
    readonly bodyRows: number;
    readonly messages: readonly (string | null | undefined)[];
  },
): FieldRoom => {
  const { columns } = useTui();
  const inside = height - DIALOG_CHROME - 1; // the title
  const width = Math.max(1, columns - 4); // the border and its padding
  const showHints = inside >= 2 + hintRows;
  const room = inside - (showHints ? hintRows : 0);
  const needed = Math.max(1, ...messages.map((text) => wrapLines(text ?? '', width).length));
  const allowed = Math.max(1, room - bodyRows, Math.min(MESSAGE_ROWS, Math.floor(room / 2)));
  const message = room >= 2 ? Math.min(needed, allowed) : 0;
  return { body: Math.max(1, room - message), width, message, showHints };
};

/**
 * What the form widgets share: a titled box with the field, the description or what is wrong, and the field's own keys. The keys stand in the box, not in the screen's footer, so a
 * widget reads the same wherever it is drawn.
 */
export const FieldDialog = ({
  title,
  room,
  message,
  error,
  hints,
  children,
}: {
  readonly title: string;
  readonly room: FieldRoom;
  readonly message?: string | undefined;
  /** Shown in place of `message`. */
  readonly error?: string | null | undefined;
  /** One entry per line. */
  readonly hints: readonly (readonly Hint[])[];
  readonly children: ReactNode;
}) => {
  const { theme } = useTui();
  const text = wrapLines(error ?? message ?? '', room.width);
  // What does not fit goes on the last row, which is cut there.
  const lines = [...text.slice(0, room.message - 1), text.slice(room.message - 1).join(' ')];
  return (
    <Dialog title={title}>
      {children}
      {room.message > 0 && (
        <Box flexDirection="column" height={room.message}>
          {lines.map((line, i) => (
            <Text key={i} {...(error ? theme.paint('error') : { dimColor: true })} wrap="truncate">
              {line === '' ? ' ' : line}
            </Text>
          ))}
        </Box>
      )}
      {room.showHints && hints.map((line, i) => <Hints key={i} hints={line} />)}
    </Dialog>
  );
};
