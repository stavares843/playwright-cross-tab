'use strict';

const { createTabs, focus } = require('./tabs');
const { expectEventually } = require('./eventually');
const { watchFailedRequests, watchGraphQLErrors, watchErrors } = require('./watch');
const { contextSwitchPropagates, roleChangePropagates, logoutPropagates } = require('./scenarios');

/**
 * Adds a `tabs` fixture to any Playwright `test`: `tabs.a` is the test's own
 * `page`, `tabs.b` a second page in the same BrowserContext.
 * Use this when you already extend `test` with your own fixtures.
 */
function withTabs(baseTest) {
  return baseTest.extend({
    tabs: async ({ page, context }, use) => {
      await use(await createTabs(context, page));
    },
  });
}

const playwright = require('@playwright/test');
const test = withTabs(playwright.test);

module.exports = {
  test,
  expect: playwright.expect,
  withTabs,
  createTabs,
  focus,
  expectEventually,
  watchFailedRequests,
  watchGraphQLErrors,
  watchErrors,
  contextSwitchPropagates,
  roleChangePropagates,
  logoutPropagates,
};
