/**
 * @fileoverview Every token of a folded text, placed in the original.
 * @module tests/helpers/offsets
 */

import type { FoldedText } from '@/services/text/normalize.js';

/** Where each token begins, up to the first that is not placed: one more than there are tokens is asked for. */
export function offsetsOf(folded: FoldedText): number[] {
  const offsets: number[] = [];
  for (let token = 0; ; token++) {
    const offset = folded.offsetOf(token);
    if (offset === undefined) return offsets;
    offsets.push(offset);
  }
}
