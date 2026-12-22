/**
 * @fileoverview Bun's Markdown parser (CommonMark with GitHub's tables and strikethrough), the
 * one parser at hand that is neither the code under test nor written for these tests.
 * @module tests/helpers/markdown-parser
 */

/** A parsed document, as text that can cross to another process. */
export interface ParsedMarkdown {
  /** Where the links and images point, in order, as written between `<` and `>`: HTML would percent-encode them. */
  destinations: string[];
  html: string;
}

interface MarkdownElement {
  props: { children?: unknown; href?: string; src?: string };
}

interface BunMarkdown {
  html(text: string): string;
  react(text: string): MarkdownElement;
}

function collectDestinations(node: unknown): string[] {
  if (Array.isArray(node)) return node.flatMap(collectDestinations);
  if (typeof node !== 'object' || node === null) return [];
  const { children, href, src } = (node as MarkdownElement).props;
  return [href ?? src ?? [], collectDestinations(children)].flat();
}

/** Works only under Bun. */
export function parseWithBun(text: string): ParsedMarkdown {
  const { markdown } = (globalThis as unknown as { Bun: { markdown: BunMarkdown } }).Bun;
  return { destinations: collectDestinations(markdown.react(text)), html: markdown.html(text) };
}
