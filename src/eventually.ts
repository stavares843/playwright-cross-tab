import type { Page } from '@playwright/test';
import type { EventuallyAttempt, EventuallyOptions } from './types';
import { errorMessage, messageOf } from './errors';

/** The default wait for expectEventually and for each tab in the scenarios. */
export const DEFAULT_TIMEOUT = 5000;

/** Stops retrying at once, for failures waiting cannot fix. Internal, not public API. */
export class StopRetrying extends Error {}

const TIMED_OUT = Symbol('timed out');

/** Resolves with `promise`, or with TIMED_OUT after `ms`. */
function within<T>(promise: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<typeof TIMED_OUT>((resolve) => {
    timer = setTimeout(resolve, ms, TIMED_OUT);
  });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
}

/**
 * Calls fn until it neither throws nor returns false. Only false means "not yet", so an
 * assertion-style callback works. Each attempt races the time left; timeout 0 means try once.
 */
export async function expectEventually<T>(
  page: Page,
  fn: (page: Page, attempt: EventuallyAttempt) => T | Promise<T>,
  options: EventuallyOptions = {},
): Promise<T> {
  const { timeout = DEFAULT_TIMEOUT, interval = 100, message } = options;
  const once = !(timeout > 0);
  const deadline = Date.now() + timeout;
  let lastError: unknown;
  for (let attempts = 0; ; attempts++) {
    const remaining = deadline - Date.now();
    // An attempt started just before the deadline would be cut off, and its timeout would
    // replace the more useful failure before it.
    if (attempts > 0 && (remaining <= 0 || remaining < interval)) break;
    const controller = new AbortController();
    const left = once ? 0 : Math.max(remaining, 0);
    const attempt = Promise.resolve().then(() => fn(page, { signal: controller.signal, timeout: left }));
    // An abandoned attempt may reject later; that rejection is not news.
    attempt.catch(() => {});
    try {
      // With no time to race against, the single attempt runs to the end.
      const result = once ? await attempt : await within(attempt, remaining);
      if (result === TIMED_OUT) {
        controller.abort(new DOMException('expectEventually: the attempt ran out of time', 'TimeoutError'));
        const before = messageOf(lastError) ? `; the attempt before it failed with: ${messageOf(lastError)}` : '';
        throw new Error(`the callback was still running when the time ran out${before}`);
      }
      if (result === false) throw new Error('the callback returned false');
      return result as T;
    } catch (error) {
      if (error instanceof StopRetrying) throw error;
      lastError = error;
    }
    if (once || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  const detail = errorMessage(lastError);
  throw new Error(
    `${message || 'expectEventually: condition not met'} (${once ? 'timeout 0: tried once' : `waited ${timeout}ms`})\nLast failure: ${detail}`,
    { cause: lastError },
  );
}
