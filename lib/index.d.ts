import type {
  BrowserContext,
  Expect,
  Page,
  PlaywrightTestArgs,
  PlaywrightTestOptions,
  PlaywrightWorkerArgs,
  PlaywrightWorkerOptions,
  TestType,
} from '@playwright/test';

export interface Tabs {
  /** The test's own `page`. */
  a: Page;
  /** A second page in the same BrowserContext. */
  b: Page;
  context: BrowserContext;
  /** Every page opened through this object, `a` and `b` first. */
  readonly all: Page[];
  /** Opens `n` more pages (default 1) in the same context. */
  open(n?: number): Promise<Page[]>;
  /** Brings the page to front and dispatches `visibilitychange` and `focus`. */
  focus(page: Page): Promise<void>;
}

export interface TabsFixtures {
  tabs: Tabs;
}

export const test: TestType<
  PlaywrightTestArgs & PlaywrightTestOptions & TabsFixtures,
  PlaywrightWorkerArgs & PlaywrightWorkerOptions
>;
export const expect: Expect;

/** Adds the `tabs` fixture to an existing (possibly already extended) test. */
export function withTabs<T extends {}, W extends {}>(
  baseTest: TestType<T, W>,
): TestType<T & TabsFixtures, W>;

/** Builds a Tabs object outside the fixture. `first` becomes `a`; `b` is a new page. */
export function createTabs(context: BrowserContext, first?: Page): Promise<Tabs>;

export function focus(page: Page): Promise<void>;

export interface EventuallyOptions {
  /**
   * Default 5000 ms. 0 means "try once": a single attempt, awaited to the
   * end, and no retry.
   */
  timeout?: number;
  /** Delay between attempts. Default 100 ms. */
  interval?: number;
  /** Prefix for the error thrown on timeout. */
  message?: string;
}

export interface EventuallyAttempt {
  /**
   * Aborted, with a TimeoutError, when this attempt is still running as the
   * time runs out and is abandoned. Check it, or pass it to anything that
   * takes a signal, so an abandoned attempt stops instead of running on.
   */
  signal: AbortSignal;
  /**
   * The ms left for this attempt, to pass to waits that take no signal, such
   * as Playwright's own (`click({ timeout })`), so an abandoned attempt cannot
   * act on the page later. 0 with `timeout: 0`, which Playwright reads as no limit.
   */
  timeout: number;
}

/**
 * Calls `fn(page, { signal, timeout })` until it neither throws nor returns `false`.
 * Resolves with its last return value; throws the last failure on timeout.
 * Only `false` means retry: `undefined`, `null`, `0` and `''` count as passed.
 * Each attempt is raced against the time left and abandoned, not cancelled,
 * when it runs out: keep `fn` read-only, or pass it `signal` and `timeout`
 * (the ms left) so an abandoned attempt stops acting on the page.
 */
export function expectEventually<T>(
  page: Page,
  fn: (page: Page, attempt: EventuallyAttempt) => T | Promise<T>,
  options?: EventuallyOptions,
): Promise<T>;

export type UrlFilter = string | RegExp | ((url: string) => boolean);

export interface HttpErrorEntry {
  kind: 'http';
  url: string;
  method: string;
  status: number;
}
export interface NetworkErrorEntry {
  kind: 'network';
  url: string;
  method: string;
  failure: string;
}
export interface GraphQLErrorEntry {
  kind: 'graphql';
  url: string;
  status: number;
  operationName?: string;
  errors: Array<{ message?: string; [key: string]: unknown }>;
  /** Set when the body could not be read; `errors` then holds one "body unavailable" message. */
  bodyUnavailable?: true;
}
/** A WebSocket connection that failed: the handshake was refused or the connection broke. */
export interface WebSocketSocketErrorEntry {
  kind: 'websocket';
  event: 'socketerror';
  url: string;
  error: string;
}
/** A WebSocket closed with a code outside `normalCloseCodes`. */
export interface WebSocketCloseEntry {
  kind: 'websocket';
  event: 'close';
  url: string;
  code: number;
  reason: string;
  wasClean: boolean;
}
/** A received frame that the `frame` predicate flagged, or that made it throw (`error`). */
export interface WebSocketFrameEntry {
  kind: 'websocket';
  event: 'frame';
  url: string;
  payload: string | Buffer;
  error?: string;
}
export type WebSocketErrorEntry = WebSocketSocketErrorEntry | WebSocketCloseEntry | WebSocketFrameEntry;
export type ErrorEntry = HttpErrorEntry | NetworkErrorEntry | GraphQLErrorEntry | WebSocketErrorEntry;

/** Return true when the page visibly shows the recorded errors. */
export type ErrorsShown = (page: Page, entries: ErrorEntry[]) => boolean | Promise<boolean>;

export interface FlushOptions {
  /**
   * How long the page must go without starting or finishing a watched request
   * before flush() returns. Catches requests sent from a timer, effect or
   * debounce after the action resolved. Default 300 ms.
   */
  quiet?: number;
  /** Upper bound on the whole wait. Default 5000 ms. */
  timeout?: number;
  /**
   * Requests not to wait for (a long poll, a stream), by URL. Their errors are
   * still recorded; flush() just does not wait for them to finish.
   */
  ignore?: UrlFilter;
  /** Wait for EventSource (server-sent events) streams too. Default false: they never finish. */
  includeEventSource?: boolean;
  /**
   * What to do when `timeout` runs out with watched requests still in flight:
   * 'warn' (default) logs them with console.warn, 'throw' rejects with them.
   */
  onFlushTimeout?: 'warn' | 'throw';
}

