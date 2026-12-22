/**
 * @fileoverview The error that gives up a publisher's document while it is still being read.
 * @module services/text/too-large-error
 */

/**
 * Thrown when a document holds more than this server keeps of one. A parser that throws it reports
 * the whole document as `too_large`, so nothing is ever cut without a word.
 */
export class TooLargeError extends Error {
  override name = 'TooLargeError';
}
