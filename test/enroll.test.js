'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { httpError, mockCore, mockGithub, sourceCheckout, context, env } = require('./helpers');
const main = require('../src/main');

const W = '.github/workflows';
const T = 'workflow-templates';
const HELM = `${W}/helm.yml`;

async function run(t, { source, github, ...overrides }) {
  const core = mockCore();
  const result = await main({ github, context, core, env: env(sourceCheckout(t, source), { SYNC_AUTO_ENROLL: 'true', ...overrides }), wait: async () => {} });
  return { result, core };
}

const forProperty = (name) => ({ repository_property: { include: [{ name, property_values: ['true'] }] } });
// A source with one workflow and the templates, each given by its .properties.json.
function sourceOf(templates, codeql = 'v1\n') {
  const source = { [`${W}/codeql.yml`]: codeql };
  for (const [name, properties] of Object.entries(templates)) {
    source[`${T}/${name}.yml`] = `name: ${name}\nbranch: $default-branch\n`;
    source[`${T}/${name}.properties.json`] = JSON.stringify(properties);
  }
  return source;
}
const SOURCE = sourceOf({ helm: { name: 'Helm', conditions: forProperty('charts') } });
const target = (options = {}) => mockGithub({ files: { [`${W}/codeql.yml`]: 'v1\n' }, properties: { charts: 'true' }, ...options });

test('a template whose conditions match is added in a pull request a person merges', async (t) => {
  const github = target();
  const { result, core } = await run(t, { github, source: SOURCE, SYNC_AUTO_MERGE: 'squash' });
  assert.equal(result, 'created');
  assert.equal(core.outputs.added, '["helm.yml"]');
  assert.equal(core.outputs['auto-merge'], 'withheld');
  assert.equal(github.filesAt('sync/workflows')[HELM], 'name: helm\nbranch: main\n');
  assert.match(github.pulls[0].body, /Enrolls this repository in `helm\.yml`: .* Closing this pull request without merging declines it/);

  // The next run leaves the pull request alone, and once merged there is nothing left to do.
  assert.equal((await run(t, { github, source: SOURCE })).result, 'unchanged');
  github.merge(1);
  assert.equal((await run(t, { github, source: SOURCE })).result, 'up-to-date');
});

test('without auto-enroll, a template whose conditions match is not added', async (t) => {
  const github = target();
  assert.equal((await run(t, { github, source: SOURCE, SYNC_AUTO_ENROLL: '', SYNC_ADD: 'true' })).result, 'up-to-date');
});

test('only explicit conditions enroll, together with filePatterns where a template has both', async (t) => {
  const github = target({ files: { [`${W}/codeql.yml`]: 'v1\n', 'go.mod': '' } });
  const source = sourceOf({
    'patterns-only': { filePatterns: ['^go\\.mod$'] },
    neither: { name: 'Neither' },
    both: { filePatterns: ['^go\\.mod$'], conditions: forProperty('charts') },
    'other-files': { filePatterns: ['^package\\.json$'], conditions: forProperty('charts') },
    'other-property': { filePatterns: ['^go\\.mod$'], conditions: forProperty('docs') },
    excluded: { conditions: forProperty('charts') },
    unchecked: { conditions: { ref_name: { include: ['~ALL'] } } },
  });
  const { core } = await run(t, { github, source, SYNC_EXCLUDE: 'excluded.yml' });
  assert.equal(core.outputs.added, '["both.yml"]');
  assert.equal(core.warnings.length, 1);
  assert.match(core.warnings[0], /unchecked\.yml can't be checked, so it isn't added/);
});

test("a language condition matches the repository's main language, and reads no custom properties", async (t) => {
  const forLanguage = (list, ...values) => ({ repository_property: { [list]: [{ name: 'language', source: 'system', property_values: values }] } });
  const source = sourceOf({
    go: { filePatterns: ['^go\\.mod$'], conditions: forLanguage('include', 'Go') },
    lower: { conditions: forLanguage('include', 'typescript', 'go') },
    typescript: { conditions: forLanguage('include', 'TypeScript') },
    'not-go': { conditions: forLanguage('exclude', 'Go') },
    // A custom property of the same name is another one.
    custom: { conditions: { repository_property: { include: [{ name: 'language', property_values: ['Go'] }] } } },
  });
  const files = { [`${W}/codeql.yml`]: 'v1\n', 'go.mod': '' };
  const { core } = await run(t, { github: target({ files, language: 'Go' }), source });
  assert.equal(core.outputs.added, '["go.yml","lower.yml"]');
  assert.deepEqual(core.warnings, []);

  // An empty repository has no language.
  assert.equal((await run(t, { github: target({ files }), source })).core.outputs.added, '["not-go.yml"]');

  delete source[`${T}/custom.yml`];
  const github = target({ files, language: 'Go' });
  await run(t, { github, source, SYNC_DASHBOARD: 'true' });
  assert.equal(github.calls.some((call) => call.name === 'getPropertyValues'), false);
  // Neither enrolled nor for this repository, so not shown.
  assert.doesNotMatch(github.issues[0].body, /typescript\.yml/);
});

