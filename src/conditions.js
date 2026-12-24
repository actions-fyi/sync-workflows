'use strict';

// Which repositories a workflow template is for, by the conditions in its .properties.json.
//
// GitHub's own key there, filePatterns, only looks at the files in a repository's root. The
// optional conditions key says more, in the shape of a ruleset's conditions, so an organization
// that targets rulesets by name or custom property can target its templates the same way:
//
//   "conditions": {
//     "repository_name": { "include": ["~ALL"], "exclude": ["*-archive"] },
//     "repository_property": {
//       "include": [{ "name": "language", "source": "system", "property_values": ["Go"] }],
//       "exclude": [{ "name": "archived", "property_values": ["true"] }]
//     }
//   }
//
// As in a ruleset, repository_name matches when one include pattern matches the repository's name
// and no exclude pattern does; ~ALL matches every name. A pattern is fnmatch-like: * is any run of
// characters, ? is one, and names compare regardless of case, as GitHub's do. repository_property
// matches when every include entry matches and no exclude entry does; an entry matches when the
// repository's value of the custom property, or one of its values for a multi-select, is among
// property_values. A ruleset takes one of the two; a template may give both, and then both have
// to match.
//
// An entry whose source is system names one of GitHub's own properties rather than a custom one.
// Of those, language can be checked: the repository's main language, the one GitHub shows first,
// regardless of case. A repository without one, such as an empty one, matches no language.
//
// Nothing else can be checked here: a repository_id, a ref_name, or another system property. A
// template whose conditions say anything else, or aren't in this shape, is treated as if it had
// none, and conditionsProblem says why.

const KEYS = ['repository_name', 'repository_property'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isStrings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');

const isCustom = (entry) => entry.source === undefined || entry.source === 'custom';
const isLanguage = (entry) => entry.source === 'system' && entry.name === 'language';

// Why the conditions can't be checked, or null when they can.
function conditionsProblem(conditions) {
  if (!isObject(conditions)) return 'conditions is not an object';
  const keys = Object.keys(conditions);
  const unknown = keys.filter((key) => !KEYS.includes(key));
  if (unknown.length) return `only ${KEYS.join(' and ')} can be checked, not ${unknown.join(', ')}`;
  if (!keys.length) return `conditions names neither ${KEYS.join(' nor ')}`;
  const name = conditions.repository_name;
  if (name !== undefined) {
    if (!isObject(name) || !isStrings(name.include) || (name.exclude !== undefined && !isStrings(name.exclude))) {
      return 'repository_name needs an include list of patterns, and may have an exclude list';
    }
  }
  const property = conditions.repository_property;
  if (property !== undefined) {
    if (!isObject(property)) return 'repository_property is not an object';
    for (const list of ['include', 'exclude']) {
      const entries = property[list];
      if (entries === undefined) continue;
      if (!Array.isArray(entries)) return `repository_property.${list} is not a list`;
      for (const entry of entries) {
        if (!isObject(entry) || typeof entry.name !== 'string' || !isStrings(entry.property_values)) {
          return `each entry of repository_property.${list} needs a name and a list of property_values`;
        }
        if (!isCustom(entry) && !isLanguage(entry)) return `only custom properties and the system property language can be checked, not ${entry.name}, whose source is ${entry.source}`;
      }
    }
  }
  return null;
}

// Whether checking conditions that conditionsProblem accepts needs the repository's custom property
// values.
function needsProperties(conditions) {
  const property = conditions.repository_property;
  return [...(property?.include ?? []), ...(property?.exclude ?? [])].some(isCustom);
}

function namePattern(pattern) {
  const source = [...pattern].map((char) => (char === '*' ? '.*' : char === '?' ? '.' : char.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('');
  return new RegExp(`^${source}$`, 'i');
}

function nameMatches(patterns, name) {
  return patterns.some((pattern) => pattern === '~ALL' || namePattern(pattern).test(name));
}

function propertyMatches(entry, { properties, language }) {
  if (isLanguage(entry)) return language != null && entry.property_values.some((value) => value.toLowerCase() === language.toLowerCase());
  const value = properties.get(entry.name);
  const values = Array.isArray(value) ? value : value == null ? [] : [String(value)];
  return values.some((item) => entry.property_values.includes(item));
}

// Whether the repository matches conditions that conditionsProblem accepts. `name` is the
// repository's name without its owner; `properties` maps each custom property's name to its value,
// a string, a list of strings, or null; `language` is its main language, or null.
function matchesConditions(conditions, { name, properties = new Map(), language = null }) {
  const byName = conditions.repository_name;
  if (byName && (!nameMatches(byName.include, name) || nameMatches(byName.exclude ?? [], name))) return false;
  const byProperty = conditions.repository_property;
  if (byProperty) {
    if (!(byProperty.include ?? []).every((entry) => propertyMatches(entry, { properties, language }))) return false;
    if ((byProperty.exclude ?? []).some((entry) => propertyMatches(entry, { properties, language }))) return false;
  }
  return true;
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
function relevance(properties, { rootFiles, repositoryName, customProperties, language }) {
  const files = properties.filePatterns ? suggestedBy(properties, rootFiles) : null;
  let conditions = null;
  if (properties.conditions !== undefined && !conditionsProblem(properties.conditions) && !(needsProperties(properties.conditions) && !customProperties)) {
    conditions = matchesConditions(properties.conditions, { name: repositoryName, properties: customProperties ?? undefined, language });
  }
  return { applies: (files === null || files.length > 0) && conditions !== false, files, conditions };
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

// What the templates' filePatterns and conditions are checked against. The language is known; the
// others are each read at most once a run.
function repositoryFacts(github, core, repo, { ref, language }) {
  let rootFiles;
  let customProperties;
  return {
    language,
    rootFiles: () => (rootFiles ??= listRootFiles(github, repo, ref)),
    customProperties: () => (customProperties ??= readCustomProperties(github, core, repo)),
  };
}

module.exports = { conditionsProblem, needsProperties, matchesConditions, relevance, repositoryFacts };
