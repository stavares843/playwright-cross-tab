import { EventEmitter } from 'node:events';
import type { Page } from '@playwright/test';
import { test as playwrightTest } from '@playwright/test';
import { test, expect } from './fixtures';
import { withTabs, focus, expectEventually, watchFailedRequests, watchGraphQLErrors, watchWebSockets, watchErrors } from '../dist';
import type { EventuallyAttempt, WebSocketFrameEntry, WebSocketSocketErrorEntry } from '../dist';

test.describe('tabs fixture', () => {
  test('a and b are two pages in one context and share storage and cookies', async ({ tabs, app, page }) => {
    expect(tabs.a).toBe(page);
    expect(tabs.b).not.toBe(tabs.a);
    expect(tabs.b.context()).toBe(tabs.a.context());

    await tabs.a.goto(app.url());
    await tabs.b.goto(app.url());
    await tabs.a.evaluate(() => {
      localStorage.setItem('shared', 'yes');
      document.cookie = 'flavour=plain; path=/';
    });
    expect(await tabs.b.evaluate(() => localStorage.getItem('shared'))).toBe('yes');
    expect(await tabs.b.evaluate(() => document.cookie)).toContain('flavour=plain');
  });

  test('open(n) adds n pages to the same context', async ({ tabs }) => {
    const more = await tabs.open(2);
    expect(more).toHaveLength(2);
    expect(tabs.all).toHaveLength(4);
    for (const page of more) expect(page.context()).toBe(tabs.context);
  });

  test('focus() fires visibilitychange and focus in that page only', async ({ tabs, app }) => {
    for (const page of [tabs.a, tabs.b]) {
      await page.goto(app.url());
      await page.evaluate(() => {
        window.seen = [];
        document.addEventListener('visibilitychange', () => window.seen.push('visibilitychange'));
        window.addEventListener('focus', () => window.seen.push('focus'));
      });
    }
    await tabs.focus(tabs.b);
    expect(await tabs.b.evaluate(() => window.seen)).toEqual(['visibilitychange', 'focus']);
    expect(await tabs.a.evaluate(() => window.seen)).toEqual([]);
  });
});

test.describe('focus() while tab B navigates', () => {
  test('does not throw when tab B reloads on the storage event', async ({ tabs, app }) => {
    for (let i = 0; i < 20; i++) {
      await tabs.a.goto(app.url());
      await tabs.b.goto(app.url());
      // Like an app that reloads when another tab changes the session.
      await tabs.b.evaluate((delay) => {
        window.addEventListener('storage', () => {
          setTimeout(() => {
            location.href = location.pathname + '?mode=fixed&n=' + Math.random();
          }, delay);
        });
      }, i % 3);
      await tabs.a.evaluate(() => localStorage.setItem('authVersion', String(Math.random())));
      await tabs.focus(tabs.b);
      await tabs.b.waitForLoadState('load');
    }
  });

  test('retries once after the context is destroyed, and treats a second navigation as success', async () => {
    const destroyed = new Error('page.evaluate: Execution context was destroyed, most likely because of a navigation');
    const calls: any[] = [];
    // Only what focus() calls.
    const fakePage = (failures: number) => ({
      bringToFront: async () => calls.push('bringToFront'),
      waitForLoadState: async (state: any) => calls.push(state),
      evaluate: async () => {
        calls.push('evaluate');
        if (failures-- > 0) throw destroyed;
      },
    }) as unknown as Page;
    await focus(fakePage(1));
    expect(calls).toEqual(['bringToFront', 'evaluate', 'domcontentloaded', 'evaluate']);

    calls.length = 0;
    await focus(fakePage(5));
    expect(calls).toEqual(['bringToFront', 'evaluate', 'domcontentloaded', 'evaluate']);

    const other = { ...fakePage(0), evaluate: async () => { throw new Error('Target page, context or browser has been closed'); } };
    await expect(focus(other)).rejects.toThrow(/has been closed/);
  });
});

const withTabsTest = withTabs(playwrightTest.extend<{ greeting: string }>({ greeting: 'hello' }));
withTabsTest('withTabs() adds tabs to an existing custom test', async ({ tabs, greeting }) => {
  expect(greeting).toBe('hello');
  expect(tabs.b.context()).toBe(tabs.a.context());
});

