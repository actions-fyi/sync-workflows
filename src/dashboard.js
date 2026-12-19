'use strict';

// The dashboard: one issue in the repository, in the manner of Renovate's Dependency Dashboard,
// that shows where every file the sync manages stands, and which of the source's optional
// workflow templates the repository is enrolled in.
//
// A pull request only exists while something differs, so it can't say what is up to date, what is
// held back, what is excluded, or which templates the repository could add. The dashboard says all
// of that, all the time:
//
// - the state of the sync: nothing to do, or the open pull request and whether it merges itself;
// - every workflow of the source's .github/workflows, which every repository gets: up to date,
//   updated or added in the pull request, held back because it differs only in versions, comments
//   or whitespace, excluded, or skipped;
// - every workflow template that is for this repository, with the name and description of its
//   .properties.json: enrolled, as a repository is when it has a copy, with the copy's state, or
//   not enrolled. A template is for the repository when its filePatterns match a file in the
//   repository's root, as GitHub's own suggestions do, and its conditions match the repository (see
//   conditions.js); one without either is for every repository. One that isn't enrolled but is
//   for the repository by its filePatterns or conditions is marked as suggested. One that is
//   neither enrolled nor for the repository isn't shown, only counted;
// - the other files the sync manages, such as the egress firewall's policy, and the retired
//   workflows it removes;
// - the workflows only the repository has, which the sync never touches.
//
// The issue carries the labels of dashboard-labels and the issue type of dashboard-type, each only
// where the repository has it: a label it lacks would otherwise be created, and an issue type is
// the organization's. They are added when the issue lacks them, on every run, so one a person
// removes comes back; neither input is set by default. Both go through GraphQL; see
// decorateDashboard.
//
// The issue is found by its marker among the repository's open issues opened by an app, so an
// issue a person writes with the marker in it is never taken over. It is opened when there is
// none, so closing it only makes the next run open another; a repository that doesn't want one
// turns the dashboard input off. Its body has nothing that changes from run to run, such as the
// run's link, so it is only edited when what it shows changes, and a person who watches it is
// notified of nothing else. A dry run writes nothing, and logs the body instead.

const { WORKFLOWS, TEMPLATES } = require('./source');
const { conditionsProblem, needsProperties, matchesConditions } = require('./conditions');

const DASHBOARD_MARKER = '<!-- sync-workflows-dashboard -->';
// GitHub rejects an issue body over 65,536 characters; a source with that many workflows would
// need another layout.
const BODY_LIMIT = 65_000;

const HELD = {
  versions: 'Differs only in the versions it references, which Renovate updates',
  comments: 'Differs only in comments, which come with the next change',
  both: 'Differs only in comments and the versions it references, which come with the next change',
};

// Text for a table cell: one line, and no | to end the cell early. A backslash is escaped too, or
// one before a | would escape the escape, and the | would end the cell after all.
function cell(text) {
  const lines = String(text).split(/[\r\n]+/).map((line) => line.trim()).filter(Boolean);
  return lines.join(' ').replace(/[\\|]/g, '\\$&');
}

function code(text) {
  return `\`${String(text).replace(/`/g, "'")}\``;
}

// The state of one file the source offers or the inputs name, from what the run found.
function stateOf(report, inputs, name, origin) {
  if (inputs.exclude.has(name)) return { kind: 'excluded' };
  if (report.skipped.includes(name)) return { kind: 'skipped' };
  const copy = report.copies.find((candidate) => candidate.name === name && (origin === 'file') === (candidate.origin === 'file'));
  if (!copy) return { kind: origin === 'file' && report.unavailable.includes(name) ? 'unavailable' : 'absent' };
  if (report.changes.includes(copy)) return { kind: copy.added ? 'adding' : 'updating', heldBackBy: copy.heldBackBy ?? null };
  if (report.heldBack.includes(copy)) return { kind: 'held', heldBackBy: copy.heldBackBy };
  if (report.whitespaceOnly.includes(name)) return { kind: 'whitespace' };
  return { kind: 'current' };
}

function describeState(state, { pull, origin, inputs }) {
  switch (state.kind) {
    case 'current':
      return '✅ Up to date';
    case 'whitespace':
      return "✅ Up to date; differs only in whitespace, which this repository's formatter sets";
    case 'held':
      return `⏸️ ${HELD[state.heldBackBy]}`;
    case 'updating':
      return `🔄 Updated in ${pull}${state.heldBackBy ? `; differs only in ${state.heldBackBy === 'versions' ? 'versions' : state.heldBackBy === 'comments' ? 'comments' : 'comments and versions'}, which come along` : ''}`;
    case 'adding':
      return `➕ Added in ${pull}`;
    case 'excluded':
      return '🚫 Excluded: never synced or added here';
    case 'skipped':
      return "⚠️ Skipped: a placeholder of the template has no value in this repository's copy; see the run's warnings";
    case 'unavailable':
      return "⚠️ The source doesn't have it";
    case 'absent':
      return origin === 'template' ? 'Not enrolled' : inputs.add ? 'Not here' : 'Not here, and not added: the sync only updates copies this repository has';
    default:
      throw new Error(`Unknown state ${state.kind}`);
  }
}

