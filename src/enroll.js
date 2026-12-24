'use strict';

// Which workflow templates auto-enroll adds: those the repository lacks whose .properties.json has
// conditions that match it, and filePatterns that match too when it has those as well.
// filePatterns alone never enroll a repository: a go.mod says little about whether it wants a
// release workflow. A repository that stops matching keeps its copy, like any other.
//
// Each template is offered once. The pull request that adds one names it in a marker at the end of
// its description, and the closed pull requests of the sync's branch are the record: closed
// without merging, the template was declined; merged, and the copy gone since, it was deleted on
// purpose. Either way it isn't offered again, and a person who wants it after all adds it by
// hand. That holds for each template by itself, so updates and other templates still come. A pull
// request the sync closes itself, because nothing is due anymore, loses its markers first: nobody
// decided anything there.

const { conditionsProblem, needsProperties, relevance } = require('./conditions');
const { WORKFLOW_FILE, readTemplateProperties } = require('./source');

const ENROLLMENT = /^<!-- sync-workflows-enroll: (.+) -->$/gm;

const enrollmentMarkers = (names) => names.map((name) => `<!-- sync-workflows-enroll: ${name} -->`);

// The names of the templates a pull request's description says it adds.
const enrollmentsIn = (body) => [...(body ?? '').matchAll(ENROLLMENT)].map((match) => match[1]).filter((name) => WORKFLOW_FILE.test(name));

const withoutEnrollments = (body) => body.replace(ENROLLMENT, '').trimEnd();

// The templates that closed pull requests of the sync's branch added: Map<name, pull request>, the
// latest one for each. The base isn't compared, so a renamed default branch loses nothing.
async function findSettled(github, repo, branch) {
  const settled = new Map();
  for (let page = 1; ; page++) {
    const { data } = await github.rest.pulls.list({ ...repo, state: 'closed', head: `${repo.owner}:${branch}`, sort: 'created', direction: 'desc', per_page: 100, page });
    for (const pullRequest of data) {
      for (const name of enrollmentsIn(pullRequest.body)) if (!settled.has(name)) settled.set(name, pullRequest);
    }
    if (data.length < 100) return settled;
  }
}

// Returns { enroll: Set<name>, settled: Map<name, pull request> }: the templates to add, and those
// that match but were offered before.
async function findEnrollments({ github, core, repo, inputs, root, source, existing, facts, pullRequest }) {
  const offered = enrollmentsIn(pullRequest?.body);
  const matching = [];
  for (const [name, file] of source) {
    if (file.origin !== 'template' || existing.has(name) || inputs.exclude.has(name)) continue;
    const properties = readTemplateProperties(root, name);
    if (properties.conditions === undefined) continue;
    const problem = conditionsProblem(properties.conditions);
    if (problem) {
      core.warning(`The conditions of the template ${name} can't be checked, so it isn't added: ${problem}.`);
      continue;
    }
    const customProperties = needsProperties(properties.conditions) ? await facts.customProperties() : null;
    const rootFiles = properties.filePatterns ? await facts.rootFiles() : [];
    const { applies, conditions } = relevance(properties, { rootFiles, repositoryName: repo.repo, customProperties, language: facts.language });
    // Null when the custom properties couldn't be read. Then the open pull request keeps what it
    // offers, and nothing else is added.
    if (applies && (conditions ?? offered.includes(name))) matching.push(name);
  }
  if (!matching.length) return { enroll: new Set(), settled: new Map() };
  const closed = await findSettled(github, repo, inputs.branch);
  const settled = new Map(matching.filter((name) => closed.has(name)).map((name) => [name, closed.get(name)]));
  for (const [name, { number, merged_at }] of settled) {
    core.info(`${name} is for this repository, but isn't added again: #${number} added it and ${merged_at ? 'was merged, and the copy was deleted since' : 'was closed without merging'}.`);
  }
  return { enroll: new Set(matching.filter((name) => !settled.has(name))), settled };
}

module.exports = { enrollmentMarkers, enrollmentsIn, withoutEnrollments, findEnrollments };
