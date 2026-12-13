'use strict';

// Tells a copy that differs from the source only in its comments from one that differs in anything
// else. A comment changes nothing a workflow does, so a sync of nothing else would only be noise:
// the copy catches up with the source's comments when another change is due.
//
// A comment is YAML's: from a `#` at the start of a line, or after a space or a tab, to the end of
// the line, outside a quoted scalar and outside a block scalar. What is not a comment:
// - a `#` inside a word or a URL, as in `https://example.com/#anchor`,
// - a `#` inside quotes, as in `name: "a # b"`,
// - a line of a block scalar, as in the script of a `run: |`: a shell or JavaScript comment there
//   is part of the script, so it counts.
// A line that is only a comment is left out; blank lines are left to whitespace.

// A block scalar's header, after its comment: `key: |`, `- >-`, `key: |2`, and the like.
const BLOCK_HEADER = /(?:^|\s)[|>](?:[1-9][+-]?|[+-][1-9]?)?$/;
// The indentation, and the `- ` of block sequence entries that may follow it.
const LEAD = /^(\s*)((?:-\s+)*)/;

const indentOf = (line) => line.match(/^\s*/)[0].length;

// Whether a quote at i opens a quoted scalar: at the start of a line, after `- `, `: ` or `? `, or
// after `[`, `{` or `,` of a flow collection. Anywhere else it is a character of a plain scalar.
function opensQuote(line, i) {
  const before = line.slice(0, i).trimEnd();
  if (before === '' || /[[{,]$/.test(before)) return true;
  return i > before.length && /(?:^|\s)[-?]$|:$/.test(before);
}

// The line without its comment, and whether it had one. quote carries an open quoted scalar from
// one line to the next.
function stripComment(line, state) {
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (state.quote === '"') {
      if (c === '\\') i++;
      else if (c === '"') state.quote = null;
    } else if (state.quote === "'") {
      if (c === "'" && line[i + 1] === "'") i++;
      else if (c === "'") state.quote = null;
    } else if (c === '#' && (i === 0 || /\s/.test(line[i - 1]))) {
      return { text: line.slice(0, i).trimEnd(), comment: true };
    } else if ((c === '"' || c === "'") && opensQuote(line, i)) {
      state.quote = c;
    }
  }
  return { text: line, comment: false };
}

// The text without its comments.
function withoutComments(text) {
  const state = { quote: null };
  // While in a block scalar: the indentation its lines must exceed, and theirs once known.
  let block = null;
  const out = [];
  for (const line of text.split('\n')) {
    if (block) {
      if (line.trim() === '') {
        out.push(line);
        continue;
      }
      const indent = indentOf(line);
      block.content ??= indent > block.parent ? indent : null;
      if (block.content !== null && indent >= block.content) {
        out.push(line);
        continue;
      }
      block = null;
    }
    const { text: stripped, comment } = stripComment(line, state);
    if (comment && stripped.trim() === '') continue;
    out.push(stripped);
    if (state.quote === null && BLOCK_HEADER.test(stripped)) {
      // The block's lines are indented more than its key, or than the `-` of an entry that is
      // the block itself.
      const [lead, spaces, dashes] = stripped.match(LEAD);
      const own = stripped.slice(lead.length).trim();
      const parent = /^[|>]/.test(own) && dashes ? spaces.length + dashes.trimEnd().lastIndexOf('-') : lead.length;
      block = { parent, content: undefined };
    }
  }
  return out.join('\n');
}

// Whether the two texts differ, and only in comments.
function differOnlyInComments(before, after) {
  return before !== after && withoutComments(before) === withoutComments(after);
}

module.exports = { withoutComments, differOnlyInComments };
