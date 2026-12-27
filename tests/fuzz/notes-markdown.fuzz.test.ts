/**
 * @fileoverview Random show notes: no text or link is lost, and nothing in the text turns
 * into Markdown the publisher did not write.
 * @module tests/fuzz/notes-markdown.fuzz.test
 */

import * as fc from 'fast-check';
import { expect, it } from 'vitest';
import { httpUrl } from '@/services/text/http-url.js';
import { notesToMarkdown } from '@/services/text/notes-markdown.js';

const seed = 20_261_222;

const escapeHtml = (text: string) =>
  text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;');
/** CommonMark's rule: a backslash before ASCII punctuation stands for that character. */
const unescapeMarkdown = (markdown: string) => markdown.replace(/\\([!-/:-@[-`{-~])/g, '$1');
const collapse = (text: string) => text.replace(/[\s\u{85}]+/gu, ' ').trim();

const syntax = fc.constantFrom(
  ...'*_`~#>+-=|[]()!\\<&:.1x ',
  '**',
  '__',
  '```',
  '---',
  '1. ',
  '- ',
  '# ',
  '](',
  '&amp;',
  '&copy;',
  '<b>',
  '</p>',
  'word',
  '東京',
  '「',
  '🐝',
);
const text = fc.array(syntax, { minLength: 1, maxLength: 16 }).map((parts) => parts.join(''));

/** A line that CommonMark would read as the start of a block, or as the underline of a heading. */
const BLOCK_START = /^(?:#{1,6}(?:\s|$)|[-+*](?:\s|$)|\d{1,9}[.)](?:\s|$)|>|```|~~~|[-=]+$)/;

it('text comes back whole, and none of it starts a block', async () => {
  await fc.assert(
    fc.property(text, fc.constantFrom('', '<p>', '<li>', '<b>', '<h2>'), (written, tag) => {
      const markdown = notesToMarkdown(tag + escapeHtml(written));
      const body = tag === '<li>' ? markdown.replace(/^- /, '') : markdown.replace(/^## /, '');
      const unstyled = tag === '<b>' ? body.replace(/^\*\*(.*)\*\*$/s, '$1') : body;
      expect(collapse(unescapeMarkdown(unstyled))).toBe(collapse(written));
      // Inside a heading's own line nothing else can start.
      if (tag === '<h2>') return;
      for (const line of unstyled.split('\n')) expect(line).not.toMatch(BLOCK_START);
    }),
    { numRuns: 1_000, seed },
  );
});

it('the address of a link or an image reads back byte for byte', async () => {
  const address = fc
    .array(fc.constantFrom(...'/?#&=%+~_*()[]<>\\"\'`!. aé東', '&copy;', '&amp;', '%20', '\\)'), {
      maxLength: 12,
    })
    .map((parts) => `https://example.com/${parts.join('')}`)
    .filter((url) => httpUrl(url) === url);
  await fc.assert(
    fc.property(address, (url) => {
      const link = notesToMarkdown(`<a href="${escapeHtml(url)}">x</a>`);
      const image = notesToMarkdown(`<img src="${escapeHtml(url)}">`);
      expect(link.startsWith('[x](<') && link.endsWith('>)')).toBe(true);
      expect(unescapeMarkdown(link.slice(5, -2))).toBe(url);
      expect(image).toBe(`![](${link.slice(4, -1)})`);
      // An unescaped bracket would end the address early.
      expect(link.slice(5, -2)).not.toMatch(/(?<!\\)(?:\\\\)*[<>]/);
    }),
    { numRuns: 1_000, seed },
  );
});

const tags = fc.constantFrom(
  ...'p div br hr h1 h3 ul ol li blockquote pre code b i strong em a img table tr td span svg script'
    .split(' ')
    .flatMap((name) => [`<${name}>`, `</${name}>`, `<${name}/>`]),
  '<a href="https://example.com/a">',
  '<a href="mailto:host@example.com">',
  '<a href="javascript:x">',
  '<img src="https://example.com/i.png" alt="i">',
  '<img src="data:x" alt="j">',
  '<ol start="7">',
  '<!--',
  '-->',
  '<![CDATA[',
  '<',
  '\n\n',
  '\n',
  ' ',
);

it('any soup of tags is read without an error, into a bounded text', async () => {
  const soup = fc.array(fc.oneof({ weight: 3, arbitrary: tags }, text), { maxLength: 60 });
  await fc.assert(
    fc.property(soup, (parts) => {
      const html = parts.join('');
      const markdown = notesToMarkdown(html);
      expect(markdown).toBe(markdown.trimEnd());
      expect(markdown.length).toBeLessThan(html.length * 12 + 40);
      // Code shows its text as it is, so `](<` in it is no link.
      const prose = markdown.replace(/(?<![\\`])(`+)(?!`).*?(?<!`)\1(?!`)/gs, '');
      expect(prose).not.toMatch(/\]\(<(?!https:\/\/example\.com\/)/);
    }),
    { numRuns: 1_000, seed },
  );
});

it('well-formed links keep their order and number, wherever they stand', async () => {
  const inline = fc.constantFrom('b', 'i', 'span', 'u');
  const block = fc.constantFrom('p', 'div', 'ul', 'ol', 'li', 'blockquote', 'h2', 'table', 'td');
  const { nodes } = fc.letrec<{ nodes: string[] }>((tie) => ({
    nodes: fc.array(
      fc.oneof(
        { maxDepth: 4 },
        fc.constantFrom('word', ' ', '<br>', '\n\n', '@'),
        fc
          .tuple(inline, tie('nodes'))
          .map(([name, inner]) => `<${name}>${inner.join('')}</${name}>`),
        fc
          .tuple(block, tie('nodes'))
          .map(([name, inner]) => `<${name}>${inner.join('')}</${name}>`),
      ),
      { maxLength: 4 },
    ),
  }));
  await fc.assert(
    fc.property(nodes, (parts) => {
      let count = 0;
      const html = parts
        .join('')
        .replaceAll('@', () => `<a href="https://example.com/${count}">n${count++}</a>`);
      const markdown = notesToMarkdown(html);
      const links = [...markdown.matchAll(/\[n(\d+)\]\(<https:\/\/example\.com\/(\d+)>\)/g)];
      expect(links.map(([, label, address]) => [label, address])).toEqual(
        Array.from({ length: count }, (_, i) => [String(i), String(i)]),
      );
    }),
    { numRuns: 1_000, seed },
  );
});
