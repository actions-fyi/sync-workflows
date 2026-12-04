'use strict';

// Renders the placeholders of a workflow template that have no single right value: GitHub fills
// $protected-branches from the repository's branch protection, and $cron-daily and $cron-weekly
// with a random time, when a workflow is added from the template. The sync never adds a template,
// so the repository always has a deployed copy, and the values are adopted from it: a template
// line with placeholders is matched to the copy's line of the same shape, and the copy's values
// go in their place. That keeps the time GitHub picked, or one a person set, and the branches the
// copy runs on.
//
// Matching ignores the length of whitespace and the kind of quote, which a formatter may change.
// The k-th template line of a shape is matched to the k-th line of that shape in the copy, so two
// identical lines, as the push and pull_request filters often are, each keep their own value.
//
// A line the copy has no match for, as when the template gains a schedule, falls back:
// - $protected-branches takes the value adopted for it on another line; there is one set of
//   protected branches per repository.
// - $cron-daily and $cron-weekly get a time derived from the seed, the repository and file, so
//   every run renders the same one and the copy doesn't change on each sync.
// With nothing to adopt or derive, the template can't be rendered, and the placeholder is
// reported as missing.

const crypto = require('node:crypto');

const ADOPTED = /\$(protected-branches|cron-daily|cron-weekly)\b/g;

function usesAdopted(content) {
  return new RegExp(ADOPTED.source).test(content);
}

// A regular expression matching a line of this shape, with one group per placeholder.
function linePattern(line) {
  const parts = line.split(new RegExp(ADOPTED.source));
  // split keeps the groups: literal, name, literal, name, ..., literal.
  const literals = parts.filter((_, index) => index % 2 === 0);
  if (!literals.join('').trim()) return null;
  const literal = (text) =>
    text
      .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      .replace(/[ \t]+/g, '[ \\t]*')
      .replace(/['"]/g, `['"]`);
  const source = literals.map(literal).join('(.*?)');
  return new RegExp(`^[ \\t]*${source}[ \\t\\r]*$`);
}

// A time from the seed, as GitHub writes one: quoted, unless the template quotes the placeholder.
function derivedCron(name, seed, quoted) {
  const bytes = crypto.createHash('sha256').update(seed).digest();
  const minute = bytes[0] % 60;
  const hour = bytes[1] % 24;
  const cron = name === 'cron-daily' ? `${minute} ${hour} * * *` : `${minute} ${hour} * * ${bytes[2] % 7}`;
  return quoted ? cron : `'${cron}'`;
}

// Returns { content, adopted, derived } or { missing }: the placeholders whose values came from
// the copy, those that got a derived time, and those that could be given neither.
function adoptPlaceholders(content, deployed, seed) {
  const lines = content.split('\n');
  const copyLines = (deployed ?? '').split('\n');
  const used = new Set();
  const after = new Map();
  const matches = new Map();
  for (const [index, line] of lines.entries()) {
    if (!usesAdopted(line)) continue;
    const pattern = linePattern(line);
    if (!pattern) continue;
    for (let j = after.get(pattern.source) ?? 0; j < copyLines.length; j++) {
      if (used.has(j)) continue;
      const match = copyLines[j].match(pattern);
      if (!match) continue;
      used.add(j);
      after.set(pattern.source, j + 1);
      matches.set(index, match.slice(1));
      break;
    }
  }

  // The value of $protected-branches from any matched line, for the lines without a match.
  let protectedBranches = null;
  for (const [index, values] of matches) {
    const names = [...lines[index].matchAll(ADOPTED)].map((match) => match[1]);
    const at = names.indexOf('protected-branches');
    if (at !== -1) {
      protectedBranches = values[at];
      break;
    }
  }

  const adopted = new Set();
  const derived = new Set();
  const missing = new Set();
  const counts = new Map();
  const rendered = lines.map((line, index) => {
    if (!usesAdopted(line)) return line;
    const values = matches.get(index);
    let occurrence = 0;
    return line.replace(ADOPTED, (placeholder, name, offset) => {
      const count = counts.get(name) ?? 0;
      counts.set(name, count + 1);
      if (values) {
        adopted.add(placeholder);
        return values[occurrence++];
      }
      if (name === 'protected-branches') {
        if (protectedBranches === null) {
          missing.add(placeholder);
          return placeholder;
        }
        adopted.add(placeholder);
        return protectedBranches;
      }
      derived.add(placeholder);
      const quoted = /['"]/.test(line[offset - 1] ?? '');
      return derivedCron(name, `${seed}#${name}#${count}`, quoted);
    });
  });
  if (missing.size) return { missing: [...missing] };
  return { content: rendered.join('\n'), adopted: [...adopted], derived: [...derived] };
}

module.exports = { usesAdopted, adoptPlaceholders };
