'use strict';

function matches(filter, url) {
  if (!filter) return true;
  if (typeof filter === 'string') return url.includes(filter);
  if (filter instanceof RegExp) return filter.test(url);
  return Boolean(filter(url));
}

// The request behind each entry, so watchErrors can tell when two watchers
// recorded the same request.
const requestOf = new WeakMap();

const ABORTED = /ERR_ABORTED|NS_BINDING_ABORTED|cancelled/i;

// Each watcher's flush() without the timeout report, so watchErrors can wait
// on two watchers and report once.
const settlers = new WeakMap();

const FLUSH_QUIET = 300;
const FLUSH_TIMEOUT = 5000;

/**
 * Whether flush() should leave `request` out of its wait. EventSource streams
 * never finish on their own, so they are left out unless asked for.
 */
function ignoredByFlush(request, { ignore, includeEventSource = false }) {
  if (!request) return false;
  if (!includeEventSource && request.resourceType() === 'eventsource') return true;
  return Boolean(ignore) && matches(ignore, request.url());
}

function checkFlushOptions(label, { onFlushTimeout = 'warn' } = {}) {
  if (onFlushTimeout !== 'warn' && onFlushTimeout !== 'throw') {
    throw new TypeError(`${label}: onFlushTimeout must be 'warn' or 'throw', got ${JSON.stringify(onFlushTimeout)}`);
  }
}

/**
 * Applies `onFlushTimeout` to a flush that ran out of time with requests
 * still in flight: 'warn' (the default) logs them, 'throw' rejects.
 */
function reportFlushTimeout(label, timeout, urls, onFlushTimeout = 'warn') {
  if (urls.length === 0) return;
  const message = `${label}: flush() gave up after ${timeout}ms with ${urls.length} request(s) still pending or still starting, so errors after this point may be missed:\n${urls
    .map((url) => `  - ${url}`)
    .join('\n')}\nLeave long-lived requests out with flush({ ignore }) or the watcher's urlFilter.`;
  if (onFlushTimeout === 'throw') throw new Error(message);
  console.warn(message);
}

/**
 * Shared plumbing: tracks the requests the watcher cares about (those that
 * pass `urlFilter`) so `flush()` can wait for the page to go quiet, and the
 * response bodies that are still being parsed. With `requests: false` only
 * what `attach` tracks and touches is waited for.
 *
 * `attach` may return `{ ready, stop }`: a promise flush() waits for first
 * (setup that may fail), and cleanup for stop().
 */
