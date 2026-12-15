'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { httpError, mockCore, mockGithub, sourceCheckout, context, env } = require('./helpers');
const { DASHBOARD_MARKER } = require('../src/dashboard');
const main = require('../src/main');

const W = '.github/workflows';
const T = 'workflow-templates';
// The calls that write an issue; listIssues only reads.
const issueCalls = (github) => github.calls.map((call) => call.name).filter((name) => /^(create|update)Issue$/.test(name));

async function run(t, { source, github, ...overrides }) {
  const core = mockCore();
  const result = await main({ github, context, core, env: env(sourceCheckout(t, source), { SYNC_DASHBOARD: 'true', ...overrides }), wait: async () => {} });
  return { result, core, github };
}

// The row of the table that names the file, or undefined.
const row = (body, file) => body.split('\n').find((line) => line.startsWith('|') && line.includes(`\`${file}\``));

const SOURCE = {
  [`${W}/codeql.yml`]: 'name: CodeQL\n',
  [`${W}/zizmor.yml`]: 'name: Audit\n',
  [`${T}/go.yml`]: 'name: Go\non:\n  push:\n    branches: [$default-branch]\n',
  [`${T}/go.properties.json`]: JSON.stringify({ name: 'Go Tests', description: 'Check the Go |\n\n  \r\n modules, \\| all of them.', filePatterns: ['^go\\.(mod|work)$'] }),
  [`${T}/typescript.yml`]: 'name: TypeScript\n',
  [`${T}/typescript.properties.json`]: JSON.stringify({ name: 'TypeScript Tests', filePatterns: ['^package\\.json$', '(['] }),
  [`${T}/oxfmt.yml`]: 'name: oxfmt\n',
};

test('without the dashboard input, no issue is read or written', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: Old\n' } });
  const { result } = await run(t, { github, source: SOURCE, SYNC_DASHBOARD: '' });
  assert.equal(result, 'created');
  assert.deepEqual(issueCalls(github), []);
  assert.equal(github.calls.some((call) => call.name === 'listIssues'), false);
});

test('an up-to-date repository gets a dashboard of its workflows and its optional templates', async (t) => {
  const github = mockGithub({
    files: {
      [`${W}/codeql.yml`]: 'name: CodeQL\n',
      [`${W}/zizmor.yml`]: 'name: Audit\n',
      [`${W}/go.yml`]: 'name: Go\non:\n  push:\n    branches: [main]\n',
      [`${W}/own.yml`]: 'name: Own\n',
      'go.mod': 'module x\n',
      'package.json': '{}\n',
    },
  });
  const { result, core } = await run(t, { github, source: SOURCE });
  assert.equal(result, 'up-to-date');
  assert.deepEqual(core.warnings, []);
  assert.deepEqual(issueCalls(github), ['createIssue']);
  const [issue] = github.issues;
  assert.equal(issue.title, 'Workflow Sync Dashboard');
  assert.ok(issue.body.endsWith(DASHBOARD_MARKER));
  assert.match(issue.body, /✅ Nothing to sync: `main` matches the source\./);
  assert.match(row(issue.body, `codeql.yml`), /✅ Up to date/);
  assert.match(issue.body, /Enrolled in 1 of 3; 1 more looks relevant here\./);
  assert.match(row(issue.body, `go.yml`), /^\| \*\*Go Tests\*\*<br>Check the Go \\\| modules, \\\\\\\| all of them\. \| .* \| ✅ Up to date \|$/);
  // A pattern that isn't a regular expression matches nothing, and the others still do.
  assert.match(row(issue.body, `typescript.yml`), /💡 Not enrolled, but this repository has `package\.json`/);
  // No properties: named by its file name.
  assert.match(row(issue.body, `oxfmt.yml`), /^\| `oxfmt\.yml` \| .* \| Not enrolled \|$/);
  // Enrolled, then suggested, then the rest.
  const order = ['go', 'typescript', 'oxfmt'].map((name) => issue.body.indexOf(row(issue.body, `${name}.yml`)));
  assert.deepEqual([...order].sort((a, b) => a - b), order);
  assert.match(issue.body, /Only this repository has these, so the sync never touches them: `own\.yml`\./);
  assert.doesNotMatch(issue.body, /actions\/runs/);

  // Nothing changed, so the next run doesn't edit it.
  github.calls.length = 0;
  await run(t, { github, source: SOURCE });
  assert.deepEqual(issueCalls(github), []);
  assert.equal(github.issues.length, 1);
});

