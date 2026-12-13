import { useInput } from 'ink';
import { useState } from 'react';
import { isDown, isUp } from '../../keys.js';
import { clamp } from '../../model.js';
import { Rows } from '../Rows.js';
import { FieldDialog, useFieldRoom } from './FieldDialog.js';

/** One of a fixed list of values: `j/k` move, `Enter` chooses, `Esc` cancels. */
export const EnumField = ({
  title,
  description,
  values,
  initial,
  rowOf = (value) => [value, value === initial ? 'current' : ''],
  height,
  confirmLabel = 'choose',
  cancelLabel = 'cancel',
  onSubmit,
  onCancel,
}: {
  readonly title: string;
  readonly description?: string;
  readonly values: readonly string[];
  /** Where the cursor starts. */
  readonly initial?: string;
  /** How a value is shown: its name and a note. By default `initial` is marked as the one in force. */
  readonly rowOf?: (value: string) => readonly [name: string, note: string];
  readonly height: number;
  /** What `Enter` and `Esc` do, for the hints. */
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly onSubmit: (value: string) => void;
  /** `draft` is the value under the cursor when it was left. */
  readonly onCancel: (draft: string | undefined) => void;
}) => {
  const last = values.length - 1;
  const [cursor, setCursor] = useState(
    clamp(initial === undefined ? 0 : values.indexOf(initial), last),
  );
  const room = useFieldRoom(height, {
    hintRows: 1,
    bodyRows: values.length,
    messages: [description],
  });
  useInput((input, key) => {
    const value = values[cursor];
    if (key.escape) onCancel(value);
    else if (key.return) {
      if (value !== undefined) onSubmit(value);
    } else if (isDown(input, key)) setCursor(clamp(cursor + 1, last));
    else if (isUp(input, key)) setCursor(clamp(cursor - 1, last));
  });
  return (
    <FieldDialog
      title={title}
      room={room}
      message={description}
      hints={[
        [
          ['Enter', confirmLabel],
          ['j/k', 'move'],
          ['Esc', cancelLabel],
        ],
      ]}
    >
      <Rows
        rows={values.map(rowOf)}
        roles={[null, 'muted']}
        cursor={cursor}
        height={room.body}
        empty="Nothing to choose from."
      />
    </FieldDialog>
  );
};
