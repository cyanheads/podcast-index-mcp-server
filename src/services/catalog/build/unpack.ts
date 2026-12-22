/**
 * @fileoverview Unpacks the one database inside the downloaded archive.
 * @module services/catalog/build/unpack
 */

import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import tar from 'tar-stream';

const BUFFER_BYTES = 1024 * 1024;

/** The archive's own bytes are wrong, so reading it again would fail the same way. */
export const BAD_ARCHIVE = 'bad_archive';

function badArchive(detail: string, options?: { cause: unknown }): McpError {
  return serviceUnavailable(
    `The downloaded archive could not be unpacked: ${detail}. It was discarded, so the next build downloads it again.`,
    { reason: BAD_ARCHIVE },
    options,
  );
}

/** A failure of this machine's file system, such as a full disk, which says nothing about the archive. */
function isSystemError(error: unknown): boolean {
  return error instanceof Error && 'syscall' in error;
}

/**
 * Writes the archive's single `.db` member to `outputPath`, whatever the archive calls it.
 * @throws {McpError} `ServiceUnavailable` with reason {@link BAD_ARCHIVE} when the archive is
 *   damaged or does not hold exactly one database. A file-system error is thrown as it is.
 */
export async function unpackArchive(archivePath: string, outputPath: string): Promise<void> {
  const extract = tar.extract();

  async function readMembers(): Promise<void> {
    let found = false;
    for await (const entry of extract) {
      if (entry.header.type !== 'file' || !entry.header.name.endsWith('.db')) {
        entry.resume();
        continue;
      }
      if (found) throw badArchive('it holds more than one database');
      found = true;
      await pipeline(entry, createWriteStream(outputPath, { highWaterMark: BUFFER_BYTES }));
    }
    if (!found) throw badArchive('it holds no database');
  }

  const outcomes = await Promise.allSettled([
    readMembers(),
    pipeline(
      createReadStream(archivePath, { highWaterMark: BUFFER_BYTES }),
      createGunzip({ chunkSize: BUFFER_BYTES }),
      extract,
    ),
  ]);
  const failures = outcomes.flatMap((outcome) =>
    outcome.status === 'rejected' ? [outcome.reason as unknown] : [],
  );
  if (failures.length === 0) return;
  /** One side failing tears down the other, whose "closed early" error only repeats the news. */
  const cause =
    failures.find((error) => isSystemError(error) || error instanceof McpError) ?? failures.at(-1);
  if (isSystemError(cause) || cause instanceof McpError) throw cause;
  throw badArchive('its data is damaged or cut short', { cause });
}
