/**
 * @fileoverview Reads what a caller sent as a show: a feed ID, an Apple Podcasts ID or
 * link, a share link that holds the Apple ID, a podcast GUID, a podcastindex.org link, or a
 * feed URL. Parsing only: whether the catalog holds the show is for `CatalogQueries` to say.
 * @module services/catalog/show-reference
 */

import { parseUrl } from '@/services/text/http-url.js';
import { UUID } from './schema.js';

/**
 * Size tells the two integer IDs apart: feed IDs reach 8.2 million and grow by about half
 * a million a year, and the lowest Apple show ID is 73,329,241.
 */
const LOWEST_APPLE_ID = 70_000_000;

const SCHEME = /^[a-z][a-z0-9+.-]*:\/\//i;
const HOST = /^[^\s?#:@]+(?::\d+)?$/;

/** The hosts that carry links to shows. Others below them are feed hosts, such as `applehosted.podcasts.apple.com`. */
const APPLE_PODCASTS = /^(?:(?:embed|geo)\.)?(?:podcasts|itunes)\.apple\.com$/;

/**
 * Services whose links name a show by its Apple ID, each with what stands between its host and
 * the ID, in lowercase. Their other addresses hold no such ID, and some are feeds.
 */
export const APPLE_ID_LINKS: ReadonlyMap<string, string> = new Map([
  ['pod.link', '/'],
  ['castro.fm', '/itunes/'],
  ['overcast.fm', '/itunes'],
  ['episodes.fm', '/'],
  ['pca.st', '/itunes/'],
  ['podfollow.com', '/'],
  ['plinkhq.com', '/i/'],
  ['podcastrepublic.net', '/podcast/'],
]);

/** Services whose links name a show by an ID the catalog does not hold. */
const OTHER_PLATFORMS: readonly [host: RegExp, platform: string][] = [
  [/(?:^|\.)spotify\.com$/, 'Spotify'],
  [/(?:^|\.)youtube\.com$|^youtu\.be$/, 'YouTube'],
  [/^music\.amazon\.[a-z.]+$/, 'Amazon Music'],
];

/** One show, by the identifier the caller has for it. */
export type ShowReference =
  | { kind: 'apple_id'; appleId: number }
  | { kind: 'feed_id'; feedId: number }
  /** `platform` is set for a service that is not a feed host: some of its links are still feeds. */
  | { kind: 'feed_url'; platform?: string; url: string }
  /** `guid` is lowercase with its hyphens. */
  | { guid: string; kind: 'podcast_guid' }
  | { kind: 'unrecognized'; platform?: string };

/** An ID held exactly, or nothing a catalog row could equal. */
function integer(digits: string): number | undefined {
  const value = Number(digits);
  return Number.isSafeInteger(value) ? value : undefined;
}

function appleReference(digits: string | undefined): ShowReference {
  const appleId = digits === undefined ? undefined : integer(digits);
  return appleId === undefined ? { kind: 'unrecognized' } : { kind: 'apple_id', appleId };
}

/** Whether text without a scheme still reads as a link: a host name with a dot, then a path. */
function isBareLink(text: string): boolean {
  const slash = text.indexOf('/');
  const host = text.slice(0, Math.max(slash, 0));
  return /[^.]\.[^.]/.test(host) && HOST.test(host) && !/\s/.test(text);
}

/** The digits of the Apple ID in a link of one of {@link APPLE_ID_LINKS}: a whole path segment, less its prefix. */
function sharedAppleId(host: string, pathname: string): string | undefined {
  const beforeId = APPLE_ID_LINKS.get(host);
  if (beforeId === undefined || !pathname.toLowerCase().startsWith(beforeId)) return;
  return /^(\d+)(?:\/|$)/.exec(pathname.slice(beforeId.length))?.[1];
}

function linkReference(text: string): ShowReference {
  const link = parseUrl(SCHEME.test(text) ? text : `https://${text}`);
  if (!link?.hostname) return { kind: 'unrecognized' };
  const host = link.hostname.toLowerCase().replace(/^www\./, '');
  if (APPLE_PODCASTS.test(host)) {
    /** A whole path segment, since a show's own name can start with `id`; older links carry `?id=`. */
    const segment = /\/id(\d+)(?:\/|$)/i.exec(link.pathname)?.[1];
    return appleReference(segment ?? /^\d+$/.exec(link.searchParams.get('id') ?? '')?.[0]);
  }
  const sharedId = sharedAppleId(host, link.pathname);
  if (sharedId !== undefined) return appleReference(sharedId);
  if (host === 'podcastindex.org') {
    const digits = /^\/podcast\/(\d+)(?:\/|$)/.exec(link.pathname)?.[1];
    const feedId = digits === undefined ? undefined : integer(digits);
    return feedId === undefined ? { kind: 'unrecognized' } : { kind: 'feed_id', feedId };
  }
  const platform = OTHER_PLATFORMS.find(([pattern]) => pattern.test(host))?.[1];
  return { kind: 'feed_url', url: text, ...(platform !== undefined && { platform }) };
}

/** Classifies one reference. Never throws: text with no accepted form is `unrecognized`. */
export function parseShowReference(input: string): ShowReference {
  const text = input.trim();
  const guid = UUID.exec(text);
  if (guid) return { kind: 'podcast_guid', guid: guid.slice(1).join('-').toLowerCase() };
  if (/^\d+$/.test(text)) {
    const id = integer(text);
    if (id === undefined) return { kind: 'unrecognized' };
    return id < LOWEST_APPLE_ID
      ? { kind: 'feed_id', feedId: id }
      : { kind: 'apple_id', appleId: id };
  }
  const appleId = /^id(\d+)$/i.exec(text)?.[1];
  if (appleId !== undefined) return appleReference(appleId);
  if (SCHEME.test(text) || isBareLink(text)) return linkReference(text);
  return /^spotify:/i.test(text)
    ? { kind: 'unrecognized', platform: 'Spotify' }
    : { kind: 'unrecognized' };
}
