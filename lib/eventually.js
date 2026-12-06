'use strict';

/**
 * Calls `fn(page)` until it stops throwing and does not return `false`,
 * or until `timeout` runs out. Resolves with the last return value.
 */
async function expectEventually(page, fn, options = {}) {
  const { timeout = 5000, interval = 100, message } = options;
  const deadline = Date.now() + timeout;
  let lastError;
  for (;;) {
    try {
      const result = await fn(page);
      if (result === false) throw new Error('the callback returned false');
      return result;
    } catch (error) {
      lastError = error;
    }
    if (Date.now() >= deadline) break;
    await new Promise((resolve) => setTimeout(resolve, interval));
  }
  const detail = lastError && lastError.message ? lastError.message : String(lastError);
  const error = new Error(
    `${message || 'expectEventually: condition not met'} (waited ${timeout}ms)\nLast failure: ${detail}`,
    { cause: lastError },
  );
  throw error;
}

module.exports = { expectEventually };