test.describe('expectEventually', () => {
  test('resolves once the callback passes and returns its value', async ({ page }) => {
    let calls = 0;
    const value = await expectEventually(page, () => {
      calls++;
      if (calls < 3) throw new Error('not yet');
      return 'done';
    }, { interval: 10 });
    expect(value).toBe('done');
    expect(calls).toBe(3);
  });

  test('treats a false return as "not yet"', async ({ page }) => {
    let calls = 0;
    await expectEventually(page, () => ++calls >= 2, { interval: 10 });
    expect(calls).toBe(2);
  });

  test('throws with the last failure after the timeout', async ({ page }) => {
    await expect(
      expectEventually(page, () => { throw new Error('still wrong'); }, { timeout: 200, interval: 20, message: 'B never updated' }),
    ).rejects.toThrow(/B never updated \(waited 200ms\)\nLast failure: still wrong/);
  });
  test('only false means "not yet": undefined, null, 0 and an empty string pass', async ({ page }) => {
    for (const value of [undefined, null, 0, '']) {
      let calls = 0;
      expect(await expectEventually(page, () => (calls++, value), { interval: 10 })).toBe(value);
      expect(calls).toBe(1);
    }
  });

  test('a slow attempt does not hold the call past the timeout', async ({ page }) => {
    await page.setContent('<p>no such element here</p>');
    const started = Date.now();
    // textContent() on a missing element waits for it with no timeout of its own.
    await expect(
      expectEventually(page, (p) => p.locator('#missing').textContent(), { timeout: 300 }),
    ).rejects.toThrow(/\(waited 300ms\)\nLast failure: the callback was still running when the time ran out/);
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test('timeout: 0 tries once and waits for that attempt, even an async one', async ({ page }) => {
    let calls = 0;
    const slowPass = async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 100));
      return 'passed';
    };
    expect(await expectEventually(page, slowPass, { timeout: 0 })).toBe('passed');
    expect(calls).toBe(1);

    calls = 0;
    const slowFail = async () => {
      calls++;
      await new Promise((resolve) => setTimeout(resolve, 50));
      throw new Error('not there');
    };
    await expect(expectEventually(page, slowFail, { timeout: 0, interval: 1 })).rejects.toThrow(
      /\(timeout 0: tried once\)\nLast failure: not there/,
    );
    expect(calls).toBe(1);

    calls = 0;
    await expect(expectEventually(page, () => (calls++, false), { timeout: 0 })).rejects.toThrow(
      /tried once\)\nLast failure: the callback returned false/,
    );
    expect(calls).toBe(1);
  });

  test('aborts the signal of an attempt that runs out of time, so the callback can stop', async ({ page }) => {
    const signals: any[] = [];
    let stopped = false;
    const fn = async (p: any, { signal }: EventuallyAttempt) => {
      signals.push(signal);
      if (signals.length === 1) throw new Error('not yet');
      // A slow attempt that checks its signal, as a polling helper would.
      while (!signal.aborted) await new Promise((resolve) => setTimeout(resolve, 20));
      stopped = true;
      throw signal.reason;
    };
    await expect(expectEventually(page, fn, { timeout: 300, interval: 10 })).rejects.toThrow(
      /still running when the time ran out/,
    );
    expect(signals).toHaveLength(2);
    // The attempt that failed in time was not abandoned, so its signal stays as it was.
    expect(signals[0].aborted).toBe(false);
    expect(signals[1].aborted).toBe(true);
    expect(signals[1].reason.name).toBe('TimeoutError');
    await expect.poll(() => stopped, { timeout: 1000 }).toBe(true);
  });

  test('does not start an attempt with less than one interval left @deadline', async ({ page }) => {
    // 60 ms attempts at 0, 160, 320, 480 and 640 ms: the fifth would have 40 ms left and replace the
    // real failure with "still running", so it is not started.
    const started = Date.now();
    const starts: any[] = [];
    const fn = async () => {
      starts.push(Date.now() - started);
      await new Promise((resolve) => setTimeout(resolve, 60));
      throw new Error('still wrong');
    };
    const error = await expectEventually(page, fn, { timeout: 680, interval: 100 }).catch((e) => e);
    expect(error.message).toMatch(/\(waited 680ms\)\nLast failure: still wrong$/);
    for (const at of starts.slice(1)) expect(680 - at).toBeGreaterThanOrEqual(100);
  });

  test('passes the time left to the callback, so an abandoned attempt can stop acting on the page', async ({ page }) => {
    await page.setContent('<p>no button yet</p>');
    await page.evaluate(() => (window.clicks = 0));
    const given: any[] = [];
    await expect(
      expectEventually(
        page,
        (p, { timeout }) => {
          given.push(timeout);
          return p.click('#late', { timeout });
        },
        { timeout: 300 },
      ),
    ).rejects.toThrow(/waited 300ms/);
    expect(given[0]).toBeLessThanOrEqual(300);
    expect(given[0]).toBeGreaterThan(200);
    // The button turns up after expectEventually gave up. The abandoned click
    // has run out of time by then, so it must not land.
    await page.waitForTimeout(100);
    await page.evaluate(() => {
      const button = document.createElement('button');
      button.id = 'late';
      button.onclick = () => window.clicks++;
      document.body.append(button);
    });
    await page.waitForTimeout(300);
    expect(await page.evaluate(() => window.clicks)).toBe(0);
  });

  test('timeout: 0 passes a timeout of 0 to the callback, no limit for Playwright', async ({ page }) => {
    let given;
    await expectEventually(page, (p, { timeout }) => {
      given = timeout;
    }, { timeout: 0 });
    expect(given).toBe(0);
  });

  test('an abandoned attempt that rejects later is not an unhandled rejection', async ({ page }) => {
    const unhandled: any[] = [];
    const onUnhandled = (reason: any) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const late = () => new Promise((_, reject) => setTimeout(() => reject(new Error('late')), 200));
      await expect(expectEventually(page, late, { timeout: 100 })).rejects.toThrow(/still running/);
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  test('a slow last attempt still reports the failure before it', async ({ page }) => {
    let calls = 0;
    const fn = () => (++calls === 1 ? Promise.reject(new Error('first try failed')) : new Promise(() => {}));
    await expect(expectEventually(page, fn, { timeout: 300, interval: 10 })).rejects.toThrow(
      /still running when the time ran out; the attempt before it failed with: first try failed/,
    );
  });
});

