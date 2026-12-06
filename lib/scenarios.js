'use strict';

const { isDeepStrictEqual, inspect } = require('node:util');
const { focus } = require('./tabs');
const { expectEventually, StopRetrying } = require('./eventually');
const { watchErrors, describeEntry } = require('./watch');

const show = (value) => inspect(value, { depth: 4, breakLength: Infinity });

function requireCallbacks(name, options, keys) {
  for (const key of keys) {
    if (typeof options[key] !== 'function') {
      throw new TypeError(`${name}: option "${key}" must be a function`);
    }
  }
}

function pagesOf(name, tabs) {
  if (!tabs || !tabs.a || !tabs.b) {
    throw new TypeError(`${name}: first argument must be { a, b } (two pages in one BrowserContext)`);
  }
  return tabs;
}

// settle() waits for refetches that are already under way when tab B shows
// the change, so it gives up sooner than a flush after a write would.
const SETTLE_TIMEOUT = 2000;

/**
 * Starts recording tab B's requests from the action on, so the write check
 * can wait for the refetches set off by focus() and storage events to finish
 * first, and report the errors they produced. Without the wait, a late 401
 * from B refreshing its session lands in the write check. The recording uses
 * the same watchers and errorOptions as the write check.
 */
function trackRefetches(b, options) {
  if (!options.writeInB) return { settle: async () => [], stop() {} };
  const tracker = watchErrors(b, options.errorOptions);
  return {
    async settle() {
      const entries = await tracker.flush({ timeout: SETTLE_TIMEOUT, ...options.flush });
      tracker.stop();
      return entries;
    },
    stop: tracker.stop,
  };
}

/** Runs `body(refetches)` with B's requests tracked from the action on. */
async function withRefetchTracking(b, options, body) {
  const refetches = trackRefetches(b, options);
  try {
    return await body(refetches);
  } finally {
    refetches.stop();
  }
}

const describeAll = (entries) => entries.map((entry) => `  - ${describeEntry(entry)}`).join('\n');

/**
 * Checks the errors tab B produced while catching up with the change (as
 * `settled`, from settle()), then runs `writeInB(b, expected)` while
 * recording failed requests and GraphQL errors in tab B. Fails if the
 * callback throws, or if B produced errors, before or during the write, that
 * `errorsShown(b, entries)` does not confirm the UI displayed.
 */
async function checkWrite(name, b, options, expected, failed, settled) {
  const { writeInB, errorsShown, errorOptions, flush } = options;
  const isShown = async (entries) => entries.length === 0 || Boolean(errorsShown && (await errorsShown(b, entries)));
  const parts = [];
  if (!(await isShown(settled))) {
    parts.push(
      `${name}: tab B produced ${settled.length} error(s) while catching up with the change that the UI did not show:\n${describeAll(settled)}`,
    );
  }

  const watcher = watchErrors(b, errorOptions);
  await watcher.ready;
  let writeError;
  try {
    await writeInB(b, expected);
  } catch (error) {
    writeError = error;
  }
  const entries = await watcher.flush(flush);
  watcher.stop();
  if (writeError) {
    parts.push(`${name}: ${failed}: ${writeError.message}`);
  }
  if (!(await isShown(entries))) {
    parts.push(`${name}: tab B produced ${entries.length} error(s) during the write that the UI did not show:\n${describeAll(entries)}`);
  }
  if (parts.length === 0) return;
  throw new Error(parts.join('\n'), { cause: writeError });
}

/**
 * Shared shape of contextSwitchPropagates and roleChangePropagates:
 * act in A, confirm A changed, focus B, wait for B to report the same value,
 * then optionally check a write from B.
 */
async function propagates(name, noun, tabs, options, { act, read, expected }) {
  const { a, b } = pagesOf(name, tabs);
  const timeout = options.timeout ?? 5000;

  const before = await read(b);
  if (isDeepStrictEqual(before, expected)) {
    throw new Error(`${name}: tab B already reports ${noun} ${show(expected)} before the change; pick a different target`);
  }

  await withRefetchTracking(b, options, async (refetches) => {
    await act(a, expected);
    await expectEventually(a, async (page) => isDeepStrictEqual(await read(page), expected), {
      timeout,
      message: `${name}: tab A does not report ${noun} ${show(expected)} after the change; check your callbacks`,
    });

    await focus(b);
    let last = before;
    let readSucceeded = false;
    let readFailure; // the error from the latest read of B, if that read threw
    await expectEventually(
      b,
      async (page) => {
        try {
          last = await read(page);
          readSucceeded = true;
          readFailure = undefined;
        } catch (error) {
          readFailure = error;
          throw error;
        }
        if (!isDeepStrictEqual(last, expected)) {
          throw new Error(`tab B reports ${show(last)}`);
        }
      },
      { timeout },
    ).catch((error) => {
      // Built here rather than via `message` so it names the last value B
      // reported, or why reading B failed. A last attempt cut off by the
      // deadline is only a read failure if no read of B ever came back.
      if (readFailure || !readSucceeded) {
        const cause = readFailure ? readFailure.message || String(readFailure) : 'it was still running when the time ran out';
        throw new Error(
          `${name}: tab A changed ${noun} to ${show(expected)}, but reading tab B failed: ${cause} (waited ${timeout}ms)`,
          { cause: readFailure || error },
        );
      }
      throw new Error(
        `${name}: tab A changed ${noun} to ${show(expected)} but tab B still reports ${show(last)} (waited ${timeout}ms)`,
        { cause: error },
      );
    });

    if (options.writeInB) {
      const settled = await refetches.settle();
      await checkWrite(name, b, options, expected, `the write in tab B did not target ${show(expected)}`, settled);
    }
  });
  return { before, after: expected };
}

