import type { Page, Request, Response, WebSocket } from '@playwright/test';
import type {
  ErrorEntry, ErrorsShown, ErrorWatcherOptions, FailedRequestOptions, FlushOptions, GraphQLErrorEntry, GraphQLErrorOptions,
  HttpErrorEntry, NetworkErrorEntry, UrlFilter, Watcher, WebSocketErrorEntry, WebSocketOptions,
} from './types';
import { errorMessage } from './errors';

function matches(filter: UrlFilter | undefined, url: string): boolean {
  if (!filter) return true;
  if (typeof filter === 'string') return url.includes(filter);
  if (filter instanceof RegExp) return filter.test(url);
  return Boolean(filter(url));
}

// The request behind each entry, so watchErrors can tell when two watchers recorded the same one.
const requestOf = new WeakMap<object, Request>();

const ABORTED = /ERR_ABORTED|NS_BINDING_ABORTED|cancelled/i;

// Each watcher's flush() without the timeout report, so watchErrors can wait on several and report once.
const settlers = new WeakMap<object, (options?: FlushOptions) => Promise<string[]>>();

const FLUSH_QUIET = 300;
const FLUSH_TIMEOUT = 5000;

/** EventSource streams never finish on their own, so flush() leaves them out unless asked for. */
function ignoredByFlush(request: Request | undefined, { ignore, includeEventSource = false }: FlushOptions): boolean {
  if (!request) return false;
  if (!includeEventSource && request.resourceType() === 'eventsource') return true;
  return Boolean(ignore) && matches(ignore, request.url());
}

function checkFlushOptions(label: string, { onFlushTimeout = 'warn' }: FlushOptions = {}): void {
  if (onFlushTimeout !== 'warn' && onFlushTimeout !== 'throw') {
    throw new TypeError(`${label}: onFlushTimeout must be 'warn' or 'throw', got ${JSON.stringify(onFlushTimeout)}`);
  }
}

/** A flush that ran out of time with requests in flight: 'warn' logs them, 'throw' rejects. */
function reportFlushTimeout(label: string, timeout: number, urls: string[], onFlushTimeout: FlushOptions['onFlushTimeout'] = 'warn'): void {
  if (urls.length === 0) return;
  const message = `${label}: flush() gave up after ${timeout}ms with ${urls.length} request(s) still pending or still starting, so errors after this point may be missed:\n${urls
    .map((url) => `  - ${url}`)
    .join('\n')}\nLeave long-lived requests out with flush({ ignore }) or the watcher's urlFilter.`;
  if (onFlushTimeout === 'throw') throw new Error(message);
  console.warn(message);
}

interface FlushState {
  options: FlushOptions;
  lastActivity: number;
  lastUrl?: string;
}

/** What createWatcher hands to a watcher's attach function. */
interface Hooks<E extends ErrorEntry> {
  on(event: string, handler: (arg: any) => void): void;
  track(promise: Promise<unknown>, request: Request): void;
  touch(request?: Request): void;
  ignored<T extends ErrorEntry>(ignore: ((entry: T) => boolean) | undefined, entry: T): boolean;
  record(entry: E): void;
  unread(entry: GraphQLErrorEntry): void;
}

/**
 * Tracks requests passing urlFilter and response bodies still being parsed, so flush() can wait for
 * quiet. attach may return { ready, stop }: setup flush() waits for first, and cleanup for stop().
 */
