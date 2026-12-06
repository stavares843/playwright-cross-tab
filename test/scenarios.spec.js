'use strict';

const { test, expect, openBoth } = require('./fixtures');
const { contextSwitchPropagates, roleChangePropagates, logoutPropagates, expectEventually } = require('../lib');

// Short timeouts: the demo app answers in milliseconds, and the expected
// failures below have to wait out the full timeout before they report.
const timeout = 1500;

/** Write a note from tab B and check that it landed in `workspace`. */
function writeNoteFrom(app) {
  return async (page, workspace) => {
    const text = `from tab B ${Date.now()}`;
    await page.getByLabel('Note').fill(text);
    await page.getByRole('button', { name: 'Add note' }).click();
    await expectEventually(page, () => app.state.notes[workspace].includes(text), {
      timeout,
      message: `note was not saved in "${workspace}" (personal: ${JSON.stringify(app.state.notes.personal)})`,
    });
  };
}

/** As a viewer, tab B should not be able to write; if it tries, it must say why. */
async function tryToWriteAsViewer(page) {
  const add = page.getByRole('button', { name: 'Add note' });
  if (!(await add.isVisible())) return;
  await page.getByLabel('Note').fill('should be refused');
  await add.click();
}

test.describe('contextSwitchPropagates', () => {
  const options = (app) => ({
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

  test('fails when tab B keeps showing the old workspace', async ({ tabs, app }) => {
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

  test('without writeInB, the stale write goes unnoticed (why the write check exists)', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'stale-write');
    const { writeInB, ...displayOnly } = options(app);
    await contextSwitchPropagates(tabs, displayOnly);
  });
});

test.describe('logoutPropagates', () => {
  const options = (app) => ({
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

  // test.fail() is the other way to pin an expected failure: the test is
  // reported as passing only if the body throws.
  test.fail('test.fail form: buggy mode with a write check', async ({ tabs, app }) => {
    await tabs.a.goto(app.url('buggy'));
    await logoutPropagates(tabs, { ...options(app), writeInB: tryToWriteAsViewer });
  });
});

test.describe('roleChangePropagates', () => {
  const options = (app) => ({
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

  test('fails when tab B keeps the old role', async ({ tabs, app }) => {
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

test.describe('argument checks', () => {
  test('missing callbacks are reported by name', async ({ tabs }) => {
    await expect(contextSwitchPropagates(tabs, { target: 'x' })).rejects.toThrow(/"switchTo" must be a function/);
    await expect(roleChangePropagates(tabs, { changeRole() {}, currentRole() {} })).rejects.toThrow(/"role" is required/);
    await expect(logoutPropagates({ a: tabs.a }, { logout() {}, isLoggedOut() {} })).rejects.toThrow(/\{ a, b \}/);
  });

  test('a read of tab B that keeps failing is reported as such, with its cause', async ({ tabs, app }) => {
    await openBoth(tabs, app, 'fixed');
    const currentContext = async (page) => {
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

  test('isLoggedOut must return a boolean', async ({ tabs, app }) => {
    await tabs.a.goto(app.url('fixed'));
    const started = Date.now();
    await expect(
      logoutPropagates(tabs, {
        login: app.login,
        logout: app.logout,
        // A forgotten `return`: undefined must not read as "logged out".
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
