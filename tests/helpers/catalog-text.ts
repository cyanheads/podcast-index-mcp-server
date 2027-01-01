/**
 * @fileoverview The `content[]` of the catalog tools read back into their `structuredContent`,
 * field by field, from what a Markdown parser sees. A test compares the two. Text that is not
 * laid out as the tools lay it out throws, and so does anything left over.
 * @module tests/helpers/catalog-text
 */

import type { Block, Line } from './markdown.js';

type Fields = Record<string, unknown>;

const NOT_GIVEN = 'Not given';

const number = (text: string | undefined) =>
  text === undefined ? undefined : Number(text.replaceAll(',', ''));
const given = (text: string | undefined) => (text === NOT_GIVEN ? undefined : text);
/** A value inside a line, where "not given" is written small. */
const unlessNotGiven = (text: string | undefined) => (text === 'not given' ? undefined : text);
/** Categories, which hold no comma. */
const listed = (text: string | undefined) => (text === 'none' ? [] : text?.split(', '));

/** The named groups of a line that has to look like this. */
function read(line: Line | undefined, pattern: RegExp): Record<string, string | undefined> {
  const groups = line && pattern.exec(line.text)?.groups;
  if (!groups) throw new Error(`Expected ${pattern}, got: ${line?.text}`);
  return groups;
}

/** The blocks of one result, taken in order. */
class Reader {
  readonly #blocks: readonly Block[];
  #at = 0;

  constructor(blocks: readonly Block[]) {
    this.#blocks = blocks;
  }

  /** The next block when it is of this kind. */
  take<Kind extends Block['kind']>(kind: Kind): Extract<Block, { kind: Kind }> | undefined {
    const block = this.#blocks[this.#at];
    if (block?.kind !== kind) return;
    this.#at++;
    return block as Extract<Block, { kind: Kind }>;
  }

  /** The next block's line when it is a heading of this level. */
  heading(level: number): Line | undefined {
    const block = this.#blocks[this.#at];
    if (block?.kind !== 'heading' || block.level !== level) return;
    this.#at++;
    return block.line;
  }

  /** The lines of the next block, which has to be a paragraph. */
  lines(): Line[] {
    const block = this.take('paragraph') as { lines: Line[] } | undefined;
    if (!block) throw new Error(`Expected a paragraph: ${JSON.stringify(this.#blocks[this.#at])}`);
    return block.lines;
  }

  /** The next block when it is a paragraph that starts like this. */
  paragraph(start: string): Line[] | undefined {
    const block = this.#blocks[this.#at];
    if (block?.kind !== 'paragraph' || !block.lines[0]?.text.startsWith(start)) return;
    this.#at++;
    return block.lines;
  }

  items(): Line[] {
    return this.take('list')?.items ?? [];
  }

  /** The notice, which comes last. */
  end(): Fields {
    const quote = this.take('quote') as { lines: Line[] } | undefined;
    const rest = this.#blocks.slice(this.#at);
    if (rest.length > 0) throw new Error(`Left over: ${JSON.stringify(rest).slice(0, 500)}`);
    return quote ? { notice: quote.lines.map((line) => line.text).join('\n') } : {};
  }
}

/** A link, or an address that is no web address and is printed as text: `Label (address)`. */
function address(line: Line, label: string, from: 'images' | 'links'): string | undefined {
  return (
    line[from].find((one) => one.label === label)?.url ??
    new RegExp(`^${label} \\((.*?)\\)(?: \\| Feed \\| .*)?$`).exec(line.text)?.[1]
  );
}

