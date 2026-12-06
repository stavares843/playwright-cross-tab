import type { EventEmitter } from 'node:events';
import type { Page } from '@playwright/test';
import { test, expect, openBoth } from './fixtures';
import { contextSwitchPropagates, roleChangePropagates, logoutPropagates, expectEventually } from '../dist';

// Short timeouts: the demo app answers in milliseconds, and the expected
// failures below have to wait out the full timeout before they report.
const timeout = 1500;

/** Write a note from tab B and check that it landed in `workspace`. */
function writeNoteFrom(app: any) {
  return async (page: any, workspace: any) => {
    const text = `from tab B ${Date.now()}`;
    await page.getByLabel('Note').fill(text);
    await page.getByRole('button', { name: 'Add note' }).click();
    await expectEventually(page, () => app.state.notes[workspace].includes(text), {
      timeout,
      message: `note was not saved in "${workspace}" (personal: ${JSON.stringify(app.state.notes.personal)})`,
    });
  };
}

/**
 * Write a note, check it landed, then submit an empty one, which the server
 * refuses with a GraphQL error that a correct app shows in an alert.
 */
function writeNoteThenEmptyFrom(app: any) {
  return async (page: any, workspace: any) => {
    await writeNoteFrom(app)(page, workspace);
    await page.getByLabel('Note').fill('');
    await page.getByRole('button', { name: 'Add note' }).click();
  };
}

/**
 * After a logout, tab B must not be able to write. Uses the note form if the
 * page still offers it, and the API otherwise. Throws if the note was saved.
 */
