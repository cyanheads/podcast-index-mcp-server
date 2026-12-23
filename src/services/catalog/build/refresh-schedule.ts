/**
 * @fileoverview Rebuilds the catalog on the server's own schedule, for a deployment with no
 * scheduler beside it. Used only when the operator sets `PODCAST_INDEX_REFRESH_CRON`.
 * @module services/catalog/build/refresh-schedule
 */

import { configurationError, JsonRpcErrorCode, McpError } from '@cyanheads/mcp-ts-core/errors';
import {
  logger,
  type RequestContext,
  requestContextService,
  schedulerService,
  withExtra,
} from '@cyanheads/mcp-ts-core/utils';
import { findReadyStore, readBuildState } from '../store-files.js';
import { BUILD_EXIT, type RunningBuild, startBuild } from './start-build.js';

const JOB_ID = 'catalog-refresh';
const STOP_GRACE_MS = 5_000;

export interface RefreshSchedule {
  /** Cancels the schedule and ends a build in progress. Resolves once its process is gone. */
  stop(): Promise<void>;
}

/**
 * Builds the catalog on `cron`, and once right away when there is none to serve.
 * @throws {McpError} `ConfigurationError` naming the variable when `cron` is not a cron expression.
 */
export async function startRefreshSchedule({
  cron,
  dataDir,
}: {
  cron: string;
  dataDir: string;
}): Promise<RefreshSchedule> {
  let running: RunningBuild | undefined;
  let stopping = false;

  const refresh = async (context: RequestContext): Promise<void> => {
    if (running) return;
    logger.info('Catalog build started.', context);
    running = startBuild(dataDir, 'ignore');
    try {
      const { code, signal } = await running.ended;
      if (code === BUILD_EXIT.ok) logger.info('Catalog build finished.', context);
      else if (code === BUILD_EXIT.busy)
        logger.info('Catalog build skipped: one is running.', context);
      else if (!stopping) {
        const state = readBuildState(dataDir);
        logger.error(
          findReadyStore(dataDir)
            ? 'Catalog build failed. The catalog in use is unchanged.'
            : 'Catalog build failed. There is still no catalog this version can read.',
          withExtra(context, { code, signal, step: state?.step, reason: state?.error }),
        );
      }
    } finally {
      running = undefined;
    }
  };

  try {
    await schedulerService.schedule(JOB_ID, cron, refresh, 'Rebuild the Podcast Index catalog');
  } catch (error) {
    if (error instanceof McpError && error.code === JsonRpcErrorCode.InvalidParams) {
      throw configurationError(
        `PODCAST_INDEX_REFRESH_CRON is not a cron expression: "${cron}". Use five fields, such as "0 6 * * 0" for Sundays at 06:00.`,
        { envVar: 'PODCAST_INDEX_REFRESH_CRON' },
        { cause: error },
      );
    }
    throw error;
  }
  schedulerService.start(JOB_ID);

  if (!findReadyStore(dataDir)) {
    const context = requestContextService.createRequestContext({ operation: 'firstCatalogBuild' });
    refresh(context).catch((error: unknown) =>
      logger.error('The catalog build could not be started.', error as Error, context),
    );
  }

  return {
    stop: async () => {
      stopping = true;
      schedulerService.remove(JOB_ID);
      const build = running;
      if (!build) return;
      build.stop('SIGTERM');
      const force = setTimeout(() => build.stop('SIGKILL'), STOP_GRACE_MS);
      await build.ended.catch(() => undefined);
      clearTimeout(force);
    },
  };
}