/** A whole catalog record, from the heading above it to the description below. */
function readShow(title: Line, reader: Reader): Fields {
  const [facts, ratings, ids, links, artwork, ...more] = reader.lines();
  if (!links || !artwork || !ids) throw new Error(`A show with too few lines: ${title.text}`);
  const { author, episodes, newest, duration, oldest, asOf, added } = read(
    facts,
    /^Feed ID \d+ \| By (?<author>.*) \| (?<episodes>[\d,]+) episodes?, newest (?<newest>\S+|not given)(?: \((?<duration>\d+) s\))?, oldest (?<oldest>\S+|not given), as of (?<asOf>\S+|not given) \| Added (?<added>\S+|not given)$/,
  );
  const { popularity, recommended, explicit, language, categories } = read(
    ratings,
    /^Popularity tier (?<popularity>\d+) \| Recommended by (?<recommended>[\d,]+) \| Explicit: (?<explicit>yes|no) \| Language: (?<language>.*) \| Categories: (?<categories>.*)$/,
  );
  const { apple } = read(ids, /^Podcast GUID: .* \| Apple ID: (?<apple>\d+|Not given)$/);
  const hasApple = apple !== NOT_GIVEN;
  const copy = more.find((line) => line.text.startsWith('Likely copy of: '));
  const original =
    copy &&
    read(copy, /^Likely copy of: feed \d+, (?<title>.*) \(confidence (?<confidence>[\d.]+)\)$/);
  const isBare = more.some((line) => line.text === 'Description: Not given');
  if (more.length !== Number(Boolean(copy)) + Number(isBare)) {
    throw new Error(`Unexpected lines: ${more.map((line) => line.text).join('\n')}`);
  }
  const description = isBare ? undefined : reader.take('code');
  if (!isBare && description?.language !== 'text') throw new Error(`No description: ${title.text}`);
  return {
    feed_id: number(facts?.codes[0]),
    title: given(title.text),
    author: given(author),
    description: description?.text,
    website: address(links, 'Website', 'links'),
    feed_url: address(links, 'Feed', 'links'),
    image_url: address(artwork, 'Artwork', 'images'),
    podcast_guid: ids.codes.length > Number(hasApple) ? ids.codes[0] : undefined,
    apple_id: hasApple ? number(ids.codes.at(-1)) : undefined,
    apple_url: address(links, 'Apple Podcasts', 'links'),
    podcast_index_url: address(links, 'Podcast Index', 'links'),
    language: given(language),
    categories: listed(categories),
    explicit: explicit === 'yes',
    episode_count: number(episodes),
    newest_episode: unlessNotGiven(newest),
    newest_duration_s: number(duration),
    oldest_episode: unlessNotGiven(oldest),
    episodes_as_of: unlessNotGiven(asOf),
    added: unlessNotGiven(added),
    popularity: number(popularity),
    recommended_by: number(recommended),
    ...(original && {
      copy_of: {
        feed_id: number(copy.codes[0]),
        title: given(original.title),
        confidence: Number(original.confidence),
      },
    }),
  };
}

/** The line above everything: a count, then the snapshot and the next offset. */
function readTop(reader: Reader): { count: number | undefined; fields: Fields } {
  const { count, snapshot, next } = read(
    reader.lines()[0],
    /^(?<count>[\d,]+) \w+ · catalog snapshot (?<snapshot>\S+)(?: · next offset (?<next>\d+))?$/,
  );
  return {
    count: number(count),
    fields: { snapshot_date: snapshot, next_offset: number(next) },
  };
}

export function readSearch(blocks: readonly Block[]): Fields {
  const reader = new Reader(blocks);
  const { count, fields } = readTop(reader);
  const shows: Fields[] = [];
  for (let title = reader.heading(3); title; title = reader.heading(3)) {
    shows.push(readShow(title, reader));
  }
  const counts = (key: string) => {
    if (reader.paragraph('None')) return [];
    return reader.items().map((line) => {
      const { name, matches } = read(line, /^(?<name>.*): (?<matches>[\d,]+)$/);
      return { [key]: name, matches: number(matches) };
    });
  };
  const words = reader.paragraph('Matches for each word on its own:') && counts('word');
  const filters = reader.paragraph('Matches without each filter:') && counts('filter');
  return {
    shows,
    total: count,
    ...fields,
    ...(words && { no_match: { words, without_filter: filters } }),
    ...reader.end(),
  };
}

const readDeferred = (reader: Reader) => reader.paragraph('Deferred: ')?.[0]?.codes;

