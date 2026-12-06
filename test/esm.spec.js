'use strict';

const { execFileSync } = require('node:child_process');
const path = require('node:path');
const { test, expect } = require('@playwright/test');

test('every helper can be imported by name from ESM', () => {
  const output = execFileSync(process.execPath, [path.join(__dirname, 'esm', 'import-all.mjs')], {
    cwd: path.join(__dirname, '..'),
    encoding: 'utf8',
  });
  expect(output.trim().split(',')).toEqual(Object.keys(require('../lib')).sort());
});
