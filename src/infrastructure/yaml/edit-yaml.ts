import { isDeepStrictEqual } from 'node:util';
import {
  Document,
  isCollection,
  isMap,
  isScalar,
  isSeq,
  Lexer,
  parseDocument,
  Scalar,
  type Pair,
  type ParsedNode,
  type YAMLMap,
  type YAMLSeq,
} from 'yaml';
import { validation, type AppError } from '../../domain/errors.js';
import { err, ok, type Result } from '../../domain/result.js';

/*
 * Edits single values of a YAML mapping a person maintains by hand. Serializing a parsed document
 * moves some comments and normalizes spacing far from the edit, so an edit is spliced into the
 * text where the parser says the value is, and every other byte stays. A shape the splicing does
 * not cover is serialized from the document instead. Either way the result is parsed again and
 * must hold exactly the intended data, or the edit is refused; so is one that would lose a comment
 * on anything but what it removes.
 */

/** A top-level key, or a key of a top-level mapping. */
export type YamlPath = readonly [head: string, name?: string];

export type YamlEdit =
  | { readonly path: YamlPath; readonly value: unknown }
  | { readonly path: YamlPath; readonly unset: true };

type Data = Readonly<Record<string, unknown>>;

const isData = (value: unknown): value is Data =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const without = (data: Data, key: string): Data =>
  Object.fromEntries(Object.entries(data).filter(([k]) => k !== key));

/**
 * What `data` is after one edit. Removing the last key of a mapping removes the mapping; one that
 * does not hold the key is left alone, even when it is empty.
 */
export const applyYamlEdit = (data: Data, edit: YamlEdit): Data => {
  const [head, name] = edit.path;
  if (name === undefined) {
    return 'unset' in edit ? without(data, head) : { ...data, [head]: edit.value };
  }
  const parent = isData(data[head]) ? data[head] : {};
  if (!('unset' in edit)) return { ...data, [head]: { ...parent, [name]: edit.value } };
  if (!Object.hasOwn(parent, name)) return data;
  const rest = without(parent, name);
  return Object.keys(rest).length === 0 ? without(data, head) : { ...data, [head]: rest };
};

type MapNode = YAMLMap<ParsedNode, ParsedNode | null>;
type MapPair = Pair<ParsedNode, ParsedNode | null>;

const STRINGIFY = { lineWidth: 0, flowCollectionPadding: false } as const;

/** `value` on one line, quoted as its surroundings need; a string keeps the quotes of `like`. */
const inline = (value: unknown, inFlow: boolean, like?: ParsedNode): string => {
  const doc = new Document(inFlow ? [value] : value);
  const node = isSeq(doc.contents) && inFlow ? doc.contents.items[0] : doc.contents;
  if (typeof value === 'string' && isScalar(node) && isScalar(like)) {
    if (like.type === Scalar.QUOTE_DOUBLE || like.type === Scalar.QUOTE_SINGLE) {
      node.type = like.type;
    }
  }
  const collectionStyle = isCollection(doc.contents) ? 'flow' : 'any';
  const text = doc.toString({ ...STRINGIFY, collectionStyle }).trimEnd();
  return inFlow ? text.slice(1, -1) : text;
};

const pairOf = (map: MapNode, key: string): MapPair | undefined =>
  map.items.find((pair) => isScalar(pair.key) && pair.key.value === key);

/** Nothing written after the key: it parses to null. */
const isBare = (node: ParsedNode | null): boolean =>
  node === null || (isScalar(node) && node.value === null && node.range[0] === node.range[1]);

/** Where what `node` says ends, short of the comments and line breaks the parser counts in. */
const endOfNode = (text: string, node: ParsedNode): number => {
  if (isMap(node) && !node.flow) {
    const last = (node as MapNode).items.at(-1);
    if (last) return endOfPair(text, last);
  }
  if (isSeq(node) && !node.flow) {
    const last = (node as YAMLSeq<ParsedNode>).items.at(-1);
    if (last) return endOfNode(text, last);
  }
  let end = node.range[1];
  while (text[end - 1] === '\n') end -= 1;
  return end;
};