export interface Watcher<E extends ErrorEntry = ErrorEntry> {
  readonly entries: E[];
  /**
   * GraphQL responses with a status below 400 whose body could not be read,
   * so they could not be checked for errors. Always empty for watchFailedRequests.
   */
  readonly unreadable: GraphQLErrorEntry[];
  /**
   * Resolves once the watcher is set up. Only watchWebSockets (and watchErrors
   * with `websocket`) needs time, to install its close-code script: await this
   * before the page opens the sockets you care about.
   */
  readonly ready: Promise<void>;
  /**
   * Waits until no watched request is in flight, every response body is read
   * and the page has been quiet for `quiet` ms, or until `timeout`.
   * Only requests that pass the watcher's `urlFilter` are waited for, and
   * EventSource streams and requests matching `ignore` are not.
   */
  flush(options?: FlushOptions): Promise<E[]>;
  clear(): void;
  stop(): void;
  /** Throws if anything was recorded, unless `shown` confirms the UI displays it. */
  expectNone(options?: { shown?: ErrorsShown; message?: string; flush?: FlushOptions }): Promise<void>;
}

export interface FailedRequestOptions {
  urlFilter?: UrlFilter;
  ignore?: (entry: HttpErrorEntry | NetworkErrorEntry) => boolean;
  /** Record aborted requests (navigation, reload) too. Default false. */
  includeAborted?: boolean;
}
export interface GraphQLErrorOptions {
  /** Default 'graphql' (URL substring). */
  urlFilter?: UrlFilter;
  ignore?: (entry: GraphQLErrorEntry) => boolean;
}

export function watchFailedRequests(
  page: Page,
  options?: FailedRequestOptions,
): Watcher<HttpErrorEntry | NetworkErrorEntry>;
export function watchGraphQLErrors(page: Page, options?: GraphQLErrorOptions): Watcher<GraphQLErrorEntry>;

export interface WebSocketOptions {
  /** Which sockets to watch, by URL. Default: all. */
  urlFilter?: UrlFilter;
  ignore?: (entry: WebSocketErrorEntry) => boolean;
  /** Return true for a received frame that carries an error. Frames are not checked without it. */
  frame?: (payload: string | Buffer, url: string) => boolean;
  /**
   * Record closes with a code outside `normalCloseCodes`. Needs a script in
   * the page (see `ready`). Default true.
   */
  closeCodes?: boolean;
  /** Default [1000, 1001, 1005]: normal closure, going away, no status (a plain `close()`). */
  normalCloseCodes?: number[];
}
/**
 * Records WebSocket trouble: failed connections, closes with an abnormal
 * code, and received frames that `frame` flags. Only sockets opened after the
 * watcher starts are seen; flush() does not wait for open sockets.
 */
export function watchWebSockets(page: Page, options?: WebSocketOptions): Watcher<WebSocketErrorEntry>;

export interface ErrorWatcherOptions {
  /** Applies to every watcher, on top of its own `urlFilter`. */
  urlFilter?: UrlFilter;
  http?: FailedRequestOptions;
  graphql?: GraphQLErrorOptions;
  /** Opt-in: also watch WebSockets, with watchWebSockets' options or `true` for the defaults. */
  websocket?: boolean | WebSocketOptions;
}
/**
 * The HTTP and GraphQL watchers at once, plus WebSockets with `websocket`.
 * A request that failed with a GraphQL error body is
 * listed once, as the GraphQL entry.
 */
export function watchErrors(page: Page, options?: ErrorWatcherOptions): Watcher;

export interface TwoTabs {
  a: Page;
  b: Page;
}

interface WriteCheck<T> {
  /** Write from tab B after the change; throw if the outcome is wrong. */
  writeInB?: (page: Page, expected: T) => unknown | Promise<unknown>;
  /**
   * Return true if tab B displays the errors recorded. Called with the errors
   * from B's refetches after the change, then with those from the write.
   */
  errorsShown?: ErrorsShown;
  /** Options for the watchers on tab B, during its refetches and during the write. */
  errorOptions?: ErrorWatcherOptions;
  /**
   * flush() options for waiting on tab B's refetches (default timeout 2000 ms)
   * and on the write's requests (default timeout 5000 ms).
   */
  flush?: FlushOptions;
  /** How long to wait for each tab to reflect the change. Default 5000 ms. */
  timeout?: number;
}

export interface ContextSwitchOptions<C> extends WriteCheck<C> {
  switchTo: (page: Page, target: C) => unknown | Promise<unknown>;
  currentContext: (page: Page) => C | Promise<C>;
  target: C;
}
export interface RoleChangeOptions<R> extends WriteCheck<R> {
  changeRole: (page: Page, role: R) => unknown | Promise<unknown>;
  currentRole: (page: Page) => R | Promise<R>;
  role: R;
}
/**
 * A write attempted after the logout is usually refused with a 401, and so is
 * tab B's own refetch of the session. Those count as errors like any other:
 * show them (and confirm with `errorsShown`), or leave them out with
 * `errorOptions` (`ignore`), or the scenario fails.
 */
export interface LogoutOptions extends WriteCheck<{ loggedOut: true }> {
  login?: (page: Page) => unknown | Promise<unknown>;
  logout: (page: Page) => unknown | Promise<unknown>;
  /** Must return a boolean; anything else fails the scenario. */
  isLoggedOut: (page: Page) => boolean | Promise<boolean>;
}

export function contextSwitchPropagates<C>(
  tabs: TwoTabs,
  options: ContextSwitchOptions<C>,
): Promise<{ before: C; after: C }>;
export function roleChangePropagates<R>(
  tabs: TwoTabs,
  options: RoleChangeOptions<R>,
): Promise<{ before: R; after: R }>;
export function logoutPropagates(tabs: TwoTabs, options: LogoutOptions): Promise<void>;
