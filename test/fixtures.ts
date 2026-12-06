import type { Page } from '@playwright/test';
import { test as base, expect, expectEventually } from '../dist';
import type { ContextSwitchOptions, ErrorEntry, LogoutOptions, RoleChangeOptions, Tabs } from '../dist';
import { startServer } from './demo/server';

/** The demo server's in-memory state that the specs read and set. */
export interface DemoState {
  role: string;
  notes: Record<string, string[]>;
}

export interface App {
  origin: string;
  url(mode?: string): string;
  state: DemoState;
  close(): Promise<unknown>;
  login(page: Page): Promise<void>;
  /** Logs in through the API, which sets the session cookie for the page's context. */
  loginViaApi(page: Page): Promise<void>;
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
      async loginViaApi(page: Page) {
        await page.context().request.post(`${server.url}/api/login`, {
          data: { email: 'sam@example.com', password: 'password' },
        });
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

// Short timeouts: the demo app answers in milliseconds, and the expected
// failures in the specs have to wait out the full timeout before they report.
export const timeout = 1500;

/** Write a note from tab B and check that it landed in `workspace`. */
export function writeNoteFrom(app: App) {
  return async (page: Page, workspace: string) => {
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
export async function tryToWriteAsViewer(page: Page) {
  const add = page.getByRole('button', { name: 'Add note' });
  if (!(await add.isVisible())) return;
  await page.getByLabel('Note').fill('should be refused');
  await add.click();
}

export const switchOptions = (app: App): ContextSwitchOptions<string> => ({
  switchTo: app.switchTo,
  currentContext: app.currentWorkspace,
  target: 'work',
  writeInB: writeNoteFrom(app),
  errorsShown: app.errorsShown,
  timeout,
});

export const roleOptions = (app: App): RoleChangeOptions<string> => ({
  changeRole: app.changeRole,
  currentRole: app.currentRole,
  role: 'viewer',
  writeInB: tryToWriteAsViewer,
  errorsShown: app.errorsShown,
  timeout,
});

export const logoutOptions = (app: App): LogoutOptions => ({
  login: app.login,
  logout: app.logout,
  isLoggedOut: app.isLoggedOut,
  timeout,
});

/** Runs fn with console.warn captured; resolves with the warnings. */
export async function captureWarnings(fn: () => Promise<unknown>): Promise<string[]> {
  const warnings: string[] = [];
  const warn = console.warn;
  console.warn = (message) => warnings.push(String(message));
  try {
    await fn();
  } finally {
    console.warn = warn;
  }
  return warnings;
}

/** Runs fn and fails if a promise rejection went unhandled meanwhile. */
export async function expectNoUnhandled(fn: () => Promise<unknown>): Promise<void> {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    await fn();
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
  expect(unhandled).toEqual([]);
}

/** POSTs a GraphQL operation from the page, as the app would. */
export function postGraphQL(page: Page, operationName?: string, variables: Record<string, unknown> = {}): Promise<void> {
  return page.evaluate(
    async (body) => {
      await fetch('/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    },
    JSON.stringify(operationName ? { operationName, variables } : {}),
  );
}

/** The HTTP status of each entry, for entries that have one. */
export function statusesOf(entries: ErrorEntry[]): (number | undefined)[] {
  return entries.map((entry) => ('status' in entry ? entry.status : undefined));
}

export { expect };
