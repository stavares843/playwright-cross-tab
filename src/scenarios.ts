import { isDeepStrictEqual, inspect } from 'node:util';
import type { Page } from '@playwright/test';
import { focus } from './tabs';
import { DEFAULT_TIMEOUT, expectEventually, StopRetrying } from './eventually';
import { watchErrors, describeEntries, unshownErrors } from './watch';
import { errorMessage } from './errors';
import type { ContextSwitchOptions, ErrorEntry, LogoutOptions, RoleChangeOptions, TwoTabs, WriteCheck } from './types';

const show = (value: unknown): string => inspect(value, { depth: 4, breakLength: Infinity });

// The types require options; JS callers can still leave them out, which reads as every option missing.
function requireCallbacks(name: string, options: object | undefined, keys: string[]): void {
  for (const key of keys) {
    if (typeof (options as Record<string, unknown> | undefined)?.[key] !== 'function') {
      throw new TypeError(`${name}: option "${key}" must be a function`);
    }
  }
}

function pagesOf(name: string, tabs: TwoTabs | undefined): TwoTabs {
  if (!tabs || !tabs.a || !tabs.b) {
    throw new TypeError(`${name}: first argument must be { a, b } (two pages in one BrowserContext)`);
  }
  return tabs;
}

// settle() waits for refetches already under way, so it gives up sooner than a flush after a write.
const SETTLE_TIMEOUT = 2000;

type WatchOptions = Pick<WriteCheck<unknown>, 'errorOptions' | 'flush'>;

/**
 * Records tab B from the action on, so the write check first waits out the refetches focus() and
 * storage events set off; otherwise a late 401 from B's session refresh lands in the write check.
 */
async function trackRefetches(b: Page, { errorOptions, flush }: WatchOptions): Promise<{ settle(): Promise<ErrorEntry[]>; stop(): void }> {
  const tracker = watchErrors(b, errorOptions);
  try {
    await tracker.ready;
  } catch (error) {
    tracker.stop();
    throw error;
  }
  return {
    async settle() {
      const entries = await tracker.flush({ ...flush, timeout: flush?.timeout ?? SETTLE_TIMEOUT });
      tracker.stop();
      return entries;
    },
    stop: tracker.stop,
  };
}

interface Write<T> {
  writeInB: NonNullable<WriteCheck<T>['writeInB']>;
  expected: T;
  /** What a throwing writeInB means, for the error message. */
  failed: string;
}

/** Fails on a throwing writeInB, or on errors from B's catch-up or write that errorsShown does not confirm. */
async function checkWrite<T>(
  name: string,
  b: Page,
  { writeInB, expected, failed }: Write<T>,
  { errorsShown, errorOptions, flush }: WatchOptions & Pick<WriteCheck<T>, 'errorsShown'>,
  settled: ErrorEntry[],
): Promise<void> {
  const parts: string[] = [];
  if ((await unshownErrors(b, settled, errorsShown)).length > 0) {
    parts.push(
      `${name}: tab B produced ${settled.length} error(s) while catching up with the change that the UI did not show:\n${describeEntries(settled)}`,
    );
  }

  const watcher = watchErrors(b, errorOptions);
  let threw = false;
  let writeError: unknown;
  let entries: ErrorEntry[];
  try {
    await watcher.ready;
    try {
      await writeInB(b, expected);
    } catch (error) {
      threw = true;
      writeError = error;
    }
    try {
      entries = await watcher.flush(flush);
    } catch (flushError) {
      if (!threw) throw flushError;
      // The write's own failure is the headline; the flush failure follows it.
      throw new Error(`${name}: ${failed}: ${errorMessage(writeError)}\n${errorMessage(flushError)}`, { cause: writeError });
    }
  } finally {
    watcher.stop();
  }
  if (threw) {
    parts.push(`${name}: ${failed}: ${errorMessage(writeError)}`);
  }
  if ((await unshownErrors(b, entries, errorsShown)).length > 0) {
    parts.push(`${name}: tab B produced ${entries.length} error(s) during the write that the UI did not show:\n${describeEntries(entries)}`);
  }
  if (parts.length === 0) return;
  throw new Error(parts.join('\n'), { cause: writeError });
}