export function readLookups(blocks: readonly Block[]): Fields {
  const reader = new Reader(blocks);
  const { count, fields } = readTop(reader);
  const results: Fields[] = [];
  for (let input = reader.heading(2); input; input = reader.heading(2)) {
    const [state, guidance, replacement] = reader.lines();
    const { found, by } = read(state, /^Found: (?<found>yes|no)(?:, by (?<by>\w+))?$/);
    const title = reader.heading(3);
    const show = title && readShow(title, reader);
    const line = reader.paragraph('Other feeds with this ID: ')?.[0];
    const others = line && read(line, /: (?<count>[\d,]+)(?: · next_other_offset (?<next>\d+))?$/);
    results.push({
      input: input.codes[0],
      found: found === 'yes',
      matched_by: by,
      guidance: guidance?.text,
      replaced_by: number(replacement?.codes[0]),
      show,
      ...(others && {
        other_match_count: number(others.count),
        next_other_offset: number(others.next),
        other_matches: reader.items().map((line) => {
          const { author, newest, duration, asOf } = read(
            line,
            /\(feed \d+\) by (?<author>.*) \| newest (?<newest>\S+|not given)(?: \((?<duration>\d+) s\))?, as of (?<asOf>\S+|not given)$/,
          );
          return {
            feed_id: number(line.codes[0]),
            title: given(line.bold[0]),
            author: given(author),
            newest_episode: unlessNotGiven(newest),
            newest_duration_s: number(duration),
            episodes_as_of: unlessNotGiven(asOf),
          };
        }),
      }),
    });
  }
  if (count !== results.length) throw new Error(`${count} references, ${results.length} read.`);
  return { results, deferred: readDeferred(reader), ...fields, ...reader.end() };
}

/** A connected show, and what its list adds after the categories. */
function readRelatedShow(line: Line): { details: string; show: Fields } {
  const [title = ''] = line.bold;
  const { author, episodes, newest, duration, asOf, popularity, recommended, ...rest } = read(
    { ...line, text: line.text.slice(title.length) },
    /^ \(feed \d+\) by (?<author>.*) \| (?<episodes>[\d,]+) episodes?, newest (?<newest>\S+|not given)(?: \((?<duration>\d+) s\))?, as of (?<asOf>\S+|not given) \| Popularity tier (?<popularity>\d+) \| Recommended by (?<recommended>[\d,]+) \| Language: (?<language>.*) \| Categories: (?<categories>.*?)(?: \| (?<details>(?:Shared recommenders|Added) .*))?$/,
  );
  return {
    details: rest.details ?? '',
    show: {
      feed_id: number(line.codes[0]),
      title: given(title),
      author: given(author),
      language: given(rest.language),
      categories: listed(rest.categories),
      episode_count: number(episodes),
      newest_episode: unlessNotGiven(newest),
      newest_duration_s: number(duration),
      episodes_as_of: unlessNotGiven(asOf),
      popularity: number(popularity),
      recommended_by: number(recommended),
    },
  };
}

function readAlsoRecommended(line: Line): Fields {
  const { details, show } = readRelatedShow(line);
  const { shared, inputs, names } = read(
    { ...line, text: details },
    /^Shared recommenders (?<shared>\d+), with (?<inputs>\d+(?:, \d+)*): (?<names>.*)$/,
  );
  const sharedWith = inputs?.split(', ').map(Number) ?? [];
  let rest = names ?? '';
  const recommenders = line.codes.slice(1 + sharedWith.length).map((id) => {
    const end = rest.indexOf(` (${id})`);
    if (end === -1) throw new Error(`No recommender ${id} in: ${rest}`);
    const title = given(rest.slice(0, end));
    rest = rest.slice(end + ` (${id})`.length).replace(/^; /, '');
    return { feed_id: Number(id), title };
  });
  if (rest) throw new Error(`Left over: ${rest}`);
  return { ...show, shared_recommenders: number(shared), shared_with: sharedWith, recommenders };
}

function readOtherFeed(line: Line): Fields {
  const { details, show } = readRelatedShow(line);
  const { added, label, confidence, original } = read(
    { ...line, text: details },
    /^Added (?<added>\S+|not given) \| Label: (?<label>\w+), confidence (?<confidence>[\d.]+), likely original: (?<original>\w+|not given)$/,
  );
  return {
    ...show,
    added: unlessNotGiven(added),
    label,
    confidence: Number(confidence),
    likely_original: unlessNotGiven(original),
  };
}

