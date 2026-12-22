/**
 * @fileoverview What a call threw or rejected with, for a test to assert on.
 * @module tests/helpers/failures
 */

import { McpError } from '@cyanheads/mcp-ts-core/errors';

/** What `run` throws. */
export function errorOf(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('Nothing was thrown.');
}

/** What a promise rejects with. */
export const rejectionOf = (promise: Promise<unknown>): Promise<unknown> =>
  promise.then(
    (value) => {
      throw new Error(`Resolved to ${String(JSON.stringify(value)).slice(0, 200)}`);
    },
    (error: unknown) => error,
  );

/** The `McpError` a promise rejects with. Anything else it rejects with is thrown as it is. */
export async function mcpRejectionOf(promise: Promise<unknown>): Promise<McpError> {
  const error = await rejectionOf(promise);
  if (error instanceof McpError) return error;
  throw error;
}
