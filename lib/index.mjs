// ESM entry point. It re-exports the CommonJS build, so `import` and
// `require` share one copy of the helpers (and one `test` object).
import cjs from './index.js';

export const {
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
} = cjs;

export default cjs;