const endOfPair = (text: string, { key, value }: MapPair): number =>
  value === null || isBare(value) ? key.range[1] : endOfNode(text, value);

const lineStart = (text: string, offset: number): number => text.lastIndexOf('\n', offset - 1) + 1;

/** The start of the line after the one `offset` is on, or the end of the text. */
const nextLine = (text: string, offset: number): number => {
  const end = text.indexOf('\n', offset);
  return end < 0 ? text.length : end + 1;
};

const splice = (text: string, start: number, end: number, replacement: string): string =>
  text.slice(0, start) + replacement + text.slice(end);

/** Whole lines at the start of a line; the text before may lack its last newline. */
const insertLines = (text: string, at: number, lines: string): string =>
  splice(text, at, at, (at > 0 && text[at - 1] !== '\n' ? '\n' : '') + lines);

const restOfLine = (text: string, offset: number): string =>
  text.slice(offset, nextLine(text, offset)).trimEnd();

const commentsOf = (text: string): readonly string[] => {
  const comments: string[] = [];
  let scalar = false; // the lexer announces a plain scalar, which may hold a `#`
  for (const token of new Lexer().lex(text)) {
    if (!scalar && token.startsWith('#')) comments.push(token);
    scalar = token === '\u001F';
  }
  return comments;
};

