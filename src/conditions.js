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
//       "include": [{ "name": "language", "property_values": ["go"] }],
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
// Nothing else can be checked here: a repository_id, a ref_name, or a property whose source is
// system. A template whose conditions say anything else, or aren't in this shape, is treated as if
// it had none, and conditionsProblem says why.

const KEYS = ['repository_name', 'repository_property'];

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isStrings = (value) => Array.isArray(value) && value.every((item) => typeof item === 'string');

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
        if (entry.source !== undefined && entry.source !== 'custom') return `only custom properties can be checked, not ${entry.name}, whose source is ${entry.source}`;
      }
    }
  }
  return null;
}

// Whether checking the conditions needs the repository's custom property values.
function needsProperties(conditions) {
  return isObject(conditions?.repository_property);
}

function namePattern(pattern) {
  const source = [...pattern].map((char) => (char === '*' ? '.*' : char === '?' ? '.' : char.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('');
  return new RegExp(`^${source}$`, 'i');
}

function nameMatches(patterns, name) {
  return patterns.some((pattern) => pattern === '~ALL' || namePattern(pattern).test(name));
}

function propertyMatches(entry, properties) {
  const value = properties.get(entry.name);
  const values = Array.isArray(value) ? value : value == null ? [] : [String(value)];
  return values.some((item) => entry.property_values.includes(item));
}

// Whether the repository matches conditions that conditionsProblem accepts. `name` is the
// repository's name without its owner; `properties` maps each custom property's name to its value,
// a string, a list of strings, or null.
function matchesConditions(conditions, { name, properties = new Map() }) {
  const byName = conditions.repository_name;
  if (byName && (!nameMatches(byName.include, name) || nameMatches(byName.exclude ?? [], name))) return false;
  const byProperty = conditions.repository_property;
  if (byProperty) {
    if (!(byProperty.include ?? []).every((entry) => propertyMatches(entry, properties))) return false;
    if ((byProperty.exclude ?? []).some((entry) => propertyMatches(entry, properties))) return false;
  }
  return true;
}

module.exports = { conditionsProblem, needsProperties, matchesConditions };
