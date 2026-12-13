'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { differOnlyInComments } = require('../src/comments');

const job = (comment = '') => `jobs:\n  audit:\n${comment}    runs-on: ubuntu-latest\n`;

test('a comment line added, removed or reworded is only a comment', () => {
  assert.equal(differOnlyInComments(job(), job('    # Runs zizmor.\n')), true);
  assert.equal(differOnlyInComments(job('    # Runs zizmor.\n'), job('    # Audits the workflows.\n')), true);
  assert.equal(differOnlyInComments('# Old header\non: push\n', 'on: push\n'), true);
});

test('a comment after a value is only a comment, the renovate annotation and a version comment included', () => {
  assert.equal(differOnlyInComments('    timeout-minutes: 5 # short\n', '    timeout-minutes: 5 # shorter\n'), true);
  assert.equal(differOnlyInComments('    timeout-minutes: 5\n', '    timeout-minutes: 5 # short\n'), true);
  assert.equal(differOnlyInComments('  - uses: actions/checkout@v7 # v7.0.0\n', '  - uses: actions/checkout@v7 # v7.0.1\n'), true);
  assert.equal(differOnlyInComments('env:\n  # renovate: datasource=pypi depName=zizmor\n  V: 1\n', 'env:\n  V: 1\n'), true);
  assert.equal(differOnlyInComments('    branches: [main, "release/*"] # a\n', '    branches: [main, "release/*"] # b\n'), true);
});

test('a # that does not start a comment counts', () => {
  assert.equal(differOnlyInComments('  url: https://example.com/#a\n', '  url: https://example.com/#b\n'), false);
  assert.equal(differOnlyInComments('  name: "a # b"\n', '  name: "a # c"\n'), false);
  assert.equal(differOnlyInComments("  name: 'it''s # b'\n", "  name: 'it''s # c'\n"), false);
  assert.equal(differOnlyInComments("  name: Don't # a\n  x: '# b'\n", "  name: Don't # a\n  x: '# c'\n"), false);
});

test('a comment inside a block scalar is part of its text', () => {
  const step = (line) => `    steps:\n      - run: |\n          ${line}\n          echo done\n        shell: bash # a\n`;
  assert.equal(differOnlyInComments(step('# old'), step('# new')), false);
  assert.equal(differOnlyInComments(step('echo hi # old'), step('echo hi # new')), false);
  // The block ends where its indentation does, and comments after it are comments again.
  assert.equal(differOnlyInComments(step('# same'), step('# same').replace('# a', '# b')), true);
  const entry = (line) => `args:\n  - |\n    ${line}\n  - other # a\n`;
  assert.equal(differOnlyInComments(entry('# old'), entry('# new')), false);
  assert.equal(differOnlyInComments(entry('# same'), entry('# same').replace('# a', '# b')), true);
  const folded = (line) => `script: >-\n  ${line}\n`;
  assert.equal(differOnlyInComments(folded('# old'), folded('# new')), false);
});

test('anything else that differs is not only a comment', () => {
  assert.equal(differOnlyInComments(job(), job()), false);
  assert.equal(differOnlyInComments(job('    # Runs zizmor.\n'), job('    # Runs zizmor.\n').replace('ubuntu', 'macos')), false);
  assert.equal(differOnlyInComments('    timeout-minutes: 5 # short\n', '    timeout-minutes: 6 # short\n'), false);
});
