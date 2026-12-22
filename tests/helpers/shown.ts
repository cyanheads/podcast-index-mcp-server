/**
 * @fileoverview Finds the values of `structuredContent` in what a client that only has
 * `content[]` reads: the lines, links, lists, tables and fences of the parsed Markdown.
 * @module tests/helpers/shown
 */

import type { Block, Line } from './markdown.js';

/** Where a value can be: on a line, behind a link or an image, or in a fence of its own. */
interface Place {
  fences: string[];
  lines: Line[];
}

const linesOf = (block: Block): Line[] => {
  switch (block.kind) {
    case 'code':
      return [];
    case 'heading':
      return [block.line];
    case 'list':
      return block.items;
    case 'table':
      return [...block.header, ...block.rows.flat()];
    default:
      return block.lines;
  }
};

const placeOf = (blocks: readonly Block[]): Place => ({
  fences: blocks.flatMap((block) => (block.kind === 'code' ? [block.text] : [])),
  lines: blocks.flatMap(linesOf),
});

/** Each heading of this level with everything up to the next one. */
export function sections(blocks: readonly Block[], level: number): Block[][] {
  const starts = blocks.flatMap((block, index) =>
    block.kind === 'heading' && block.level === level ? [index] : [],
  );
  return starts.map((start, index) => blocks.slice(start, starts[index + 1]));
}

/** Every line of running text, in order. */
export const textOf = (blocks: readonly Block[]): string =>
  blocks
    .flatMap(linesOf)
    .map((line) => line.text)
    .join('\n');

/** The list right under the line that begins with these words. */
export function listUnder(blocks: readonly Block[], heading: string): Line[] {
  const at = blocks.findIndex(
    (block) => block.kind === 'paragraph' && block.lines.at(-1)?.text.startsWith(heading),
  );
  const list = blocks[at + 1];
  if (at < 0 || list?.kind !== 'list') throw new Error(`No list under "${heading}".`);
  return list.items;
}

/** The rows of the only table, each cell by its column. */
export function tableRows(blocks: readonly Block[]): Record<string, Line>[] {
  const [table, ...others] = blocks.filter((block) => block.kind === 'table');
  if (!table || others.length > 0) throw new Error('There is not exactly one table.');
  return table.rows.map((cells) =>
    Object.fromEntries(table.header.map(({ text }, index) => [text, cells[index] as Line])),
  );
}

/**
 * The ways several entries can be laid out one by one: as the items of a list, or as a line with
 * a fence under it.
 */
function layouts(blocks: readonly Block[]): Place[][] {
  const lists = blocks.flatMap((block) =>
    block.kind === 'list'
      ? [block.items.map((line): Place => ({ fences: [], lines: [line] }))]
      : [],
  );
  const fenced = blocks.flatMap((block, index) => {
    const next = blocks[index + 1];
    return block.kind === 'paragraph' && next?.kind === 'code' ? [placeOf([block, next])] : [];
  });
  return [...lists, fenced];
}

const isRow = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isOnALine(value: number | string, { lines }: Place): boolean {
  if (typeof value === 'number') {
    const ways = [String(value), value.toLocaleString('en-US')].map((way) =>
      way.replace(/[.+]/g, '\\$&'),
    );
    const whole = new RegExp(`(?<![\\d.,])(?:${ways.join('|')})(?![\\d]|[.,]\\d)`);
    return lines.some(({ text }) => whole.test(text));
  }
  return /^https?:\/\//.test(value)
    ? lines.some(({ images, links }) => [...images, ...links].some(({ url }) => url === value))
    : lines.some(({ text }) => text.includes(value));
}

/**
 * The paths of the values these blocks do not show where they belong. Links must read back exactly,
 * texts in `fenced` must have a fence of their own, and the entries of a list must come in its
 * order, each with its own values. What `false` and `true` read as is for the test to say.
 * @param fenced The paths of texts of any length, such as `matches.text`.
 */
export function notShown(
  row: Readonly<Record<string, unknown>>,
  blocks: readonly Block[],
  fenced: readonly string[] = [],
): string[] {
  const walk = (value: unknown, path: string, place: Place): string[] => {
    if (value === undefined || typeof value === 'boolean') return [];
    if (Array.isArray(value)) {
      if (!value.some(isRow)) return value.flatMap((entry) => walk(entry, path, place));
      const fits = layouts(blocks).some(
        (places) =>
          places.length === value.length &&
          value.every((entry, index) => walk(entry, path, places[index] as Place).length === 0),
      );
      return fits ? [] : [path];
    }
    if (isRow(value)) {
      return Object.entries(value).flatMap(([name, entry]) =>
        walk(entry, path ? `${path}.${name}` : name, place),
      );
    }
    const isShown = fenced.includes(path)
      ? place.fences.includes(value as string)
      : isOnALine(value as number | string, place);
    return isShown ? [] : [path];
  };
  return walk(row, '', placeOf(blocks));
}
