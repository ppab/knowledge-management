/*
 * Fitting text to terminal cells. Terminals disagree on rare characters; these rules err on the
 * wide side, so that text measured here never runs past its room.
 */

const ZERO = /^[\p{M}\p{Cf}]$/u;
const WIDE =
  /^[\p{Emoji_Presentation}\u1100-\u115F\u2E80-\u303E\u3041-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE6F\uFF00-\uFF60\uFFE0-\uFFE6\u{20000}-\u{3FFFD}]$/u;
/** Makes the symbol before it an emoji, which is one cell wider. */
const EMOJI_VARIATION = '\uFE0F';

/** The cells one character (a code point) takes. */
export const cellWidth = (char: string): number => {
  if (char === EMOJI_VARIATION) return 1;
  if (ZERO.test(char)) return 0;
  return WIDE.test(char) ? 2 : 1;
};

/** `text` as lines of at most `width` characters, broken at spaces where there are any. */
export const wrapLines = (text: string, width: number, indent = ''): string[] => {
  const lines: string[] = [];
  let rest = text;
  while (rest.length > width) {
    const space = rest.lastIndexOf(' ', width);
    const end = space > 0 && rest.slice(0, space).trim() !== '' ? space : width;
    lines.push(rest.slice(0, end));
    rest = `${indent}${rest.slice(end).trimStart()}`;
  }
  return [...lines, rest];
};
