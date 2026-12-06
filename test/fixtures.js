'use strict';

const { test: base, expect } = require('../lib');
const { startServer } = require('./demo/server');

// `app` starts a fresh demo server per test and offers page-level helpers
// for the notes app. These are the app-specific callbacks a real suite would
// write for its own app.
const test = base.extend({
  app: async ({}, use) => {
    const server = await startServer();
    await use({
      ...server,
      origin: server.url,
      url: (mode = 'fixed') => `${server.url}/?mode=${mode}`,
      async login(page) {
        await page.locator('#email').fill('sam@example.com');
        await page.locator('#password').fill('password');
        await page.getByRole('button', { name: 'Log in' }).click();
        await expect(page.getByTestId('user')).toBeVisible();
      },
      async logout(page) {
        await page.getByRole('button', { name: 'Log out' }).click();
      },
      async isLoggedOut(page) {
        return page.getByRole('button', { name: 'Log in' }).isVisible();
      },
      async switchTo(page, workspace) {
        await page.locator('#ws-select').selectOption(workspace);
        await page.getByRole('button', { name: 'Switch workspace' }).click();
      },
      async currentWorkspace(page) {
        return page.getByTestId('workspace').textContent();
      },
      async changeRole(page, role) {
        await page.getByRole('button', { name: `Become ${role}` }).click();
      },
      async currentRole(page) {
        return page.getByTestId('role').textContent();
      },
      // A bounded wait, not isVisible(): the alert may render a moment after
      // the failed request settles.
      async errorsShown(page) {
        return page
          .getByRole('alert')
          .waitFor({ timeout: 1000 })
          .then(
            () => true,
            () => false,
          );
      },
    });
    await server.close();
  },
});

/** Opens the app in both tabs and logs in once (the session cookie is shared). */
async function openBoth(tabs, app, mode) {
  await tabs.a.goto(app.url(mode));
  await app.login(tabs.a);
  await tabs.b.goto(app.url(mode));
  await expect(tabs.b.getByTestId('user')).toBeVisible();
}

module.exports = { test, expect, openBoth };