function tryToWriteAfterLogout(app: any) {
  return async (page: any) => {
    const text = `after logout ${Date.now()}`;
    const add = page.getByRole('button', { name: 'Add note' });
    if (await add.isVisible()) {
      await page.getByLabel('Note').fill(text);
      await Promise.all([page.waitForResponse((r: any) => r.url().includes('/graphql')), add.click()]);
    } else {
      await page.evaluate(
        (body: any) => fetch('/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body }),
        JSON.stringify({ operationName: 'AddNote', variables: { workspace: 'personal', text } }),
      );
    }
    if (Object.values(app.state.notes).some((notes: any) => notes.includes(text))) {
      throw new Error(`the note "${text}" was saved after the logout`);
    }
  };
}

/** As a viewer, tab B should not be able to write; if it tries, it must say why. */
async function tryToWriteAsViewer(page: any) {
  const add = page.getByRole('button', { name: 'Add note' });
  if (!(await add.isVisible())) return;
  await page.getByLabel('Note').fill('should be refused');
  await add.click();
}

test.describe('contextSwitchPropagates', () => {
  const options = (app: any) => ({
    switchTo: app.switchTo,
    currentContext: app.currentWorkspace,
    target: 'work',
    writeInB: writeNoteFrom(app),
    errorsShown: app.errorsShown,
    timeout,
  });

  test('passes when the app listens to storage events and focus', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    await contextSwitchPropagates(tabs, options(app));
    await expect(tabs.b.getByTestId('workspace')).toHaveText('work');
  });

  test('passes when the app only refetches on focus, because the scenario focuses tab B', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'focus-only');
    await contextSwitchPropagates(tabs, options(app));
  });

  test('fails when tab B keeps showing the old workspace @deadline', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'buggy');
    await expect(contextSwitchPropagates(tabs, options(app))).rejects.toThrow(
      /tab A changed context to 'work' but tab B still reports 'personal'/,
    );
  });

  test('fails when tab B shows the new workspace but writes to the old one', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'stale-write');
    const error = await contextSwitchPropagates(tabs, options(app)).catch((e) => e);
    expect(error).toBeInstanceOf(Error);
    expect(error.message).toMatch(/the write in tab B did not target 'work'/);
    expect(error.message).toMatch(/error\(s\) during the write that the UI did not show/);
    expect(error.message).toMatch(/GraphQL AddNote \(200\).*Stale workspace/);
  });

  test('passes when the write produces an error that the UI shows', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    await contextSwitchPropagates(tabs, { ...options(app), writeInB: writeNoteThenEmptyFrom(app) });
    await expect(tabs.b.getByRole('alert')).toHaveText('Note text is required');
    expect(app.state.notes.work).toHaveLength(1);
  });

  test('fails when the write produces an error and errorsShown is not given', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    const { errorsShown, ...rest } = options(app);
    await expect(contextSwitchPropagates(tabs, { ...rest, writeInB: writeNoteThenEmptyFrom(app) })).rejects.toThrow(
      /tab B produced 1 error\(s\) during the write that the UI did not show:\n  - GraphQL AddNote \(200\).*Note text is required/,
    );
  });

  test('the flush option reaches the wait after the write', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    // A request the write sets off 600 ms later, past the default quiet period.
    const writeInB = async (page: any, workspace: any) => {
      await writeNoteFrom(app)(page, workspace);
      await page.evaluate(() => {
        setTimeout(() => fetch('/status/500'), 600);
      });
    };
    const { errorsShown, ...rest } = options(app);
    await expect(contextSwitchPropagates(tabs, { ...rest, writeInB, flush: { quiet: 1000 } })).rejects.toThrow(
      /tab B produced 1 error\(s\) during the write that the UI did not show:\n  - GET .*\/status\/500: HTTP 500/,
    );
  });

  test('a write that throws keeps its error when the flush after it fails, and the watcher still stops', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    const listeners = () => (tabs.b as unknown as EventEmitter).listenerCount('request');
    const before = listeners();
    const writeInB = async (page: Page) => {
      await page.evaluate(() => {
        fetch('/poll');
      });
      throw new Error('the note never appeared');
    };
    const flush = { timeout: 1000, onFlushTimeout: 'throw' as const };
    const error = await contextSwitchPropagates(tabs, { ...options(app), writeInB, flush }).catch((e) => e);
    expect(error.message).toMatch(
      /^contextSwitchPropagates: the write in tab B did not target 'work': the note never appeared\n.*flush\(\) gave up after 1000ms/,
    );
    expect(error.cause.message).toBe('the note never appeared');
    expect(listeners()).toBe(before);
  });

  test('a write that throws something other than an Error still fails, with that value in the message', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    const thrown: unknown[] = ['not saved', undefined, 0];
    for (const value of thrown) {
      const writeInB = async () => {
        throw value;
      };
      const target = (await app.currentWorkspace(tabs.b)) === 'work' ? 'personal' : 'work';
      await expect(contextSwitchPropagates(tabs, { ...options(app), target, writeInB })).rejects.toThrow(
        `contextSwitchPropagates: the write in tab B did not target '${target}': ${String(value)}`,
      );
    }
  });

  test('tab B\'s refetch watcher is set up before tab A acts', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    let wrappedWhenActing: boolean | undefined;
    const switchTo = async (page: Page, target: string) => {
      // watchWebSockets' setup wraps the page's WebSocket class.
      wrappedWhenActing = await tabs.b.evaluate(() => WebSocket.name === 'Watched');
      await app.switchTo(page, target);
    };
    await contextSwitchPropagates(tabs, { ...options(app), switchTo, errorOptions: { websocket: true } });
    expect(wrappedWhenActing).toBe(true);
  });

  test('a tab B that polls does not hold the write check up when the poll is left out with flush.ignore', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    await tabs.b.evaluate(() => setInterval(() => fetch('/status/200?poll'), 200));
    const started = Date.now();
    await contextSwitchPropagates(tabs, { ...options(app), flush: { ignore: '?poll' } });
    expect(Date.now() - started).toBeLessThan(4000);
  });

  test('the wait for tab B\'s refetches gives up after 2000 ms by default', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    await tabs.b.evaluate(() => setInterval(() => fetch('/status/200?poll'), 200));
    const warnings: any[] = [];
    const warn = console.warn;
    console.warn = (message) => warnings.push(String(message));
    try {
      await contextSwitchPropagates(tabs, options(app));
    } finally {
      console.warn = warn;
    }
    expect(warnings.some((w) => /flush\(\) gave up after 2000ms/.test(w))).toBe(true);
    expect(warnings.some((w) => /flush\(\) gave up after 5000ms/.test(w))).toBe(true);
  });

  /**
   * Makes tab B's Notes refetches answer with a GraphQL error until the write
   * starts, and returns options whose writeInB marks that start.
   */
  async function failRefetchesInB(tabs: any, app: any) {
    let writing = false;
    await tabs.b.route('**/graphql', (route: any) => {
      if (!writing && route.request().postDataJSON().operationName === 'Notes') {
        return route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: JSON.stringify({ data: null, errors: [{ message: 'Notes failed after the switch' }] }),
        });
      }
      return route.continue();
    });
    const write = writeNoteFrom(app);
    return {
      ...options(app),
      writeInB: async (page: any, workspace: any) => {
        writing = true;
        await write(page, workspace);
      },
    };
  }

  test('fails when tab B refetches with errors after the switch and the UI does not show them', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    const { errorsShown, ...rest } = await failRefetchesInB(tabs, app);
    const error = await contextSwitchPropagates(tabs, rest).catch((e) => e);
    expect(error.message).toMatch(
      /^contextSwitchPropagates: tab B produced \d+ error\(s\) while catching up with the change that the UI did not show:\n  - GraphQL Notes \(200\).*Notes failed after the switch/,
    );
    // The write itself went through.
    expect(error.message).not.toMatch(/during the write/);
    expect(app.state.notes.work).toHaveLength(1);
  });

  test('passes when tab B refetches with errors after the switch and the UI shows them', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    await contextSwitchPropagates(tabs, await failRefetchesInB(tabs, app));
  });

  test('passes when the errors tab B refetches with are left out with errorOptions', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    const { errorsShown, ...rest } = await failRefetchesInB(tabs, app);
    await contextSwitchPropagates(tabs, {
      ...rest,
      errorOptions: { graphql: { ignore: (entry) => entry.operationName === 'Notes' } },
    });
  });

  test('the errors tab B refetches with go through the same URL filters as the write check', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    const { errorsShown, ...rest } = await failRefetchesInB(tabs, app);
    // The top-level filter applies on top of the GraphQL watcher's own, so no
    // GraphQL URL is watched.
    await contextSwitchPropagates(tabs, { ...rest, errorOptions: { urlFilter: '/api/' } });
  });

  test('without writeInB, the stale write goes unnoticed (why the write check exists)', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'stale-write');
    const { writeInB, ...displayOnly } = options(app);
    await contextSwitchPropagates(tabs, displayOnly);
  });
});

