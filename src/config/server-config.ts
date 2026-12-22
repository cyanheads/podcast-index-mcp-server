/**
 * @fileoverview Server-specific configuration: where the catalog lives, when it is
 * rebuilt, and how a page size above a tool's cap is treated.
 * @module config/server-config
 */

import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { z } from '@cyanheads/mcp-ts-core';
import { parseEnvConfig } from '@cyanheads/mcp-ts-core/config';

/**
 * Absolute, so every launch directory (a bundle host, a plugin's `npx`, a terminal running
 * `mirror init`) reads the same catalog. Per the XDG Base Directory spec an unset or empty
 * `XDG_DATA_HOME` means `~/.local/share`, and a relative one is ignored.
 */
function defaultDataDir(): string {
  const xdgDataHome = process.env.XDG_DATA_HOME;
  const dataHome =
    xdgDataHome !== undefined && isAbsolute(xdgDataHome)
      ? xdgDataHome
      : join(homedir(), '.local', 'share');
  return join(dataHome, 'podcast-index-mcp-server');
}

const ServerConfigSchema = z.object({
  /** A function default runs at parse time, after `.env` has loaded, so an `XDG_DATA_HOME` set there counts. */
  dataDir: z
    .string()
    .min(1)
    .default(defaultDataDir)
    .transform((path) => resolve(path))
    .describe('Absolute path of the directory that holds the catalog and its builds.'),
  refreshCron: z
    .string()
    .min(1)
    .optional()
    .describe('Cron expression for rebuilding the catalog in a child process. Unset: never.'),
  clampLimits: z
    .stringbool()
    .default(true)
    .describe('Whether a limit above the cap is clamped with a notice or rejected by the schema.'),
});

export type ServerConfig = z.infer<typeof ServerConfigSchema>;

let _config: ServerConfig | undefined;

/** @throws {McpError} `ConfigurationError` naming each variable that does not parse. */
export function getServerConfig(): ServerConfig {
  _config ??= parseEnvConfig(ServerConfigSchema, {
    dataDir: 'PODCAST_INDEX_DATA_DIR',
    refreshCron: 'PODCAST_INDEX_REFRESH_CRON',
    clampLimits: 'PODCAST_INDEX_CLAMP_LIMITS',
  });
  return _config;
}

/**
 * The catalog directory as an absolute path. It may not exist yet. Nothing else is parsed, so
 * the `mirror` commands work whatever the other variables hold.
 */
export function dataDir(): string {
  return parseEnvConfig(ServerConfigSchema.pick({ dataDir: true }), {
    dataDir: 'PODCAST_INDEX_DATA_DIR',
  }).dataDir;
}

/**
 * Whether tools clamp a `limit` above their cap. Tool schemas ask while their modules load,
 * before `createApp()` can print a configuration error, so an invalid value counts as the
 * default here, and is left for `getServerConfig()` to report in `setup()`.
 */
export function clampLimits(): boolean {
  const schema = z.object({ clampLimits: ServerConfigSchema.shape.clampLimits.catch(true) });
  return parseEnvConfig(schema, { clampLimits: 'PODCAST_INDEX_CLAMP_LIMITS' }).clampLimits;
}
