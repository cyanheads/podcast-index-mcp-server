/**
 * @fileoverview Parses the Markdown file named by its argument with Bun's parser and prints what
 * `tests/helpers/markdown.ts` reads, for a suite that runs under Node.
 * @module tests/fixtures/markdown-tree
 */

import { readFileSync } from 'node:fs';
import { parseWithBun } from '../helpers/markdown-parser.js';

const [file = ''] = process.argv.slice(2);
process.stdout.write(JSON.stringify(parseWithBun(readFileSync(file, 'utf8'))));
