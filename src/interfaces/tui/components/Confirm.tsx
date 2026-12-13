import { Box, Text, useInput } from 'ink';
import { useTui } from '../context.js';

/**
 * A yes/no prompt that owns the keyboard: `y` confirms, `n`/Esc cancels. Enter confirms too, unless
 * `enterCancels`: for a prompt that itself opens on Enter, where a repeated key would answer it.
 */
export const Confirm = ({
  prompt,
  warnings = [],
  enterCancels = false,
  onConfirm,
  onCancel,
}: {
  readonly prompt: string;
  /** Lines shown above the question in the warn role (e.g. links the action would orphan). */
  readonly warnings?: readonly string[];
  readonly enterCancels?: boolean;
  readonly onConfirm: () => void;
  readonly onCancel: () => void;
}) => {
  const { theme } = useTui();
  useInput((input, key) => {
    if ((key.return && !enterCancels) || input === 'y' || input === 'Y') onConfirm();
    else if (key.return || key.escape || input === 'n' || input === 'N') onCancel();
  });
  return (
    <Box flexDirection="column">
      {warnings.map((line, i) => (
        <Text key={i} {...theme.paint('warn')} wrap="truncate">
          {line}
        </Text>
      ))}
      <Text>
        <Text bold {...theme.paint('accent')}>
          {prompt}
        </Text>{' '}
        <Text dimColor>[y/N]</Text>
        <Text inverse> </Text>
      </Text>
    </Box>
  );
};
