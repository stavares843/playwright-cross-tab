// ESM entry point. It re-exports the CommonJS build by name, so `import` and `require` share one
// copy of the helpers (and one `test` object), and bundlers need no default-export interop.
export {
  test,
  expect,
  withTabs,
  createTabs,
  focus,
  expectEventually,
  watchFailedRequests,
  watchGraphQLErrors,
  watchWebSockets,
  watchErrors,
  contextSwitchPropagates,
  roleChangePropagates,
  logoutPropagates,
} from './index.js';
export type * from './types.js';