test.describe('watchers', () => {
  test('watchFailedRequests records 4xx and 5xx responses', async ({ page, app }) => {
    await page.goto(app.url());
    const failed = watchFailedRequests(page, { urlFilter: '/status/' });
    await page.evaluate(async () => {
      await fetch('/status/200');
      await fetch('/status/404');
      await fetch('/status/503');
    });
    const entries = await failed.flush();
    expect(entries.map((e: any) => e.status)).toEqual([404, 503]);
    await expect(failed.expectNone()).rejects.toThrow(/2 error\(s\) recorded that the UI did not show[\s\S]*HTTP 503/);

    failed.clear();
    await failed.expectNone();
  });

  test('watchFailedRequests ignore option and stop()', async ({ page, app }) => {
    await page.goto(app.url());
    const failed = watchFailedRequests(page, { urlFilter: '/status/', ignore: (e: any) => e.status === 404 });
    await page.evaluate(() => fetch('/status/404'));
    await failed.expectNone();
    failed.stop();
    // A second watcher proves the request happened and its response arrived.
    const witness = watchFailedRequests(page, { urlFilter: '/status/' });
    await page.evaluate(() => {
      fetch('/status/500?delay=200');
    });
    expect((await witness.flush()).map((e: any) => e.status)).toEqual([500]);
    expect(failed.entries).toEqual([]);
  });

  test('flush() waits for a request that starts after the action returns', async ({ page, app }) => {
    await page.goto(app.url());
    const failed = watchFailedRequests(page, { urlFilter: '/status/' });
    // Like a debounce or an effect: the request starts 100 ms after evaluate returns.
    await page.evaluate(() => {
      setTimeout(() => fetch('/status/500'), 100);
    });
    expect((await failed.flush()).map((e: any) => e.status)).toEqual([500]);
  });

  test('flush() waits for a slow request that evaluate did not await', async ({ page, app }) => {
    await page.goto(app.url());
    const failed = watchFailedRequests(page, { urlFilter: '/status/' });
    await page.evaluate(() => {
      fetch('/status/503?delay=800');
    });
    const started = Date.now();
    expect((await failed.flush()).map((e: any) => e.status)).toEqual([503]);
    expect(Date.now() - started).toBeGreaterThanOrEqual(600);
  });

  test('flush() quiet period is configurable', async ({ page, app }) => {
    await page.goto(app.url());
    const failed = watchFailedRequests(page, { urlFilter: '/status/' });
    await page.evaluate(() => {
      setTimeout(() => fetch('/status/500'), 500);
    });
    expect(await failed.flush({ quiet: 100 })).toEqual([]);
    expect((await failed.flush({ quiet: 800 })).map((e: any) => e.status)).toEqual([500]);
  });

  test('flush() does not wait for requests outside urlFilter, and stops at its timeout', async ({ page, app }) => {
    await page.goto(app.url());
    await page.evaluate(() => {
      fetch('/poll');
    });
    const filtered = watchFailedRequests(page, { urlFilter: '/status/' });
    const unfiltered = watchFailedRequests(page);
    await page.evaluate(() => {
      fetch('/poll');
    });
    let started = Date.now();
    await filtered.flush();
    expect(Date.now() - started).toBeLessThan(1500);

    started = Date.now();
    await expect(unfiltered.flush({ timeout: 700, onFlushTimeout: 'throw' })).rejects.toThrow(/\/poll/);
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(650);
    expect(took).toBeLessThan(2000);
  });

  test('flush() does not wait for an EventSource stream', async ({ page, app }) => {
    await page.goto(app.url());
    const failed = watchFailedRequests(page);
    await page.evaluate(
      () =>
        new Promise<void>((resolve, reject) => {
          const source = new EventSource('/events');
          source.onmessage = () => resolve();
          source.onerror = () => reject(new Error('EventSource failed'));
        }),
    );
    const started = Date.now();
    await failed.flush({ onFlushTimeout: 'throw' });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test('flush() waits for an EventSource stream only with includeEventSource', async ({ page, app }) => {
    await page.goto(app.url());
    const failed = watchFailedRequests(page);
    await page.evaluate(() => {
      new EventSource('/events');
    });
    await expect(failed.flush({ includeEventSource: true, timeout: 700, onFlushTimeout: 'throw' })).rejects.toThrow(
      /flush\(\) gave up after 700ms with 1 request\(s\) still pending[\s\S]*\/events/,
    );
  });

  test('flush() waits for a request chained 150 ms after a 400 ms one finishes', async ({ page, app }) => {
    await page.goto(app.url());
    const failed = watchFailedRequests(page, { urlFilter: '/status/' });
    await page.evaluate(() => {
      fetch('/status/200?delay=400').then(() => setTimeout(() => fetch('/status/500'), 150));
    });
    const entries = await failed.flush();
    expect(entries.map((e: any) => e.status)).toEqual([500]);
  });

  test('flush() counts the end of a response body read as activity', async () => {
    // A fake page, so the body read can finish well after the request does.
    const page = new EventEmitter();
    const request = () => ({
      url: () => '/graphql',
      method: () => 'POST',
      resourceType: () => 'fetch',
      postDataJSON: () => ({ operationName: 'Op' }),
    });
    const respond = (req: any, json: any) => {
      page.emit('request', req);
      page.emit('response', {
        url: () => '/graphql',
        status: () => 200,
        headers: () => ({ 'content-type': 'application/json' }),
        request: () => req,
        json,
      });
      page.emit('requestfinished', req);
    };
    const gql = watchGraphQLErrors(page as unknown as Page);
    let finishBody: any;
    respond(request(), () => new Promise((resolve) => (finishBody = resolve)));
    const flushed = gql.flush();
    // The body is read 400 ms later, and a chained request follows 150 ms after that.
    setTimeout(() => {
      finishBody({ data: {} });
      setTimeout(() => respond(request(), async () => ({ errors: [{ message: 'chained' }] })), 150);
    }, 400);
    expect((await flushed).map((e) => e.errors[0].message)).toEqual(['chained']);
  });

  test('a flush that times out on a polling page reports it even with nothing in flight at the end', async ({ page, app }) => {
    await page.goto(app.url());
    // Each poll finishes in a few ms, so at the deadline nothing is likely in
    // flight, yet the page never goes 300 ms without a request.
    await page.evaluate(() => setInterval(() => fetch('/status/200?poll'), 100));
    const failed = watchFailedRequests(page);
    await expect(failed.flush({ timeout: 800, onFlushTimeout: 'throw' })).rejects.toThrow(
      /gave up after 800ms[\s\S]*\/status\/200\?poll/,
    );
  });

  test('flush({ ignore }) does not wait for matching requests, but still records their errors', async ({ page, app }) => {
    await page.goto(app.url());
    // Not the page's own /api/me, which answers 401 while logged out.
    const failed = watchFailedRequests(page, { urlFilter: /\/(poll|status)\b/ });
    await page.evaluate(() => {
      fetch('/poll');
      fetch('/status/500');
    });
    const started = Date.now();
    const entries = await failed.flush({ ignore: '/poll', onFlushTimeout: 'throw' });
    expect(Date.now() - started).toBeLessThan(1500);
    expect(entries.map((e: any) => e.status)).toEqual([500]);

    // A predicate works too.
    await failed.flush({ ignore: (url) => new URL(url).pathname === '/poll', onFlushTimeout: 'throw' });
  });

  test('flush({ ignore }) is not held up by network failures of the requests it ignores', async ({ page, app }) => {
    await page.goto(app.url());
    await page.route('**/flaky', (route) => route.abort('failed'));
    await page.evaluate(() => setInterval(() => fetch('/flaky').catch(() => {}), 100));
    const failed = watchFailedRequests(page, { urlFilter: '/flaky' });
    const started = Date.now();
    const entries = await failed.flush({ ignore: '/flaky' });
    expect(Date.now() - started).toBeLessThan(2000);
    expect(entries[0]).toMatchObject({ kind: 'network', failure: expect.stringMatching(/ERR_FAILED/) });
  });

  test('a flush that times out warns with the pending URLs by default', async ({ page, app }) => {
    await page.goto(app.url());
    const errors = watchErrors(page);
    await page.evaluate(() => {
      fetch('/poll');
    });
    const warnings: any[] = [];
    const warn = console.warn;
    console.warn = (message) => warnings.push(message);
    try {
      await errors.flush({ timeout: 500 });
    } finally {
      console.warn = warn;
    }
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^watchErrors: flush\(\) gave up after 500ms with 1 request\(s\) still pending/);
    expect(warnings[0]).toContain(`${app.origin}/poll`);
  });

  test('a flush that times out throws with onFlushTimeout: "throw"', async ({ page, app }) => {
    await page.goto(app.url());
    const failed = watchFailedRequests(page);
    await page.evaluate(() => {
      fetch('/poll');
    });
    await expect(failed.expectNone({ flush: { timeout: 500, onFlushTimeout: 'throw' } })).rejects.toThrow(
      /watchFailedRequests: flush\(\) gave up after 500ms[\s\S]*\/poll/,
    );
    // @ts-expect-error not a mode
    await expect(failed.flush({ onFlushTimeout: 'loud' })).rejects.toThrow(/onFlushTimeout must be 'warn' or 'throw'/);
  });

  test('watchGraphQLErrors records errors arrays on HTTP 200', async ({ page, app }) => {
    await page.goto(app.url());
    const gql = watchGraphQLErrors(page as unknown as Page);
    await page.evaluate(() =>
      fetch('/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operationName: 'Nope', variables: {} }),
      }),
    );
    // Not logged in: that is an HTTP 401 with no errors array, so only the
    // failed-request watcher would see it.
    expect(await gql.flush()).toEqual([]);

    await page.context().request.post(`${app.origin}/api/login`, {
      data: { email: 'sam@example.com', password: 'password' },
    });
    await page.evaluate(() =>
      fetch('/graphql', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ operationName: 'Nope', variables: {} }),
      }),
    );
    const [entry] = await gql.flush();
    expect(entry).toMatchObject({ kind: 'graphql', status: 200, operationName: 'Nope' });
    expect(entry.errors[0].message).toBe('Unknown operation Nope');
  });

  test('a throwing ignore in watchGraphQLErrors is reported by flush(), not an unhandled rejection', async ({ page, app }) => {
    await page.goto(app.url());
    await page.route('**/graphql', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ errors: [{ message: 'boom' }] }) }),
    );
    const unhandled: any[] = [];
    const onUnhandled = (reason: any) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);
    try {
      const gql = watchGraphQLErrors(page, {
        ignore: () => {
          throw new Error('bad filter');
        },
      });
      await page.evaluate(() => fetch('/graphql', { method: 'POST', body: '{}' }));
      await expect(gql.flush()).rejects.toThrow(/watchGraphQLErrors: the ignore callback threw on .*graphql.*: bad filter\. The entry was kept\./);
      // Reported once; the entry itself was not dropped.
      expect(gql.entries.map((e) => e.errors[0].message)).toEqual(['boom']);
      expect(await gql.flush()).toHaveLength(1);
      await new Promise((resolve) => setTimeout(resolve, 100));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
    expect(unhandled).toEqual([]);
  });

  test('a throwing ignore in watchFailedRequests is reported through watchErrors().flush()', async ({ page, app }) => {
    await page.goto(app.url());
    const errors = watchErrors(page, {
      // Leave out the page's own /api/me 401, which can land first.
      urlFilter: '/status/',
      http: {
        ignore: () => {
          throw new Error('bad http filter');
        },
      },
    });
    await page.evaluate(() => fetch('/status/500'));
    await expect(errors.flush()).rejects.toThrow(/watchFailedRequests: the ignore callback threw on .*HTTP 500: bad http filter/);
    expect(errors.entries.map((e: any) => e.status)).toEqual([500]);
  });

  test('clear() also forgets a throw from the ignore callback', async ({ page, app }) => {
    await page.goto(app.url());
    const failed = watchFailedRequests(page, {
      urlFilter: '/status/',
      ignore: () => {
        throw new Error('bad filter');
      },
    });
    await page.evaluate(() => fetch('/status/500'));
    await expect.poll(() => failed.entries.length).toBe(1);
    failed.clear();
    expect(await failed.flush()).toEqual([]);
  });

  test('watchGraphQLErrors records a failing response whose body cannot be read', async ({ page, app }) => {
    await page.goto(app.url());
    // A proxy error page sent with a JSON content type.
    await page.route('**/graphql', (route) =>
      route.fulfill({ status: 502, contentType: 'application/json', body: '<html>Bad gateway</html>' }),
    );
    const gql = watchGraphQLErrors(page as unknown as Page);
    await page.evaluate(() =>
      fetch('/graphql', { method: 'POST', body: JSON.stringify({ operationName: 'Notes' }) }).catch(() => {}),
    );
    const [entry] = await gql.flush();
    expect(entry).toMatchObject({ kind: 'graphql', status: 502, operationName: 'Notes', bodyUnavailable: true });
    expect(entry.errors[0].message).toMatch(/^body unavailable: /);
    expect(gql.unreadable).toEqual([]);
  });

  test('watchGraphQLErrors keeps an unreadable 200 aside and lists it on failure', async ({ page, app }) => {
    await page.goto(app.url());
    await page.route('**/graphql', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: 'not json' }),
    );
    const gql = watchGraphQLErrors(page as unknown as Page);
    await page.evaluate(() =>
      fetch('/graphql', { method: 'POST', body: JSON.stringify({ operationName: 'Notes' }) }).catch(() => {}),
    );
    expect(await gql.flush()).toEqual([]);
    expect(gql.unreadable).toEqual([expect.objectContaining({ status: 200, operationName: 'Notes', bodyUnavailable: true })]);

    await page.route('**/graphql', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{"errors":[{"message":"Boom"}]}' }),
    );
    await page.evaluate(() => fetch('/graphql', { method: 'POST', body: '{}' }));
    await expect(gql.expectNone()).rejects.toThrow(/Boom[\s\S]*Also 1 GraphQL response\(s\) with an unreadable body/);
  });

  test('watchErrors methods work when destructured', async ({ page, app }) => {
    await page.goto(app.url());
    const { flush, expectNone, clear, stop } = watchErrors(page, { urlFilter: '/status/' });
    await page.evaluate(() => fetch('/status/500'));
    expect(await flush()).toHaveLength(1);
    await expect(expectNone()).rejects.toThrow(/HTTP 500/);
    clear();
    await expectNone();
    stop();
  });

  test('watchErrors applies a top-level urlFilter to both watchers', async ({ page, app }) => {
    await page.context().request.post(`${app.origin}/api/login`, {
      data: { email: 'sam@example.com', password: 'password' },
    });
    await page.goto(app.url());
    const errors = watchErrors(page, { urlFilter: (url) => !url.includes('/status/404') });
    await page.evaluate(async () => {
      await fetch('/status/404');
      await fetch('/status/500');
      await fetch('/graphql', { method: 'POST', body: JSON.stringify({ operationName: 'Nope' }) });
    });
    expect((await errors.flush()).map((e: any) => e.status)).toEqual([500, 200]);

    const graphqlOnly = watchErrors(page, { urlFilter: '/status/' });
    await page.evaluate(() => fetch('/graphql', { method: 'POST', body: JSON.stringify({ operationName: 'Nope' }) }));
    expect(await graphqlOnly.flush()).toEqual([]);
  });

  test('watchErrors lists a failing GraphQL request once', async ({ page, app }) => {
    await page.context().request.post(`${app.origin}/api/login`, {
      data: { email: 'sam@example.com', password: 'password' },
    });
    await page.goto(app.url());
    const errors = watchErrors(page);
    const failed = watchFailedRequests(page, { urlFilter: 'graphql' });
    await page.evaluate(() => fetch('/graphql', { method: 'POST', body: JSON.stringify({ operationName: 'Explode' }) }));
    expect(await failed.flush()).toEqual([expect.objectContaining({ kind: 'http', status: 500 })]);
    expect(await errors.flush()).toEqual([
      expect.objectContaining({ kind: 'graphql', status: 500, operationName: 'Explode' }),
    ]);
  });

  test('expectNone accepts errors the UI shows', async ({ page, app }) => {
    await page.goto(app.url('fixed'));
    await app.login(page);
    const errors = watchErrors(page);
    await page.evaluate(() => {
      document.cookie = 'ws=work; path=/'; // make the next write stale
    });
    await page.getByLabel('Note').fill('hello');
    await page.getByRole('button', { name: 'Add note' }).click();
    await expect(page.getByRole('alert')).toContainText('Stale workspace');
    await expect(errors.expectNone()).rejects.toThrow(/Stale workspace/);
    await errors.expectNone({ shown: app.errorsShown });
  });
});

