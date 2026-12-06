import type { BrowserContext, Page } from '@playwright/test';
import type { Tabs } from './types';
import { messageOf } from './errors';

/**
 * Brings the page to front and fires visibilitychange and focus, which headless browsers skip, so
 * "refetch on focus" handlers run. A navigation mid-way waits for the new document and tries once more.
 */
export async function focus(page: Page): Promise<void> {
  await page.bringToFront();
  try {
    await dispatchFocusEvents(page);
  } catch (error) {
    if (!NAVIGATED.test(messageOf(error) ?? '')) throw error;
    // The document the events were meant for is gone (an app reloading on a storage event, say).
    await page.waitForLoadState('domcontentloaded').catch(() => {});
    try {
      await dispatchFocusEvents(page);
    } catch (retryError) {
      // Navigating again: a freshly loaded document fetches its state anyway.
      if (!NAVIGATED.test(messageOf(retryError) ?? '')) throw retryError;
    }
  }
}

const NAVIGATED = /Execution context was destroyed|Cannot find context with specified id/i;

function dispatchFocusEvents(page: Page): Promise<void> {
  return page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
}

/** `first` becomes a, b is a new page in the same context: shared cookies and storage, per-tab sessionStorage. */
export async function createTabs(context: BrowserContext, first?: Page): Promise<Tabs> {
  const a = first || (await context.newPage());
  const b = await context.newPage();
  const all = [a, b];
  return {
    a,
    b,
    context,
    get all() {
      return all.slice();
    },
    async open(n = 1) {
      const pages: Page[] = [];
      for (let i = 0; i < n; i++) {
        const page = await context.newPage();
        all.push(page);
        pages.push(page);
      }
      return pages;
    },
    focus,
  };
}
