'use strict';

/**
 * Thrown from inside an expectEventually callback to stop retrying at once,
 * for failures that waiting cannot fix (a callback returning the wrong type).
 * Internal: not part of the public API.
 */
class StopRetrying extends Error {}

const TIMED_OUT = Symbol('timed out');

/** Resolves with `promise`, or with TIMED_OUT after `ms`. */
function within(promise, ms) {
  let timer;
  const expiry = new Promise((resolve) => {
    timer = setTimeout(resolve, ms, TIMED_OUT);
  });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
}

/**
 * Calls `fn(page, { signal, timeout })` until it stops throwing and does not return `false`,
 * or until `timeout` runs out. Resolves with the last return value.
 *
 * Only `false` means "not yet": `undefined`, `null`, `0` and `''` all count as
 * passed, so an assertion-style callback that returns nothing works.
 * Each attempt is raced against the time left, so one slow attempt cannot
 * hold the call past `timeout`. The callback gets `{ signal }` as its second
 * argument: an AbortSignal that is aborted (with a TimeoutError) when its
 * attempt is abandoned that way, so the callback can stop its own work, and
 * `timeout`, the ms left (0 with `timeout: 0`, which Playwright reads as no
 * limit), to pass to waits that take no signal, such as Playwright's own.
 *
 * `timeout: 0` (or less) means "try once": one attempt, awaited to the end
 * however long it takes, and no retry.
 */
async function expectEventually(page, fn, options = {}) {
  const { timeout = 5000, interval = 100, message } = options;
  const once = !(timeout > 0);
  const deadline = Date.now() + timeout;
  let lastError;
  for (let attempts = 0; ; attempts++) {
    const remaining = deadline - Date.now();
    // After the first attempt, only start one that has at least `interval`
    // to run. An attempt started just before the deadline would be cut off,
    // and its timeout would replace the more useful failure before it.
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
        const before = lastError && lastError.message ? `; the attempt before it failed with: ${lastError.message}` : '';
        throw new Error(`the callback was still running when the time ran out${before}`);
      }
      if (result === false) throw new Error('the callback returned false');
      return result;
    } catch (error) {
      if (error instanceof StopRetrying) throw error;
      lastError = error;
    }
    if (once || Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  const detail = lastError && lastError.message ? lastError.message : String(lastError);
  throw new Error(
    `${message || 'expectEventually: condition not met'} (${once ? 'timeout 0: tried once' : `waited ${timeout}ms`})\nLast failure: ${detail}`,
    { cause: lastError },
  );
}

module.exports = { expectEventually, StopRetrying };