/** Opens a WebSocket to `path` on the page's origin and resolves when it closes. */
function openSocket(page: any, path: any) {
  return page.evaluate(
    (p: any) =>
      new Promise<void>((resolve) => {
        const socket = new WebSocket(`ws://${location.host}${p}`);
        socket.addEventListener('close', () => resolve());
      }),
    path,
  );
}

test.describe('watchWebSockets', () => {
  test('records a close with an abnormal code, and not a normal one', async ({ page, app }) => {
    await page.goto(app.url());
    const sockets = watchWebSockets(page);
    await sockets.ready;
    await openSocket(page, '/ws?close=1000');
    await openSocket(page, '/ws?close=4001&reason=kicked');
    const entries = await sockets.flush();
    expect(entries).toEqual([
      expect.objectContaining({ kind: 'websocket', event: 'close', code: 4001, reason: 'kicked' }),
    ]);
    expect(entries[0].url).toContain('/ws?close=4001');
    await expect(sockets.expectNone()).rejects.toThrow(/WebSocket ws:\/\/\S+close=4001\S*: closed with code 4001 \(kicked\)/);
  });

  test('normalCloseCodes and closeCodes: false change what a close counts as', async ({ page, app }) => {
    await page.goto(app.url());
    const lenient = watchWebSockets(page, { normalCloseCodes: [1000, 4001] });
    const noCodes = watchWebSockets(page, { closeCodes: false });
    await Promise.all([lenient.ready, noCodes.ready]);
    await openSocket(page, '/ws?close=4001');
    await openSocket(page, '/ws?close=4002');
    expect((await lenient.flush()).map((e: any) => e.code)).toEqual([4002]);
    expect(await noCodes.flush()).toEqual([]);
  });

  test('records close codes in documents loaded after the watcher started', async ({ page, app }) => {
    const sockets = watchWebSockets(page);
    await sockets.ready;
    await page.goto(app.url());
    await openSocket(page, '/ws?drop=1');
    const entries = await sockets.flush();
    expect(entries).toEqual(expect.arrayContaining([expect.objectContaining({ event: 'close', code: 1006 })]));
  });

  test('records a connection that fails as a socketerror', async ({ page, app }) => {
    await page.goto(app.url());
    const sockets = watchWebSockets(page, { closeCodes: false });
    await openSocket(page, '/not-a-socket');
    const entries = await sockets.flush();
    expect(entries).toEqual([expect.objectContaining({ kind: 'websocket', event: 'socketerror' })]);
    expect(entries[0].url).toContain('/not-a-socket');
    expect((entries[0] as WebSocketSocketErrorEntry).error).toBeTruthy();
  });

  test('records received frames that the frame predicate flags', async ({ page, app }) => {
    await page.goto(app.url());
    const sockets = watchWebSockets(page, {
      frame: (payload) => JSON.parse(payload as string).type === 'error',
    });
    const ok = encodeURIComponent('{"type":"data"}');
    const bad = encodeURIComponent('{"type":"error","message":"boom"}');
    await openSocket(page, `/ws?send=${ok}&send=${bad}&close=1000`);
    const entries = await sockets.flush();
    expect(entries).toEqual([
      expect.objectContaining({ event: 'frame', payload: '{"type":"error","message":"boom"}' }),
    ]);
    await expect(sockets.expectNone()).rejects.toThrow(/frame \{"type":"error","message":"boom"\}/);
  });

  test('a frame predicate that throws is recorded, not dropped', async ({ page, app }) => {
    await page.goto(app.url());
    const sockets = watchWebSockets(page, { frame: (payload) => JSON.parse(payload as string) });
    await openSocket(page, '/ws?send=not-json&close=1000');
    const [entry] = await sockets.flush();
    expect(entry).toMatchObject({ event: 'frame', payload: 'not-json' });
    expect((entry as WebSocketFrameEntry).error).toBeTruthy();
  });

  test('urlFilter, ignore and stop()', async ({ page, app }) => {
    await page.goto(app.url());
    const filtered = watchWebSockets(page, { urlFilter: 'close=4001' });
    const ignoring = watchWebSockets(page, { ignore: (entry: any) => entry.code === 4001 });
    const stopped = watchWebSockets(page);
    await Promise.all([filtered.ready, ignoring.ready, stopped.ready]);
    stopped.stop();
    await openSocket(page, '/ws?close=4001');
    await openSocket(page, '/ws?close=4002');
    expect((await filtered.flush()).map((e: any) => e.code)).toEqual([4001]);
    expect((await ignoring.flush()).map((e: any) => e.code)).toEqual([4002]);
    expect(await stopped.flush()).toEqual([]);
  });

  test('watchErrors includes WebSocket errors only when asked', async ({ page, app }) => {
    await page.goto(app.url());
    // The top-level urlFilter leaves out the page's own /api/me (a 401 while
    // logged out) and applies to the WebSocket watcher too.
    const without = watchErrors(page, { urlFilter: '/ws' });
    const withSockets = watchErrors(page, { urlFilter: '/ws', websocket: true });
    await withSockets.ready;
    await openSocket(page, '/ws?close=4001');
    expect(await without.flush()).toEqual([]);
    expect(await withSockets.flush()).toEqual([expect.objectContaining({ kind: 'websocket', code: 4001 })]);
  });
});