function createWatcher<E extends ErrorEntry>(
  page: Page,
  label: string,
  urlFilter: UrlFilter | undefined,
  attach: (hooks: Hooks<E>) => { ready?: Promise<void>; stop?: () => void } | undefined | void,
  { requests = true }: { requests?: boolean } = {},
): Watcher<E> {
  const entries: E[] = [];
  const unreadable: GraphQLErrorEntry[] = [];
  const pending = new Map<Promise<unknown>, Request>(); // body being read -> its request
  const live = new Set<Request>();
  const listeners: [string, (arg: any) => void][] = [];
  // One per running flush(): its own ignore rules and the time of the last activity it cares about.
  const flushes = new Set<FlushState>();
  // Errors thrown by the caller's `ignore` callback. flush() reports them.
  const callbackErrors: { error: unknown; entry: ErrorEntry }[] = [];
  let stopped = false;
  const on = (event: string, handler: (arg: any) => void): void => {
    page.on(event as 'request', handler);
    listeners.push([event, handler]);
  };
  const touch = (request?: Request): void => {
    const now = Date.now();
    for (const f of flushes) {
      if (ignoredByFlush(request, f.options)) continue;
      f.lastActivity = now;
      if (request) f.lastUrl = request.url();
    }
  };
  if (requests) {
    on('request', (request: Request) => {
      if (!matches(urlFilter, request.url())) return;
      live.add(request);
      touch(request);
    });
    const settle = (request: Request) => {
      if (live.delete(request)) touch(request);
    };
    on('requestfinished', settle);
    on('requestfailed', settle);
  }
  const track = (promise: Promise<unknown>, request: Request): void => {
    pending.set(promise, request);
    touch(request);
    promise
      .finally(() => {
        pending.delete(promise);
        touch(request);
      })
      // A rejection here is a bug in the watcher, not news for the page.
      .catch(() => {});
  };
  /** A throwing ignore(entry) keeps the entry, and flush() reports the throw instead of an uncaught error. */
  const ignored = <T extends ErrorEntry>(ignore: ((entry: T) => boolean) | undefined, entry: T): boolean => {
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
      record: (entry: E) => {
        if (stopped) return;
        entries.push(entry);
        touch(requestOf.get(entry));
      },
      unread: (entry: GraphQLErrorEntry) => {
        unreadable.push(entry);
      },
    }) || {};
  const ready = attached.ready || Promise.resolve();
  // A failed setup is reported by flush(); this only keeps it from being unhandled.
  ready.catch(() => {});

  /** Waits like flush(); resolves with the URLs still pending on a timeout. */
  async function settleDown(options: FlushOptions = {}): Promise<string[]> {
    const stuck = await waitQuiet(options);
    throwCallbackErrors();
    return stuck;
  }

  async function waitQuiet(options: FlushOptions = {}): Promise<string[]> {
    await ready.catch((error: unknown) => {
      throw new Error(`${label}: setup failed: ${errorMessage(error)}`, { cause: error });
    });
    const { quiet = FLUSH_QUIET, timeout = FLUSH_TIMEOUT } = options;
    const state: FlushState = { options, lastActivity: Date.now() };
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
          // Nothing in flight, but requests kept starting (a poll), so the page never went quiet.
          if (!state.lastUrl) return [];
          return [`${state.lastUrl} (finished, but requests kept the page from going quiet for ${quiet}ms)`];
        }
        // A real timer: Playwright delivers page events through the event loop, which microtasks would starve.
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    } finally {
      flushes.delete(state);
    }
  }

  function throwCallbackErrors(): void {
    if (callbackErrors.length === 0) return;
    const [{ error, entry }] = callbackErrors;
    const more = callbackErrors.length > 1 ? ` (and ${callbackErrors.length - 1} more)` : '';
    callbackErrors.length = 0;
    throw new Error(
      `${label}: the ignore callback threw on ${describe(entry)}: ${errorMessage(error)}${more}. The entry was kept.`,
      { cause: error },
    );
  }

  const watcher: Watcher<E> = {
    get entries() {
      return entries.slice();
    },
    /** Responses below 400 whose body could not be read, so errors in them could not be checked. */
    get unreadable() {
      return unreadable.slice();
    },
    /** Resolves once the watcher is set up. Only watchWebSockets needs time for that. */
    ready,
    /** Waits for `quiet` ms with nothing watched in flight, up to `timeout`; returns what was recorded. */
    async flush(options: FlushOptions = {}) {
      checkFlushOptions(label, options);
      const stuck = await settleDown(options);
      reportFlushTimeout(label, options.timeout ?? FLUSH_TIMEOUT, stuck, options.onFlushTimeout);
      return watcher.entries;
    },
    clear() {
      entries.length = 0;
      unreadable.length = 0;
      callbackErrors.length = 0;
    },
    stop() {
      stopped = true;
      for (const [event, handler] of listeners) page.off(event as 'request', handler);
      listeners.length = 0;
      if (attached.stop) attached.stop();
    },
    /** Throws if anything was recorded, unless `shown` confirms the UI displays it. */
    async expectNone(options = {}) {
      await assertNone(page, label, await watcher.flush(options.flush), options, watcher.unreadable);
    },
  };
  settlers.set(watcher, settleDown);
  return watcher;
}

/** The entries, or none if `shown` confirms the page displays them. */
export async function unshownErrors<E extends ErrorEntry>(page: Page, list: E[], shown: ErrorsShown | undefined): Promise<E[]> {
  if (list.length === 0 || (shown && (await shown(page, list)))) return [];
  return list;
}

