import type { Page } from '@playwright/test';
import { test as base, expect } from '../dist';
import type { Tabs } from '../dist';
import { startServer } from './demo/server';

export interface App {
  origin: string;
  url(mode?: string): string;
  state: any;
  close(): Promise<unknown>;
  login(page: Page): Promise<void>;
  logout(page: Page): Promise<void>;
  isLoggedOut(page: Page): Promise<boolean>;
  switchTo(page: Page, workspace: string): Promise<void>;
  currentWorkspace(page: Page): Promise<string>;
  changeRole(page: Page, role: string): Promise<void>;
  currentRole(page: Page): Promise<string>;
  errorsShown(page: Page): Promise<boolean>;
}

// A fresh demo server per test, with the app-specific callbacks a real suite would write for its own app.
export const test = base.extend<{ app: App }>({
  app: async ({}, use) => {
    const server = await startServer();
    await use({
      ...server,
      origin: server.url,
      url: (mode = 'fixed') => `${server.url}/?mode=${mode}`,
      async login(page: Page) {
        await page.locator('#email').fill('sam@example.com');
        await page.locator('#password').fill('password');
        await page.getByRole('button', { name: 'Log in' }).click();
        await expect(page.getByTestId('user')).toBeVisible();
      },
      async logout(page: Page) {
        await page.getByRole('button', { name: 'Log out' }).click();
      },
      async isLoggedOut(page: Page) {
        return page.getByRole('button', { name: 'Log in' }).isVisible();
      },
      async switchTo(page: Page, workspace: string) {
        await page.locator('#ws-select').selectOption(workspace);
        await page.getByRole('button', { name: 'Switch workspace' }).click();
      },
      async currentWorkspace(page: Page) {
        // The badge is always rendered with text once logged in.
        return (await page.getByTestId('workspace').textContent()) as string;
      },
      async changeRole(page: Page, role: string) {
        await page.getByRole('button', { name: `Become ${role}` }).click();
      },
      async currentRole(page: Page) {
        return (await page.getByTestId('role').textContent()) as string;
      },
      // A bounded wait, not isVisible(): the alert may render a moment after
      // the failed request settles.
      async errorsShown(page: Page) {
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
export async function openBoth(tabs: Tabs, app: App, mode?: string) {
  await tabs.a.goto(app.url(mode));
  await app.login(tabs.a);
  await tabs.b.goto(app.url(mode));
  await expect(tabs.b.getByTestId('user')).toBeVisible();
}

export { expect };
