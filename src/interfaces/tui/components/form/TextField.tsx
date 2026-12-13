import { useInput } from 'ink';
import { useState } from 'react';
import { FieldDialog, useFieldRoom } from './FieldDialog.js';
import { endsWithEnter, useLineInput } from './line-input.js';

/** One line of text: `Enter` saves it without surrounding spaces, `Esc` cancels. */
export const TextField = ({
  title,
  description,
  initial = '',
  height,
  problem,
  confirmLabel = 'save',
  cancelLabel = 'cancel',
  onSubmit,
  onCancel,
}: {
  readonly title: string;
  readonly description?: string;
  readonly initial?: string;
  /** Rows the whole dialog may take. */
  readonly height: number;
  /** What is wrong with a value; `null` lets it through. The field stays open on a problem. */
  readonly problem?: (value: string) => string | null;
  /** What `Enter` and `Esc` do, for the hints. */
  readonly confirmLabel?: string;
  readonly cancelLabel?: string;
  readonly onSubmit: (value: string) => void;
  /** `draft` is the text as it was left. */
  readonly onCancel: (draft: string) => void;
}) => {
  const input = useLineInput(initial);
  const [error, setError] = useState<string | null>(null);
  const room = useFieldRoom(height, {
    hintRows: 1,
    bodyRows: 1,
    messages: [error ?? description],
  });
  const submit = (text: string) => {
    const value = text.trim();
    const wrong = problem?.(value) ?? null;
    if (wrong === null) onSubmit(value);
    else setError(wrong);
  };
  useInput((typed, key) => {
    if (key.escape) onCancel(input.text);
    else if (key.return) submit(input.text);
    else {
      setError(null);
      const text = input.type(typed, key);
      if (endsWithEnter(typed)) submit(text);
    }
  });
  return (
    <FieldDialog
      title={title}
      room={room}
      message={description}
      error={error}
      hints={[
        [
          ['Enter', confirmLabel],
          ['Esc', cancelLabel],
        ],
      ]}
    >
      {input.view(room.width)}
    </FieldDialog>
  );
};
