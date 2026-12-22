/**
 * @fileoverview The one rule for a link a publisher wrote: an absolute http(s) URL, or nothing.
 * @module services/text/http-url
 */

/**
 * `value` as published when it is an absolute http(s) URL, less the whitespace
 * a URL parser drops. The common slip `https:/host` is repaired, as browsers do.
 */
export function httpUrl(value: string | undefined): string | undefined {
  const url = value?.replace(/[\t\n\r]/g, '').trim();
  if (!url || !/^https?:/i.test(url)) return;
  const parsed = URL.parse(url);
  if (!parsed) return;
  return /^https?:\/\/[^/]/i.test(url) ? url : parsed.href;
}