test.describe('logoutPropagates', () => {
  const options = (app: any) => ({
    login: app.login,
    logout: app.logout,
    isLoggedOut: app.isLoggedOut,
    timeout,
  });

  test('passes when the app listens to storage events and focus', async ({ tabs, app }) => {
    await tabs.a.goto(app.url('fixed'));
    await logoutPropagates(tabs, options(app));
  });

  test('passes when the app only refetches on focus', async ({ tabs, app }) => {
    await tabs.a.goto(app.url('focus-only'));
    await logoutPropagates(tabs, options(app));
  });

  test('fails when tab B still acts as logged in', async ({ tabs, app }) => {
    await tabs.a.goto(app.url('buggy'));
    await expect(logoutPropagates(tabs, options(app))).rejects.toThrow(
      /tab A logged out but tab B still acts as logged in/,
    );
  });

  test('passes a write check whose expected 401 is left out with errorOptions', async ({ tabs, app }) => {
    await tabs.a.goto(app.url('fixed'));
    await logoutPropagates(tabs, {
      ...options(app),
      writeInB: tryToWriteAfterLogout(app),
      // The refusal is the point of the check, and this app does not show it.
      errorOptions: { http: { ignore: (entry: any) => entry.status === 401 } },
    });
  });

  test('fails on an expected 401 that the UI does not show, unless it is left out', async ({ tabs, app }) => {
    await tabs.a.goto(app.url('fixed'));
    const error = await logoutPropagates(tabs, { ...options(app), writeInB: tryToWriteAfterLogout(app) }).catch((e) => e);
    // Tab B's own refetch of /api/me after the logout is refused too.
    expect(error.message).toMatch(
      /^logoutPropagates: tab B produced \d+ error\(s\) while catching up with the change that the UI did not show:\n  - GET .*\/api\/me: HTTP 401/,
    );
    expect(error.message).toMatch(
      /logoutPropagates: tab B produced 1 error\(s\) during the write that the UI did not show:\n  - POST .*\/graphql: HTTP 401/,
    );
  });

  test('fails when tab B shows the logout but a write still goes through', async ({ tabs, app }) => {
    await tabs.a.goto(app.url('stale-logout'));
    await expect(
      logoutPropagates(tabs, { ...options(app), writeInB: tryToWriteAfterLogout(app), errorsShown: app.errorsShown }),
    ).rejects.toThrow(
      /^logoutPropagates: the write check in tab B failed after the logout: the note "after logout \d+" was saved after the logout$/,
    );
  });
});

