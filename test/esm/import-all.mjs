// Run by test/esm.spec.js in a plain Node process. Exits non-zero if any
// helper is missing from the ESM entry points.
import { createRequire } from 'node:module';
import * as byName from 'playwright-cross-tab';
import * as byPath from '../../dist/index.js';
import {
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
} from 'playwright-cross-tab';

const named = {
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
};
const cjs = createRequire(import.meta.url)('playwright-cross-tab');
const problems = [];
for (const key of Object.keys(cjs)) {
  if (named[key] !== cjs[key]) problems.push(`named import ${key} differs from require()`);
  if (byName[key] !== cjs[key]) problems.push(`namespace import of the package lacks ${key}`);
  if (byPath[key] !== cjs[key]) problems.push(`namespace import of lib/index.js lacks ${key}`);
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(Object.keys(cjs).sort().join(','));
