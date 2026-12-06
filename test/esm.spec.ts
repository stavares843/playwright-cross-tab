import { execFileSync } from 'node:child_process';
import * as path from 'node:path';
import { test, expect } from '@playwright/test';

test('every helper can be imported by name from ESM', () => {
  const output = execFileSync(process.execPath, [path.join(__dirname, 'esm', 'import-all.mjs')], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
  });
  expect(output.trim().split(',')).toEqual(Object.keys(require('../dist')).sort());
});