/**
 * Switch the workspace / organization / project in tab A and check that
 * tab B follows.
 *
 * options:
 *   switchTo(page, target)   performs the switch in a tab
 *   currentContext(page)     returns the context a tab shows (compared deeply)
 *   target                   the context to switch to
 *   writeInB(page, target)   optional: write from B, throw if it did not land in target
 *   errorsShown(page, list)  optional: return true if B displays the errors recorded after the
 *                            switch (its refetches, then the write)
 *   flush                    optional: flush() options (quiet, timeout, ignore, onFlushTimeout)
 *                            for waiting on B's refetches and the write's requests
 *   timeout                  ms to wait for B (default 5000)
 */
async function contextSwitchPropagates(tabs, options = {}) {
  const name = 'contextSwitchPropagates';
  requireCallbacks(name, options, ['switchTo', 'currentContext']);
  if (!('target' in options)) throw new TypeError(`${name}: option "target" is required`);
  return propagates(name, 'context', tabs, options, {
    act: options.switchTo,
    read: options.currentContext,
    expected: options.target,
  });
}

/**
 * Change the user's role or permissions through tab A and check that tab B
 * follows.
 *
 * options:
 *   changeRole(page, role)   performs the change (in tab A)
 *   currentRole(page)        returns the role a tab acts with (compared deeply)
 *   role                     the new role
 *   writeInB(page, role)     optional: write from B under the new role, throw on a wrong outcome
 *   errorsShown(page, list)  optional, as above
 *   flush                    optional: flush() options (quiet, timeout, ignore, onFlushTimeout)
 *                            for waiting on B's refetches and the write's requests
 *   timeout                  ms to wait for B (default 5000)
 */
async function roleChangePropagates(tabs, options = {}) {
  const name = 'roleChangePropagates';
  requireCallbacks(name, options, ['changeRole', 'currentRole']);
  if (!('role' in options)) throw new TypeError(`${name}: option "role" is required`);
  return propagates(name, 'role', tabs, options, {
    act: options.changeRole,
    read: options.currentRole,
    expected: options.role,
  });
}

/**
 * Log out in tab A and check that tab B stops acting as logged in.
 *
 * options:
 *   login(page)              optional: logs in through tab A first; tab B is then loaded
 *                            (navigated to A's URL if blank, reloaded otherwise)
 *   logout(page)             logs out in tab A
 *   isLoggedOut(page)        true when a tab shows the logged-out state
 *   writeInB(page)           optional: attempt a write from B, throw if it went through
 *   errorsShown(page, list)  optional, as above. An expected 401, from the attempt or from
 *                            B's refetch of the session, is an error too: show it, or
 *                            leave it out with errorOptions
 *   flush                    optional: flush() options (quiet, timeout, ignore, onFlushTimeout)
 *                            for waiting on B's refetches and the write's requests
 *   timeout                  ms to wait for B (default 5000)
 */
async function logoutPropagates(tabs, options = {}) {
  const name = 'logoutPropagates';
  requireCallbacks(name, options, ['logout', 'isLoggedOut']);
  const { a, b } = pagesOf(name, tabs);
  const timeout = options.timeout ?? 5000;
  // Strictly true or false: a stray undefined (a forgotten `return`) would
  // otherwise read as "logged out" and pass the scenario.
  const isLoggedOut = async (page) => {
    const value = await options.isLoggedOut(page);
    if (typeof value !== 'boolean') {
      throw new StopRetrying(`${name}: isLoggedOut() must return true or false, got ${show(value)}`);
    }
    return value;
  };

  if (options.login) {
    await options.login(a);
    if (b.url() === 'about:blank') await b.goto(a.url());
    else await b.reload();
  }
  await expectEventually(b, async (page) => !(await isLoggedOut(page)), {
    timeout,
    message: `${name}: tab B is not logged in before the logout, so the test proves nothing`,
  });

  await withRefetchTracking(b, options, async (refetches) => {
    await options.logout(a);
    await expectEventually(a, isLoggedOut, {
      timeout,
      message: `${name}: tab A does not show the logged-out state after logout(); check your callbacks`,
    });

    await focus(b);
    await expectEventually(b, isLoggedOut, {
      timeout,
      message: `${name}: tab A logged out but tab B still acts as logged in`,
    });

    if (options.writeInB) {
      const settled = await refetches.settle();
      await checkWrite(name, b, options, { loggedOut: true }, 'the write check in tab B failed after the logout', settled);
    }
  });
}

module.exports = { contextSwitchPropagates, roleChangePropagates, logoutPropagates };
