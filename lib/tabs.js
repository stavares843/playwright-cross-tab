'use strict';

/**
 * Brings `page` to the front and dispatches the events apps listen to when a
 * tab becomes active again: `visibilitychange` on document and `focus` on
 * window. Headless browsers do not fire these on their own when you switch
 * pages, so without this a "refetch on focus" handler never runs in a test.
 */
async function focus(page) {
  await page.bringToFront();
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'));
    window.dispatchEvent(new Event('focus'));
  });
}

/**
 * Builds the `tabs` object for a BrowserContext. `first` becomes `tabs.a`;
 * `tabs.b` is a new page in the same context, so both tabs share cookies,
 * localStorage and sessionStorage origin partitions (sessionStorage itself is
 * per tab, as in a real browser).
 */
async function createTabs(context, first) {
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
      const pages = [];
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

module.exports = { focus, createTabs };
