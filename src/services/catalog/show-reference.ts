/**
 * @fileoverview Reads what a caller sent as a show or episode link: a feed ID, an Apple Podcasts
 * ID or link, a share link that holds the Apple ID (including pod.link/episodes.fm episode links
 * and Apple Podcasts `?i=` episode links), a podcast GUID, a podcastindex.org link, or a feed URL.
 * Parsing only: whether the catalog holds the show is for `CatalogQueries` to say.
 * @module services/catalog/show-reference
 */

import { parseUrl } from '@/services/text/http-url.js';
import { collapseWhitespace } from '@/services/text/normalize.js';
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

/** Services whose episode links carry both the Apple show ID and the episode GUID (base64 or MD5). */
const EPISODE_SHARE_HOSTS: ReadonlySet<string> = new Set(['pod.link', 'episodes.fm']);
const HEX_MD5 = /^[0-9a-f]{32}$/i;
const STANDARD_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
const URL_BASE64 = /^[A-Za-z0-9_-]+={0,2}$/;
const UTF8 = new TextDecoder('utf-8', { fatal: true });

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

/** One episode link carrying a show's Apple ID and either a decoded GUID, an MD5 digest, or Apple's `?i=` ID. */
export type EpisodeLink =
  | { appleId: number; id: string; kind: 'share_guid' }
  | { appleId: number; fallbackId?: string; kind: 'share_md5'; md5: string }
  | { appleId: number; episodeId: string; kind: 'apple_episode'; title?: string };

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

function parseLink(text: string): { host: string; link: URL } | undefined {
  const link = parseUrl(SCHEME.test(text) ? text : `https://${text}`);
  if (!link?.hostname) return;
  return { host: link.hostname.toLowerCase().replace(/^www\./, ''), link };
}

/** The digits of the Apple ID in an Apple Podcasts URL: a whole path segment, or legacy `?id=`. */
function applePodcastsDigits(link: URL): string | undefined {
  /** A whole path segment, since a show's own name can start with `id`; older links carry `?id=`. */
  const segment = /\/id(\d+)(?:\/|$)/i.exec(link.pathname)?.[1];
  return segment ?? /^\d+$/.exec(link.searchParams.get('id') ?? '')?.[0];
}

/** The digits of the Apple ID in a link of one of {@link APPLE_ID_LINKS}: a whole path segment, less its prefix. */
function sharedAppleId(host: string, pathname: string): string | undefined {
  const beforeId = APPLE_ID_LINKS.get(host);
  if (beforeId === undefined || !pathname.toLowerCase().startsWith(beforeId)) return;
  return /^(\d+)(?:\/|$)/.exec(pathname.slice(beforeId.length))?.[1];
}

/** Decodes a strict standard base64 or base64url token as UTF-8 and collapses whitespace like the feed parser. */
function decodeBase64Guid(token: string): string | undefined {
  const isUrl = URL_BASE64.test(token);
  if (!isUrl && !STANDARD_BASE64.test(token)) return;
  if (token.includes('=') && token.length % 4 !== 0) return;
  const unpadded = token.replace(/={1,2}$/, '');
  if (unpadded.length === 0 || unpadded.length % 4 === 1) return;
  const standard = isUrl ? unpadded.replaceAll('-', '+').replaceAll('_', '/') : unpadded;
  const padded = standard.padEnd(standard.length + ((4 - (standard.length % 4)) % 4), '=');
  try {
    const text = collapseWhitespace(UTF8.decode(Buffer.from(padded, 'base64')));
    return text || undefined;
  } catch {
    return;
  }
}

function linkReference(text: string): ShowReference {
  const parsed = parseLink(text);
  if (!parsed) return { kind: 'unrecognized' };
  const { host, link } = parsed;
  if (APPLE_PODCASTS.test(host)) return appleReference(applePodcastsDigits(link));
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

/** Classifies a pod.link/episodes.fm episode link or Apple Podcasts `?i=` episode link. Never throws. */
export function parseEpisodeLink(input: string): EpisodeLink | undefined {
  const text = input.trim();
  if (!SCHEME.test(text) && !isBareLink(text)) return;
  const parsed = parseLink(text);
  if (!parsed) return;
  const { host, link } = parsed;
  if (APPLE_PODCASTS.test(host)) {
    const digits = applePodcastsDigits(link);
    const appleId = digits === undefined ? undefined : integer(digits);
    const episodeId = link.searchParams.get('i');
    if (
      appleId === undefined ||
      episodeId === null ||
      !/^\d+$/.test(episodeId) ||
      integer(episodeId) === undefined
    ) {
      return;
    }
    const result = { appleId, episodeId, kind: 'apple_episode' } as const;
    const slug = /\/podcast\/([^/]+)\/id\d+(?:\/|$)/i.exec(link.pathname)?.[1];
    if (!slug) return result;
    try {
      return { ...result, title: decodeURIComponent(slug) };
    } catch (error) {
      if (error instanceof URIError) return result;
      throw error;
    }
  }
  if (!EPISODE_SHARE_HOSTS.has(host)) return;
  const beforeId = APPLE_ID_LINKS.get(host);
  const digits = sharedAppleId(host, link.pathname);
  if (beforeId === undefined || digits === undefined) return;
  const appleId = integer(digits);
  if (appleId === undefined) return;
  const afterId = link.pathname.slice(beforeId.length + digits.length);
  const rawToken = /^\/episode\/([^/]+)\/?$/i.exec(afterId)?.[1];
  if (rawToken === undefined) return;
  let token: string;
  try {
    token = decodeURIComponent(rawToken);
  } catch {
    return;
  }
  if (HEX_MD5.test(token)) {
    const fallbackId = decodeBase64Guid(token);
    return {
      appleId,
      kind: 'share_md5',
      md5: token.toLowerCase(),
      ...(fallbackId !== undefined && { fallbackId }),
    };
  }
  const id = decodeBase64Guid(token);
  return id === undefined ? undefined : { appleId, id, kind: 'share_guid' };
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
