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
// - every workflow template, with the name and description of its .properties.json: enrolled, as
//   a repository is when it has a copy, with the copy's state, or not enrolled. A template that
//   isn't enrolled, but whose filePatterns match a file in the repository's root, as GitHub's own
//   suggestions do, is marked as suggested;
// - the other files the sync manages, such as the egress firewall's policy, and the retired
//   workflows it removes;
// - the workflows only the repository has, which the sync never touches.
//
// The issue carries the labels of dashboard-labels and the issue type of dashboard-type, each only
// where the repository has it: a label it lacks would otherwise be created, and an issue type is
// the organization's. They are added when the issue lacks them, on every run, so one a person
// removes comes back; neither input is set by default.
//
// The issue is found by its marker among the repository's open issues opened by an app, so an
// issue a person writes with the marker in it is never taken over. It is opened when there is
// none, so closing it only makes the next run open another; a repository that doesn't want one
// turns the dashboard input off. Its body has nothing that changes from run to run, such as the
// run's link, so it is only edited when what it shows changes, and a person who watches it is
// notified of nothing else. A dry run writes nothing, and logs the body instead.

const { WORKFLOWS, TEMPLATES } = require('./source');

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

function dashboardBody(report, inputs, { rootFiles = [], templateProperties = new Map() } = {}) {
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
    const rows = templates.map(([name, file]) => {
      const properties = templateProperties.get(name) ?? {};
      const state = stateOf(report, inputs, name, 'template');
      const suggested = state.kind === 'absent' ? suggestedBy(properties, rootFiles) : [];
      let status = describeState(state, { pull, origin: 'template', inputs });
      if (suggested.length) status = `💡 Not enrolled, but this repository has ${suggested.map(code).join(', ')}`;
      const enrolled = !['absent', 'excluded'].includes(state.kind);
      const title = properties.name ? `**${properties.name}**` : code(name);
      const description = properties.description ? `<br>${properties.description}` : '';
      return { enrolled, suggested: suggested.length > 0, row: `| ${cell(title + description)} | ${sourceLink(file.path, name)} | ${cell(status)} |` };
    });
    const enrolled = rows.filter((row) => row.enrolled).length;
    const suggested = rows.filter((row) => row.suggested).length;
    out.push(
      '',
      '## Optional templates',
      '',
      `Enrolled in ${enrolled} of ${templates.length}${suggested ? `; ${suggested} more ${suggested === 1 ? 'looks' : 'look'} relevant here` : ''}. A template from ${code(TEMPLATES)} of the source is for the repositories that pick it, so the sync never adds one: a repository enrolls by adding it from [Actions › New workflow](${serverUrl}/${repository}/actions/new), and from then on the sync keeps its copy up to date. To leave, delete the copy.`,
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

// Adds the labels the issue lacks, of those the repository has. Labels are added through their own
// endpoint, which issues write is enough for, rather than with the issue, which drops them for a
// token without push access.
async function labelDashboard(issues, core, repo, issue, labels) {
  const have = new Set((issue.labels ?? []).map((label) => (typeof label === 'string' ? label : label.name)));
  const add = [];
  for (const name of labels.filter((label) => !have.has(label))) {
    try {
      await issues.rest.issues.getLabel({ ...repo, name });
      add.push(name);
    } catch (error) {
      if (error?.status !== 404) throw error;
      core.info(`The repository has no label ${name}, so the dashboard doesn't get it.`);
    }
  }
  if (!add.length) return;
  await issues.rest.issues.addLabels({ ...repo, issue_number: issue.number, labels: add });
  core.info(`Labeled the dashboard with ${add.join(', ')}.`);
}

// The issue types a repository can use come from its organization; a repository a user owns has
// none. They are read, and set, through GraphQL: REST sets a type only with push access, and
// drops it silently otherwise.
const ISSUE_TYPES = `query($owner: String!, $repo: String!) {
  repository(owner: $owner, name: $repo) {
    issueTypes(first: 100) { nodes { id name isEnabled } }
  }
}`;

const SET_ISSUE_TYPE = `mutation($issueId: ID!, $issueTypeId: ID!) {
  updateIssueIssueType(input: { issueId: $issueId, issueTypeId: $issueTypeId }) {
    issue { issueType { name } }
  }
}`;

// Sets the issue type, when the issue has another or none and the repository has one of that name,
// regardless of case, as GitHub matches type names.
async function typeDashboard(issues, core, repo, issue, name) {
  const same = (other) => typeof other === 'string' && other.toLowerCase() === name.toLowerCase();
  if (same(issue.type?.name)) return;
  const data = await issues.graphql(ISSUE_TYPES, { owner: repo.owner, repo: repo.repo });
  const type = (data?.repository?.issueTypes?.nodes ?? []).find((node) => node && node.isEnabled !== false && same(node.name));
  if (!type) {
    core.info(`The repository has no issue type ${name}, so the dashboard doesn't get it.`);
    return;
  }
  const result = await issues.graphql(SET_ISSUE_TYPE, { issueId: issue.node_id, issueTypeId: type.id });
  const set = result?.updateIssueIssueType?.issue?.issueType?.name;
  if (!same(set)) {
    core.warning(`GitHub didn't set the issue type ${type.name} on the dashboard.`);
    return;
  }
  core.info(`Set the dashboard's issue type to ${type.name}.`);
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
    const wantsRoot = [...templateProperties].some(([name, properties]) => properties.filePatterns && stateOf(report, inputs, name, 'template').kind === 'absent');
    const rootFiles = wantsRoot ? await listRootFiles(github, repo, report.baseSha) : [];
    const body = dashboardBody(report, inputs, { rootFiles, templateProperties });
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
    // Apart from the issue itself: a label or type that can't be set leaves the dashboard as it is.
    try {
      if (inputs.dashboardLabels.length) await labelDashboard(issues, core, repo, issue, inputs.dashboardLabels);
    } catch (error) {
      core.warning(`Couldn't label the dashboard: ${error.message}`);
    }
    try {
      if (inputs.dashboardType) await typeDashboard(issues, core, repo, issue, inputs.dashboardType);
    } catch (error) {
      core.warning(`Couldn't set the dashboard's issue type: ${error.message}`);
    }
  } catch (error) {
    const hint = [403, 404].includes(error?.status) ? ' The dashboard token, or github-token without one, needs issues write on this repository.' : '';
    core.warning(`Couldn't update the dashboard: ${error.message}${hint}`);
  }
}

module.exports = { DASHBOARD_MARKER, dashboardBody, updateDashboard };
