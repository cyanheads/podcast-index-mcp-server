/**
 * @fileoverview Show notes from HTML to CommonMark, and the HTML scanner below it.
 * @module tests/services/feeds/notes-markdown.test
 */

import { describe, expect, it } from 'vitest';
import { scanHtml } from '@/services/text/html.js';
import { notesToMarkdown } from '@/services/text/notes-markdown.js';
import { expectLinearCost } from '../../helpers/growth.js';

type Cases = [name: string, html: string, markdown: string][];

function converts(cases: Cases): void {
  it.each(cases)('%s', (_name, html, markdown) => {
    expect(notesToMarkdown(html)).toBe(markdown);
  });
}

describe('plain text', () => {
  converts([
    ['stays as it is', 'Ada talks to Bo about bees.', 'Ada talks to Bo about bees.'],
    ['keeps its line breaks', 'One\nTwo\r\nThree\rFour', 'One  \nTwo  \nThree  \nFour'],
    ['starts a paragraph at a blank line', 'One\n\n\n \nTwo', 'One\n\nTwo'],
    [
      'treats Unicode line separators as line breaks',
      'One\u2028Two\u0085Three',
      'One  \nTwo  \nThree',
    ],
    ['loses only surplus spaces', '  a \t b\u00a0 c  ', 'a b c'],
    ['has its entities decoded', 'Q&amp;A &#8211; caf&eacute; &euro;5', 'Q&A – café €5'],
    ['keeps an entity without its semicolon', 'AT&T &copy 2024', 'AT&T &copy 2024'],
    ['keeps angle brackets that are not tags', 'a <3 b, x < y, <Ada>', 'a <3 b, x < y, \\<Ada>'],
  ]);

  it.each([
    '',
    '   \n ',
    '<p></p>',
    '<p>&nbsp;</p><br><div> </div>',
    '<a href="https://example.com"></a>',
    '<b></b><hr',
  ])('is empty when %j shows nothing', (html) => {
    expect(notesToMarkdown(html)).toBe('');
  });
});

describe('blocks', () => {
  converts([
    ['paragraphs', '<p>One</p><p>Two</p>\n\n<p>Three</p>', 'One\n\nTwo\n\nThree'],
    ['unclosed paragraphs', '<p>One<p>Two', 'One\n\nTwo'],
    ['divs start a line, not a paragraph', '<div>One</div><div>Two</div>', 'One  \nTwo'],
    [
      'one br breaks the line, two the paragraph',
      'One<br>Two<br/><br />Three',
      'One  \nTwo\n\nThree',
    ],
    ['breaks at the edges are dropped', '<br><p>One</p><br><br>', 'One'],
    ['a line break in the source is a space', '<p>One\ntwo</p>', 'One two'],
    ['a blank line in the source is a paragraph', '<div>One\n\nTwo</div>', 'One\n\nTwo'],
    ['inline tags alone leave the line breaks', '<b>One</b>\nTwo', '**One**  \nTwo'],
    ['headings', '<h1>One</h1><h3>Two</h3>three', '# One\n\n### Two\n\nthree'],
    ['a heading is one line', '<h2>One<br>two</h2>', '## One two'],
    ['a heading does not lose its closing hash', '<h2>We love C#</h2>', '## We love C\\#'],
    ['an empty heading is dropped', '<h2> </h2>One', 'One'],
    ['a rule', 'One<hr>Two', 'One\n\n---\n\nTwo'],
    [
      'table cells are separated by spaces',
      '<table><tr><th>A</th><th>B</th></tr><tr><td>1</td><td>2</td></tr></table>',
      'A B  \n1 2',
    ],
    ['unknown elements keep their text', '<foo>One</foo> <p>Two</p>', 'One\n\nTwo'],
  ]);
});