test.describe('roleChangePropagates', () => {
  const options = (app: any) => ({
    changeRole: app.changeRole,
    currentRole: app.currentRole,
    role: 'viewer',
    writeInB: tryToWriteAsViewer,
    errorsShown: app.errorsShown,
    timeout,
  });

  test('passes when the app refetches the user on storage events and focus', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    await roleChangePropagates(tabs, options(app));
    await expect(tabs.b.getByRole('button', { name: 'Add note' })).toBeHidden();
  });

  test('passes when the app only refetches on focus', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'focus-only');
    await roleChangePropagates(tabs, options(app));
  });

  test('passes a write check that runs: back to editor, tab B can write again', async ({ tabs, app }) => {
    app.state.role = 'viewer';
    await openBoth(tabs, app, 'fixed');
    await expect(tabs.b.getByRole('button', { name: 'Add note' })).toBeHidden();
    await roleChangePropagates(tabs, {
      ...options(app),
      role: 'editor',
      writeInB: (page) => writeNoteFrom(app)(page, 'personal'),
    });
    expect(app.state.notes.personal).toHaveLength(1);
  });

  test('fails when tab B keeps the old role @deadline', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'buggy');
    await expect(roleChangePropagates(tabs, options(app))).rejects.toThrow(
      /tab A changed role to 'viewer' but tab B still reports 'editor'/,
    );
  });

  test('fails when tab B shows the new role but still offers the write and hides the refusal', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'stale-write');
    await expect(roleChangePropagates(tabs, options(app))).rejects.toThrow(
      /roleChangePropagates: tab B produced 1 error\(s\) during the write that the UI did not show:\n  - GraphQL AddNote \(200\).*Forbidden/,
    );
  });
});

// The broadcast modes neither listen to storage events nor refetch on focus,
// so the only way a change reaches tab B is the BroadcastChannel.
test.describe('BroadcastChannel', () => {
  const switchOptions = (app: any) => ({
    switchTo: app.switchTo,
    currentContext: app.currentWorkspace,
    target: 'work',
    writeInB: writeNoteFrom(app),
    errorsShown: app.errorsShown,
    timeout,
  });
  const roleOptions = (app: any) => ({
    changeRole: app.changeRole,
    currentRole: app.currentRole,
    role: 'viewer',
    writeInB: tryToWriteAsViewer,
    errorsShown: app.errorsShown,
    timeout,
  });
  const logoutOptions = (app: any) => ({ login: app.login, logout: app.logout, isLoggedOut: app.isLoggedOut, timeout });

  test('all three scenarios pass when every change is posted on the channel', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'broadcast');
    await contextSwitchPropagates(tabs, switchOptions(app));
    expect(app.state.notes.work).toHaveLength(1);
    await roleChangePropagates(tabs, roleOptions(app));
    await expect(tabs.b.getByRole('button', { name: 'Add note' })).toBeHidden();
  });

  test('logoutPropagates passes when the logout is posted on the channel', async ({ tabs, app }) => {
    await tabs.a.goto(app.url('broadcast'));
    await logoutPropagates(tabs, logoutOptions(app));
  });

  test('the channel is what carries the change: without it tab B never follows', async ({ tabs, app }) => {
    await tabs.a.addInitScript(() => {
      BroadcastChannel.prototype.postMessage = function () {};
    });
    await openBoth(tabs, app, 'broadcast');
    await expect(contextSwitchPropagates(tabs, switchOptions(app))).rejects.toThrow(
      /tab A changed context to 'work' but tab B still reports 'personal'/,
    );
  });

  test('broadcast-partial: the workspace switch reaches tab B', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'broadcast-partial');
    await contextSwitchPropagates(tabs, switchOptions(app));
  });

  test('broadcast-partial: fails when the role change is not posted', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'broadcast-partial');
    await expect(roleChangePropagates(tabs, roleOptions(app))).rejects.toThrow(
      /tab A changed role to 'viewer' but tab B still reports 'editor'/,
    );
  });

  test('broadcast-partial: fails when the logout is not posted', async ({ tabs, app }) => {
    await tabs.a.goto(app.url('broadcast-partial'));
    await expect(logoutPropagates(tabs, logoutOptions(app))).rejects.toThrow(
      /tab A logged out but tab B still acts as logged in/,
    );
  });
});