function createWatcher(page, label, urlFilter, attach, { requests = true } = {}) {
  const entries = [];
  const unreadable = [];
  const pending = new Map(); // body being read -> its request
  const live = new Set();
  const listeners = [];
  // One per running flush(): its own ignore rules and the time of the last
  // activity it cares about.
  const flushes = new Set();
  // Errors thrown by the caller's `ignore` callback. flush() reports them.
  const callbackErrors = [];
  let stopped = false;
  const on = (event, handler) => {
    page.on(event, handler);
    listeners.push([event, handler]);
  };
  const touch = (request) => {
    const now = Date.now();
    for (const f of flushes) {
      if (ignoredByFlush(request, f.options)) continue;
      f.lastActivity = now;
      if (request) f.lastUrl = request.url();
    }
  };
  if (requests) {
    on('request', (request) => {
      if (!matches(urlFilter, request.url())) return;
      live.add(request);
      touch(request);
    });
    const settle = (request) => {
      if (live.delete(request)) touch(request);
    };
    on('requestfinished', settle);
    on('requestfailed', settle);
  }
  const track = (promise, request) => {
    pending.set(promise, request);
    touch(request);
    promise
      .finally(() => {
        pending.delete(promise);
        touch(request);
      })
      // A rejection here is a bug in the watcher, not news for the page;
      // keep it from surfacing as an unhandled rejection.
      .catch(() => {});
  };
  /**
   * Runs the caller's `ignore(entry)`. If it throws, the entry is kept (an
   * error is not dropped because the filter broke) and flush() reports the
   * throw, rather than letting it escape from an event handler or a body read
   * as an uncaught error or an unhandled rejection.
   */
  const ignored = (ignore, entry) => {
    if (!ignore) return false;
    try {
      return Boolean(ignore(entry));
    } catch (error) {
      callbackErrors.push({ error, entry });
      return false;
    }
  };
  const attached =
    attach({
      on,
      track,
      touch,
      ignored,
      record: (entry) => {
        if (stopped) return;
        entries.push(entry);
        touch(requestOf.get(entry));
      },
      unread: (entry) => unreadable.push(entry),
    }) || {};
  const ready = attached.ready || Promise.resolve();
  // A failed setup is reported by flush(); this only keeps it from being an
  // unhandled rejection when nobody awaits `ready`.
  ready.catch(() => {});

  /**
   * Waits like flush(); resolves with the URLs still pending if it timed out,
   * and throws if an ignore callback threw meanwhile.
   */
  async function settleDown(options = {}) {
    const stuck = await waitQuiet(options);
    throwCallbackErrors();
    return stuck;
  }

  async function waitQuiet(options = {}) {
    await ready.catch((error) => {
      throw new Error(`${label}: setup failed: ${(error && error.message) || error}`, { cause: error });
    });
    const { quiet = FLUSH_QUIET, timeout = FLUSH_TIMEOUT } = options;
    const state = { options, lastActivity: Date.now() };
    const waitedFor = () => {
      const requests = [...live, ...pending.values()].filter((request) => !ignoredByFlush(request, options));
      return [...new Set(requests)];
    };
    flushes.add(state);
    try {
      const deadline = Date.now() + timeout;
      for (;;) {
        const now = Date.now();
        const busy = waitedFor();
        if (busy.length === 0 && now - state.lastActivity >= quiet) return [];
        if (now >= deadline) {
          if (busy.length > 0) return busy.map((request) => (request ? request.url() : '(response body)'));
          // Nothing in flight right now, but requests kept starting (a poll),
          // so the page never went quiet: that is a timeout too.
          if (!state.lastUrl) return [];
          return [`${state.lastUrl} (finished, but requests kept the page from going quiet for ${quiet}ms)`];
        }
        // A real timer, not a microtask: Playwright delivers page events
        // through the event loop, so a loop of resolved promises would starve it.
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      flushes.delete(state);
    }
  }

  function throwCallbackErrors() {
    if (callbackErrors.length === 0) return;
    const [{ error, entry }] = callbackErrors;
    const more = callbackErrors.length > 1 ? ` (and ${callbackErrors.length - 1} more)` : '';
    callbackErrors.length = 0;
    throw new Error(
      `${label}: the ignore callback threw on ${describe(entry)}: ${(error && error.message) || error}${more}. The entry was kept.`,
      { cause: error },
    );
  }

  const watcher = {
    get entries() {
      return entries.slice();
    },
    /** Responses below 400 whose body could not be read, so errors in them could not be checked. */
    get unreadable() {
      return unreadable.slice();
    },
    /** Resolves once the watcher is set up. Only watchWebSockets needs time for that. */
    ready,
    /**
     * Waits until the page has gone `quiet` ms without starting or finishing
     * a watched request, with nothing in flight and every response body read.
     * EventSource streams and requests matching `ignore` are not waited for.
     * Gives up after `timeout` ms, reports what is still pending according to
     * `onFlushTimeout`, and returns what was recorded by then.
     */
    async flush(options = {}) {
      checkFlushOptions(label, options);
      const stuck = await settleDown(options);
      reportFlushTimeout(label, options.timeout ?? FLUSH_TIMEOUT, stuck, options.onFlushTimeout);
      return watcher.entries;
    },
    clear() {
      entries.length = 0;
      unreadable.length = 0;
    },
    stop() {
      stopped = true;
      for (const [event, handler] of listeners) page.off(event, handler);
      listeners.length = 0;
      if (attached.stop) attached.stop();
    },
    /**
     * Throws if anything was recorded. Pass `shown` to accept errors the UI
     * displayed: it gets (page, entries) and returns true when they are visible.
     */
    async expectNone(options = {}) {
      await assertNone(page, label, await watcher.flush(options.flush), options, watcher.unreadable);
    },
  };
  settlers.set(watcher, settleDown);
  return watcher;
}

async function assertNone(page, label, list, { shown, message } = {}, unreadable = []) {
  if (list.length === 0) return;
  if (shown && (await shown(page, list))) return;
  throw new Error(
    `${message || `${label}: ${list.length} error(s) recorded that the UI did not show`}\n${list
      .map((entry) => `  - ${describe(entry)}`)
      .join('\n')}${describeUnreadable(unreadable)}`,
  );
}

function describeUnreadable(unreadable) {
  if (unreadable.length === 0) return '';
  return `\nAlso ${unreadable.length} GraphQL response(s) with an unreadable body, not checked for errors:\n${unreadable
    .map((entry) => `  - ${describe(entry)}`)
    .join('\n')}`;
}

function preview(payload) {
  if (typeof payload !== 'string') return `<${payload.length} bytes>`;
  return payload.length > 200 ? `${payload.slice(0, 200)}...` : payload;
}

function describe(entry) {
  if (entry.kind === 'websocket') {
    if (entry.event === 'socketerror') return `WebSocket ${entry.url}: ${entry.error}`;
    if (entry.event === 'close') {
      return `WebSocket ${entry.url}: closed with code ${entry.code}${entry.reason ? ` (${entry.reason})` : ''}`;
    }
    const threw = entry.error ? ` (frame() threw: ${entry.error})` : '';
    return `WebSocket ${entry.url}: frame ${preview(entry.payload)}${threw}`;
  }
  if (entry.kind === 'graphql') {
    const op = entry.operationName ? ` ${entry.operationName}` : '';
    return `GraphQL${op} (${entry.status}) ${entry.url}: ${entry.errors.map((e) => e && e.message).join('; ')}`;
  }
  if (entry.kind === 'network') return `${entry.method} ${entry.url}: ${entry.failure}`;
  return `${entry.method} ${entry.url}: HTTP ${entry.status}`;
}

/**
 * Records every response with status >= 400, and requests that fail at the
 * network level. Aborted requests (navigation, reload) are left out unless
 * `includeAborted` is set.
 */
function watchFailedRequests(page, options = {}) {
  const { urlFilter, ignore, includeAborted = false } = options;
  return createWatcher(page, 'watchFailedRequests', urlFilter, ({ on, record, ignored }) => {
    on('response', (response) => {
      const status = response.status();
      if (status < 400 || !matches(urlFilter, response.url())) return;
      const entry = { kind: 'http', url: response.url(), method: response.request().method(), status };
      if (ignored(ignore, entry)) return;
      requestOf.set(entry, response.request());
      record(entry);
    });
    on('requestfailed', (request) => {
      if (!matches(urlFilter, request.url())) return;
      const failure = (request.failure() && request.failure().errorText) || 'failed';
      if (!includeAborted && ABORTED.test(failure)) return;
      const entry = { kind: 'network', url: request.url(), method: request.method(), failure };
      if (ignored(ignore, entry)) return;
      record(entry);
    });
  });
}

function operationNameOf(request) {
  try {
    const body = request.postDataJSON();
    if (Array.isArray(body)) return body.map((b) => b && b.operationName).filter(Boolean).join(',');
    return body && body.operationName;
  } catch {
    return undefined;
  }
}

/**
 * Records GraphQL responses that carry a non-empty `errors` array, whatever
 * the HTTP status. By default it looks at URLs containing "graphql"; pass
 * `urlFilter` (string, RegExp or function) to change that. Batched responses
 * (a JSON array) are checked item by item. If a JSON response's body cannot
 * be read, a status of 400 or above is recorded with `bodyUnavailable: true`;
 * a lower status goes to `unreadable` instead.
 */
function watchGraphQLErrors(page, options = {}) {
  const { urlFilter = 'graphql', ignore } = options;
  return createWatcher(page, 'watchGraphQLErrors', urlFilter, ({ on, track, record, unread, ignored }) => {
    on('response', (response) => {
      if (!matches(urlFilter, response.url())) return;
      const type = response.headers()['content-type'] || '';
      if (!type.includes('json')) return;
      const status = response.status();
      const base = () => ({
        kind: 'graphql',
        url: response.url(),
        status,
        operationName: operationNameOf(response.request()),
      });
      track(
        response.json().then(
          (body) => {
            const results = Array.isArray(body) ? body : [body];
            for (const result of results) {
              if (!result || !Array.isArray(result.errors) || result.errors.length === 0) continue;
              const entry = { ...base(), errors: result.errors };
              if (ignored(ignore, entry)) continue;
              requestOf.set(entry, response.request());
              record(entry);
            }
          },
          (error) => {
            // The body is gone (navigation, redirect) or is not JSON. A
            // failing status is an error on its own; a 2xx or 3xx might have
            // carried an `errors` array, so it is kept aside as unreadable.
            const reason = String((error && error.message) || error).split('\n')[0];
            const entry = { ...base(), bodyUnavailable: true, errors: [{ message: `body unavailable: ${reason}` }] };
            if (ignored(ignore, entry)) return;
            requestOf.set(entry, response.request());
            if (status >= 400) record(entry);
            else unread(entry);
          },
        ),
        response.request(),
      );
    });
  });
}

let bindingCount = 0;

/**
 * Runs in the page: wraps window.WebSocket so every socket reports a close
 * whose code is not in `normal` to the `name` binding. Playwright's own
 * WebSocket object does not expose close codes.
 */
function reportCloseCodes({ name, normal }) {
  const Native = window.WebSocket;
  const installed = `${name}Installed`;
  if (typeof Native !== 'function' || window[installed]) return;
  window[installed] = true;
  class Watched extends Native {
    constructor(...args) {
      super(...args);
      this.addEventListener('close', (event) => {
        if (normal.includes(event.code)) return;
        try {
          Promise.resolve(
            window[name]({ url: this.url, code: event.code, reason: event.reason, wasClean: event.wasClean }),
          ).catch(() => {});
        } catch {
          // The watcher was stopped and its binding is gone.
        }
      });
    }
  }
  window.WebSocket = Watched;
}

/**
 * Records WebSocket trouble: connections that fail (`socketerror`), closes
 * with a code outside `normalCloseCodes`, and received frames that
 * `frame(payload, url)` flags. Only sockets opened after the watcher starts
 * are seen. Close codes need a small script in the page; await `ready`
 * before the page opens the sockets you care about.
 */
function watchWebSockets(page, options = {}) {
  const { urlFilter, ignore, frame, closeCodes = true, normalCloseCodes = [1000, 1001, 1005] } = options;
  return createWatcher(
    page,
    'watchWebSockets',
    urlFilter,
    ({ on, touch, record, ignored }) => {
      const add = (entry) => {
        if (ignored(ignore, entry)) return;
        record(entry);
      };
      on('websocket', (ws) => {
        const url = ws.url();
        if (!matches(urlFilter, url)) return;
        touch();
        ws.on('socketerror', (error) => add({ kind: 'websocket', event: 'socketerror', url, error: String(error) }));
        ws.on('close', () => touch());
        if (frame) {
          ws.on('framereceived', ({ payload }) => {
            let flagged;
            try {
              flagged = frame(payload, url);
            } catch (error) {
              add({ kind: 'websocket', event: 'frame', url, payload, error: String((error && error.message) || error) });
              return;
            }
            if (flagged) add({ kind: 'websocket', event: 'frame', url, payload });
          });
        }
      });
      if (!closeCodes) return undefined;

      const name = `__crossTabWebSocketClose${++bindingCount}_${Math.random().toString(36).slice(2)}`;
      const arg = { name, normal: normalCloseCodes };
      const disposables = [];
      const ready = (async () => {
        disposables.push(
          await page.exposeBinding(name, (source, info) => {
            if (!matches(urlFilter, info.url)) return;
            add({ kind: 'websocket', event: 'close', ...info });
          }),
        );
        disposables.push(await page.addInitScript(reportCloseCodes, arg));
        // The document already loaded gets the script now. If it is being
        // replaced, the new one runs the init script instead.
        await page.evaluate(reportCloseCodes, arg).catch(() => {});
      })();
      return {
        ready,
        stop() {
          // Playwright 1.59+ returns disposables; older versions keep the
          // binding, which the stopped watcher then ignores.
          for (const d of disposables) if (d && typeof d.dispose === 'function') d.dispose().catch(() => {});
        },
      };
    },
    { requests: false },
  );
}

function bothMatch(outer, inner) {
  if (!outer) return inner;
  return (url) => matches(outer, url) && matches(inner, url);
}

/**
 * The HTTP and GraphQL watchers at once (and watchWebSockets with the
 * opt-in `websocket` option), with one combined list of entries. A top-level
 * `urlFilter` applies to both, on top of their own. A request that failed
 * with a GraphQL error body is listed once, as the GraphQL entry.
 */
function watchErrors(page, options = {}) {
  const { urlFilter, http: httpOptions = {}, graphql: graphqlOptions = {}, websocket } = options;
  const http = watchFailedRequests(page, { ...httpOptions, urlFilter: bothMatch(urlFilter, httpOptions.urlFilter) });
  const graphql = watchGraphQLErrors(page, {
    ...graphqlOptions,
    urlFilter: bothMatch(urlFilter, graphqlOptions.urlFilter ?? 'graphql'),
  });
  // Opt-in: `websocket: true` or the options for watchWebSockets.
  const ws = websocket
    ? watchWebSockets(page, {
        ...(websocket === true ? {} : websocket),
        urlFilter: bothMatch(urlFilter, websocket === true ? undefined : websocket.urlFilter),
      })
    : undefined;
  const watchers = ws ? [http, graphql, ws] : [http, graphql];
  const combined = () => {
    const graphqlEntries = graphql.entries;
    const covered = new Set(graphqlEntries.map((entry) => requestOf.get(entry)));
    return [
      ...http.entries.filter((entry) => !covered.has(requestOf.get(entry))),
      ...graphqlEntries,
      ...(ws ? ws.entries : []),
    ];
  };
  const flush = async (opts = {}) => {
    checkFlushOptions('watchErrors', opts);
    const stuck = await Promise.all(watchers.map((watcher) => settlers.get(watcher)(opts)));
    reportFlushTimeout('watchErrors', opts.timeout ?? FLUSH_TIMEOUT, [...new Set(stuck.flat())], opts.onFlushTimeout);
    return combined();
  };
  return {
    get entries() {
      return combined();
    },
    get unreadable() {
      return graphql.unreadable;
    },
    ready: ws ? ws.ready : Promise.resolve(),
    flush,
    clear() {
      for (const watcher of watchers) watcher.clear();
    },
    stop() {
      for (const watcher of watchers) watcher.stop();
    },
    async expectNone(opts = {}) {
      await assertNone(page, 'watchErrors', await flush(opts.flush), opts, graphql.unreadable);
    },
  };
}

module.exports = { watchFailedRequests, watchGraphQLErrors, watchWebSockets, watchErrors, describeEntry: describe };
