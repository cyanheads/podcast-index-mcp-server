/**
 * @fileoverview Retirement chains, sparse IDs, corrupt files and record boundaries.
 * @module tests/services/catalog/build/read-replacements.test
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { readReplacements } from '@/services/catalog/build/read-replacements.js';
import { temporaryDirectory } from '../../../helpers/temporary-directory.js';

function read(csv: string) {
  const file = join(temporaryDirectory(), 'dead.csv');
  writeFileSync(file, csv);
  return readReplacements(file);
}

it('follows out-of-order chains once and rejects paths to blanks and cycles', async () => {
  const csv = [
    '12,11',
    '11,10',
    '33,12',
    '44,11',
    '1,',
    '2,1',
    '3,4',
    '4,5',
    '5,4',
    '6,6',
    '7,3',
    '8,2',
    '32769,1',
    '32768,10',
    '9007199254740991,33',
  ].join('\r\n');
  expect(await read(csv)).toEqual(
    new Map([
      [12, 10],
      [11, 10],
      [33, 10],
      [44, 10],
      [32768, 10],
      [9007199254740991, 10],
    ]),
  );
  expect(await read('1,\n')).toEqual(new Map());
});

it('follows a chain across chunks without recursion', async () => {
  const csv = Array.from({ length: 20000 }, (_, i) => `${i + 1},${i + 2}\r\n`).join('');
  const links = await read(csv);
  expect(links.size).toBe(20000);
  expect(links.get(1)).toBe(20001);
  expect(links.get(20000)).toBe(20001);
});

it.each([
  '',
  'id,duplicateOf',
  '1',
  '1,2\n\n',
  '0,2',
  '2,0',
  '3,4,5',
  '1,1\n1,2',
  '1,2\r3,4',
  '9007199254740992,1',
  '1,2\r',
  '2, 3',
  '4,5.0',
])('rejects malformed rows in %j', async (csv) => {
  await expect(read(csv)).rejects.toMatchObject({ data: { reason: 'bad_daily_file' } });
});
