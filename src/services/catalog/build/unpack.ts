/**
 * @fileoverview Unpacks the one database inside the downloaded archive.
 * @module services/catalog/build/unpack
 */

import { createReadStream, createWriteStream, statfsSync } from 'node:fs';
import { dirname } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createGunzip } from 'node:zlib';
import { McpError, serviceUnavailable } from '@cyanheads/mcp-ts-core/errors';
import tar from 'tar-stream';

const BUFFER_BYTES = 1024 * 1024;

/** The archive's own bytes are wrong, so reading it again would fail the same way. */
export const BAD_ARCHIVE = 'bad_archive';
/** The disk has no room for a build, whatever the archive holds. */
export const DISK_TOO_SMALL = 'disk_too_small';

export const gigabytes = (bytes: number) => `${(bytes / 1e9).toFixed(1)} GB`;

function badArchive(detail: string, options?: { cause: unknown }): McpError {
  return serviceUnavailable(
    `The downloaded archive could not be unpacked: ${detail}. It was discarded, so the next build downloads it again.`,
    { reason: BAD_ARCHIVE },
    options,
  );
}

/** @throws {McpError} when a file of this size would not fit beside `outputPath`. */
function requireSpace(outputPath: string, sizeBytes: number): void {
  const { bavail, bsize } = statfsSync(dirname(outputPath));
  const freeBytes = bavail * bsize;
  if (sizeBytes <= freeBytes) return;
  throw serviceUnavailable(
    `The unpacked catalog takes ${gigabytes(sizeBytes)}, and ${dirname(outputPath)} has ${gigabytes(freeBytes)} free. Free more, or set PODCAST_INDEX_DATA_DIR to a directory on a larger disk.`,
    { reason: DISK_TOO_SMALL },
  );
}

/** A failure of this machine's file system, such as a full disk, which says nothing about the archive. */
function isSystemError(error: unknown): boolean {
  return error instanceof Error && 'syscall' in error;
}

/**
 * Writes the archive's single `.db` member to `outputPath`, whatever the archive calls it.
 * @throws {McpError} `ServiceUnavailable` with reason {@link BAD_ARCHIVE} when the archive is
 *   damaged or does not hold exactly one database, and {@link DISK_TOO_SMALL} when the database
 *   would not fit on the disk. A file-system error is thrown as it is.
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
      /** Waiting here would miss the end of an entry whose archive breaks off meanwhile. */
      requireSpace(outputPath, entry.header.size ?? 0);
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