test('the dashboard shows what the open pull request updates, adds and removes, and how it merges', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: Old\n', [`${W}/retired.yml`]: 'name: Retired\n' } });
  const { result } = await run(t, { github, source: SOURCE, SYNC_ADD: 'true', SYNC_AUTO_MERGE: 'squash', SYNC_REMOVE: 'retired.yml' });
  assert.equal(result, 'created');
  const { body } = github.issues[0];
  const pull = '[#1](https://github.com/acme/app/pull/1)';
  assert.ok(body.includes(`🔄 ${pull} updates 1 file, adds 1 and removes 1 retired workflow. What it adds would run here for the first time, so a person reviews and merges it.`));
  assert.ok(row(body, `codeql.yml`).includes(`🔄 Updated in ${pull}`));
  assert.ok(row(body, `zizmor.yml`).includes(`➕ Added in ${pull}`));
  assert.ok(row(body, `retired.yml`).includes(`🗑️ Removed in ${pull}`));
  assert.doesNotMatch(body, /Not synced/);
  assert.match(body, /Enrolled in 0 of 3\./);

  // Once it merges and the sync closes nothing, the dashboard says so.
  github.refs.set('main', github.refs.get('sync/workflows'));
  github.pulls[0].state = 'closed';
  github.calls.length = 0;
  assert.equal((await run(t, { github, source: SOURCE, SYNC_ADD: 'true', SYNC_AUTO_MERGE: 'squash', SYNC_REMOVE: 'retired.yml' })).result, 'up-to-date');
  assert.deepEqual(issueCalls(github), ['updateIssue']);
  assert.match(github.issues[0].body, /✅ Nothing to sync/);
  assert.doesNotMatch(github.issues[0].body, /Retired workflows/);
});

test('a pull request that only updates says it merges itself', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: Old\n' } });
  await run(t, { github, source: SOURCE, SYNC_AUTO_MERGE: 'squash' });
  assert.match(github.issues[0].body, /\) updates 1 file\. It merges itself once the checks and reviews the default branch requires pass\./);
  assert.match(row(github.issues[0].body, `zizmor.yml`), /Not here, and not added/);
});

test('held-back, whitespace-only, excluded and skipped copies each say why', async (t) => {
  const source = {
    [`${W}/codeql.yml`]: 'steps:\n  - uses: actions/checkout@v7.0.1\n',
    [`${W}/zizmor.yml`]: 'name:  Audit\n',
    [`${W}/excluded.yml`]: 'name: Excluded\n',
    [`${T}/scan.yml`]: 'on:\n  push:\n    branches: [ $protected-branches ]\n',
  };
  const github = mockGithub({
    files: {
      [`${W}/codeql.yml`]: 'steps:\n  - uses: actions/checkout@v7.0.0\n',
      [`${W}/zizmor.yml`]: 'name: Audit\n',
      [`${W}/excluded.yml`]: 'name: Mine\n',
      [`${W}/scan.yml`]: 'on: push\n',
    },
  });
  const { result } = await run(t, { github, source, SYNC_IGNORE_VERSIONS: 'true', SYNC_EXCLUDE: 'excluded.yml' });
  assert.equal(result, 'up-to-date');
  const { body } = github.issues[0];
  assert.match(body, /apart from 2 copies held back below/);
  assert.match(row(body, `codeql.yml`), /⏸️ Differs only in the versions it references, which Renovate updates/);
  assert.match(row(body, `zizmor.yml`), /✅ Up to date; differs only in whitespace/);
  assert.match(row(body, `excluded.yml`), /🚫 Excluded/);
  assert.match(row(body, `scan.yml`), /⚠️ Skipped/);
  assert.match(body, /Enrolled in 1 of 1\./);
});