// The names of the repository's root files that a template's filePatterns match. A pattern that
// isn't a valid regular expression matches nothing.
function suggestedBy(properties, rootFiles) {
  const matches = [];
  for (const pattern of properties.filePatterns ?? []) {
    let regex;
    try {
      regex = new RegExp(pattern);
    } catch {
      continue;
    }
    for (const file of rootFiles) if (regex.test(file) && !matches.includes(file)) matches.push(file);
  }
  return matches;
}

// Whether the template is for this repository, and why it is suggested: { applies, files,
// conditions }. files lists the root files its filePatterns match, or is null without patterns;
// conditions is whether its conditions match, or null without any, or when they can't be checked,
// as when they need the custom properties and those couldn't be read.
function relevance(properties, { rootFiles, repositoryName, customProperties }) {
  const files = properties.filePatterns ? suggestedBy(properties, rootFiles) : null;
  let conditions = null;
  if (properties.conditions !== undefined && !conditionsProblem(properties.conditions) && !(needsProperties(properties.conditions) && !customProperties)) {
    conditions = matchesConditions(properties.conditions, { name: repositoryName, properties: customProperties ?? undefined });
  }
  return { applies: (files === null || files.length > 0) && conditions !== false, files, conditions };
}

function suggestion({ files, conditions }) {
  const has = files?.length ? `has ${files.map(code).join(', ')}` : '';
  const matches = conditions ? "matches the template's conditions" : '';
  return has || matches ? `💡 Not enrolled, but this repository ${[has, matches].filter(Boolean).join(' and ')}` : null;
}

function statusSection(report) {
  const { outcome, defaultBranch } = report;
  const pullRequest = outcome.pullRequest;
  const updates = report.changes.filter((change) => !change.added).length;
  const additions = report.changes.filter((change) => change.added).length;
  const parts = [
    ...(updates ? [`updates ${updates} ${updates === 1 ? 'file' : 'files'}`] : []),
    ...(additions ? [`adds ${additions}`] : []),
    ...(report.removals.length ? [`removes ${report.removals.length} retired ${report.removals.length === 1 ? 'workflow' : 'workflows'}`] : []),
  ];
  if (!parts.length) {
    const held = report.heldBack.length + report.whitespaceOnly.length;
    return held
      ? `✅ Nothing to sync: \`${defaultBranch}\` matches the source, apart from ${held} ${held === 1 ? 'copy' : 'copies'} held back below.`
      : `✅ Nothing to sync: \`${defaultBranch}\` matches the source.`;
  }
  const what = parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : parts[0];
  if (outcome.result === 'dry-run') return `🔄 Dry run: the sync pull request ${what}.`;
  const merge = {
    enabled: ' It merges itself once the checks and reviews the default branch requires pass.',
    withheld: ' What it adds would run here for the first time, so a person reviews and merges it.',
    unavailable: " GitHub didn't turn on auto-merge for it, so a person merges it.",
  }[outcome.autoMerge] ?? '';
  return `🔄 [#${pullRequest.number}](${pullRequest.html_url}) ${what}.${merge}`;
}

