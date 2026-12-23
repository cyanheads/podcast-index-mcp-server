/**
 * @fileoverview A publisher's text value as one line, its entities read.
 * @module tests/services/text/html.test
 */

import { describe, expect, it } from 'vitest';
import { oneLine } from '@/services/text/html.js';

describe('oneLine', () => {
  it.each([
    ['collapses whitespace, no-break spaces included', ' a \n\t b\u00a0\u00a0c ', 'a b c'],
    ['decodes the entities left in a value', 'Q&amp;A &#8217;til &eacute;&nbsp;8', 'Q&A ’til é 8'],
    ['decodes once', '&amp;lt;b&amp;gt;', '&lt;b&gt;'],
    ['leaves an entity without its semicolon', 'AT&T &copy 2024', 'AT&T &copy 2024'],
    ['keeps markup, which is only text here', '<b>x</b>', '<b>x</b>'],
  ])('%s', (_name, text, expected) => {
    expect(oneLine(text)).toBe(expected);
  });
});
