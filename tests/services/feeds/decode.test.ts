/**
 * @fileoverview Which encoding a body is read in, and how single values are cleaned.
 * @module tests/services/feeds/decode.test
 */

import { describe, expect, it } from 'vitest';
import { decodeBody, isRecord, oneLine } from '@/services/feeds/decode.js';
import { httpUrl } from '@/services/text/http-url.js';

const utf8 = (text: string) => new TextEncoder().encode(text);
/** Each character as the one byte of its code. */
const bytes = (text: string) => Uint8Array.from(text, (character) => character.charCodeAt(0));
const utf16 = (text: string, endian: 'little' | 'big') => {
  const view = new DataView(new ArrayBuffer(text.length * 2));
  for (let i = 0; i < text.length; i++) {
    view.setUint16(i * 2, text.charCodeAt(i), endian === 'little');
  }
  return new Uint8Array(view.buffer);
};
const declaring = (encoding: string) => `<?xml version="1.0" encoding="${encoding}"?>`;

describe('decodeBody', () => {
  it.each([
    ['UTF-8', new Uint8Array([0xef, 0xbb, 0xbf, ...utf8('<rss>é')])],
    ['UTF-16, little-endian', utf16('\u{FEFF}<rss>é', 'little')],
    ['UTF-16, big-endian', utf16('\u{FEFF}<rss>é', 'big')],
  ])('reads a byte-order mark as %s and drops it', (_name, body) => {
    expect(decodeBody(body, 'text/xml; charset=windows-1251')).toBe('<rss>é');
  });

  it.each(['little', 'big'] as const)('recognizes %s-endian UTF-16 without a mark', (endian) => {
    expect(decodeBody(utf16('<rss>東京', endian))).toBe('<rss>東京');
  });

  it('reads valid UTF-8 as UTF-8, whatever the feed and the host declare', () => {
    const feed = `${declaring('ISO-8859-1')}<title>Café 東京</title>`;
    expect(decodeBody(utf8(feed), 'text/xml; charset=windows-1252')).toBe(feed);
  });

  it.each([
    [
      'the XML declaration',
      bytes(`${declaring('windows-1251')}\xcf\xf0\xe8\xe2\xe5\xf2`),
      undefined,
      'Привет',
    ],
    [
      'its single quotes',
      bytes("<?xml version='1.0' encoding='KOI8-R'?>\xf0\xd2\xc9\xd7\xc5\xd4"),
      undefined,
      'Привет',
    ],
    [
      'the declaration over the header',
      bytes(`${declaring('windows-1251')}\xcf\xf0\xe8\xe2\xe5\xf2`),
      'text/xml; charset=koi8-r',
      'Привет',
    ],
    [
      'the header without a declaration',
      bytes('\xcf\xf0\xe8\xe2\xe5\xf2'),
      'text/xml; charset="windows-1251"',
      'Привет',
    ],
    [
      'a multi-byte encoding',
      bytes(`${declaring('Shift_JIS')}\x93\x8c\x8b\x9e`),
      undefined,
      '東京',
    ],
  ])('reads other bytes by %s', (_name, body, contentType, expected) => {
    expect(decodeBody(body, contentType).replace(/^<\?xml[^>]*>/, '')).toBe(expected);
  });

  it.each([
    ['nothing is declared', bytes('it\x92s caf\xe9'), undefined],
    ['UTF-8 is declared wrongly', bytes('it\x92s caf\xe9'), 'text/xml; charset=utf-8'],
    ['the declared name is unknown', bytes('it\x92s caf\xe9'), 'text/xml; charset=nonsense'],
  ])('falls back to windows-1252 when %s', (_name, body, contentType) => {
    expect(decodeBody(body, contentType)).toBe('it’s café');
  });

  it('honors a declared ISO-2022 encoding, whose bytes would pass as ASCII', () => {
    const body = bytes(`${declaring('iso-2022-jp')}\x1b$BF|K\\\x1b(B!`);
    expect(decodeBody(body)).toBe(`${declaring('iso-2022-jp')}日本!`);
  });

  it('keeps a mostly readable UTF-8 text with a character cut in half', () => {
    const body = new Uint8Array([...utf8('Café à la crème, ça'), 0xc3]);
    expect(decodeBody(body, 'text/xml; charset=windows-1252')).toBe('Café à la crème, ça\u{FFFD}');
  });

  it('keeps a replacement character that was really published', () => {
    expect(decodeBody(utf8('a \u{FFFD} b'))).toBe('a \u{FFFD} b');
  });

  it('reads an empty body as an empty text', () => {
    expect(decodeBody(new Uint8Array())).toBe('');
  });

  it('looks for a declaration only at the start', () => {
    const body = bytes(`${'x'.repeat(600)}${declaring('windows-1251')}\xe9`);
    expect(decodeBody(body).at(-1)).toBe('é');
  });
});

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

describe('httpUrl', () => {
  it.each([
    ['https://example.com/a?b=c#d', 'https://example.com/a?b=c#d'],
    ['HTTP://Example.com', 'HTTP://Example.com'],
    ['  https://example.com/a b.mp3\n', 'https://example.com/a b.mp3'],
    ['https://example.com/a\n\tb', 'https://example.com/ab'],
    ['https:/example.com/a', 'https://example.com/a'],
    ['https:example.com', 'https://example.com/'],
  ])('reads %j as %j', (value, expected) => {
    expect(httpUrl(value)).toBe(expected);
  });

  it.each([
    undefined,
    '',
    '  ',
    'mailto:host@example.com',
    'tel:+15550100',
    'javascript:alert(1)',
    'java\nscript:alert(1)',
    'data:text/html,x',
    'ftp://example.com/a',
    '//example.com/a',
    '/a',
    'example.com',
    'https://',
    'http://The Show: episode 1',
  ])('drops %j', (value) => {
    expect(httpUrl(value)).toBeUndefined();
  });
});

describe('isRecord', () => {
  it.each([
    [{}, true],
    [{ a: 1 }, true],
    [[], false],
    [null, false],
    ['a', false],
    [undefined, false],
  ])('%j → %s', (value, expected) => {
    expect(isRecord(value)).toBe(expected);
  });
});

describe('a declaration that cannot be true', () => {
  it('does not read single bytes as UTF-16 because the declaration says so', () => {
    const feed =
      '<?xml version="1.0" encoding="utf-16"?><rss><channel><title>Caf\xe9</title></channel></rss>';
    expect(decodeBody(Uint8Array.from(feed, (c) => c.charCodeAt(0)))).toBe(feed);
  });
});
