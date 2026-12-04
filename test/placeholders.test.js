'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { adoptPlaceholders } = require('../src/placeholders');

test('each of two identical lines keeps the value of its own counterpart', () => {
  const template = 'push:\n  branches: [ main, $protected-branches ]\npull_request:\n  branches: [ main, $protected-branches ]\n';
  const deployed = 'push:\n  branches: [ main, v1 ]\npull_request:\n  branches: [ main, v2 ]\n';
  assert.deepEqual(adoptPlaceholders(template, deployed, 'seed'), { content: deployed, adopted: ['$protected-branches'], derived: [] });
});

test('a counterpart is found despite other lines, respacing and another kind of quote', () => {
  const template = "on:\n  schedule:\n    - cron:   '$cron-weekly'   # weekly\n";
  const deployed = 'name: Scan\non:\n  workflow_dispatch:\n  schedule:\n    - cron: "3 4 * * 5" # weekly\n';
  const { content } = adoptPlaceholders(template, deployed, 'seed');
  assert.equal(content, "on:\n  schedule:\n    - cron:   '3 4 * * 5'   # weekly\n");
});

test('a line without a counterpart takes $protected-branches from another line', () => {
  const template = 'a: [ main, $protected-branches ]\nb: [ $protected-branches ]\n';
  const deployed = 'a: [ main, v1, v2 ]\n';
  assert.equal(adoptPlaceholders(template, deployed, 'seed').content, 'a: [ main, v1, v2 ]\nb: [ v1, v2 ]\n');
});

test('a derived time depends on the seed and the occurrence, and is quoted once', () => {
  const template = "- cron: $cron-weekly\n- cron: '$cron-weekly'\n";
  const one = adoptPlaceholders(template, '', 'acme/a/scan.yml');
  assert.deepEqual(one.derived, ['$cron-weekly']);
  const [first, second] = one.content.split('\n');
  assert.match(first, /^- cron: '\d{1,2} \d{1,2} \* \* [0-6]'$/);
  assert.match(second, /^- cron: '\d{1,2} \d{1,2} \* \* [0-6]'$/);
  assert.notEqual(first, second);
  assert.equal(adoptPlaceholders(template, '', 'acme/a/scan.yml').content, one.content);
  assert.notEqual(adoptPlaceholders(template, '', 'acme/b/scan.yml').content, one.content);
});

test('$protected-branches with nothing to adopt is missing', () => {
  assert.deepEqual(adoptPlaceholders('b: [ $protected-branches ]\n', 'b: main\n', 'seed'), { missing: ['$protected-branches'] });
});
