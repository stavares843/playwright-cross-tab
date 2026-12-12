# playwright-cross-tab

[![npm](https://img.shields.io/npm/v/playwright-cross-tab)](https://www.npmjs.com/package/playwright-cross-tab)

Playwright helpers for multi-tab tests: act in one tab and check the other
tabs follow a logout, workspace switch or role change.

![Terminal animation of playwright-cross-tab running](https://raw.githubusercontent.com/stavares843/playwright-cross-tab/main/docs/playwright-cross-tab.gif)

Most end-to-end tests drive one page. Real users keep the app open in several
tabs, and those tabs share cookies and localStorage. That is where a class of
bugs lives that a single-page test never sees:

- You switch workspace in one tab. The other tab still shows the old one, or
  shows the new one but keeps writing to the old one.
- You log out in one tab. The other tab still lets you click around as if you
  were logged in.
- Your role changes from editor to viewer. The other tab still offers the
  edit buttons.
- The other tab sends a stale id, the server answers with an error, and the
  UI shows nothing. The user thinks the save worked.

This package gives you a `tabs` fixture (two pages in one BrowserContext),
a few helpers, and three scenario builders that run the act-in-A,
check-in-B dance for you. You supply small app-specific callbacks; the
package does the ordering, focusing, waiting and error collection.

```js
const { test, contextSwitchPropagates } = require('playwright-cross-tab');

test('switching workspace reaches the other tab', async ({ tabs }) => {
  await tabs.a.goto('/notes');
  await tabs.b.goto('/notes');

  await contextSwitchPropagates(tabs, {
    target: 'work',
    switchTo: async (page, workspace) => {
      await page.getByLabel('Workspace').selectOption(workspace);
    },
    currentContext: (page) => page.getByTestId('current-workspace').textContent(),
  });
});
```

If tab B never catches up, the test fails with:

```
contextSwitchPropagates: tab A changed context to 'work' but tab B still reports 'personal' (waited 5000ms)
```

## Install

```sh
npm install --save-dev playwright-cross-tab
```


`@playwright/test` is a peer dependency (1.40 or later). The test suite runs
against 1.65 on Node 20, 22 and 24; older Playwright versions in the peer
range are expected to work but are not tested. Node 20 or later (Playwright
1.65 itself requires Node 20). The package is written in TypeScript and ships
types for both `import` and `require`; they re-export with `export type *`, so
reading them needs TypeScript 5.0 or later.

## The `tabs` fixture

Import `test` (and `expect`) from this package instead of `@playwright/test`:

```js
const { test, expect } = require('playwright-cross-tab');
// or: import { test, expect } from 'playwright-cross-tab';

test('example', async ({ tabs }) => {
  tabs.a;              // the test's own `page`
  tabs.b;              // a second page in the same BrowserContext
  await tabs.open(2);  // two more pages in the same context, returned as an array
  tabs.all;            // every page above
  await tabs.focus(tabs.b);
});
```

Because both tabs live in one context they share cookies and localStorage,
and a `localStorage.setItem` in one fires a `storage` event in the other, as
in a real browser.

If you already extend `test` with your own fixtures (a logged-in page, test
data), add tabs to it with `withTabs`:

```js
const { withTabs } = require('playwright-cross-tab');
const { test: base } = require('./my-fixtures');

const test = withTabs(base);
```

Outside a test, `createTabs(context, firstPage?)` builds the same object.

## Helpers

### `focus(page)` / `tabs.focus(page)`

Brings the page to the front and dispatches `visibilitychange` on `document`
and `focus` on `window`. Many apps refetch when a tab becomes active again
(React Query's `refetchOnWindowFocus`, SWR's `revalidateOnFocus`, hand-written
listeners). Headless browsers do not fire these events when you move between
pages, so without this call those handlers never run in a test.

If the tab is navigating when `focus()` runs (an app that reloads when another
tab changes the session, say), it waits for the new document and dispatches
the events once more. If that document is replaced too, `focus()` returns
without error: a freshly loaded page fetches its state anyway.

### `expectEventually(page, fn, { timeout, interval, message })`

Calls `fn(page, { signal, timeout })` until it neither throws nor returns `false`, then resolves
with its return value. On timeout it throws with the last failure attached.
Defaults: 5000 ms timeout, 100 ms between attempts.

`timeout: 0` means "try once": the callback runs a single time, its result
is awaited however long it takes, and a failure is thrown at once.

Only `false` means "not yet". Any other value, including `undefined`, `null`,
`0` and `''`, counts as passed, so an assertion-style callback that throws on
failure and returns nothing works as expected. If you return a value to be
checked, return a real boolean.

```js
await expectEventually(tabs.b, async (page) =>
  (await page.getByTestId('role').textContent()) === 'viewer');
```

Each attempt is raced against the time left, so a call never runs much past
`timeout`. After the first attempt, a new one is only started if at least
`interval` ms are left, so the failure reported is a real one rather than an
attempt cut off at the deadline. An attempt that is still running when time
runs out is abandoned.
The callback gets `{ signal }` as its second argument, an `AbortSignal` that
is aborted (with a `TimeoutError`) at that moment. JavaScript cannot stop a
running function from outside, so the attempt keeps going unless it checks
the signal or hands it to something that takes one:

```js
await expectEventually(tabs.b, async (page, { signal }) => {
  for (const id of ids) {
    signal.throwIfAborted(); // stop between steps once abandoned
    await expect(page.getByTestId(id)).toBeVisible({ timeout: 500 });
  }
});
```

Playwright's own methods do not take a signal. For them, the second
argument's `timeout` is the time left in ms, ready to pass to their own
waits. Keep the callback read-only, or bound its waits that way: otherwise an
abandoned attempt can go on acting on the page (a click that lands later, say)
while your test has moved on:

```js
// textContent() on a missing element waits for it with no limit of its own.
await expectEventually(tabs.b, (page, { timeout }) =>
  page.getByTestId('role').textContent({ timeout }));
```

### `watchFailedRequests(page)` / `watchGraphQLErrors(page)` / `watchErrors(page)`

Start recording before the action, assert after:

```js
const errors = watchErrors(tabs.b);          // both watchers in one
await tabs.b.getByRole('button', { name: 'Save' }).click();
await errors.expectNone({
  // Errors are fine if the user can see them. Wait a little for the alert:
  // isVisible() does not wait, and the alert may render just after the
  // failed request settles.
  shown: (page) =>
    page.getByRole('alert').waitFor({ timeout: 2000 }).then(() => true, () => false),
});
```

- `watchFailedRequests` records responses with status 400 or above, and
  requests that fail at the network level. Requests aborted by a navigation
  or reload are left out unless you pass `includeAborted: true`.
- `watchGraphQLErrors` records JSON responses whose body has a non-empty
  `errors` array, whatever the HTTP status. GraphQL servers usually answer
  200 with `errors`, so a status check alone misses them. It looks at URLs
  containing `graphql` by default and handles batched (array) responses.
  When a JSON response's body cannot be read (the page navigated, or it is
  not valid JSON), a status of 400 or above is recorded with
  `bodyUnavailable: true`. Below 400 it is not an error by itself, so it goes
  to the watcher's `unreadable` list instead, and is listed when
  `expectNone()` fails.
- Both take `urlFilter` (string, RegExp or function) and `ignore(entry)`.
  If `ignore` throws, the entry is kept and the next `flush()` (or
  `expectNone()`) throws with that error, so a broken filter fails the test
  instead of turning into an unhandled rejection.
- `watchErrors(page, { urlFilter, http, graphql })` runs both. `http` and
  `graphql` are the options for each watcher; a top-level `urlFilter`
  applies to both, on top of their own (so the GraphQL side still only looks
  at `graphql` URLs unless you change that). A GraphQL request that fails with
  a status of 400 or above and an `errors` body is listed once, as the
  GraphQL entry. Pass `websocket: true` (or `watchWebSockets` options) to
  watch WebSockets too.

Every watcher has `entries`, `ready`, `flush()`, `clear()`, `stop()` and
`expectNone({ shown, message, flush })`.

`flush({ quiet, timeout, ignore, includeEventSource, onFlushTimeout })` waits
until no watched request is in flight, every response body has been read, and
the page has gone `quiet` ms (default 300) without starting or finishing a
watched request. The quiet period is what catches a request sent from a timer,
an effect or a debounce after your click has already resolved. Only requests
that pass the watcher's `urlFilter` are waited for.

Some requests never finish: a long poll, a streaming response, an
EventSource. `flush()` does not wait for EventSource streams (resource type
`eventsource`) unless you pass `includeEventSource: true`. Leave out the rest
with `ignore` (a URL substring, RegExp or `(url) => boolean`): their errors are
still recorded, `flush()` just does not wait for them.

`timeout` (default 5000 ms) bounds the whole wait. If it runs out with watched
requests still in flight, `flush()` logs them with `console.warn` and returns
what was recorded so far; errors that arrive later are missed. A page that
polls more often than the quiet period never goes quiet even when nothing is
in flight at the deadline, and that counts as a timeout too: the warning names
the last URL that kept it busy. Pass
`onFlushTimeout: 'throw'` to fail instead:

```js
await errors.expectNone({ flush: { ignore: '/api/poll', onFlushTimeout: 'throw' } });
```

### `watchWebSockets(page, options)`

Opt-in, since many apps keep sockets that open and close on their own.
It records:

- connections that fail: a refused handshake or a broken connection
  (Playwright's `socketerror`), with `event: 'socketerror'`;
- closes with a code outside `normalCloseCodes` (default 1000, 1001 and 1005,
  the code of a plain `close()`), with `event: 'close'`, `code`, `reason` and
  `wasClean`. A dropped connection closes with 1006, so it can show up both as
  a `socketerror` and as a close;
- received frames for which your `frame(payload, url)` returns true, with
  `event: 'frame'` and the `payload`. Frames are not checked without it.

```js
const sockets = watchWebSockets(tabs.b, {
  urlFilter: '/live',
  frame: (payload) => JSON.parse(payload).type === 'error',
});
await sockets.ready;
await tabs.b.goto('/notes');
// ...
await sockets.expectNone();
```

Playwright does not expose close codes, so the watcher adds a small script to
the page that wraps `window.WebSocket`: in the current document right away and
in every document loaded later. Await `ready` before the page opens the
sockets you care about. Pass `closeCodes: false` to leave the page alone and
record only failed connections and frames. Only sockets opened after the
watcher starts are seen, and `flush()` does not wait for open sockets, only
for the page to go `quiet`. `urlFilter` and `ignore(entry)` work as for the
other watchers.

## Scenarios

Each scenario takes the two tabs and a set of callbacks. It checks its own
preconditions, acts in tab A, confirms tab A changed, focuses tab B and waits
for tab B to agree. Values are compared with deep equality, so a callback can
return a string, a number or an object.

All three accept the same optional write check:

- `writeInB(page, expected)`: performs a write from tab B after the change
  and throws if it went to the wrong place (or went through when it should
  not have).
- `errorsShown(page, entries)`: while `writeInB` runs, failed requests and
  GraphQL errors from tab B are recorded. If any were recorded, this must
  return `true` (the UI displayed them), or the scenario fails and lists them.
  Without `errorsShown`, any recorded error fails the scenario. Give it a
  bounded wait (see the examples) rather than an instant `isVisible()`.
- `errorOptions`: options for the watchers used during the write, for
  example `{ urlFilter }` to leave out a long-poll.
- `flush`: options for `flush()` (`quiet`, `timeout`, `ignore`,
  `onFlushTimeout`, see above), used both when waiting for tab B's refetches
  and after `writeInB`. Use `ignore` for a long poll tab B keeps open.

Tab B's requests are recorded from the moment tab A acts. Before `writeInB`
runs, the scenario waits for the requests tab B made in reaction to the change
(a refetch on focus or on a storage event) to settle, so a late response from
those is not counted against the write. That wait gives up after 2000 ms
unless `flush.timeout` says otherwise, since it only covers refetches already
under way; the wait after the write keeps the 5000 ms default. Errors from
those refetches are reported like errors from the write: the scenario fails
unless `errorsShown` confirms the UI displayed them, or `errorOptions` (its
`urlFilter` or `ignore`) leaves them out. A refetch that fails after the
change is often the bug itself.

The write check matters. A tab can update its header and still post the old
workspace id from a form that captured it on mount. The display check passes;
only a write shows the bug.

### `contextSwitchPropagates(tabs, options)`

For workspaces, organizations, projects, accounts: anything the user switches
between.

| Option | |
| --- | --- |
| `switchTo(page, target)` | Performs the switch. Called on tab A. |
| `currentContext(page)` | Returns the context a tab shows. |
| `target` | The context to switch to. Must differ from what tab B shows at the start. |
| `writeInB`, `errorsShown`, `errorOptions`, `flush`, `timeout` | As above. `timeout` defaults to 5000 ms. |

```js
await contextSwitchPropagates(tabs, {
  target: 'work',
  switchTo,
  currentContext,
  async writeInB(page, workspace) {
    await page.getByLabel('Note').fill('hello');
    await page.getByRole('button', { name: 'Add note' }).click();
    await expect(page.getByText('hello')).toBeVisible();
    // Check through the API that it landed in `workspace`, not only on screen.
  },
  errorsShown: (page) =>
    page.getByRole('alert').waitFor({ timeout: 2000 }).then(() => true, () => false),
});
```

### `logoutPropagates(tabs, options)`

| Option | |
| --- | --- |
| `login(page)` | Optional. Logs in through tab A, then loads tab B (goes to tab A's URL if B is blank, reloads it otherwise). |
| `logout(page)` | Logs out in tab A. |
| `isLoggedOut(page)` | `true` when a tab shows the logged-out state, `false` when it does not. Any other value fails the scenario at once, so a forgotten `return` cannot pass as logged out. |
| `writeInB(page)` | Optional. Tries a write from tab B; throw if it went through. |

Tab B must look logged in before the logout, otherwise the test proves
nothing and the scenario says so.

A write attempted after a logout is usually refused with a 401 or an auth
error, and so is tab B's own refetch of the session (a `GET /api/me`, say)
when it catches up with the logout. The write check treats both like any
other error: the scenario fails unless `errorsShown` confirms the UI displayed
them. If your app shows the refusal (a "session expired" banner, a redirect to
the login page), return `true` from `errorsShown` when it does. If the
refusals are expected and not shown, leave them out explicitly with `ignore`,
which covers the refetches and the write alike:

```js
await logoutPropagates(tabs, {
  login,
  logout,
  isLoggedOut,
  async writeInB(page) {
    // Throw if the write went through.
  },
  errorOptions: { http: { ignore: (entry) => entry.status === 401 } },
});
```

### `roleChangePropagates(tabs, options)`

| Option | |
| --- | --- |
| `changeRole(page, role)` | Performs the change. Called on tab A. If your app changes roles from an admin screen, do it there in tab A. |
| `currentRole(page)` | Returns the role a tab acts with. |
| `role` | The new role. |
| `writeInB(page, role)` | Optional. A write that the new role should change the outcome of. |

### Expected failures

To pin a known bug, either assert the rejection:

```js
await expect(logoutPropagates(tabs, options)).rejects.toThrow(/still acts as logged in/);
```

or mark the test with `test.fail()`, which passes only while the body throws.
It passes on any error, including one from a broken callback, so prefer
`rejects.toThrow` with the specific message:

```js
test.fail('logout does not reach other tabs yet', async ({ tabs }) => {
  await logoutPropagates(tabs, options);
});
```

## The demo app

`test/demo` holds a small notes app with two workspaces, served by
`node:http`. It keeps the current workspace in localStorage and in a cookie,
and the server refuses writes for any other workspace. A `?mode=` parameter
picks its behaviour:

| Mode | Follows other tabs | Shows errors |
| --- | --- | --- |
| `fixed` | storage events and focus | yes |
| `focus-only` | focus only | yes |
| `buggy` | no | no |
| `stale-write` | on screen, but the note form keeps the workspace and role it first rendered with | no |
| `stale-logout` | on screen, but logout never ends the server session and the note form stays, so a write still goes through | no |
| `broadcast` | BroadcastChannel messages only (no storage listener, no refetch on focus) | yes |
| `broadcast-partial` | BroadcastChannel, but only workspace switches are posted: role changes and logouts stay in their tab | yes |

The test suite runs every scenario against each mode: they pass on `fixed`,
`focus-only` and `broadcast` and fail, with a specific message, on `buggy`,
`stale-write`, `stale-logout` and, for role changes and logouts,
`broadcast-partial`. Run it by hand with `npm run demo` and open two tabs
(log in as `sam@example.com` / `password`).

## Limits

- Tabs share one BrowserContext. This covers tabs of one browser profile. Two
  different browsers or profiles (separate sessions) are a different test:
  use two contexts.
- `focus()` dispatches events; it does not change `document.visibilityState`
  or `document.hasFocus()` in the other tabs. Apps that only refetch after
  seeing a `hidden` state first will not react. Most check for `visible`,
  which headless pages always report.
- BroadcastChannel messages reach the other pages of one context, as between
  real tabs; the demo's `broadcast` modes exercise it. Pages in different
  contexts do not share a channel, as two browser profiles would not.
- The watchers see HTTP traffic made by the page, and WebSocket traffic with
  `watchWebSockets` (or `watchErrors({ websocket: true })`). Errors inside
  WebSocket messages are only recorded if your `frame` predicate flags them.
- `flush()` waits up to its `timeout` for watched requests in flight. A
  long-poll or streaming request (other than EventSource) keeps it waiting
  that long, and it then warns. Leave those out with `flush({ ignore })`
  (still recorded, not waited for) or `urlFilter` (neither recorded nor
  waited for).
- Deciding whether an error was "shown" is up to your `errorsShown` callback;
  the package cannot tell on its own.

## Contributing

The source is TypeScript in `src/`, compiled to `dist/` by `npm run build`.
`npm test` builds, type-checks the specs and runs them with Playwright, which
loads the `.ts` specs itself. The demo app in `test/demo` stays plain
JavaScript: the browser loads its page script as is, and `npm run demo` starts
its server with plain `node`.

## Related tools

- [playwright-fake-media](https://github.com/stavares843/playwright-fake-media): give the browser a fake camera and microphone fed from a video file
- [inbox-otp](https://github.com/stavares843/inbox-otp): wait for the sign-in email and pull out the code or link
- [layout-guards](https://github.com/stavares843/layout-guards): catch broken mobile and responsive layouts
- [playwright-jira-comments](https://github.com/stavares843/playwright-jira-comments): post Playwright results as one Jira comment per issue

## License

MIT
