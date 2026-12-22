/**
 * @fileoverview Directories that exist only as long as the tests that use them.
 * @module tests/helpers/temporary-directory
 */

import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { onTestFinished } from 'vitest';

/**
 * Creates an empty directory.
 * @param cleanUp Registers its removal: by default at the end of the running test. Outside a
 *   test, pass `afterAll`.
 */
export function temporaryDirectory(cleanUp: (remove: () => void) => void = onTestFinished): string {
  const directory = mkdtempSync(join(realpathSync(tmpdir()), 'podcast-index-test-'));
  cleanUp(() => rmSync(directory, { force: true, recursive: true }));
  return directory;
}
