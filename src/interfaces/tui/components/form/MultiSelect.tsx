import { useInput } from 'ink';
import { useState } from 'react';
import { isDown, isUp } from '../../keys.js';
import { clamp } from '../../model.js';
import { Rows } from '../Rows.js';
import { FieldDialog, useFieldRoom } from './FieldDialog.js';

export interface SelectItem {
  readonly id: string;
  /** What the row shows; the id when absent. */
  readonly label?: string;
  /** What it is: beside the label, and in full under the list for the row with the cursor. */
  readonly description?: string;
  /** Why it is already there (`in the vault`): the row is then marked and cannot be chosen. */
  readonly present?: string;
}

/**
 * A checklist: `Space` marks the item under the cursor, `Enter` confirms, `Esc` cancels. Items
 * already present are listed among the others but are never part of the answer, which keeps the
 * order of `items`.
 */
export const MultiSelect = ({
  title,
  items,
  initial = [],
  height,
  empty = 'Nothing to choose from.',
  confirmLabel = 'done',
  cancelLabel = 'cancel',
  onSubmit,
  onCancel,
}: {
  readonly title: string;
  readonly items: readonly SelectItem[];
  /** Ids marked from the start. */
  readonly initial?: readonly string[];
  readonly height: number;
  readonly empty?: string;
  /** What `Enter` does, for the hints; more than six letters do not fit in 40 columns. */
  readonly confirmLabel?: string;
  /** What `Esc` does, for the hints. */
  readonly cancelLabel?: string;
  readonly onSubmit: (ids: readonly string[]) => void;
  /** `draft` are the ids marked when it was left. */
  readonly onCancel: (draft: readonly string[]) => void;
}) => {
  const [marked, setMarked] = useState<ReadonlySet<string>>(new Set(initial));
  const [cursor, setCursor] = useState(0);
  const last = items.length - 1;
  const current = items[cursor];
  const chosen = items.filter((item) => item.present === undefined && marked.has(item.id));
  const messageFor = (item: SelectItem | undefined): string => {
    const state =
      item?.present === undefined
        ? `${String(chosen.length)} selected`
        : `${item.label ?? item.id}: ${item.present}`;
    return item?.description === undefined ? state : `${state} · ${item.description}`;
  };
  const room = useFieldRoom(height, {
    hintRows: 1,
    bodyRows: items.length,
    messages: items.map(messageFor),
  });

  const toggle = ({ id, present }: SelectItem) => {
    if (present !== undefined) return;
    const next = new Set(marked);
    if (!next.delete(id)) next.add(id);
    setMarked(next);
  };

  useInput((input, key) => {
    if (key.escape) onCancel(chosen.map((item) => item.id));
    else if (key.return) onSubmit(chosen.map((item) => item.id));
    else if (input === ' ') {
      if (current) toggle(current);
    } else if (isDown(input, key)) setCursor(clamp(cursor + 1, last));
    else if (isUp(input, key)) setCursor(clamp(cursor - 1, last));
  });

  const box = (item: SelectItem): string =>
    item.present !== undefined ? '[·]' : marked.has(item.id) ? '[x]' : '[ ]';
  return (
    <FieldDialog
      title={title}
      room={room}
      message={messageFor(current)}
      hints={[
        [
          ['Space', 'mark'],
          ['Enter', confirmLabel],
          ['Esc', cancelLabel],
        ],
      ]}
    >
      <Rows
        rows={items.map((item) => [
          `${box(item)} ${item.label ?? item.id}`,
          item.present === undefined
            ? (item.description ?? '')
            : [item.present, item.description].filter((part) => part !== undefined).join(' · '),
        ])}
        roles={[null, 'muted']}
        cursor={cursor}
        height={room.body}
        empty={empty}
      />
    </FieldDialog>
  );
};