describe('lists', () => {
  converts([
    ['bullets', '<ul><li>One</li><li>Two</li></ul>', '- One\n- Two'],
    ['bullets with no end tags', '<ul><li>One<li>Two</ul>Three', '- One\n- Two\n\nThree'],
    ['numbers', '<ol><li>One</li><li>Two</li></ol>', '1. One\n2. Two'],
    [
      'numbers from another start',
      '<p>x</p><ol start="9"><li>One</li><li>Two</li></ol>',
      'x\n\n9. One\n10. Two',
    ],
    ['numbers from an absurd start', '<ol start="99999999999"><li>One</li></ol>', '1. One'],
    [
      'nested lists',
      '<ul><li>One<ol><li>Two</li><li>Three</li></ol></li><li>Four</li></ul>',
      '- One\n  1. Two\n  2. Three\n- Four',
    ],
    [
      'a list in an item of its own, as Google Docs writes it',
      '<ul><li>One</li><li><ul><li>Two</li></ul></li><li>Three</li></ul>',
      '- One\n  - Two\n- Three',
    ],
    [
      'a list directly inside a list',
      '<ul><li>One</li><ul><li>Two</li></ul></ul>',
      '- One\n  - Two',
    ],
    ['paragraphs inside an item', '<ul><li><p>One</p><p>Two</p></li></ul>', '- One\n\n  Two'],
    ['a line break inside an item', '<ul><li>One<br>Two</li></ul>', '- One  \n  Two'],
    ['empty items are dropped', '<ul><li>One</li><li> </li><li>Two</li></ul>', '- One\n- Two'],
    ['items outside any list', '<li>One</li><li>Two</li><p>Three</p>', '- One\n- Two\n\nThree'],
    [
      'the item width of its number',
      `<ol start="10"><li>One<br>Two</li></ol>`,
      '10. One  \n    Two',
    ],
  ]);

  it('writes everything past six levels at the sixth', () => {
    const markdown = notesToMarkdown(`${'<ul><li>x'.repeat(8)}${'</li></ul>'.repeat(8)}<p>end</p>`);
    const indents = markdown.split('\n').map((line) => line.length - line.trimStart().length);
    expect(markdown.match(/- x/g)).toHaveLength(8);
    expect(Math.max(...indents)).toBe(10);
    expect(markdown.endsWith('\n\nend')).toBe(true);
  });
});

describe('quotes and code', () => {
  converts([
    ['a quote', '<blockquote><p>One</p><p>Two</p></blockquote>Three', '> One\n>\n> Two\n\nThree'],
    [
      'a quote in a quote',
      '<blockquote>One<blockquote>Two</blockquote></blockquote>',
      '> One\n>\n> > Two',
    ],
    [
      'a list in a quote',
      '<blockquote><ul><li>One</li><li>Two</li></ul></blockquote>',
      '> - One\n> - Two',
    ],
    ['a quote in an item', '<ul><li>One<blockquote>Two</blockquote></li></ul>', '- One\n\n  > Two'],
    ['code', 'Run <code>a * b</code> now', 'Run `a * b` now'],
    ['code that holds backticks', '<code>a `b` ``c``</code>', '``` a `b` ``c`` ```'],
    ['code with tags and entities as text', '<code>&lt;b&gt; &amp;amp;</code>', '`<b> &amp;`'],
    [
      'preformatted text, untouched',
      '<p>x</p><pre>  a\n\n*b*  &lt;i&gt;\n</pre>y',
      'x\n\n```\n  a\n\n*b*  <i>\n```\n\ny',
    ],
    ['preformatted code', '<pre><code>a\nb</code></pre>', '```\na\nb\n```'],
    ['a fence longer than any in the text', '<pre>```\na\n```</pre>', '````\n```\na\n```\n````'],
    ['preformatted text in an item', '<ul><li>x<pre>a\nb</pre></li></ul>', '- x\n\n  a  \n  b'],
    [
      'a link in preformatted text ends the fence',
      '<pre>a\n<a href="https://example.com/x">b</a></pre>',
      'a  \n[b](<https://example.com/x>)',
    ],
    ['an unclosed pre', '<pre>a\nb', '```\na\nb\n```'],
  ]);
});