test('the other files the sync manages have a table of their own', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n', '.github/egress-firewall.yaml': 'mode: log\n' } });
  await run(t, { github, source: { ...SOURCE, '.github/egress-firewall.yaml': 'mode: log\n' }, SYNC_FILES: '.github/egress-firewall.yaml, .github/missing.yaml' });
  const { body } = github.issues[0];
  assert.match(body, /## Other files/);
  assert.match(row(body, '.github/egress-firewall.yaml'), /✅ Up to date/);
  assert.match(row(body, '.github/missing.yaml'), /⚠️ The source doesn't have it/);
});

test('the dashboard is found on a later page, and only one an app opened counts', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n' } });
  for (let number = 1; number <= 100; number++) github.issues.push({ number, title: 'Bug', body: 'x', state: 'open', user: { login: 'someone', type: 'User' } });
  // A person's issue that quotes the marker, and a pull request, are not the dashboard.
  github.issues.push({ number: 101, title: 'Copied', body: DASHBOARD_MARKER, state: 'open', user: { login: 'someone', type: 'User' } });
  github.issues.push({ number: 102, title: 'PR', body: DASHBOARD_MARKER, state: 'open', pull_request: {}, user: { login: 'sync-app[bot]', type: 'Bot' } });
  github.issues.push({ number: 103, title: 'Old title', body: `old\n${DASHBOARD_MARKER}`, state: 'open', user: { login: 'sync-app[bot]', type: 'Bot' }, html_url: 'u' });
  await run(t, { github, source: SOURCE, SYNC_DASHBOARD_TITLE: 'Sync Dashboard' });
  assert.deepEqual(issueCalls(github), ['updateIssue']);
  assert.deepEqual(github.calls.filter((call) => call.name === 'listIssues').map((call) => call.page), [1, 2]);
  const dashboard = github.issues.find((issue) => issue.number === 103);
  assert.equal(dashboard.title, 'Sync Dashboard');
  assert.match(dashboard.body, /## Optional templates/);
  assert.equal(github.issues.find((issue) => issue.number === 101).body, DASHBOARD_MARKER);
});

test('a dry run logs the dashboard and writes no issue', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: Old\n' } });
  const { result, core } = await run(t, { github, source: SOURCE, SYNC_DRY_RUN: 'true' });
  assert.equal(result, 'dry-run');
  assert.deepEqual(issueCalls(github), []);
  const log = core.logs.find((line) => line.startsWith('Dry run: the dashboard'));
  assert.match(log, /🔄 Dry run: the sync pull request updates 1 file\./);
});

test('a dashboard GitHub refuses is a warning, and the sync still succeeds', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: Old\n' } });
  github.issueError = httpError(403, 'Resource not accessible by integration');
  const { result, core } = await run(t, { github, source: SOURCE });
  assert.equal(result, 'created');
  assert.deepEqual(core.failed, []);
  assert.match(core.warnings.at(-1), /Couldn't update the dashboard: Resource not accessible by integration.*The dashboard token, or github-token without one, needs issues write/);
  assert.equal(core.outputs['pull-request-number'], '1');
});

test('the source itself gets no dashboard, and dashboard-title is one line', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n' } });
  assert.equal((await run(t, { github, source: SOURCE, SYNC_SOURCE_REPOSITORY: 'acme/app' })).result, 'skipped');
  assert.equal(github.calls.some((call) => call.name === 'listIssues'), false);
  const { core } = await run(t, { github, source: SOURCE, SYNC_DASHBOARD_TITLE: 'a\nb' });
  assert.match(core.failed[0], /dashboard-title must be a single line/);
});

test('with dashboard-token, the issue is written with that token, and the repository read with the other', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n', 'go.mod': '' } });
  github.issueError = httpError(403, 'Resource not accessible by integration');
  const dashboard = mockGithub();
  const tokens = [];
  const getOctokit = (token) => {
    tokens.push(token);
    return dashboard;
  };
  const core = mockCore();
  const result = await main({ github, context, core, getOctokit, env: env(sourceCheckout(t, SOURCE), { SYNC_DASHBOARD: 'true', SYNC_DASHBOARD_TOKEN: 'issues-token' }), wait: async () => {} });
  assert.equal(result, 'up-to-date');
  assert.deepEqual(core.warnings, []);
  assert.deepEqual(tokens, ['issues-token']);
  assert.equal(github.issues.length, 0);
  // The root listing came from the sync's token: go.mod suggests the Go template.
  assert.match(dashboard.issues[0].body, /💡 Not enrolled, but this repository has `go\.mod`/);
});

