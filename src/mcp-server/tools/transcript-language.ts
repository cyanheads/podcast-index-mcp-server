/**
 * @fileoverview Which language filters a transcript caller can supply or be advised to use.
 * @module mcp-server/tools/transcript-language
 */

/** Catalog facets retain even punctuation-only publisher values. */
export function isTranscriptLanguage(value: string): boolean {
  return /[\p{L}\p{Nd}]/u.test(value);
}
