import type { PlaywrightTestArgs, TestType } from '@playwright/test';
import { createTabs, focus } from './tabs';
import { expectEventually } from './eventually';
import { watchFailedRequests, watchGraphQLErrors, watchWebSockets, watchErrors } from './watch';
import { contextSwitchPropagates, roleChangePropagates, logoutPropagates } from './scenarios';
import type { TabsFixtures } from './types';

/**
 * Adds a `tabs` fixture to any Playwright `test`: tabs.a is the test's own page, tabs.b a second
 * page in the same BrowserContext. For a `test` already extended with your own fixtures.
 */
export function withTabs<T extends {}, W extends {}>(baseTest: TestType<T, W>): TestType<T & TabsFixtures, W> {
  // The generic base hides `page` and `context` from the compiler; every Playwright test has them.
  const base = baseTest as unknown as TestType<PlaywrightTestArgs, {}>;
  return base.extend<TabsFixtures>({
    tabs: async ({ page, context }, use) => {
      await use(await createTabs(context, page));
    },
  }) as unknown as TestType<T & TabsFixtures, W>;
}

// Loaded after the helpers, as it always was; index.mts re-exports this module, so import and
// require share one copy and one `test` object.
import { test as playwrightTest, expect } from '@playwright/test';

export const test = withTabs(playwrightTest);

export {
  expect,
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
export type * from './types';
