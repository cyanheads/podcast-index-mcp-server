/**
 * @fileoverview The one rule for a link a publisher wrote: an absolute http(s) URL, or nothing.
 * @module services/text/http-url
 */

/** A host name has at most 253 characters. The rest leaves room for a user name, a password and a port. */
const MAX_AUTHORITY_CHARS = 1_000;

/** What stands between a URL's scheme and its path, as a URL parser reads it. */
const AUTHORITY = /^[a-z][a-z\d+.-]*:[/\\]*([^/\\?#]*)/i;

/** Parses an absolute URL from outside. `undefined` for one that is not valid or names no possible host. */
export function parseUrl(url: string): URL | undefined {
  const authority = AUTHORITY.exec(url)?.[1] ?? '';
  return authority.length > MAX_AUTHORITY_CHARS ? undefined : (URL.parse(url) ?? undefined);
}

/**
 * `value` as published when it is an absolute http(s) URL, less control characters and the space
 * around it. The common slip `https:/host` is repaired, as browsers do.
 */
export function httpUrl(value: string | undefined): string | undefined {
  const url = value?.replace(/\p{Cc}+/gu, '').trim();
  if (!url || !/^https?:/i.test(url)) return;
  const parsed = parseUrl(url);
  if (!parsed) return;
  return /^https?:\/\/[^/]/i.test(url) ? url : parsed.href;
}

/**
 * Resolves a possibly relative link against `baseUrl` and returns it only when the result is a
 * valid `http(s)` URL (fragment stripped). Without `baseUrl`, only absolute `http(s)` URLs pass.
 */
export function resolveHttpUrl(value: string | undefined, baseUrl?: string): string | undefined {
  const raw = value?.replace(/\p{Cc}+/gu, '').trim();
  if (!raw) return;
  const parsed = baseUrl ? URL.parse(raw, baseUrl) : URL.parse(raw);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) return;
  parsed.hash = '';
  return httpUrl(parsed.href);
}
