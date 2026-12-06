// ESM entry point. It re-exports the CommonJS build, so `import` and `require` share one copy of
// the helpers (and one `test` object). Each type is spelled through cjs so the declarations need no other package.
import cjs from './index.js';

export const test: typeof cjs.test = cjs.test;
export const expect: typeof cjs.expect = cjs.expect;
export const withTabs: typeof cjs.withTabs = cjs.withTabs;
export const createTabs: typeof cjs.createTabs = cjs.createTabs;
export const focus: typeof cjs.focus = cjs.focus;
export const expectEventually: typeof cjs.expectEventually = cjs.expectEventually;
export const watchFailedRequests: typeof cjs.watchFailedRequests = cjs.watchFailedRequests;
export const watchGraphQLErrors: typeof cjs.watchGraphQLErrors = cjs.watchGraphQLErrors;
export const watchWebSockets: typeof cjs.watchWebSockets = cjs.watchWebSockets;
export const watchErrors: typeof cjs.watchErrors = cjs.watchErrors;
export const contextSwitchPropagates: typeof cjs.contextSwitchPropagates = cjs.contextSwitchPropagates;
export const roleChangePropagates: typeof cjs.roleChangePropagates = cjs.roleChangePropagates;
export const logoutPropagates: typeof cjs.logoutPropagates = cjs.logoutPropagates;

export default cjs;
export type * from './types.js';
