'use strict';

const { createTabs, focus } = require('./tabs');
const { expectEventually } = require('./eventually');
const { watchFailedRequests, watchGraphQLErrors, watchWebSockets, watchErrors } = require('./watch');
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

const { test: playwrightTest, expect } = require('@playwright/test');
const test = withTabs(playwrightTest);

// Plain shorthand names only: Node detects the named exports of a CommonJS
// module by scanning this object literal, and the scan stops at the first
// `key: value` pair. See lib/index.mjs for the ESM entry point.
module.exports = {
  test,
  expect,
  withTabs,
  createTabs,
  focus,
  expectEventually,
  watchFailedRequests,
  watchGraphQLErrors,
  watchWebSockets,
  watchErrors,
  contextSwitchPropagates,
  roleChangePropagates,
  logoutPropagates,
};