/** One `  - ` line per entry. */
export function describeEntries(list: ErrorEntry[]): string {
  return list.map((entry) => `  - ${describe(entry)}`).join('\n');
}

async function assertNone(
  page: Page,
  label: string,
  list: ErrorEntry[],
  { shown, message }: { shown?: ErrorsShown; message?: string } = {},
  unreadable: GraphQLErrorEntry[] = [],
): Promise<void> {
  if ((await unshownErrors(page, list, shown)).length === 0) return;
  throw new Error(
    `${message || `${label}: ${list.length} error(s) recorded that the UI did not show`}\n${describeEntries(list)}${describeUnreadable(unreadable)}`,
  );
}

function describeUnreadable(unreadable: GraphQLErrorEntry[]): string {
  if (unreadable.length === 0) return '';
  return `\nAlso ${unreadable.length} GraphQL response(s) with an unreadable body, not checked for errors:\n${describeEntries(unreadable)}`;
}

function preview(payload: string | Buffer): string {
  if (typeof payload !== 'string') return `<${payload.length} bytes>`;
  return payload.length > 200 ? `${payload.slice(0, 200)}...` : payload;
}

function describe(entry: ErrorEntry): string {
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

/** Responses of 400 and above, and network failures; aborted requests only with includeAborted. */
export function watchFailedRequests(page: Page, options: FailedRequestOptions = {}): Watcher<HttpErrorEntry | NetworkErrorEntry> {
  const { urlFilter, ignore, includeAborted = false } = options;
  return createWatcher<HttpErrorEntry | NetworkErrorEntry>(page, 'watchFailedRequests', urlFilter, ({ on, record, ignored }) => {
    on('response', (response: Response) => {
      const status = response.status();
      if (status < 400 || !matches(urlFilter, response.url())) return;
      const entry: HttpErrorEntry = { kind: 'http', url: response.url(), method: response.request().method(), status };
      if (ignored(ignore, entry)) return;
      requestOf.set(entry, response.request());
      record(entry);
    });
    on('requestfailed', (request: Request) => {
      if (!matches(urlFilter, request.url())) return;
      const failure = (request.failure() && request.failure()!.errorText) || 'failed';
      if (!includeAborted && ABORTED.test(failure)) return;
      const entry: NetworkErrorEntry = { kind: 'network', url: request.url(), method: request.method(), failure };
      if (ignored(ignore, entry)) return;
      requestOf.set(entry, request);
      record(entry);
    });
  });
}

function operationNameOf(request: Request): string | undefined {
  try {
    const body = request.postDataJSON();
    if (Array.isArray(body)) return body.map((b: any) => b && b.operationName).filter(Boolean).join(',');
    return body && body.operationName;
  } catch {
    return undefined;
  }
}

/**
 * GraphQL responses with a non-empty errors array, whatever the status; batches item by item.
 * An unreadable body is an error at 400 and above, and kept aside as unreadable below that.
 */
export function watchGraphQLErrors(page: Page, options: GraphQLErrorOptions = {}): Watcher<GraphQLErrorEntry> {
  const { urlFilter = 'graphql', ignore } = options;
  return createWatcher<GraphQLErrorEntry>(page, 'watchGraphQLErrors', urlFilter, ({ on, track, record, unread, ignored }) => {
    on('response', (response: Response) => {
      if (!matches(urlFilter, response.url())) return;
      const type = response.headers()['content-type'] || '';
      if (!type.includes('json')) return;
      const status = response.status();
      const base = () => ({
        kind: 'graphql' as const,
        url: response.url(),
        status,
        operationName: operationNameOf(response.request()),
      });
      track(
        response.json().then(
          (body: any) => {
            const results = Array.isArray(body) ? body : [body];
            for (const result of results) {
              if (!result || !Array.isArray(result.errors) || result.errors.length === 0) continue;
              const entry: GraphQLErrorEntry = { ...base(), errors: result.errors };
              if (ignored(ignore, entry)) continue;
              requestOf.set(entry, response.request());
              record(entry);
            }
          },
          (error: unknown) => {
            // The body is gone or not JSON: a failing status is an error on its own, a lower one
            // might have carried errors, so it is kept aside as unreadable.
            const reason = errorMessage(error).split('\n')[0];
            const entry: GraphQLErrorEntry = { ...base(), bodyUnavailable: true, errors: [{ message: `body unavailable: ${reason}` }] };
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
 * Runs in the page, serialized by Playwright, so it must stay self-contained: wraps WebSocket to
 * report abnormal close codes, which Playwright's own WebSocket object does not expose.
 */
function reportCloseCodes({ name, normal }: { name: string; normal: number[] }): void {
  const Native = window.WebSocket;
  const installed = `${name}Installed`;
  const w = window as unknown as Record<string, any>;
  if (typeof Native !== 'function' || w[installed]) return;
  w[installed] = true;
  class Watched extends Native {
    constructor(...args: ConstructorParameters<typeof WebSocket>) {
      super(...args);
      this.addEventListener('close', (event) => {
        if (normal.includes(event.code)) return;
        try {
          Promise.resolve(
            w[name]({ url: this.url, code: event.code, reason: event.reason, wasClean: event.wasClean }),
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
 * Failed connections, abnormal close codes and frames that `frame` flags, for sockets opened after
 * the watcher starts. Close codes need a page script: await `ready` before the sockets open.
 */
export function watchWebSockets(page: Page, options: WebSocketOptions = {}): Watcher<WebSocketErrorEntry> {
  const { urlFilter, ignore, frame, closeCodes = true, normalCloseCodes = [1000, 1001, 1005] } = options;
  return createWatcher<WebSocketErrorEntry>(
    page,
    'watchWebSockets',
    urlFilter,
    ({ on, touch, record, ignored }) => {
      const add = (entry: WebSocketErrorEntry) => {
        if (ignored(ignore, entry)) return;
        record(entry);
      };
      on('websocket', (ws: WebSocket) => {
        const url = ws.url();
        if (!matches(urlFilter, url)) return;
        touch();
        ws.on('socketerror', (error: string) => add({ kind: 'websocket', event: 'socketerror', url, error: String(error) }));
        ws.on('close', () => touch());
        if (frame) {
          ws.on('framereceived', ({ payload }) => {
            let flagged: boolean;
            try {
              flagged = frame(payload, url);
            } catch (error) {
              add({ kind: 'websocket', event: 'frame', url, payload, error: errorMessage(error) });
              return;
            }
            if (flagged) add({ kind: 'websocket', event: 'frame', url, payload });
          });
        }
      });
      if (!closeCodes) return undefined;

      const name = `__crossTabWebSocketClose${++bindingCount}_${Math.random().toString(36).slice(2)}`;
      const arg = { name, normal: normalCloseCodes };
      const disposables: unknown[] = [];
      const ready = (async () => {
        disposables.push(
          await page.exposeBinding(name, (source, info: { url: string; code: number; reason: string; wasClean: boolean }) => {
            if (!matches(urlFilter, info.url)) return;
            add({ kind: 'websocket', event: 'close', ...info });
          }),
        );
        disposables.push(await page.addInitScript(reportCloseCodes, arg));
        // The loaded document gets the script now; one replacing it runs the init script instead.
        await page.evaluate(reportCloseCodes, arg).catch(() => {});
      })();
      return {
        ready,
        stop() {
          // Playwright 1.59+ returns disposables; older versions keep the binding, which a stopped watcher ignores.
          for (const d of disposables as any[]) if (d && typeof d.dispose === 'function') d.dispose().catch(() => {});
        },
      };
    },
    { requests: false },
  );
}

function bothMatch(outer: UrlFilter | undefined, inner: UrlFilter | undefined): UrlFilter | undefined {
  if (!outer) return inner;
  return (url: string) => matches(outer, url) && matches(inner, url);
}

/**
 * The HTTP and GraphQL watchers, plus WebSockets with `websocket`, as one list. A request that
 * failed with a GraphQL error body is listed once, as the GraphQL entry.
 */
export function watchErrors(page: Page, options: ErrorWatcherOptions = {}): Watcher {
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
  const watchers: Watcher<any>[] = ws ? [http, graphql, ws] : [http, graphql];
  const combined = (): ErrorEntry[] => {
    const graphqlEntries = graphql.entries;
    const covered = new Set(graphqlEntries.map((entry) => requestOf.get(entry)));
    return [
      ...http.entries.filter((entry) => !covered.has(requestOf.get(entry))),
      ...graphqlEntries,
      ...(ws ? ws.entries : []),
    ];
  };
  const flush = async (opts: FlushOptions = {}) => {
    checkFlushOptions('watchErrors', opts);
    const stuck = await Promise.all(watchers.map((watcher) => settlers.get(watcher)!(opts)));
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
    async expectNone(opts: Parameters<Watcher['expectNone']>[0] = {}) {
      await assertNone(page, 'watchErrors', await flush(opts.flush), opts, graphql.unreadable);
    },
  };
}

