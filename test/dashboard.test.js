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
  // Without go.mod or package.json, only the template without filePatterns is for this repository.
  assert.match(body, /Enrolled in 0 of 1\. 2 more aren't shown, as their filePatterns or conditions don't match this repository\./);
  assert.equal(row(body, 'go.yml'), undefined);
  assert.match(row(body, 'oxfmt.yml'), /\| Not enrolled \|$/);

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

// A template whose .properties.json says which repositories it is for.
const template = (properties) => ({ yml: 'name: T\n', json: JSON.stringify(properties) });
function conditioned(templates) {
  const source = { [`${W}/codeql.yml`]: 'name: CodeQL\n' };
  for (const [name, { yml, json }] of Object.entries(templates)) Object.assign(source, { [`${T}/${name}.yml`]: yml, [`${T}/${name}.properties.json`]: json });
  return source;
}
const properties = (github) => github.calls.filter((call) => call.name === 'getPropertyValues').length;

test("only the templates whose filePatterns and conditions match the repository are shown, and enrolled ones always", async (t) => {
  const source = conditioned({
    // repository_name: one include pattern, regardless of case, and no exclude.
    infra: template({ name: 'Infra', conditions: { repository_name: { include: ['nope', 'AP?'] } } }),
    docs: template({ name: 'Docs', conditions: { repository_name: { include: ['~ALL'], exclude: ['a*'] } } }),
    // repository_property: every include entry, a multi-select by any of its values, and no exclude.
    release: template({
      name: 'Release',
      conditions: { repository_property: { include: [{ name: 'kind', property_values: ['service', 'cli'] }, { name: 'topics', property_values: ['web'] }], exclude: [{ name: 'topics', property_values: ['archived'] }] } },
    }),
    archive: template({ name: 'Archive', conditions: { repository_property: { include: [{ name: 'kind', property_values: ['cli'] }], exclude: [{ name: 'topics', property_values: ['go'] }] } } }),
    // filePatterns and conditions both have to match.
    go: template({ name: 'Go', filePatterns: ['^go\\.mod$'], conditions: { repository_property: { include: [{ name: 'kind', property_values: ['service'] }] } } }),
    ts: template({ name: 'TS', filePatterns: ['^package\\.json$'], conditions: { repository_name: { include: ['app'] } } }),
    // Enrolled, so shown although its conditions don't match.
    web: template({ name: 'Web', conditions: { repository_name: { include: ['other'] } } }),
  });
  const github = mockGithub({
    files: { [`${W}/codeql.yml`]: 'name: CodeQL\n', [`${W}/web.yml`]: 'name: T\n', 'go.mod': '', 'package.json': '{}' },
    properties: { kind: 'cli', topics: ['go', 'web'], empty: null },
  });
  const { core } = await run(t, { github, source });
  assert.deepEqual(core.warnings, []);
  const { body } = github.issues[0];
  assert.match(body, /Enrolled in 1 of 4; 3 more look relevant here\. 3 more aren't shown, as their filePatterns or conditions don't match this repository\./);
  assert.match(row(body, 'web.yml'), /✅ Up to date/);
  assert.match(row(body, 'infra.yml'), /💡 Not enrolled, but this repository matches the template's conditions \|$/);
  assert.match(row(body, 'release.yml'), /💡 Not enrolled, but this repository matches the template's conditions \|$/);
  assert.match(row(body, 'ts.yml'), /💡 Not enrolled, but this repository has `package\.json` and matches the template's conditions \|$/);
  for (const name of ['docs', 'archive', 'go']) assert.equal(row(body, `${name}.yml`), undefined, name);
  assert.equal(properties(github), 1);
});

test("conditions that can't be checked are a warning, and the template is shown as if it had none", async (t) => {
  const source = conditioned({
    id: template({ name: 'Id', conditions: { repository_id: { repository_ids: [1] } } }),
    system: template({ name: 'System', conditions: { repository_property: { include: [{ name: 'visibility', property_values: ['public'], source: 'system' }] } } }),
    loose: template({ name: 'Loose', conditions: { repository_name: { exclude: ['app'] } } }),
    files: template({ name: 'Files', filePatterns: ['^go\\.mod$'], conditions: [] }),
  });
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n' }, properties: {} });
  const { core } = await run(t, { github, source });
  // In the source's order.
  assert.deepEqual(core.warnings, [
    "The conditions of the template files.yml can't be checked, so the dashboard treats it as if it had none: conditions is not an object.",
    "The conditions of the template id.yml can't be checked, so the dashboard treats it as if it had none: only repository_name and repository_property can be checked, not repository_id.",
    "The conditions of the template loose.yml can't be checked, so the dashboard treats it as if it had none: repository_name needs an include list of patterns, and may have an exclude list.",
    "The conditions of the template system.yml can't be checked, so the dashboard treats it as if it had none: only custom properties and the system property language can be checked, not visibility, whose source is system.",
  ]);
  const { body } = github.issues[0];
  for (const name of ['id', 'system', 'loose']) assert.match(row(body, `${name}.yml`), /\| Not enrolled \|$/);
  // Its filePatterns still count: there is no go.mod.
  assert.equal(row(body, 'files.yml'), undefined);
  // Nothing it could check needed the properties.
  assert.equal(properties(github), 0);
});

test('custom properties GitHub refuses leave their templates shown; a repository without any has none', async (t) => {
  const source = conditioned({ release: template({ name: 'Release', conditions: { repository_property: { include: [{ name: 'kind', property_values: ['cli'] }] } } }) });
  const refused = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n' }, properties: { kind: 'cli' } });
  refused.propertiesError = httpError(403, 'Resource not accessible by integration');
  const { core } = await run(t, { github: refused, source });
  assert.equal(core.warnings.length, 1);
  assert.match(core.warnings[0], /^Couldn't read the repository's custom properties for the templates' conditions: Resource not accessible by integration/);
  assert.match(row(refused.issues[0].body, 'release.yml'), /\| Not enrolled \|$/);

  // A repository a user owns: GitHub answers 404, and an include entry can't match.
  const owned = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n' } });
  const { core: second } = await run(t, { github: owned, source });
  assert.deepEqual(second.warnings, []);
  assert.equal(row(owned.issues[0].body, 'release.yml'), undefined);
  assert.match(owned.issues[0].body, /Enrolled in 0 of 0\. 1 more isn't shown, as its filePatterns or conditions don't match this repository\./);

  // Enrolled, so its conditions aren't checked and the properties aren't read.
  const enrolled = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n', [`${W}/release.yml`]: 'name: T\n' } });
  await run(t, { github: enrolled, source });
  assert.equal(properties(enrolled), 0);
  assert.match(row(enrolled.issues[0].body, 'release.yml'), /✅ Up to date/);
});

const LABELED = { SYNC_DASHBOARD_LABELS: 'maintenance', SYNC_DASHBOARD_TYPE: 'Dashboard' };
// The GraphQL requests for the dashboard's labels and issue type.
const meta = (github) => github.calls.filter((call) => ['lookUpIssueMeta', 'decorateIssue'].includes(call.name));

test('the dashboard gets the label and the issue type in one lookup and one mutation, once', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n' }, labels: ['Maintenance', 'other'], issueTypes: ['Bug', 'Dashboard'] });
  const { core } = await run(t, { github, source: SOURCE, ...LABELED });
  assert.deepEqual(core.warnings, []);
  const [issue] = github.issues;
  // GitHub matches label names regardless of case, and the label keeps the repository's spelling.
  assert.deepEqual(issue.labels.map((label) => label.name), ['Maintenance']);
  assert.equal(issue.type.name, 'Dashboard');
  assert.deepEqual(meta(github), [
    { name: 'lookUpIssueMeta', labels: ['maintenance'], types: true },
    { name: 'decorateIssue', issueId: issue.node_id, labelIds: ['LA_Maintenance'], issueTypeId: 'IT_Dashboard' },
  ]);
  assert.ok(core.logs.includes('Labeled the dashboard with Maintenance.'));
  assert.ok(core.logs.includes("Set the dashboard's issue type to Dashboard."));

  // It has both, so the next run asks nothing.
  github.calls.length = 0;
  await run(t, { github, source: SOURCE, ...LABELED });
  assert.deepEqual(meta(github), []);
});

test('a label or an issue type the repository lacks is skipped without a warning or a mutation', async (t) => {
  for (const issueTypes of [['Bug'], null]) {
    const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n' }, issueTypes });
    const { core } = await run(t, { github, source: SOURCE, ...LABELED });
    assert.deepEqual(core.warnings, []);
    assert.equal(github.issues.length, 1);
    assert.deepEqual(github.issues[0].labels, []);
    assert.equal(github.issues[0].type, null);
    assert.ok(core.logs.includes("The repository has no label maintenance, so the dashboard doesn't get it."));
    assert.ok(core.logs.includes("The repository has no issue type Dashboard, so the dashboard doesn't get it."));
    assert.deepEqual(meta(github).map((call) => call.name), ['lookUpIssueMeta']);
  }
});

test('only what the dashboard lacks is looked up and set, so a label or type taken off comes back', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n' }, labels: ['maintenance', 'ci'], issueTypes: ['Task', 'dashboard'] });
  await run(t, { github, source: SOURCE, SYNC_DASHBOARD_LABELS: 'maintenance, ci', SYNC_DASHBOARD_TYPE: 'Dashboard' });
  const [issue] = github.issues;
  assert.equal(issue.type.name, 'dashboard');

  issue.labels = [{ name: 'ci' }];
  github.calls.length = 0;
  await run(t, { github, source: SOURCE, SYNC_DASHBOARD_LABELS: 'maintenance, ci', SYNC_DASHBOARD_TYPE: 'Dashboard' });
  assert.deepEqual(meta(github), [
    { name: 'lookUpIssueMeta', labels: ['maintenance'], types: false },
    { name: 'decorateIssue', issueId: issue.node_id, labelIds: ['LA_maintenance'], issueTypeId: undefined },
  ]);

  issue.type = { id: 'IT_Task', name: 'Task' };
  github.calls.length = 0;
  await run(t, { github, source: SOURCE, SYNC_DASHBOARD_LABELS: 'maintenance, ci', SYNC_DASHBOARD_TYPE: 'Dashboard' });
  assert.deepEqual(meta(github), [
    { name: 'lookUpIssueMeta', labels: [], types: true },
    { name: 'decorateIssue', issueId: issue.node_id, labelIds: undefined, issueTypeId: 'IT_dashboard' },
  ]);
  assert.deepEqual(issue.labels.map((label) => label.name).sort(), ['ci', 'maintenance']);
  assert.equal(issue.type.name, 'dashboard');
});

test('a refused label or issue type is a warning that names which, and the other is still set', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: Old\n' }, labels: ['maintenance'], issueTypes: ['Dashboard'] });
  github.issueTypeError = 'Resource not accessible by integration';
  const { result, core } = await run(t, { github, source: SOURCE, ...LABELED });
  assert.equal(result, 'created');
  assert.deepEqual(core.failed, []);
  assert.deepEqual(core.warnings, ["Couldn't set the dashboard's issue type to Dashboard: Resource not accessible by integration"]);
  assert.deepEqual(github.issues[0].labels.map((label) => label.name), ['maintenance']);

  const other = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: Old\n' }, labels: ['maintenance'], issueTypes: ['Dashboard'] });
  other.issueLabelError = 'Resource not accessible by integration';
  const { core: second } = await run(t, { github: other, source: SOURCE, ...LABELED });
  assert.deepEqual(second.warnings, ["Couldn't label the dashboard with maintenance: Resource not accessible by integration"]);
  assert.equal(other.issues[0].type.name, 'Dashboard');
});

test('a lookup or a mutation that fails outright is a warning, and the dashboard is still written', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: Old\n' }, labels: ['maintenance'], issueTypes: ['Dashboard'] });
  const graphql = github.graphql;
  github.graphql = async (query, variables) => {
    if (/^query/.test(query.trim())) throw new Error('Something went wrong');
    return graphql(query, variables);
  };
  const { result, core } = await run(t, { github, source: SOURCE, ...LABELED });
  assert.equal(result, 'created');
  assert.equal(github.issues.length, 1);
  assert.deepEqual(core.warnings, ["Couldn't look up the dashboard's labels and issue type: Something went wrong"]);

  // A failure without GraphQL errors, such as a network one, fails both.
  const other = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: Old\n' }, labels: ['maintenance'], issueTypes: ['Dashboard'] });
  const otherGraphql = other.graphql;
  other.graphql = async (query, variables) => {
    if (/^mutation/.test(query.trim())) throw new Error('socket hang up');
    return otherGraphql(query, variables);
  };
  const { core: second } = await run(t, { github: other, source: SOURCE, ...LABELED });
  assert.deepEqual(second.warnings, [
    "Couldn't label the dashboard with maintenance: socket hang up",
    "Couldn't set the dashboard's issue type to Dashboard: socket hang up",
  ]);
});

test('without dashboard-labels and dashboard-type, nothing is looked up', async (t) => {
  const github = mockGithub({ files: { [`${W}/codeql.yml`]: 'name: CodeQL\n' }, labels: ['maintenance'], issueTypes: ['Dashboard'] });
  await run(t, { github, source: SOURCE });
  assert.deepEqual(meta(github), []);
  assert.equal(github.issues[0].type, null);
  const { core } = await run(t, { github, source: SOURCE, SYNC_DASHBOARD_LABELS: 'x'.repeat(51) });
  assert.match(core.failed[0], /dashboard-labels lists "x+", which is longer than a label name can be/);
});