// customProperties maps the repository's custom properties to their values; null when they
// weren't read, so conditions that need them can't be checked.
function dashboardBody(report, inputs, { rootFiles = [], templateProperties = new Map(), customProperties = null } = {}) {
  const { sourceRepository, sourceSha, serverUrl, repository } = inputs;
  const sourceUrl = `${serverUrl}/${sourceRepository}`;
  const ref = sourceSha || 'HEAD';
  const at = sourceSha ? ` at [\`${sourceSha.slice(0, 7)}\`](${sourceUrl}/commit/${sourceSha})` : '';
  const pullRequest = report.outcome.pullRequest;
  const pull = pullRequest ? `[#${pullRequest.number}](${pullRequest.html_url})` : 'the sync pull request';
  const sourceLink = (file, text = file) => `[${code(text)}](${sourceUrl}/blob/${ref}/${file})`;
  const out = [];

  out.push(
    `This issue shows how this repository's workflows stand against [${sourceRepository}](${sourceUrl})${at}, and which of its optional workflow templates this repository is enrolled in. Workflow sync rewrites it whenever that changes, so an edit to it doesn't last.`,
    '',
    '## Status',
    '',
    statusSection(report),
  );

  const workflows = [...report.source].filter(([, file]) => file.origin === 'workflow');
  const templates = [...report.source].filter(([, file]) => file.origin === 'template');

  if (workflows.length) {
    out.push('', '## Workflows', '', `Every repository gets these, from ${code(WORKFLOWS)} of the source.`, '', '| Workflow | Status |', '| --- | --- |');
    for (const [name, file] of workflows) {
      out.push(`| ${sourceLink(file.path, name)} | ${cell(describeState(stateOf(report, inputs, name, 'workflow'), { pull, origin: 'workflow', inputs }))} |`);
    }
  }

  if (templates.length) {
    const repositoryName = repository.slice(repository.indexOf('/') + 1);
    const all = templates.map(([name, file]) => {
      const properties = templateProperties.get(name) ?? {};
      const state = stateOf(report, inputs, name, 'template');
      const enrolled = !['absent', 'excluded'].includes(state.kind);
      const fit = enrolled ? { applies: true } : relevance(properties, { rootFiles, repositoryName, customProperties });
      const suggested = state.kind === 'absent' && fit.applies ? suggestion(fit) : null;
      const status = suggested ?? describeState(state, { pull, origin: 'template', inputs });
      const title = properties.name ? `**${properties.name}**` : code(name);
      const description = properties.description ? `<br>${properties.description}` : '';
      return { enrolled, applies: fit.applies, suggested: Boolean(suggested), row: `| ${cell(title + description)} | ${sourceLink(file.path, name)} | ${cell(status)} |` };
    });
    // A template that is neither enrolled nor for this repository isn't shown.
    const rows = all.filter((row) => row.enrolled || row.applies);
    const hidden = all.length - rows.length;
    const enrolled = rows.filter((row) => row.enrolled).length;
    const suggested = rows.filter((row) => row.suggested).length;
    out.push(
      '',
      '## Optional templates',
      '',
      `Enrolled in ${enrolled} of ${rows.length}${suggested ? `; ${suggested} more ${suggested === 1 ? 'looks' : 'look'} relevant here` : ''}.${hidden ? ` ${hidden} more ${hidden === 1 ? "isn't" : "aren't"} shown, as ${hidden === 1 ? 'its' : 'their'} filePatterns or conditions don't match this repository.` : ''} A template from ${code(TEMPLATES)} of the source is for the repositories that pick it, so the sync never adds one: a repository enrolls by adding it from [Actions › New workflow](${serverUrl}/${repository}/actions/new), and from then on the sync keeps its copy up to date. To leave, delete the copy.`,
      '',
      '| Template | Workflow | Status |',
      '| --- | --- | --- |',
      // Enrolled first, then the suggested ones, then the rest, each in the source's order.
      ...[...rows.filter((row) => row.enrolled), ...rows.filter((row) => !row.enrolled && row.suggested), ...rows.filter((row) => !row.enrolled && !row.suggested)].map((row) => row.row),
    );
  }

  if (inputs.files.size) {
    out.push('', '## Other files', '', '| File | Status |', '| --- | --- |');
    for (const file of inputs.files) {
      out.push(`| ${sourceLink(file)} | ${cell(describeState(stateOf(report, inputs, file, 'file'), { pull, origin: 'file', inputs }))} |`);
    }
  }

  if (report.removals.length) {
    out.push('', '## Retired workflows', '', "The source no longer offers these, so a copy here would never be updated again.", '', '| Workflow | Status |', '| --- | --- |');
    for (const removal of report.removals) out.push(`| ${code(removal.name)} | 🗑️ Removed in ${pull} |`);
  }

  const own = [...report.existing.keys()].filter((name) => !report.source.has(name) && !report.removals.some((removal) => removal.name === name));
  // By code unit, as the source's names are listed.
  own.sort((a, b) => (a < b ? -1 : Number(a > b)));
  if (own.length) {
    out.push('', '## Not synced', '', `Only this repository has these, so the sync never touches them: ${own.map(code).join(', ')}.`);
  }

  if (report.collisions.length) {
    out.push('', `The source has ${report.collisions.map(code).join(', ')} in both ${code(WORKFLOWS)} and ${code(TEMPLATES)}; the one in ${code(WORKFLOWS)} is used.`);
  }

  out.push('', '---', '', 'Opened and kept up to date by workflow sync.', DASHBOARD_MARKER);
  const body = out.join('\n');
  if (body.length <= BODY_LIMIT) return body;
  return `${body.slice(0, BODY_LIMIT)}\n\n…cut short: GitHub doesn't take a longer issue.\n${DASHBOARD_MARKER}`;
}

