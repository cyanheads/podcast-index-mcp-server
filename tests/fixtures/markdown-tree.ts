/**
 * @fileoverview Parses the Markdown on stdin with Bun's parser and prints what
 * `tests/helpers/markdown.ts` reads, for a suite that runs under Node.
 * @module tests/fixtures/markdown-tree
 */

import { readFileSync } from 'node:fs';
import { parseWithBun } from '../helpers/markdown-parser.js';

process.stdout.write(JSON.stringify(parseWithBun(readFileSync(0, 'utf8'))));
