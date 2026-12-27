'use strict';

// Reads the source's workflows from its checkout and renders workflow templates.
//
// A workflow is identified by its file name. The source offers a name from .github/workflows or
// from workflow-templates; when both have it, .github/workflows wins and the name is reported as
// a collision. Only .yml and .yaml files are read there: actions.lock, the templates'
// .properties.json and everything else in the two directories are never synced. A file anywhere
// else is read only when the `files` input names it, and is identified by its path.

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const WORKFLOWS = '.github/workflows';
const TEMPLATES = 'workflow-templates';
const { WORKFLOW_FILE } = require('./inputs');
const { usesAdopted, adoptPlaceholders } = require('./placeholders');

// GitHub replaces these when a workflow is added from a template. $default-branch has one right
// value per repository. $protected-branches follows branch protection, and the two cron
// placeholders are random, so their values are adopted from the deployed copy; see placeholders.js.
// Any other $name is left as it is, as GitHub leaves it.
const DEFAULT_BRANCH = /\$default-branch/g;

function listWorkflowFiles(directory) {
  let entries;
  try {
    entries = fs.readdirSync(directory, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return [];
    throw error;
  }
  // isFile is false for a symlink, so a link out of the checkout is never followed.
  return entries.filter((entry) => entry.isFile() && WORKFLOW_FILE.test(entry.name)).map((entry) => entry.name).sort();
}

// Returns { files: Map<name, { origin, path, content }>, collisions: string[] }.
function readSource(root) {
  const files = new Map();
  const collisions = [];
  for (const [origin, directory] of [['workflow', WORKFLOWS], ['template', TEMPLATES]]) {
    for (const name of listWorkflowFiles(path.join(root, directory))) {
      if (files.has(name)) {
        collisions.push(name);
        continue;
      }
      const content = fs.readFileSync(path.join(root, directory, name), 'utf8');
      files.set(name, { origin, path: `${directory}/${name}`, content });
    }
  }
  return { files, collisions };
}

// Another file of the source, by its path in the checkout. Null when the source doesn't have it.
function readSourceFile(root, file) {
  const full = path.join(root, file);
  try {
    // lstat doesn't follow a symlink, so a link out of the checkout is never read.
    if (!fs.lstatSync(full).isFile()) return null;
  } catch (error) {
    if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
    throw error;
  }
  return fs.readFileSync(full, 'utf8');
}

// The source's own list of the workflows it retired, from the file the `remove-file` input names: one
// file name per line, where a # at the start of a line or after whitespace starts a comment.
// Returns { names: string[], invalid: string[] }, invalid being the lines that aren't a workflow's
// file name, or null when the source doesn't have the file.
function readRetired(root, file) {
  const content = readSourceFile(root, file);
  if (content === null) return null;
  const lines = content.replace(/^\uFEFF/, '').split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, '').trim()).filter(Boolean);
  return {
    names: lines.filter((line) => WORKFLOW_FILE.test(line)),
    invalid: lines.filter((line) => !WORKFLOW_FILE.test(line)),
  };
}

// What a workflow template's .properties.json says about it, for the dashboard: { name,
// description, filePatterns, conditions }, each missing when the file doesn't give it. GitHub
// matches filePatterns against the names of the files in a repository's root directory to suggest
// the template; conditions is this action's own, and says which repositories the template is for
// in the shape of a ruleset's conditions (see conditions.js). A missing or unreadable file gives
// {}: the properties only describe the template.
function readTemplateProperties(root, name) {
  const content = readSourceFile(root, `${TEMPLATES}/${name.replace(/\.ya?ml$/, '')}.properties.json`);
  if (content === null) return {};
  let data;
  try {
    data = JSON.parse(content);
  } catch {
    return {};
  }
  if (data === null || typeof data !== 'object') return {};
  const text = (value) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
  const filePatterns = Array.isArray(data.filePatterns) ? data.filePatterns.filter((pattern) => typeof pattern === 'string') : [];
  return {
    ...(text(data.name) ? { name: text(data.name) } : {}),
    ...(text(data.description) ? { description: text(data.description) } : {}),
    ...(filePatterns.length ? { filePatterns } : {}),
    ...(data.conditions !== undefined ? { conditions: data.conditions } : {}),
  };
}

// Whether rendering the file needs the repository's deployed copy.
function needsDeployed(file) {
  return file.origin === 'template' && usesAdopted(file.content);
}

// Returns { content, adopted, derived } or { missing: string[] } for a template whose placeholders
// can't all be given a value. `deployed` is the repository's copy, for needsDeployed; `seed` names
// the copy, for a derived cron time.
function render(file, { defaultBranch, deployed = null, seed = '' }) {
  if (file.origin !== 'template') return { content: file.content, adopted: [], derived: [] };
  const content = file.content.replace(DEFAULT_BRANCH, () => defaultBranch);
  if (!usesAdopted(content)) return { content, adopted: [], derived: [] };
  return adoptPlaceholders(content, deployed, seed);
}

// The SHA git gives a blob with this content, to compare with a tree entry without fetching it.
// The hash is the repository's object format, sha1 or sha256, not a security choice: any other
// hash would never match the tree. The match only skips writing a file that's already up to date.
function blobSha(content, objectFormat) {
  const bytes = Buffer.from(content, 'utf8');
  return crypto.createHash(objectFormat).update(`blob ${bytes.length}\0`).update(bytes).digest('hex'); // NOSONAR: git object ID
}

// The object format of a repository, from the length of one of its commit SHAs.
function objectFormatOf(sha) {
  return sha.length === 64 ? 'sha256' : 'sha1';
}

module.exports = { WORKFLOWS, TEMPLATES, WORKFLOW_FILE, readSource, readSourceFile, readRetired, readTemplateProperties, needsDeployed, render, blobSha, objectFormatOf };
