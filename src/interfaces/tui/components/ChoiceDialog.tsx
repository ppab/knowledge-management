import { useInput } from 'ink';
import { useState } from 'react';
import { isDown, isUp } from '../keys.js';
import { clamp } from '../model.js';
import { Dialog, DIALOG_CHROME } from './Dialog.js';
import { Rows } from './Rows.js';

export interface Choice {
  readonly label: string;
  /** A second, muted column. */
  readonly detail?: string;
}

/** Rows the dialog takes for `count` choices: its border, its title and one row each. */
export const choiceDialogHeight = (count: number): number => count + 1 + DIALOG_CHROME;

/** One of a fixed list, by index: `j/k` move, `Enter` chooses, `Esc` cancels. */
export const ChoiceDialog = ({
  title,
  choices,
  initial = 0,
  height,
  onPick,
  onCancel,
}: {
  readonly title: string;
  readonly choices: readonly Choice[];
  /** Where the cursor starts. */
  readonly initial?: number;
  /** Rows the whole dialog may take. */
  readonly height: number;
  readonly onPick: (index: number) => void;
  readonly onCancel: () => void;
}) => {
  const last = choices.length - 1;
  const [cursor, setCursor] = useState(clamp(initial, last));
  useInput((input, key) => {
    if (key.escape) onCancel();
    else if (key.return) onPick(cursor);
    else if (isDown(input, key)) setCursor(clamp(cursor + 1, last));
    else if (isUp(input, key)) setCursor(clamp(cursor - 1, last));
  });
  return (
    <Dialog title={title}>
      <Rows
        rows={choices.map((c) => (c.detail === undefined ? [c.label] : [c.label, c.detail]))}
        roles={[null, 'muted']}
        cursor={cursor}
        height={height - 1 - DIALOG_CHROME}
        empty="Nothing to choose from."
      />
    </Dialog>
  );
};