// The open dashboard issue, or null. Its marker alone isn't enough: anyone who can open an issue
// can write the marker, so only one an app opened counts, as the sync's token is.
async function findDashboard(github, repo) {
  for (let page = 1; ; page++) {
    const { data } = await github.rest.issues.listForRepo({ ...repo, state: 'open', per_page: 100, page });
    const found = data.find((issue) => !issue.pull_request && issue.user?.type === 'Bot' && issue.body?.includes(DASHBOARD_MARKER));
    if (found) return found;
    if (data.length < 100) return null;
  }
}

// The names of the files in the repository's root, for the templates' filePatterns. Only asked
// for when a template that isn't enrolled has patterns.
async function listRootFiles(github, repo, ref) {
  try {
    const { data } = await github.rest.repos.getContent({ ...repo, path: '', ref });
    return Array.isArray(data) ? data.filter((entry) => entry.type === 'file').map((entry) => entry.name) : [];
  } catch (error) {
    if (error?.status === 404) return [];
    throw error;
  }
}

// The repository's custom property values, by name, for the templates' conditions. A repository a
// user owns has none, and GitHub answers 404. Another failure is a warning, and gives null: the
// conditions that need them can't be checked, so their templates are shown.
async function readCustomProperties(github, core, repo) {
  try {
    const { data } = await github.request('GET /repos/{owner}/{repo}/properties/values', { ...repo });
    return new Map((Array.isArray(data) ? data : []).map((entry) => [entry.property_name, entry.value]));
  } catch (error) {
    if (error?.status === 404) return new Map();
    core.warning(`Couldn't read the repository's custom properties for the templates' conditions: ${error.message}`);
    return null;
  }
}

// The labels and the issue type go through GraphQL: REST sets either on an issue only with push
// access, and drops them silently otherwise, which an issues-only token may lack. Issue types come
// from the repository's organization; a repository a user owns has none.
//
// Nothing is asked when the issue has every label and the type already. Otherwise one query looks
// up the labels it lacks, by name, and the repository's issue types, and one mutation adds the
// labels the repository has and sets the type. Each is a field of its own in the mutation, so a
// refusal names which of them failed.

const lower = (text) => String(text).toLowerCase();

// The fields of a GraphQL request that failed, by their alias, from the error Octokit throws, and
// the data of the rest. An error that isn't GraphQL's, such as a network one, fails every field.
function failures(error, fields) {
  const errors = Array.isArray(error?.errors) ? error.errors : [];
  const failed = new Map();
  for (const entry of errors) {
    const field = entry?.path?.[0];
    if (fields.includes(field)) failed.set(field, entry.message);
  }
  if (!failed.size) for (const field of fields) failed.set(field, error?.message ?? String(error));
  return { failed, data: error?.data ?? {} };
}

