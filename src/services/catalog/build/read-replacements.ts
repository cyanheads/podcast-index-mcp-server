/**
 * @fileoverview Read the two numeric columns in podcastindex_dead_feeds.csv and resolve chains.
 * @module services/catalog/build/read-replacements
 */

import { createReadStream } from 'node:fs';
import { serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';

function malformed() {
  return serviceUnavailable(
    'podcastindex_dead_feeds.csv from Podcast Index must contain a feed ID, a comma and an optional target ID per line. Check the next upload.',
    { reason: 'bad_daily_file' },
  );
}

/**
 * Reads the headerless ASCII file without buffering lines. A terminal ID still needs to be
 * checked against the independently dated show snapshot once its indexes exist.
 * @throws A bad_daily_file error on malformed or duplicate rows.
 */
export async function readReplacements(path: string): Promise<Map<number, number>> {
  // One bit per retired ID, including millions of blank targets. Never allocate up to a sparse ID.
  const words = new Map<number, number>();
  const isRetired = (feed: number) =>
    ((words.get(Math.floor(feed / 32)) ?? 0) & (1 << (feed % 32))) !== 0;
  const links = new Map<number, number>();
  let id = 0;
  let value = 0;
  let cr = false;
  function finish() {
    if (!id || isRetired(id)) throw malformed();
    const word = Math.floor(id / 32);
    words.set(word, (words.get(word) ?? 0) | (1 << (id % 32)));
    if (value) links.set(id, value);
    id = 0;
    value = 0;
  }
  for await (const chunk of createReadStream(path)) {
    for (const byte of chunk) {
      if (cr && byte !== 10) throw malformed();
      cr = byte === 13;
      if (byte === 10) finish();
      else if (byte === 44 && !id && value) {
        id = value;
        value = 0;
      } else if (byte >= 48 && byte <= 57) {
        value = value * 10 + (byte - 48);
        if (!value || !Number.isSafeInteger(value)) throw malformed();
      } else if (!cr) throw malformed();
    }
  }
  if (cr) throw malformed();
  if (id || value) finish();
  if (!words.size) throw malformed();

  /**
   * Consume each edge once. Revisiting a consumed retired ID without a resolved target
   * means a cycle or a chain that ends at a blank row.
   */
  const resolved = new Map<number, number>();
  for (const first of links.keys()) {
    const chain: number[] = [];
    let current = first;
    for (let next = links.get(current); next !== undefined; next = links.get(current)) {
      chain.push(current);
      links.delete(current);
      current = next;
    }
    const target = isRetired(current) ? resolved.get(current) : current;
    if (target !== undefined) for (const old of chain) resolved.set(old, target);
  }
  return resolved;
}