const LABELED = { SYNC_DASHBOARD_LABELS: 'maintenance', SYNC_DASHBOARD_TYPE: 'Dashboard' };
const callNames = (github) => github.calls.map((call) => call.name);

test('the dashboard gets the label and the issue type, once, where the repository has them', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n' }, labels: ['maintenance'], issueTypes: ['Bug', 'Dashboard'] });
  const { core } = await run(t, { github, source: SOURCE, ...LABELED });
  assert.deepEqual(core.warnings, []);
  const [issue] = github.issues;
  assert.deepEqual(issue.labels.map((label) => label.name), ['maintenance']);
  assert.equal(issue.type.name, 'Dashboard');
  assert.deepEqual(github.calls.find((call) => call.name === 'setIssueType'), { name: 'setIssueType', issueId: issue.node_id, issueTypeId: 'IT_Dashboard' });

  // It has both, so the next run neither looks them up nor sets them.
  github.calls.length = 0;
  await run(t, { github, source: SOURCE, ...LABELED });
  assert.deepEqual(callNames(github).filter((name) => /Label|IssueType/.test(name)), []);
});

test('a label or an issue type the repository lacks is skipped without a warning', async (t) => {
  for (const issueTypes of [['Bug'], null]) {
    const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n' }, issueTypes });
    const { core } = await run(t, { github, source: SOURCE, ...LABELED });
    assert.deepEqual(core.warnings, []);
    assert.equal(github.issues.length, 1);
    assert.deepEqual(github.issues[0].labels, []);
    assert.equal(github.issues[0].type, null);
    assert.ok(core.logs.includes("The repository has no label maintenance, so the dashboard doesn't get it."));
    assert.ok(core.logs.includes("The repository has no issue type Dashboard, so the dashboard doesn't get it."));
    assert.equal(callNames(github).includes('addLabels'), false);
    assert.equal(callNames(github).includes('setIssueType'), false);
  }
});

test('a label or an issue type taken off the dashboard comes back, and a type matches regardless of case', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n' }, labels: ['maintenance', 'other'], issueTypes: ['Task', 'dashboard'] });
  await run(t, { github, source: SOURCE, ...LABELED });
  const [issue] = github.issues;
  assert.equal(issue.type.name, 'dashboard');
  issue.labels = [{ name: 'other' }];
  issue.type = { id: 'IT_Task', name: 'Task' };
  github.calls.length = 0;
  await run(t, { github, source: SOURCE, ...LABELED });
  assert.deepEqual(callNames(github).filter((name) => /Issue$|addLabels|setIssueType/.test(name)), ['addLabels', 'setIssueType']);
  assert.deepEqual(issue.labels.map((label) => label.name), ['other', 'maintenance']);
  assert.equal(issue.type.name, 'dashboard');
});

test('a label or an issue type GitHub refuses is a warning, and the dashboard is still written', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: Old\n' }, labels: ['maintenance'], issueTypes: ['Dashboard'] });
  github.labelError = httpError(403, 'Resource not accessible by integration');
  github.issueTypeError = new Error('Resource not accessible by integration');
  const { result, core } = await run(t, { github, source: SOURCE, ...LABELED });
  assert.equal(result, 'created');
  assert.deepEqual(core.failed, []);
  assert.equal(github.issues.length, 1);
  assert.match(core.warnings.join('\n'), /Couldn't label the dashboard: Resource not accessible/);
  assert.match(core.warnings.join('\n'), /Couldn't set the dashboard's issue type: Resource not accessible/);
});

test('without dashboard-labels and dashboard-type, no label or issue type is looked up', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n' }, labels: ['maintenance'], issueTypes: ['Dashboard'] });
  await run(t, { github, source: SOURCE });
  assert.deepEqual(callNames(github).filter((name) => /Label|IssueType/.test(name)), []);
  assert.equal(github.issues[0].type, null);
  const { core } = await run(t, { github, source: SOURCE, SYNC_DASHBOARD_LABELS: 'x'.repeat(51) });
  assert.match(core.failed[0], /dashboard-labels lists "x+", which is longer than a label name can be/);
});