test('closing the pull request declines what it enrolls in, but not updates or other templates', async (t) => {
  const github = target({ properties: { charts: 'true' } });
  const templates = { helm: { conditions: forProperty('charts') }, docs: { conditions: forProperty('docs') } };
  const source = sourceOf(templates, 'v2\n');
  assert.equal((await run(t, { github, source })).core.outputs.changed, '["codeql.yml","helm.yml"]');
  github.close(1);

  const updates = await run(t, { github, source });
  assert.equal(updates.result, 'created');
  assert.equal(updates.core.outputs.changed, '["codeql.yml"]');
  assert.equal(github.filesAt('sync/workflows')[HELM], undefined);

  github.setProperties({ charts: 'true', docs: 'true' });
  assert.equal((await run(t, { github, source })).core.outputs.added, '["docs.yml"]');

  // Still declined after many later pull requests.
  for (let i = 0; i < 100; i++) github.pulls.push({ ...github.pulls[1], number: 100 + i, state: 'closed', body: '' });
  assert.equal((await run(t, { github, source })).result, 'unchanged');
});

test('a copy deleted after the merge is not added again', async (t) => {
  const github = target();
  await run(t, { github, source: SOURCE });
  github.merge(1);
  github.push('main', { [HELM]: null });
  assert.equal((await run(t, { github, source: SOURCE })).result, 'up-to-date');
  assert.equal(github.pulls.length, 1);
});

test('a repository that stops matching keeps its copy, and an open pull request drops the template without declining it', async (t) => {
  const github = target();
  await run(t, { github, source: SOURCE });
  github.setProperties({});
  // Something else is due: the open pull request is rebuilt with that alone.
  assert.equal((await run(t, { github, source: sourceOf({ helm: { conditions: forProperty('charts') } }, 'v2\n') })).result, 'updated');
  assert.equal(github.filesAt('sync/workflows')[HELM], undefined);

  // Matching again brings it back, and with nothing due the sync closes the pull request itself.
  github.setProperties({ charts: 'true' });
  assert.equal((await run(t, { github, source: SOURCE })).core.outputs.added, '["helm.yml"]');
  github.setProperties({});
  assert.equal((await run(t, { github, source: SOURCE })).result, 'closed');
  github.setProperties({ charts: 'true' });
  assert.equal((await run(t, { github, source: SOURCE })).result, 'created');

  github.merge(2);
  github.setProperties({});
  assert.equal((await run(t, { github, source: SOURCE })).result, 'up-to-date');
  assert.ok(github.filesAt('main')[HELM]);
});

test('an open pull request that only holds an addition no longer due is rebuilt', async (t) => {
  const github = target();
  const source = sourceOf({ helm: { conditions: forProperty('charts') } }, 'v2\n');
  await run(t, { github, source });
  github.setProperties({});
  assert.equal((await run(t, { github, source })).result, 'updated');
  assert.equal(github.filesAt('sync/workflows')[HELM], undefined);
  assert.equal((await run(t, { github, source })).result, 'unchanged');
});

test('when the custom properties are refused, nothing new is offered and the open pull request keeps what it offers', async (t) => {
  const github = target();
  github.propertiesError = httpError(500, 'Server Error');
  assert.equal((await run(t, { github, source: SOURCE })).result, 'up-to-date');
  github.propertiesError = null;
  await run(t, { github, source: SOURCE });
  github.propertiesError = httpError(500, 'Server Error');
  assert.equal((await run(t, { github, source: SOURCE })).result, 'unchanged');
});

test('a template added without a copy gets a derived time, and one with $protected-branches is left to a person', async (t) => {
  const github = target();
  const conditions = JSON.stringify({ conditions: forProperty('charts') });
  const source = {
    [`${T}/nightly.yml`]: 'cron: $cron-daily\n',
    [`${T}/nightly.properties.json`]: conditions,
    [`${T}/guarded.yml`]: 'branches: [$protected-branches]\n',
    [`${T}/guarded.properties.json`]: conditions,
  };
  const { core } = await run(t, { github, source });
  assert.equal(core.outputs.added, '["nightly.yml"]');
  assert.match(github.filesAt('sync/workflows')[`${W}/nightly.yml`], /^cron: '\d+ \d+ \* \* \*'\n$/);
  assert.match(core.warnings[0], /guarded\.yml uses \$protected-branches.*Not adding guarded\.yml/);
  assert.equal((await run(t, { github, source })).result, 'unchanged');
});

test('the dashboard shows a template being added, declined, and deleted', async (t) => {
  const github = target();
  const row = () => github.issues[0].body.split('\n').find((line) => line.startsWith('|') && line.includes('`helm.yml`'));
  const sync = () => run(t, { github, source: SOURCE, SYNC_DASHBOARD: 'true' });
  await sync();
  assert.match(row(), /➕ Added in \[#1\]/);
  assert.match(github.issues[0].body, /Enrolled in 0 of 1\. The sync adds one /);
  // The sync and the dashboard check the same properties, read once.
  assert.equal(github.calls.filter((call) => call.name === 'getPropertyValues').length, 1);

  github.close(1);
  await sync();
  assert.match(row(), /Not enrolled: declined by closing \[#1\]/);
  assert.doesNotMatch(github.issues[0].body, /relevant here/);

  github.pulls[0].merged_at = '2026-01-01T00:00:00Z';
  await sync();
  assert.match(row(), /Not enrolled: added in \[#1\]\(.*\), and deleted since/);
});
