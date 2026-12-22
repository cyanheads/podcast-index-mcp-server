/**
 * @fileoverview Reads a tool's `content[]` the way a client does: through a Markdown parser. Text
 * that a publisher wrote must come out as text, so any markup the tools do not write themselves
 * is an error here, not something to skip.
 * @module tests/helpers/markdown
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { decodeHTMLStrict } from 'entities';
import { parseDocument } from 'htmlparser2';
import { type ParsedMarkdown, parseWithBun } from './markdown-parser.js';

/** One line of running text. Code spans, links and bold text are in `text` too, as what they show. */
export interface Line {
  bold: string[];
  codes: string[];
  images: { label: string; url: string }[];
  links: { label: string; url: string }[];
  text: string;
}

export type Block =
  | { kind: 'code'; language: string; text: string }
  | { kind: 'heading'; level: number; line: Line }
  | { kind: 'list'; items: Line[] }
  | { kind: 'table'; header: Line[]; rows: Line[][] }
  | { kind: 'paragraph' | 'quote'; lines: Line[] };

/** What this reads of a node of the HTML tree. */
interface Node {
  attribs?: Record<string, string>;
  children?: Node[];
  data?: string;
  name?: string;
  type: string;
}

const fixture = fileURLToPath(new URL('../fixtures/markdown-tree.ts', import.meta.url));

/**
 * Under Node, asks a Bun process. The text goes in a file, not on stdin: a child that another test
 * worker starts at the same moment can inherit the pipe and hold it open, so it might never end.
 */
function parse(text: string): ParsedMarkdown {
  if (process.versions.bun) return parseWithBun(text);
  const directory = mkdtempSync(join(tmpdir(), 'podcast-index-markdown-'));
  try {
    const file = join(directory, 'text.md');
    writeFileSync(file, text);
    const parsed = execFileSync('bun', [fixture, file], {
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    return JSON.parse(parsed);
  } finally {
    rmSync(directory, { force: true, recursive: true });
  }
}

/** CommonMark's reading of a destination: a backslash before punctuation goes, and a reference is decoded. */
const readDestination = (written: string) =>
  written.replace(
    /\\([!-/:-@[-`{-~])|&(?:#x[\da-f]{1,6}|#\d{1,7}|[a-z][a-z\d]{1,31});/gi,
    (reference, escaped?: string) => escaped ?? decodeHTMLStrict(reference),
  );

const emptyLine = (): Line => ({ bold: [], codes: [], images: [], links: [], text: '' });

const textOf = ({ children = [], data = '' }: Node): string => data + children.map(textOf).join('');

const elements = ({ children = [] }: Node): Node[] =>
  children.filter(({ type }) => type !== 'text');

function unexpected(node: Node, where: string): Error {
  return new Error(`Unexpected <${node.name ?? node.type}> in a ${where}: ${textOf(node)}`);
}

class Reader {
  readonly #destinations: string[];

  constructor(destinations: readonly string[]) {
    this.#destinations = destinations.map(readDestination);
  }

  blocks(nodes: readonly Node[]): Block[] {
    return nodes.flatMap((node): Block[] => {
      const { children = [], name } = node;
      if (node.type === 'text' && textOf(node).trim() === '') return [];
      const level = /^h([1-6])$/.exec(name ?? '')?.[1];
      if (level !== undefined) {
        const [line = emptyLine(), ...rest] = this.lines(children, 'heading');
        if (rest.length > 0) throw unexpected(node, 'one-line heading');
        return [{ kind: 'heading', level: Number(level), line }];
      }
      if (name === 'p') return [{ kind: 'paragraph', lines: this.lines(children, 'paragraph') }];
      if (name === 'blockquote') {
        const lines = this.blocks(children).flatMap((block) => {
          if (block.kind !== 'paragraph') throw unexpected(node, 'document');
          return block.lines;
        });
        return [{ kind: 'quote', lines }];
      }
      if (name === 'ul') {
        const items = children
          .filter((item) => item.type !== 'text')
          .map((item) => {
            const [line = emptyLine(), ...rest] = this.lines(item.children ?? [], 'list item');
            if (item.name !== 'li' || rest.length > 0) throw unexpected(item, 'list of one-liners');
            return line;
          });
        return [{ kind: 'list', items }];
      }
      if (name === 'table') {
        const [header = [], ...rows] = elements(node)
          .flatMap(elements)
          .map((row) =>
            elements(row).map((cell) => {
              const [line = emptyLine(), ...rest] = this.lines(cell.children ?? [], 'table cell');
              if (rest.length > 0) throw unexpected(cell, 'table of one-liners');
              return line;
            }),
          );
        return [{ kind: 'table', header, rows }];
      }
      const [code] = children;
      if (name === 'pre' && code?.name === 'code' && children.length === 1) {
        const language = (code.attribs?.class ?? '').replace(/^language-/, '');
        return [{ kind: 'code', language, text: textOf(code).replace(/\n$/, '') }];
      }
      throw unexpected(node, 'document');
    });
  }

  lines(nodes: readonly Node[], where: string): Line[] {
    let line = emptyLine();
    const lines = [line];
    for (const node of nodes) {
      const { attribs = {}, children = [], name } = node;
      if (node.type === 'text') {
        const [first = '', ...others] = textOf(node).split('\n');
        line.text += first;
        for (const text of others) {
          line = { ...emptyLine(), text };
          lines.push(line);
        }
        continue;
      }
      if (name === 'img') {
        line.images.push({ label: attribs.alt ?? '', url: this.#nextDestination(node) });
        continue;
      }
      const text = textOf(node);
      if (children.some((child) => child.type !== 'text')) throw unexpected(node, where);
      if (name === 'code') line.codes.push(text);
      else if (name === 'strong') line.bold.push(text);
      else if (name === 'a') line.links.push({ label: text, url: this.#nextDestination(node) });
      else throw unexpected(node, where);
      line.text += text;
    }
    return lines;
  }

  #nextDestination(node: Node): string {
    const url = this.#destinations.shift();
    if (url === undefined) throw unexpected(node, 'document whose links were all read');
    return url;
  }
}

/** Parses Markdown into the few kinds of block the tools write. Throws on any other. */
export function readMarkdown(text: string): Block[] {
  const { destinations, html } = parse(text);
  const { children } = parseDocument(html, { decodeEntities: true }) as unknown as Node;
  return new Reader(destinations).blocks(children ?? []);
}