test.describe('argument checks', () => {
  test('missing callbacks are reported by name', async ({ tabs }) => {
    // @ts-expect-error the callbacks are missing
    await expect(contextSwitchPropagates(tabs, { target: 'x' })).rejects.toThrow(/"switchTo" must be a function/);
    // @ts-expect-error the role is missing
    await expect(roleChangePropagates(tabs, { changeRole() {}, currentRole() {} })).rejects.toThrow(/"role" is required/);
    // @ts-expect-error tab b is missing
    await expect(logoutPropagates({ a: tabs.a }, { logout() {}, isLoggedOut() {} })).rejects.toThrow(/\{ a, b \}/);
  });

  test('options are required, and leaving them out names the first missing callback', async ({ tabs }) => {
    // @ts-expect-error options are required
    await expect(contextSwitchPropagates(tabs)).rejects.toThrow(/contextSwitchPropagates: option "switchTo" must be a function/);
    // @ts-expect-error options are required
    await expect(roleChangePropagates(tabs)).rejects.toThrow(/roleChangePropagates: option "changeRole" must be a function/);
    // @ts-expect-error options are required
    await expect(logoutPropagates(tabs)).rejects.toThrow(/logoutPropagates: option "logout" must be a function/);
  });

  test('a read of tab B that keeps failing is reported as such, with its cause @deadline', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    const currentContext = async (page: any) => {
      if (page === tabs.b && (await page.getByTestId('workspace').textContent()) === 'work') {
        throw new Error('the workspace badge is detached');
      }
      return app.currentWorkspace(page);
    };
    await expect(
      contextSwitchPropagates(tabs, { switchTo: app.switchTo, currentContext, target: 'work', timeout }),
    ).rejects.toThrow(
      /tab A changed context to 'work', but reading tab B failed: the workspace badge is detached \(waited 1500ms\)/,
    );
  });

  test('a read of tab B cut off by the deadline still reports the last value B gave @deadline', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'buggy');
    let switched = 0;
    // B answers 'personal' until 300 ms before the deadline, then hangs, like
    // a locator wait that outlives the time left.
    const currentContext = async (page: any) => {
      if (page === tabs.b && switched && Date.now() > switched + timeout - 300) return new Promise(() => {});
      return app.currentWorkspace(page);
    };
    const switchTo = async (page: any, target: any) => {
      await app.switchTo(page, target);
      switched = Date.now();
    };
    await expect(contextSwitchPropagates(tabs, { switchTo, currentContext, target: 'work', timeout })).rejects.toThrow(
      /tab A changed context to 'work' but tab B still reports 'personal' \(waited 1500ms\)$/,
    );
  });

  test('a read of tab B that never comes back is reported as a read failure @deadline', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'buggy');
    let switched = false;
    const currentContext = async (page: any) => {
      if (page === tabs.b && switched) return new Promise(() => {});
      return app.currentWorkspace(page);
    };
    const switchTo = async (page: any, target: any) => {
      await app.switchTo(page, target);
      switched = true;
    };
    await expect(contextSwitchPropagates(tabs, { switchTo, currentContext, target: 'work', timeout })).rejects.toThrow(
      /reading tab B failed: it was still running when the time ran out \(waited 1500ms\)$/,
    );
  });

  test('isLoggedOut must return a boolean', async ({ tabs, app }) => {
    await tabs.a.goto(app.url('fixed'));
    const started = Date.now();
    await expect(
      logoutPropagates(tabs, {
        login: app.login,
        logout: app.logout,
        // A forgotten `return`: undefined must not read as "logged out".
        // @ts-expect-error deliberately returns nothing
        isLoggedOut: async (page) => {
          await app.isLoggedOut(page);
        },
        timeout,
      }),
    ).rejects.toThrow(/isLoggedOut\(\) must return true or false, got undefined/);
    expect(Date.now() - started).toBeLessThan(timeout);
  });

  test('a target tab B already shows is refused, since the test would prove nothing', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    await expect(
      contextSwitchPropagates(tabs, { switchTo: app.switchTo, currentContext: app.currentWorkspace, target: 'personal' }),
    ).rejects.toThrow(/already reports context 'personal'/);
  });
});
