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

const FLUSH_QUIET = 300;
const FLUSH_TIMEOUT = 5000;

/**
 * Shared plumbing: tracks the requests the watcher cares about (those that
 * pass `urlFilter`) so `flush()` can wait for the page to go quiet, and the
 * response bodies that are still being parsed.
 */
function createWatcher(page, label, urlFilter, attach) {
  const entries = [];
  const unreadable = [];
  const pending = new Set();
  const live = new Set();
  const listeners = [];
  let lastActivity = 0;
  const on = (event, handler) => {
    page.on(event, handler);
    listeners.push([event, handler]);
  };
  const touch = () => {
    lastActivity = Date.now();
  };
  on('request', (request) => {
    if (!matches(urlFilter, request.url())) return;
    live.add(request);
    touch();
  });
  const settle = (request) => {
    if (live.delete(request)) touch();
  };
  on('requestfinished', settle);
  on('requestfailed', settle);
  const track = (promise) => {
    pending.add(promise);
    touch();
    promise.finally(() => {
      pending.delete(promise);
      touch();
    });
  };
  attach({ on, track, record: (entry) => entries.push(entry), unread: (entry) => unreadable.push(entry) });

  const watcher = {
    get entries() {
      return entries.slice();
    },
    /** Responses below 400 whose body could not be read, so errors in them could not be checked. */
    get unreadable() {
      return unreadable.slice();
    },
    /**
     * Waits until the page has gone `quiet` ms without starting or finishing
     * a watched request, with nothing in flight and every response body read.
     * Gives up after `timeout` ms and returns what was recorded by then.
     */
    async flush({ quiet = FLUSH_QUIET, timeout = FLUSH_TIMEOUT } = {}) {
      const start = Date.now();
      const deadline = start + timeout;
      for (;;) {
        const now = Date.now();
        const idle = live.size === 0 && pending.size === 0;
        if (idle && now - Math.max(start, lastActivity) >= quiet) break;
        if (now >= deadline) break;
        // A real timer, not a microtask: Playwright delivers page events
        // through the event loop, so a loop of resolved promises would starve it.
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      return watcher.entries;
    },
    clear() {
      entries.length = 0;
      unreadable.length = 0;
    },
    stop() {
      for (const [event, handler] of listeners) page.off(event, handler);
      listeners.length = 0;
    },
    /**
     * Throws if anything was recorded. Pass `shown` to accept errors the UI
     * displayed: it gets (page, entries) and returns true when they are visible.
     */
    async expectNone(options = {}) {
      await assertNone(page, label, await watcher.flush(options.flush), options, watcher.unreadable);
    },
  };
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

function describe(entry) {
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
  return createWatcher(page, 'watchFailedRequests', urlFilter, ({ on, record }) => {
    on('response', (response) => {
      const status = response.status();
      if (status < 400 || !matches(urlFilter, response.url())) return;
      const entry = { kind: 'http', url: response.url(), method: response.request().method(), status };
      if (ignore && ignore(entry)) return;
      requestOf.set(entry, response.request());
      record(entry);
    });
    on('requestfailed', (request) => {
      if (!matches(urlFilter, request.url())) return;
      const failure = (request.failure() && request.failure().errorText) || 'failed';
      if (!includeAborted && ABORTED.test(failure)) return;
      const entry = { kind: 'network', url: request.url(), method: request.method(), failure };
      if (ignore && ignore(entry)) return;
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
  return createWatcher(page, 'watchGraphQLErrors', urlFilter, ({ on, track, record, unread }) => {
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
              if (ignore && ignore(entry)) continue;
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
            if (ignore && ignore(entry)) return;
            requestOf.set(entry, response.request());
            if (status >= 400) record(entry);
            else unread(entry);
          },
        ),
      );
    });
  });
}

function bothMatch(outer, inner) {
  if (!outer) return inner;
  return (url) => matches(outer, url) && matches(inner, url);
}

/**
 * Both watchers at once, with one combined list of entries. A top-level
 * `urlFilter` applies to both, on top of their own. A request that failed
 * with a GraphQL error body is listed once, as the GraphQL entry.
 */
function watchErrors(page, options = {}) {
  const { urlFilter, http: httpOptions = {}, graphql: graphqlOptions = {} } = options;
  const http = watchFailedRequests(page, { ...httpOptions, urlFilter: bothMatch(urlFilter, httpOptions.urlFilter) });
  const graphql = watchGraphQLErrors(page, {
    ...graphqlOptions,
    urlFilter: bothMatch(urlFilter, graphqlOptions.urlFilter ?? 'graphql'),
  });
  const combined = () => {
    const graphqlEntries = graphql.entries;
    const covered = new Set(graphqlEntries.map((entry) => requestOf.get(entry)));
    return [...http.entries.filter((entry) => !covered.has(requestOf.get(entry))), ...graphqlEntries];
  };
  const flush = async (opts) => {
    await Promise.all([http.flush(opts), graphql.flush(opts)]);
    return combined();
  };
  return {
    get entries() {
      return combined();
    },
    get unreadable() {
      return graphql.unreadable;
    },
    flush,
    clear() {
      http.clear();
      graphql.clear();
    },
    stop() {
      http.stop();
      graphql.stop();
    },
    async expectNone(opts = {}) {
      await assertNone(page, 'watchErrors', await flush(opts.flush), opts, graphql.unreadable);
    },
  };
}

module.exports = { watchFailedRequests, watchGraphQLErrors, watchErrors, describeEntry: describe };