describe('links', () => {
  converts([
    [
      'a link',
      '<a href="https://example.com/a">Show page</a>',
      '[Show page](<https://example.com/a>)',
    ],
    [
      'a link shown as its own address',
      '<a href="https://example.com/a">https://example.com/a</a>',
      '<https://example.com/a>',
    ],
    [
      'entities in the address',
      '<a href="https://example.com/?a=1&amp;b=2">x</a>',
      '[x](<https://example.com/?a=1&b=2>)',
    ],
    [
      'an address that reads back byte for byte',
      '<a href="https://example.com/a_b(c)*d<e>&amp;copy;">x</a>',
      '[x](<https://example.com/a_b(c)*d\\<e\\>\\&copy;>)',
    ],
    [
      'brackets in the text',
      '<a href="https://example.com">[1] a](b</a>',
      '[\\[1\\] a\\]\\(b](<https://example.com>)',
    ],
    [
      'spaces move outside',
      'See<a href="https://example.com"> this </a>now',
      'See [this](<https://example.com>) now',
    ],
    [
      'styles inside',
      '<a href="https://example.com">a <b>b</b></a>',
      '[a **b**](<https://example.com>)',
    ],
    [
      'styles around',
      '<b><a href="https://example.com">a</a></b>',
      '**[a](<https://example.com>)**',
    ],
    [
      'an image inside',
      '<a href="https://example.com"><img src="https://example.com/i.png" alt="Art"></a>',
      '[![Art](<https://example.com/i.png>)](<https://example.com>)',
    ],
    ['no content, no link', 'a<a href="https://example.com"></a>b', 'ab'],
    [
      'an unclosed link ends with its paragraph',
      '<p><a href="https://example.com">a</p><p>b</p>',
      '[a](<https://example.com>)\n\nb',
    ],
    [
      'a link inside a link starts anew',
      '<a href="https://example.com/1">a<a href="https://example.com/2">b</a>',
      '[a](<https://example.com/1>)[b](<https://example.com/2>)',
    ],
    [
      'an exclamation mark before a link',
      'Wow!<a href="https://example.com">a</a>',
      'Wow\\![a](<https://example.com>)',
    ],
    [
      'a contact address keeps only its text',
      '<a href="mailto:host@example.com">Write in</a>',
      'Write in',
    ],
    [
      'a script keeps only its text',
      '<a href="javascript:alert(1)">a</a> <a href=" java&#10;script:x">b</a>',
      'a b',
    ],
    ['a relative address keeps only its text', '<a href="/about">About</a>', 'About'],
    ['a name for a place on the page', '<a name="top">Top</a>', 'Top'],
  ]);
});

describe('images', () => {
  converts([
    [
      'an image',
      '<img src="https://example.com/i.png" alt="The *hive*">',
      '![The \\*hive\\*](<https://example.com/i.png>)',
    ],
    [
      'one without a description',
      '<img src="https://example.com/i.png">',
      '![](<https://example.com/i.png>)',
    ],
    ['a tracking pixel', 'a<img src="https://example.com/p.gif" width="1" height="1px">', 'a'],
    [
      'a thin rule is not a pixel',
      '<img src="https://example.com/r.gif" width="600" height="1">',
      '![](<https://example.com/r.gif>)',
    ],
    [
      'one that cannot be loaded shows its description',
      '<img src="data:image/png;base64,AA" alt="Logo"> x',
      'Logo x',
    ],
  ]);
});

