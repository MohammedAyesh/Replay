export type ControlPostResult = {
  ok: boolean;
  status: number;
  body: unknown;
};

export type ControlPostRetryResult<T extends ControlPostResult> =
  | { ok: true; result: T; attempts: number }
  | { ok: false; result?: T; error?: unknown; attempts: number };

const RETRY_DELAYS_MS = [2_000, 10_000, 60_000] as const;

const sleep = (milliseconds: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, milliseconds));

/**
 * Retry only an idempotent POST to the camera service. A ref in the URL makes
 * each retry the same remote job; client errors are returned without retrying.
 */
export async function controlPostWithRetry<T extends ControlPostResult>(
  post: () => Promise<T>,
  wait: (milliseconds: number) => Promise<void> = sleep,
): Promise<ControlPostRetryResult<T>> {
  let lastResult: T | undefined;
  let lastError: unknown;

  for (let attempt = 1; attempt <= RETRY_DELAYS_MS.length + 1; attempt += 1) {
    try {
      const result = await post();
      lastResult = result;
      lastError = undefined;
      if (result.ok || result.status < 500) return { ok: result.ok, result, attempts: attempt };
    } catch (error) {
      lastError = error;
      lastResult = undefined;
    }

    if (attempt <= RETRY_DELAYS_MS.length) {
      await wait(RETRY_DELAYS_MS[attempt - 1]!);
    }
  }

  return {
    ok: false,
    ...(lastResult ? { result: lastResult } : {}),
    ...(lastError !== undefined ? { error: lastError } : {}),
    attempts: RETRY_DELAYS_MS.length + 1,
  };
}