async function decorateDashboard(issues, core, repo, issue, { dashboardLabels, dashboardType }) {
  const have = new Set((issue.labels ?? []).map((label) => lower(typeof label === 'string' ? label : label.name)));
  const missing = dashboardLabels.filter((name) => !have.has(lower(name)));
  const wantsType = Boolean(dashboardType) && lower(issue.type?.name ?? '') !== lower(dashboardType);
  if (!missing.length && !wantsType) return;

  // The label names are variables, never part of the query's text.
  const variables = { owner: repo.owner, repo: repo.repo };
  const definitions = ['$owner: String!', '$repo: String!'];
  const fields = missing.map((name, index) => {
    variables[`label${index}`] = name;
    definitions.push(`$label${index}: String!`);
    return `label${index}: label(name: $label${index}) { id name }`;
  });
  if (wantsType) fields.push('issueTypes(first: 100) { nodes { id name isEnabled } }');
  let repository;
  try {
    ({ repository } = await issues.graphql(`query(${definitions.join(', ')}) {
  repository(owner: $owner, name: $repo) {
    ${fields.join('\n    ')}
  }
}`, variables));
  } catch (error) {
    core.warning(`Couldn't look up the dashboard's labels and issue type: ${error.message}`);
    return;
  }

  const labels = [];
  missing.forEach((name, index) => {
    const label = repository?.[`label${index}`];
    if (label?.id) labels.push(label);
    else core.info(`The repository has no label ${name}, so the dashboard doesn't get it.`);
  });
  let type = null;
  if (wantsType) {
    type = (repository?.issueTypes?.nodes ?? []).find((node) => node && node.isEnabled !== false && lower(node.name) === lower(dashboardType)) ?? null;
    if (!type) core.info(`The repository has no issue type ${dashboardType}, so the dashboard doesn't get it.`);
  }
  if (!labels.length && !type) return;

  const mutationVariables = { issueId: issue.node_id };
  const mutationDefinitions = ['$issueId: ID!'];
  const mutations = [];
  if (labels.length) {
    mutationVariables.labelIds = labels.map((label) => label.id);
    mutationDefinitions.push('$labelIds: [ID!]!');
    mutations.push('labels: addLabelsToLabelable(input: { labelableId: $issueId, labelIds: $labelIds }) { clientMutationId }');
  }
  if (type) {
    mutationVariables.issueTypeId = type.id;
    mutationDefinitions.push('$issueTypeId: ID!');
    mutations.push('type: updateIssueIssueType(input: { issueId: $issueId, issueTypeId: $issueTypeId }) { issue { issueType { name } } }');
  }
  const aliases = mutations.map((mutation) => mutation.slice(0, mutation.indexOf(':')));
  let data;
  let failed = new Map();
  try {
    data = await issues.graphql(`mutation(${mutationDefinitions.join(', ')}) {
  ${mutations.join('\n  ')}
}`, mutationVariables);
  } catch (error) {
    ({ failed, data } = failures(error, aliases));
  }

  if (labels.length) {
    const names = labels.map((label) => label.name).join(', ');
    if (failed.has('labels')) core.warning(`Couldn't label the dashboard with ${names}: ${failed.get('labels')}`);
    else core.info(`Labeled the dashboard with ${names}.`);
  }
  if (type) {
    if (failed.has('type')) {
      core.warning(`Couldn't set the dashboard's issue type to ${type.name}: ${failed.get('type')}`);
    } else if (lower(data?.type?.issue?.issueType?.name ?? '') === lower(type.name)) {
      core.info(`Set the dashboard's issue type to ${type.name}.`);
    } else {
      core.warning(`GitHub didn't set the issue type ${type.name} on the dashboard.`);
    }
  }
}

// Opens or rewrites the dashboard. A failure only warns: the sync itself is done.
// `github` reads the repository's root; `issues` reads and writes the issue, and may hold a token
// of its own.
async function updateDashboard({ github, issues = github, core, repo, inputs, report, readTemplateProperties }) {
  try {
    const templateProperties = new Map();
    for (const [name, file] of report.source) {
      if (file.origin === 'template') templateProperties.set(name, readTemplateProperties(name));
    }
    // Only a template that isn't enrolled needs its filePatterns and conditions checked.
    const open = [...templateProperties].filter(([name]) => ['absent', 'excluded'].includes(stateOf(report, inputs, name, 'template').kind));
    for (const [name, properties] of open) {
      const problem = properties.conditions === undefined ? null : conditionsProblem(properties.conditions);
      if (problem) core.warning(`The conditions of the template ${name} can't be checked, so the dashboard treats it as if it had none: ${problem}.`);
    }
    const rootFiles = open.some(([, properties]) => properties.filePatterns) ? await listRootFiles(github, repo, report.baseSha) : [];
    const wantsProperties = open.some(([, properties]) => properties.conditions !== undefined && !conditionsProblem(properties.conditions) && needsProperties(properties.conditions));
    const customProperties = wantsProperties ? await readCustomProperties(github, core, repo) : null;
    const body = dashboardBody(report, inputs, { rootFiles, templateProperties, customProperties });
    const title = inputs.dashboardTitle;
    if (inputs.dryRun) {
      core.info(`Dry run: the dashboard, "${title}", would read:\n${body}`);
      return;
    }
    let issue = await findDashboard(issues, repo);
    if (!issue) {
      ({ data: issue } = await issues.rest.issues.create({ ...repo, title, body }));
      core.notice(`Opened the dashboard: ${issue.html_url}`);
    } else if (issue.body !== body || issue.title !== title) {
      await issues.rest.issues.update({ ...repo, issue_number: issue.number, title, body });
      core.info(`Updated the dashboard: ${issue.html_url}`);
    } else {
      core.info(`The dashboard is up to date: ${issue.html_url}`);
    }
    // Apart from the issue itself: a label or type that can't be set only warns.
    await decorateDashboard(issues, core, repo, issue, inputs);
  } catch (error) {
    const hint = [403, 404].includes(error?.status) ? ' The dashboard token, or github-token without one, needs issues write on this repository.' : '';
    core.warning(`Couldn't update the dashboard: ${error.message}${hint}`);
  }
}

module.exports = { DASHBOARD_MARKER, dashboardBody, updateDashboard };
