// Run by test/esm.spec.ts in a plain Node process. Exits non-zero if a helper is missing from the
// ESM entry point or is not the same object require() returns.
import { readFileSync } from 'node:fs';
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
  if (byPath[key] !== cjs[key]) problems.push(`namespace import of dist/index.js lacks ${key}`);
}
// Bundler-style interop reads `exports.default ?? exports`, from either entry point.
for (const [entry, exported] of [['import', byName], ['require', cjs]]) {
  if ((exported.default ?? exported).test !== cjs.test) problems.push(`${entry}: exports.default ?? exports lacks test`);
}
// A default import of the CommonJS build resolves to its missing `exports.default` under a bundler.
if (/^import\s+\w+\s+from/m.test(readFileSync(new URL('../../dist/index.mjs', import.meta.url), 'utf8'))) {
  problems.push('dist/index.mjs default-imports the CommonJS build');
}
if (problems.length) {
  console.error(problems.join('\n'));
  process.exit(1);
}
console.log(Object.keys(cjs).sort().join(','));