describe('styles', () => {
  converts([
    [
      'bold and italic',
      '<b>a</b>, <strong>b</strong>, <i>c</i>, <em>d</em>',
      '**a**, **b**, *c*, *d*',
    ],
    ['both at once', '<b><i>a</i></b>', '***a***'],
    ['spaces move outside', 'a<b> b </b>c', 'a **b** c'],
    ['no text, no marks', 'a<b></b><i> </i>b', 'a b'],
    [
      'unclosed styles end with their paragraph and resume',
      '<p><b>a</p><p>b</p>',
      '**a**\n\n**b**',
    ],
    ['the same style twice', '<b><strong>a</strong> b</b>', '**a b**'],
    ['two runs of one style with only a space between', '<b>a</b> <strong>b</strong>', '**a b**'],
    ['across a line break', '<b>a<br>b</b>', '**a  \nb**'],
    ['no marks where they could not close', 'これは<b>「重要」</b>です', 'これは「重要」です'],
    ['marks where they can', 'これは<b>重要</b>です', 'これは**重要**です'],
    ['end tags without a start', 'a</b></i></a></ul></blockquote>', 'a'],
  ]);
});

describe('text that looks like Markdown', () => {
  converts([
    [
      'emphasis marks',
      '<p>2*3*4 _a_ snake_case __init__</p>',
      '2\\*3\\*4 \\_a\\_ snake_case \\_\\_init\\_\\_',
    ],
    ['code and strikethrough', '<p>`a` ~~b~~ ~5</p>', '\\`a\\` ~\\~b\\~\\~ ~5'],
    ['a link', '<p>[a](b) [c]: d</p>', '[a]\\(b) [c]\\: d'],
    ['an image', '<p>![a](b)</p>', '![a]\\(b)'],
    ['backslashes', '<p>a\\*b c\\d e\\</p>', 'a\\\\\\*b c\\d e\\\\'],
    [
      'a tag and an entity written as text',
      '<p>&lt;b&gt; &amp;amp; &amp;c</p>',
      '\\<b> \\&amp; &c',
    ],
    ['a heading', '<p># a</p><p>#a</p>', '\\# a\n\n#a'],
    ['a quote', '<p>&gt; a</p>', '\\> a'],
    ['bullets', '<p>- a</p><p>+ b</p><p>-c</p>', '\\- a\n\n\\+ b\n\n-c'],
    ['numbers', '<p>1. a</p><p>12) b</p><p>3.5 c</p>', '1\\. a\n\n12\\) b\n\n3.5 c'],
    [
      'a line of dashes or equals signs',
      '<div>a</div><div>---</div><div>===</div>',
      'a  \n\\---  \n\\===',
    ],
    ['a checkbox in an item', '<ul><li>[x] a</li></ul>', '- \\[x] a'],
    ['only at the start of a line', '<p>a - b # c &gt; d 1. e</p>', 'a - b # c > d 1. e'],
    ['brackets that touch a tag', '<p>[a]<b>(b)</b></p>', '[a]**(b)**'],
  ]);
});

describe('what a browser does not show', () => {
  converts([
    ['scripts and styles', 'a<script>if (1 < 2) x("<b>")</script><style>p{}</style>b', 'ab'],
    ['comments and declarations', '<!DOCTYPE html>a<!-- <b>x</b> -->b<?php x ?>', 'ab'],
    [
      'hidden elements with markup inside',
      '<p>a</p><svg><title>x</title><a href="https://example.com">y</a></svg><p>b</p>',
      'a\n\nb',
    ],
    ['a hidden element without an end hides nothing', '<p>a</p><svg><p>b</p>', 'a\n\nb'],
    ['a self-closed hidden element hides nothing', 'a<svg width="9"/><p>b</p>', 'a\n\nb'],
    ['document heads', '<html><head><title>T</title></head><body>a</body></html>', 'a'],
  ]);
});

