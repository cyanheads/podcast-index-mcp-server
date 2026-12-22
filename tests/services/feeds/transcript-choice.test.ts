/**
 * @fileoverview Which declared transcript files are opened, and in what order: by format, by the
 * language asked for, and with the show's own language ahead of its translations.
 * @module tests/services/feeds/transcript-choice.test
 */

import { describe, expect, it } from 'vitest';
import { chooseTranscripts } from '@/services/feeds/transcript-choice.js';
import type { TranscriptLink } from '@/services/feeds/types.js';

/** A link named after what it declares: `text/vtt en`. */
function link(type?: string, language?: string): TranscriptLink {
  const name = [type, language].filter(Boolean).join(' ') || 'nothing';
  return {
    url: `https://files.example.com/${encodeURIComponent(name)}`,
    ...(type && { type }),
    ...(language && { language }),
  };
}

/** The names of the files chosen, in order. */
const chosen = (
  links: readonly TranscriptLink[],
  options: Parameters<typeof chooseTranscripts>[1] = {},
) =>
  chooseTranscripts(links, options).files.map(({ url }) =>
    decodeURIComponent(new URL(url).pathname.slice(1)),
  );

describe('formats', () => {
  it('are tried with captions first, then JSON, HTML and the rest', () => {
    const links = ['text/plain', 'text/html', 'application/json', 'application/x-subrip'];
    expect(chosen(links.map((type) => link(type)))).toEqual([
      'application/x-subrip',
      'application/json',
      'text/html',
      'text/plain',
    ]);
  });

  it('of one rank stay in the order of the feed', () => {
    const srtFirst = [link('application/srt'), link('text/vtt'), link('APPLICATION/X-SUBRIP')];
    expect(chosen(srtFirst)).toEqual(['application/srt', 'text/vtt', 'APPLICATION/X-SUBRIP']);
    expect(chosen(srtFirst.toReversed())).toEqual([
      'APPLICATION/X-SUBRIP',
      'text/vtt',
      'application/srt',
    ]);
  });

  it('are told by the address when no type is declared, and by the type when one is', () => {
    const files = (...links: TranscriptLink[]) =>
      chooseTranscripts(links, {}).files.map(({ url }) => url);
    const text = { url: 'https://files.example.com/a.txt' };
    const captions = { url: 'https://files.example.com/b.srt' };
    const mislabelled = { type: 'text/plain', url: 'https://files.example.com/c.vtt' };
    const json = { url: 'https://files.example.com/d.json' };
    expect(files(text, mislabelled, json, captions)).toEqual([
      captions.url,
      json.url,
      text.url,
      mislabelled.url,
    ]);
  });
});

describe('a language asked for', () => {
  const links = [
    link('text/vtt', 'es'),
    link('text/vtt', 'en-GB'),
    link('text/html', 'en_US'),
    link('text/plain'),
  ];

  it('without a region takes every region, and files in the show’s language that declare none', () => {
    expect(chosen(links, { showLanguage: 'en-US', wanted: 'en' })).toEqual([
      'text/vtt en-GB',
      'text/html en_US',
      'text/plain',
    ]);
    expect(chosen(links, { showLanguage: 'es-MX', wanted: 'es' })).toEqual([
      'text/vtt es',
      'text/plain',
    ]);
  });

  it('with a region takes only that one', () => {
    expect(chosen(links, { showLanguage: 'en-US', wanted: 'en-US' })).toEqual([
      'text/html en_US',
      'text/plain',
    ]);
    // A file that says only `en` does not claim the region.
    expect(chosen([link('text/vtt', 'en')], { wanted: 'en-US' })).toEqual([]);
  });

  it('may be written in any case, with either separator, or with a withdrawn code', () => {
    expect(chosen(links, { showLanguage: 'fr', wanted: 'EN_us' })).toEqual(['text/html en_US']);
    expect(chosen([link('text/vtt', 'iw')], { wanted: 'he' })).toEqual(['text/vtt iw']);
    expect(chosen([link('text/vtt', 'he')], { wanted: 'iw' })).toEqual(['text/vtt he']);
  });

  it('may be given by name or a three-letter code, by the feed as by the caller', () => {
    const named = [link('text/vtt', 'English'), link('text/html', 'eng'), link('text/vtt', 'spa')];
    for (const wanted of ['en', 'English', 'eng']) {
      expect(chosen(named, { wanted })).toEqual(['text/vtt English', 'text/html eng']);
    }
    // The show's language is read the same way, so the Spanish file is the translation.
    const { files, languages } = chooseTranscripts(named.toReversed(), { showLanguage: 'English' });
    expect(files.map(({ language }) => language)).toEqual(['en', 'en', 'es']);
    expect(languages).toEqual(['es', 'en']);
  });

  it('that no file has takes none', () => {
    expect(chosen(links, { showLanguage: 'en-US', wanted: 'fr' })).toEqual([]);
  });

  it('keeps a file whose language nobody knows', () => {
    expect(chosen(links, { wanted: 'fr' })).toEqual(['text/plain']);
  });
});

describe('without a language asked for', () => {
  it('files in the show’s own come before translations, whatever their format', () => {
    const links = [link('text/vtt', 'es'), link('application/json', 'en-GB'), link('text/html')];
    expect(chosen(links, { showLanguage: 'en' })).toEqual([
      'application/json en-GB',
      'text/html',
      'text/vtt es',
    ]);
  });

  it('only the format counts when the show’s language is unknown', () => {
    const links = [link('text/html', 'en'), link('text/vtt', 'es')];
    expect(chosen(links)).toEqual(['text/vtt es', 'text/html en']);
  });
});

describe('what comes back', () => {
  it('gives each file its language as a lowercase tag, the show’s where it declares none', () => {
    const { files } = chooseTranscripts([link('text/vtt', 'EN_us'), link('text/html')], {
      showLanguage: 'en-GB',
    });
    expect(files.map(({ language }) => language)).toEqual(['en-us', 'en-gb']);
    const unknown = chooseTranscripts([link('text/vtt')], {});
    expect(unknown).toEqual({ files: [link('text/vtt')], languages: [] });
  });

  it('lists the languages of every declared file, those not chosen included, each once', () => {
    const links = [link('text/vtt', 'es'), link('text/html', 'EN-gb'), link('text/vtt', 'en_GB')];
    expect(chooseTranscripts(links, { showLanguage: 'en-US', wanted: 'fr' })).toEqual({
      files: [],
      languages: ['es', 'en-gb'],
    });
  });

  it('has each address once, under its best declaration', () => {
    const url = 'https://files.example.com/same';
    const links = [
      { type: 'text/plain', url },
      { type: 'text/vtt', url },
    ];
    expect(chooseTranscripts(links, {}).files).toEqual([{ type: 'text/vtt', url }]);
  });

  it('is nothing for an episode without a transcript', () => {
    expect(chooseTranscripts([], { showLanguage: 'en' })).toEqual({ files: [], languages: [] });
  });

  it('leaves the links it was given as they were', () => {
    const links = Object.freeze([
      Object.freeze(link('text/html', 'EN')),
      Object.freeze(link('text/vtt', 'EN')),
    ]);
    chooseTranscripts(links, { wanted: 'en' });
    expect(links[0]).toEqual(link('text/html', 'EN'));
  });
});
