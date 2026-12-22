/**
 * @fileoverview Turns what a publisher's host sent into clean values: a body
 * into text, a text value into one line, and a link into an http(s) URL.
 * @module src/services/feeds/decode
 */

import { decodeHTMLStrict } from 'entities';
import { collapseWhitespace } from '@/services/text/normalize.js';

/**
 * Decodes a feed, transcript or chapters body. A byte-order mark decides, then
 * UTF-8 whenever the bytes are UTF-8 whatever the document claims, then the
 * XML declaration, the HTTP charset, and windows-1252.
 * @param contentType The `Content-Type` header, for its charset.
 */
export function decodeBody(bytes: Uint8Array, contentType?: string): string {
  const unicode = unicodeEncoding(bytes);
  if (unicode) return new TextDecoder(unicode).decode(bytes);

  const inDocument = /^\s*<\?xml[^>]{0,200}?\sencoding\s*=\s*["']([\w.:-]{1,40})["']/.exec(
    new TextDecoder('latin1').decode(bytes.subarray(0, 512)),
  )?.[1];
  const declared = [
    inDocument,
    /charset\s*[=:]\s*["']?([\w.:-]{1,40})/i.exec(contentType ?? '')?.[1],
  ].filter((label) => label !== undefined);

  // ISO-2022 text is plain ASCII bytes, so it would pass as UTF-8.
  for (const label of declared) {
    const decoder = /^iso-2022-/i.test(label) ? decoderFor(label) : undefined;
    if (decoder) return decoder.decode(bytes);
  }

  const clean = decodeStrictly(bytes);
  if (clean !== undefined) return clean;
  const damaged = new TextDecoder().decode(bytes);
  if (isMostlyReadable(damaged)) return damaged;
  for (const label of declared) {
    const decoder = decoderFor(label);
    if (!decoder || decoder.encoding === 'utf-8') continue;
    // A declaration read one byte at a time is not in UTF-16, whatever it says.
    if (inDocument !== undefined && decoder.encoding.startsWith('utf-16')) continue;
    return decoder.decode(bytes);
  }
  return new TextDecoder('windows-1252').decode(bytes);
}

/** The encoding a byte-order mark names, or that a zero byte beside the first character implies. */
function unicodeEncoding([first, second, third]: Uint8Array): string | undefined {
  if (first === 0xef && second === 0xbb && third === 0xbf) return 'utf-8';
  if (first === 0xff && second === 0xfe) return 'utf-16le';
  if (first === 0xfe && second === 0xff) return 'utf-16be';
  if (first && second === 0) return 'utf-16le';
  if (first === 0 && second) return 'utf-16be';
  return;
}

/** A decoder for an upstream label, or `undefined` for one the platform does not know. */
function decoderFor(label: string): TextDecoder | undefined {
  try {
    return new TextDecoder(label);
  } catch {
    return;
  }
}

/** The text when every byte is valid UTF-8, else `undefined`. */
function decodeStrictly(bytes: Uint8Array): string | undefined {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return;
  }
}

/**
 * Whether bytes that are not clean UTF-8 were UTF-8 all the same. Publishers
 * cut descriptions mid-character, which damages a few; text in another encoding
 * yields far more replacement characters than readable ones.
 */
function isMostlyReadable(text: string): boolean {
  let readable = 0;
  let damaged = 0;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit === 0xfffd) damaged++;
    else if (unit > 0x7f) readable++;
  }
  return readable > damaged;
}

/** `text` as a single trimmed line, with any HTML entity left in it decoded. */
export function oneLine(text: string): string {
  return collapseWhitespace(text.includes('&') ? decodeHTMLStrict(text) : text);
}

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

/** Narrows parsed JSON to an object whose fields can be read. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
