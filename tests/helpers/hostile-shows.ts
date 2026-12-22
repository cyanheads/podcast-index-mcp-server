/**
 * @fileoverview Made-up shows whose published text is Markdown, HTML, backtick runs, pipes and
 * the tools' own way of writing, for tests that read `content[]` back.
 * @module tests/helpers/hostile-shows
 */

import { type SourceShow, sourceShow } from './source-catalog.js';

export const HOSTILE_SHOWS: readonly SourceShow[] = [
  sourceShow({
    id: 7_001,
    title: '# **Bold** _em_ ~~s~~ [a](https://e.example) ![i](https://e.example/i.png) `c` \\',
    itunesAuthor: '- | 1. x * y \\| [ref]: https://e.example',
    description: '# Heading\n```\nfenced\n````js\n~~~\n| a | b |\n|---|---|\n> quote\n\n- item \\',
    link: 'https://e.example/)(|`<x>?a=1&copy;=\\*%20 y',
    url: 'https://e.example/a b?<x>&copy;=\\*#[z]("t")',
    originalUrl: '',
    imageUrl: 'https://images.example.com/a b|`<>)&lt;.png',
    podcastGuid: 'a|b`` `c` \\ <i>',
    episodeCount: 12_345,
    popularityScore: 9,
  }),
  sourceShow({
    id: 7_002,
    title: '<img src=x onerror=alert(1)> &amp; &lt;b&gt; &#42; &copy;',
    itunesAuthor: '<a href="https://e.example">x</a><!-- c --><script>alert(1)</script>',
    description: 'Five &lt; six &amp; a < b > c, with *stars* and `ticks`.',
    podcastGuid: '&amp;<b>guid</b>',
    popularityScore: 8,
  }),
  // Text that ends the way the tools go on after it.
  sourceShow({
    id: 7_003,
    title: 'Fake** (feed `1`) by Nobody | 5 episodes, newest 2020-01-01',
    itunesAuthor: 'X | 5 episodes, newest 2020-01-01, oldest 2020-01-01 | Added 2020-01-01',
    description: '### Not a heading\nFeed ID `1` | By nobody\n\n> A notice of its own.',
    language: 'xx | Categories: none',
    podcastGuid: '1` | Apple ID: `2',
    popularityScore: 7,
  }),
  sourceShow({
    id: 7_004,
    title: '```` ` ``',
    itunesAuthor: '`````',
    description: '``````text\ninside\n``````\n`````````',
    podcastGuid: '```',
    popularityScore: 6,
  }),
  sourceShow({
    id: 7_005,
    title: 'https://e.example/auto www.e.example me@e.example <https://e.example>',
    itunesAuthor: 'www.e.example:-) (c)',
    description: 'One.\r\nTwo.\rThree.\n\n\n    Indented.\nTab\tbed.',
    link: 'javascript:alert("1") [x](y)',
    imageUrl: 'data:image/png;base64,AA|`<b>',
    popularityScore: 5,
  }),
  sourceShow({ id: 7_006, title: '---', itunesAuthor: '===', description: '---\n===', link: 'e' }),
  sourceShow({ id: 7_007, title: '1. One', itunesAuthor: '+ plus', description: '    code' }),
];