describe('scanHtml', () => {
  /** The events as one list. */
  function eventsOf(html: string): string[] {
    const events: string[] = [];
    scanHtml(html, {
      close: (name) => events.push(`/${name}`),
      open: (name, attributes) =>
        events.push([name, ...[...attributes].map(([key, value]) => `${key}=${value}`)].join(' ')),
      text: (text) => events.push(`"${text}"`),
    });
    return events;
  }

  it('reports tags as written, balanced or not, with lowercase names', () => {
    expect(eventsOf('<P>a</B><Br>b')).toEqual(['p', '"a"', '/b', 'br', '"b"']);
  });

  it('reports a self-closed tag as opened and closed', () => {
    expect(eventsOf('<i class="icon"/>a')).toEqual(['i', '/i', '"a"']);
  });

  it('decodes text and attributes, and passes on only the attributes that are read', () => {
    expect(
      eventsOf('<a HREF="https://example.com/?a&amp;b" onclick="x" href="second">&lt;&eacute;</a>'),
    ).toEqual(['a href=https://example.com/?a&b', '"<é"', '/a']);
    expect(eventsOf("<span data-t='1.5' id=z>w</span>")).toEqual([
      'span data-t=1.5',
      '"w"',
      '/span',
    ]);
  });

  it('does not carry attributes over to the next tag', () => {
    expect(eventsOf('<a href="x"><a>')).toEqual(['a href=x', 'a']);
  });
});

describe('cost', () => {
  it.each<[name: string, piece: string, size: number]>([
    ['lines', 'x<br>', 50],
    ['nested divs', '<div>x', 50],
    ['nested lists', '<ul><li>x', 50],
    ['nested quotes', '<blockquote>x', 50],
    ['links never closed', '<a href="https://example.com">x', 50],
    ['styles never closed', '<b>x<i>', 50],
    // Each search for the missing end tag is fast, so it takes many to show.
    ['hidden elements never closed', '<svg>x', 400],
    ['Markdown characters', '*_`[](~#&', 100],
  ])('grows in proportion to %s', (_name, piece, size) => {
    expectLinearCost((repeats) => piece.repeat(repeats), notesToMarkdown, size);
  });

  it('grows in proportion to a preformatted block of backticks', () => {
    expectLinearCost((size) => `<pre>${'`\n'.repeat(size)}`, notesToMarkdown, 200);
  });

  it.each(['<ul><li>x', '<blockquote>x', '<ol><li>x<blockquote>y'])(
    'writes at most a fixed amount per level of nested %s',
    (piece) => {
      const levels = 500;
      // A prefix for every enclosing level would make this grow with the square of the depth.
      expect(notesToMarkdown(piece.repeat(levels)).length / levels).toBeLessThan(60);
    },
  );
});

describe('markup that used to lose what follows it', () => {
  it.each([
    [
      'a self-closed iframe',
      '<p>a</p><iframe src="https://example.com/p"/><p><a href="https://example.com/b">b</a></p>',
      'a\n\n[b](<https://example.com/b>)',
    ],
    [
      'a self-closed iframe before a whole one',
      '<p>a</p><iframe/><p>b</p><iframe>x</iframe><p>c</p>',
      'a\n\nb\n\nc',
    ],
    ['an iframe with no end tag', '<p>a</p><iframe src="https://example.com/p"><p>b</p>', 'a\n\nb'],
    [
      'a script with no end tag',
      '<p>a</p><script src="https://example.com/s.js"><p>b</p>',
      'a\n\nb',
    ],
    [
      'an unclosed iframe after a whole one',
      '<iframe>x</iframe><p>a</p><iframe><p>b</p>',
      'a\n\nb',
    ],
  ])('goes on after %s', (_, html, markdown) => {
    expect(notesToMarkdown(html)).toBe(markdown);
  });

  it('keeps an item whose first content is a rule', () => {
    expect(notesToMarkdown('<ul><li><hr>x</li></ul>')).toBe('- ***\n\n  x');
  });

  it('leaves a blank line between a paragraph and a list that opens with a nested one', () => {
    expect(notesToMarkdown('<p>Intro</p><ol start="4"><li><ul><li>x</li></ul></li></ol>')).toBe(
      'Intro\n\n4. - x',
    );
  });

  it('writes one code span for code whose styles touch', () => {
    expect(notesToMarkdown('<code><em><em>a</em>b</em></code>')).toBe('`ab`');
  });

  it('leaves a style unmarked where its mark would merge with two that close', () => {
    expect(notesToMarkdown('<p><i>a</i><b><i>b</i>c</b></p>')).toBe('*a**b***c');
  });
});