/** Whether `from` to `to`, in a flow collection, is alone on its lines but for a comma and a comment. */
const onOwnLines = (text: string, from: number, to: number): boolean =>
  text.slice(lineStart(text, from), from).trim() === '' &&
  /^[ \t]*,?[ \t]*(#.*)?$/.test(restOfLine(text, to));

const hasComma = (text: string, end: number): boolean => /^[ \t]*,/.test(restOfLine(text, end));

const afterColon = (text: string, key: ParsedNode): number => text.indexOf(':', key.range[1]) + 1;

/** A flow list laid out like a block one: `[`, then each item on lines of its own, then `]`. */
const isOnePerLine = (text: string, { items, range }: YAMLSeq<ParsedNode>): boolean =>
  items.length > 0 &&
  /^\[[ \t]*(#.*)?$/.test(restOfLine(text, range?.[0] ?? 0)) &&
  items.every((node, i) => {
    const end = endOfNode(text, node);
    return onOwnLines(text, node.range[0], end) && (i === items.length - 1 || hasComma(text, end));
  });

/**
 * A list written one item per line, in block or flow style. An item that stays keeps its line, with the comments above it,
 * wherever it goes; a new value takes over the line of the item it replaces; the comments above an
 * item that is gone go to the one after it.
 */
const spliceItems = (
  text: string,
  key: ParsedNode,
  seq: YAMLSeq<ParsedNode>,
  values: readonly unknown[],
): string => {
  const flow = seq.flow === true;
  const opening = seq.range?.[0] ?? 0;
  const start = nextLine(text, flow ? opening : key.range[1]);
  let end = start;
  const items = seq.items.map((node) => {
    const from = lineStart(text, node.range[0]);
    const above = text.slice(end, from);
    const nodeEnd = endOfNode(text, node);
    end = nextLine(text, nodeEnd);
    const line = text.slice(from, end).replace(/\n?$/, '\n');
    return { node, above, from, line, nodeEnd, comma: flow && hasComma(text, nodeEnd) };
  });
  type Item = (typeof items)[number];
  const free = new Set(items);
  const take = (item: Item | undefined): Item | undefined =>
    item && free.delete(item) ? item : undefined;
  const same = values.map((value) =>
    take([...free].find(({ node }) => isScalar(node) && node.value === value)),
  );
  const taken = values.map((_, i) => same[i] ?? take(items[i]));

  const above = new Map<Item, string>();
  let orphaned = '';
  for (const item of items) {
    above.set(item, free.has(item) ? '' : orphaned + item.above);
    orphaned = free.has(item) ? orphaned + item.above : '';
  }
  const first = flow ? (seq.items[0]?.range[0] ?? start) : opening;
  const indent = text.slice(lineStart(text, first), first) + (flow ? '' : '- ');
  const lastComma = items.at(-1)?.comma === true;
  const lines = values.map((value, i) => {
    const item = taken[i];
    const separated = flow && (i < values.length - 1 || lastComma);
    if (!item) return `${indent}${inline(value, flow)}${separated ? ',' : ''}\n`;
    const { node, from, nodeEnd, comma } = item;
    const at = nodeEnd - from;
    const line = separated && !comma ? splice(item.line, at, at, ',') : item.line;
    return (
      (above.get(item) ?? '') +
      (same[i]
        ? line
        : splice(line, node.range[0] - from, node.range[1] - from, inline(value, flow, node)))
    );
  });
  const next = splice(text, start, end, lines.join('') + orphaned);
  return values.length > 0 || flow
    ? next
    : splice(next, afterColon(text, key), afterColon(text, key), ' []');
};

const replaceValue = (
  text: string,
  pair: MapPair,
  value: unknown,
  inFlow: boolean,
): string | null => {
  const { key, value: node } = pair;
  if (node === null || isBare(node)) {
    const at = afterColon(text, key);
    return splice(text, at, at, ` ${inline(value, inFlow)}`);
  }
  if (isSeq(node) && Array.isArray(value)) {
    const seq = node as YAMLSeq<ParsedNode>;
    if (!seq.flow || isOnePerLine(text, seq)) return spliceItems(text, key, seq, value);
  }
  if (
    isCollection(node) &&
    node.flow &&
    commentsOf(text.slice(node.range[0], node.range[1])).length > 0
  ) {
    return null;
  }
  return splice(text, node.range[0], node.range[1], inline(value, inFlow, node));
};

const insertPair = (text: string, map: MapNode, key: string, value: unknown): string => {
  const last = map.items.at(-1);
  if (map.flow) {
    const pair = inline({ [key]: value }, true).slice(1, -1);
    const at = last ? endOfPair(text, last) : (map.range?.[0] ?? 0) + 1;
    return splice(text, at, at, last ? `, ${pair}` : pair);
  }
  const column = last ? last.key.range[0] - lineStart(text, last.key.range[0]) : 0;
  let at = last && column > 0 ? nextLine(text, endOfPair(text, last)) : text.length;
  // Comments at the keys' own indentation still belong to the mapping.
  const comment = new RegExp(`^ {${String(column)},}#`);
  while (at < text.length && comment.test(text.slice(at))) at = nextLine(text, at);
  return insertLines(text, at, blockLines({ [key]: value }, column));
};

/** `data` as block lines at an indentation, with lists and empty mappings on one line. */
const blockLines = (data: Data, column: number): string =>
  Object.entries(data)
    .map(([key, value]) => `${' '.repeat(column)}${inline(key, false)}: ${inline(value, false)}\n`)
    .join('');

const removePair = (text: string, map: MapNode, pair: MapPair): string | null => {
  const start = pair.key.range[0];
  const end = endOfPair(text, pair);
  if (!map.flow || onOwnLines(text, start, end)) {
    return splice(text, lineStart(text, start), nextLine(text, end), '');
  }
  const at = map.items.indexOf(pair);
  const [before, after] = [map.items[at - 1], map.items[at + 1]];
  const from = before && !after ? endOfPair(text, before) : start;
  const to = after ? after.key.range[0] : end;
  // A comment between two keys may be about the one that stays.
  const between = text.slice(from, start) + text.slice(end, to);
  return commentsOf(between).length > 0 ? null : splice(text, from, to, '');
};

/** The indentation step of the file: that of its first nested key. */
const stepOf = (text: string): number => /^( +)[^\s#-]/m.exec(text)?.[1]?.length ?? 2;

/** The edit on the text alone; `null` for a shape only the document can take. */
const spliced = (text: string, top: MapNode, edit: YamlEdit): string | null => {
  const [head, name] = edit.path;
  const outer = pairOf(top, head);
  const unset = 'unset' in edit;
  if (name === undefined) {
    if (unset) return outer ? removePair(text, top, outer) : text;
    return outer
      ? replaceValue(text, outer, edit.value, top.flow === true)
      : insertPair(text, top, head, edit.value);
  }
  if (!outer || (isBare(outer.value) && !top.flow)) {
    if (unset) return text;
    const step = ' '.repeat(stepOf(text));
    if (top.flow) return insertPair(text, top, head, { [name]: edit.value });
    const lines = blockLines({ [name]: edit.value }, step.length);
    return outer
      ? insertLines(text, nextLine(text, outer.key.range[1]), lines)
      : insertLines(text, text.length, `${inline(head, false)}:\n${lines}`);
  }
  if (!isMap(outer.value)) return null;
  const parent = outer.value as MapNode;
  const pair = pairOf(parent, name);
  if (!unset) {
    return pair
      ? replaceValue(text, pair, edit.value, parent.flow === true)
      : insertPair(text, parent, name, edit.value);
  }
  if (!pair) return text;
  if (parent.items.length > 1) return removePair(text, parent, pair);
  if (parent.flow) {
    const [opening, closing] = parent.range ?? [0, 0];
    const around =
      text.slice(opening, pair.key.range[0]) +
      text.slice(nextLine(text, endOfPair(text, pair)), closing);
    return commentsOf(around).length > 0 ? null : removePair(text, top, outer);
  }
  // Its only key: the line that opens the mapping goes too, and comments inside it stay.
  const rest = removePair(text, parent, pair);
  if (rest === null) return null;
  const opening = outer.key.range[0];
  return splice(rest, lineStart(rest, opening), nextLine(rest, opening), '');
};

/** The edit through the document, which handles every shape but normalizes the whole text. */
const serialized = (doc: Document, edit: YamlEdit, expected: Data): string => {
  const [head] = edit.path;
  if ('unset' in edit) {
    doc.deleteIn(edit.path);
    if (!Object.hasOwn(expected, head)) doc.delete(head);
  } else if (edit.path.length === 1 || isCollection(doc.get(head))) {
    doc.setIn(edit.path, doc.createNode(edit.value));
  } else {
    doc.set(head, doc.createNode(expected[head]));
  }
  return doc.toString(STRINGIFY);
};

/** `next` if every comment of `text` is still in it. */
const keepingComments = (text: string, next: string): string | null => {
  const left = [...commentsOf(next)];
  for (const comment of commentsOf(text)) {
    const at = left.indexOf(comment);
    if (at < 0) return null;
    left.splice(at, 1);
  }
  return next;
};

/** Whether `attempt` gives a text that holds exactly `expected`. */
const holding = (attempt: () => string | null, expected: Data): string | null => {
  try {
    const text = attempt();
    if (text === null) return null;
    const doc = parseDocument(text);
    return doc.errors.length === 0 && isDeepStrictEqual(doc.toJS(), expected) ? text : null;
  } catch {
    return null; // e.g. an alias whose anchor the edit removed
  }
};

const editOnce = (text: string, edit: YamlEdit): Result<string, AppError> => {
  const doc = parseDocument(text);
  let data: unknown;
  try {
    if (doc.errors[0]) throw doc.errors[0];
    data = doc.toJS(); // throws on an alias without an anchor
  } catch (cause) {
    return err(validation('Invalid YAML', { cause: String(cause) }));
  }
  if (!isMap(doc.contents) || !isData(data)) return err(validation('Not a YAML mapping'));
  const top = doc.contents as MapNode;
  const expected = applyYamlEdit(data, edit);
  const next =
    holding(() => spliced(text, top, edit), expected) ??
    holding(() => keepingComments(text, serialized(doc, edit, expected)), expected);
  return next === null
    ? err(validation(`${edit.path.join('.')} is written in a way only an editor can change safely`))
    : ok(next);
};

/** `text` after the edits, in order; unchanged where they change nothing. */
export const editYaml = (text: string, edits: readonly YamlEdit[]): Result<string, AppError> => {
  // Only a file that uses CRLF throughout is worked on as LF and turned back.
  const crlf = text.includes('\r\n') && !/(^|[^\r])\n/.test(text);
  const bom = text.startsWith('﻿') ? '﻿' : '';
  let current = text.slice(bom.length);
  if (crlf) current = current.replaceAll('\r\n', '\n');
  for (const edit of edits) {
    const next = editOnce(current, edit);
    if (!next.ok) return next;
    current = next.value;
  }
  return ok(bom + (crlf ? current.replaceAll('\n', '\r\n') : current));
};
