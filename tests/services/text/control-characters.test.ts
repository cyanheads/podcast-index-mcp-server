/**
 * @fileoverview Control characters in published text and links: none reaches a value but the tab
 * and the line feed, whether it was typed or written as an entity.
 * @module tests/services/text/control-characters.test
 */

import { describe, expect, it } from 'vitest';
import { httpUrl } from '@/services/text/http-url.js';
import { notesToMarkdown } from '@/services/text/notes-markdown.js';
import { onlyEpisode, rss } from '../../helpers/feeds.js';

/** Every control character but tab, line feed, and those that end a line. */
const CONTROLS = Array.from({ length: 0xa0 }, (_, code) => String.fromCharCode(code))
  .filter((character) => /\p{Cc}/u.test(character) && !/[\t\n\v\f\r\u{85}]/u.test(character))
  .join('');

describe('notes', () => {
  it.each([
    ['plain text', `a${CONTROLS}b\tc`, 'ab c'],
    ['HTML', `<p>a${CONTROLS}b</p>`, 'ab'],
    ['entities in plain text', 'a&#27;[2J&#7;b', 'a[2Jb'],
    ['entities in HTML', '<p>a&#27;[2J&#x9d;b</p>', 'a[2Jb'],
    ['code', '<pre>a&#27;b\n\tc</pre>', '```\nab\n\tc\n```'],
    [
      'the text of an image',
      '<img src="https://e.example/i" alt="a&#27;b">',
      '![ab](<https://e.example/i>)',
    ],
    ['a link', '<a href="https://e.example/&#27;x">a</a>', '[a](<https://e.example/x>)'],
  ])('lose them in %s', (_name, html, expected) => {
    expect(notesToMarkdown(html)).toBe(expected);
  });

  it('keep every kind of line break as one', () => {
    expect(notesToMarkdown('a\vb\fc\rd\r\ne\u{85}f\u{2028}g&#13;h')).toBe(
      ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'].join('  \n'),
    );
  });
});

it('a link loses them', () => {
  expect(httpUrl(`https://e.example/a${CONTROLS}\n/b`)).toBe('https://e.example/a/b');
});

it('an episode holds none in any field', () => {
  const dirty = 'x&#27;[31m&#7;\u{9b}y';
  const episode = onlyEpisode(
    rss(
      `<item><guid>${dirty}</guid><title>${dirty}</title><description>${dirty} &amp;#27;</description><link>https://e.example/${dirty}</link><enclosure url="https://e.example/${dirty}" type="audio/${dirty}"/><podcast:person role="${dirty}" href="https://e.example/${dirty}">${dirty}</podcast:person><podcast:transcript url="https://e.example/${dirty}" type="${dirty}" language="${dirty}"/></item>`,
    ),
  );
  expect(episode.transcripts).toHaveLength(1);
  expect(episode.notes).toBe('x[31my');
  expect(JSON.stringify(episode)).not.toMatch(/\\u00[0189]|[\u{7f}-\u{9f}]/u);
});