export function readRelated(blocks: readonly Block[]): Fields {
  const reader = new Reader(blocks);
  const { count, fields } = readTop(reader);
  const list = (level: number, heading: string, row: (line: Line) => Fields) => {
    const title = reader.heading(level);
    if (title?.text !== heading) throw new Error(`Expected "${heading}", got "${title?.text}".`);
    const { total } = read(reader.lines()[0], /^Total: (?<total>[\d,]+)$/);
    return { total: number(total), shows: reader.items().map(row) };
  };
  const plain = (line: Line) => readRelatedShow(line).show;
  const also = list(2, 'Also recommended by the same podcasters', readAlsoRecommended);
  const inputs: Fields[] = [];
  for (let input = reader.heading(2); input; input = reader.heading(2)) {
    const [state, about, replacement] = reader.lines();
    const found = read(state, /^Found: (?<found>yes|no)$/).found === 'yes';
    if (!found) {
      inputs.push({
        input: input.codes[0],
        found,
        guidance: about?.text,
        replaced_by: number(replacement?.codes[0]),
      });
      continue;
    }
    const { added, language, categories } = read(
      about,
      /\(feed \d+\) \| Added (?<added>\S+|not given) \| Language: (?<language>.*) \| Categories: (?<categories>.*)$/,
    );
    inputs.push({
      input: input.codes[0],
      found,
      feed_id: number(about?.codes[0]),
      title: given(about?.bold[0]),
      added: unlessNotGiven(added),
      language: given(language),
      categories: listed(categories),
      recommending_shows: list(3, 'Recommended by', plain),
      recommended_shows: list(3, 'Recommends', plain),
      other_feeds: list(3, 'Other feeds of this show', readOtherFeed),
    });
  }
  if (count !== inputs.length) throw new Error(`${count} references, ${inputs.length} read.`);
  return {
    also_recommended: also,
    inputs,
    deferred: readDeferred(reader),
    ...fields,
    ...reader.end(),
  };
}

export function readReference(blocks: readonly Block[]): Fields {
  const reader = new Reader(blocks);
  const [top] = reader.lines();
  const topic = top?.bold[0];
  const { total, next, snapshot } = read(
    top,
    /^\w+(?: · (?<total>[\d,]+) values? · catalog snapshot (?<snapshot>\S+))?(?: · next offset (?<next>\d+))?$/,
  );
  const fields: Fields = { topic, total: number(total), next_offset: number(next) };
  if (topic === 'categories' || topic === 'languages') {
    fields.snapshot_date = snapshot;
    fields.rows = reader.items().map((line) => {
      const [value = ''] = line.codes;
      const { shows } = read(
        { ...line, text: line.text.slice(value.length) },
        /^: (?<shows>[\d,]+) shows?$/,
      );
      return { value, shows: number(shows) };
    });
  }
  if (topic === 'identifiers') {
    fields.identifiers = reader.items().map((line) => {
      const [form = '', example = ''] = [line.bold[0], line.codes[0]];
      const start = `${form}, such as ${example}. `;
      if (!line.text.startsWith(start)) throw new Error(`Expected "${start}": ${line.text}`);
      return { form, example, notes: line.text.slice(start.length) };
    });
  }
  if (topic === 'coverage') {
    const said = new Map(
      reader.items().map((line) => {
        const { name = '', value = '' } = read(line, /^(?<name>[^:]+): (?<value>.*)$/);
        return [name, value];
      }),
    );
    const unless = (absent: string, name: string) =>
      said.get(name) === absent ? undefined : said.get(name);
    if (!reader.paragraph('Not available:')) throw new Error('Nothing is said to be missing.');
    fields.coverage = {
      ready: said.get('Ready') === 'yes',
      snapshot_date: unless('none', 'Catalog snapshot'),
      shows: number(unless('none', 'Shows')),
      built_at: unless('none', 'Built at'),
      build: said.get('Build'),
      build_step: said.get('Build step'),
      build_started_at: said.get('Build started at'),
      not_available: reader.items().map((line) => line.text),
    };
  }
  return { ...fields, ...reader.end() };
}