/** Changes tab A, focuses B and waits for it to follow, with B's refetches tracked; then checks a write from B. */
async function runScenario<T>(
  name: string,
  b: Page,
  options: WriteCheck<T>,
  { changeA, waitForB, expected, failed }: { changeA(): Promise<void>; waitForB(): Promise<void>; expected: T; failed: string },
): Promise<void> {
  const { writeInB } = options;
  const refetches = writeInB ? await trackRefetches(b, options) : undefined;
  try {
    await changeA();
    await focus(b);
    await waitForB();
    if (writeInB && refetches) {
      await checkWrite(name, b, { writeInB, expected, failed }, options, await refetches.settle());
    }
  } finally {
    refetches?.stop();
  }
}

/** Waits for tab B to read `expected`, naming B's last value or why reading B failed. */
async function waitForB<T>(
  name: string,
  noun: string,
  b: Page,
  { read, before, expected, timeout }: { read: (page: Page) => T | Promise<T>; before: T; expected: T; timeout: number },
): Promise<void> {
  let last = before;
  let readSucceeded = false;
  let readFailure: unknown; // the error from the latest read of B, if that read threw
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
    // A cut-off last attempt is a read failure only if no read of B ever came back.
    if (readFailure || !readSucceeded) {
      const cause = readFailure ? errorMessage(readFailure) : 'it was still running when the time ran out';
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
}

/** Act in A, confirm A changed, focus B, wait for B to report the same value, then check a write from B. */
async function propagates<T>(
  name: string,
  noun: string,
  tabs: TwoTabs,
  options: WriteCheck<T>,
  { act, read, expected }: { act: (page: Page, value: T) => unknown; read: (page: Page) => T | Promise<T>; expected: T },
): Promise<{ before: T; after: T }> {
  const { a, b } = pagesOf(name, tabs);
  const timeout = options.timeout ?? DEFAULT_TIMEOUT;

  const before = await read(b);
  if (isDeepStrictEqual(before, expected)) {
    throw new Error(`${name}: tab B already reports ${noun} ${show(expected)} before the change; pick a different target`);
  }

  await runScenario(name, b, options, {
    async changeA() {
      await act(a, expected);
      await expectEventually(a, async (page) => isDeepStrictEqual(await read(page), expected), {
        timeout,
        message: `${name}: tab A does not report ${noun} ${show(expected)} after the change; check your callbacks`,
      });
    },
    waitForB: () => waitForB(name, noun, b, { read, before, expected, timeout }),
    expected,
    failed: `the write in tab B did not target ${show(expected)}`,
  });
  return { before, after: expected };
}

/** Switch the workspace, organization or project in tab A and check that tab B follows. */
export async function contextSwitchPropagates<C>(tabs: TwoTabs, options: ContextSwitchOptions<C>): Promise<{ before: C; after: C }> {
  const name = 'contextSwitchPropagates';
  requireCallbacks(name, options, ['switchTo', 'currentContext']);
  if (!('target' in options)) throw new TypeError(`${name}: option "target" is required`);
  return propagates(name, 'context', tabs, options, {
    act: options.switchTo,
    read: options.currentContext,
    expected: options.target,
  });
}

/** Change the user's role or permissions through tab A and check that tab B follows. */
export async function roleChangePropagates<R>(tabs: TwoTabs, options: RoleChangeOptions<R>): Promise<{ before: R; after: R }> {
  const name = 'roleChangePropagates';
  requireCallbacks(name, options, ['changeRole', 'currentRole']);
  if (!('role' in options)) throw new TypeError(`${name}: option "role" is required`);
  return propagates(name, 'role', tabs, options, {
    act: options.changeRole,
    read: options.currentRole,
    expected: options.role,
  });
}

/** Log out in tab A and check that tab B stops acting as logged in. An expected 401 counts as an error too. */
export async function logoutPropagates(tabs: TwoTabs, options: LogoutOptions): Promise<void> {
  const name = 'logoutPropagates';
  requireCallbacks(name, options, ['logout', 'isLoggedOut']);
  const { a, b } = pagesOf(name, tabs);
  const timeout = options.timeout ?? DEFAULT_TIMEOUT;
  // Strictly a boolean: a forgotten `return` would otherwise read as logged out and pass.
  const isLoggedOut = async (page: Page): Promise<boolean> => {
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

  await runScenario(name, b, options, {
    async changeA() {
      await options.logout(a);
      await expectEventually(a, isLoggedOut, {
        timeout,
        message: `${name}: tab A does not show the logged-out state after logout(); check your callbacks`,
      });
    },
    async waitForB() {
      await expectEventually(b, isLoggedOut, {
        timeout,
        message: `${name}: tab A logged out but tab B still acts as logged in`,
      });
    },
    expected: { loggedOut: true as const },
    failed: 'the write check in tab B failed after the logout',
  });
}
