'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

// The ID git gives a blob, worked out here rather than by the action so a wrong one there shows.
function blobSha(content, objectFormat) {
  const bytes = Buffer.from(content, 'utf8');
  return crypto.createHash(objectFormat).update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
}

const SOURCE = 'acme/.github';
const SOURCE_SHA = 'a'.repeat(40);
// The account of the action's token, which opens the pull requests.
const BOT = 'sync-app[bot]';

function httpError(status, message) {
  return Object.assign(new Error(`${message} - https://docs.github.com/rest`), { status });
}

function mockCore() {
  const core = { outputs: {}, logs: [], warnings: [], notices: [], failed: [] };
  core.setOutput = (name, value) => { core.outputs[name] = value; };
  core.info = (message) => core.logs.push(message);
  core.warning = (message) => core.warnings.push(message);
  core.notice = (message) => core.notices.push(message);
  core.setFailed = (message) => core.failed.push(message);
  return core;
}

// A source checkout on disk. `files` maps paths relative to its root to contents.
function sourceCheckout(t, files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'sync-workflows-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
  return root;
}

// A target repository in memory, behind the parts of Octokit the action uses. `files` maps paths
// to contents on the default branch, and `objectFormat` is how it names its objects, sha1 or sha256.
// Every write is recorded in `calls`.
// `issueTypes` are the names of the issue types the repository can use, from its organization, or
// null for a repository a user owns. `properties` are its custom property values by name, or null
// for a repository a user owns, which has none. `language` is its main language.
function mockGithub({ files = {}, defaultBranch = 'main', labels = [], objectFormat = 'sha1', issueTypes = null, properties = null, language = null } = {}) {
  const trees = new Map();
  const commits = new Map();
  const blobs = new Map();
  const refs = new Map();
  const pulls = [];
  const comments = [];
  // Issues other than pull requests: the dashboard, and any a test adds.
  const issues = [];
  const calls = [];
  let counter = 0;
  const id = (prefix) => `${prefix}${String(++counter).padStart(objectFormat === 'sha256' ? 63 : 39, '0')}`;
  const addTree = (tree) => {
    const sha = id('t');
    trees.set(sha, tree);
    for (const content of Object.values(tree)) blobs.set(blobSha(content, objectFormat), content);
    return sha;
  };
  const addCommit = (tree, parents, message = '') => {
    const sha = id('c');
    commits.set(sha, { tree, parents, message });
    return sha;
  };
  refs.set(defaultBranch, addCommit(addTree(files), []));
  const record = (name, args) => calls.push({ name, ...args });

  const github = {
    mergeable: true,
    // What reading the custom property values fails with, e.g. httpError(...), or null.
    propertiesError: null,
    request: async (route, { owner, repo }) => {
      if (route !== 'GET /repos/{owner}/{repo}/properties/values' || `${owner}/${repo}` !== 'acme/app') throw new Error(`Unexpected request ${route}`);
      record('getPropertyValues', {});
      if (github.propertiesError) throw github.propertiesError;
      if (!properties) throw httpError(404, 'Not Found');
      return { data: Object.entries(properties).map(([property_name, value]) => ({ property_name, value })) };
    },
    // What enablePullRequestAutoMerge fails with, e.g. httpError(...), or null when it succeeds.
    autoMergeError: null,
    // What disablePullRequestAutoMerge fails with, or null when it succeeds.
    disableAutoMergeError: null,
    // Only enablePullRequestAutoMerge and disablePullRequestAutoMerge go through GraphQL. The
    // action's token is the account that opened the pull requests, and turns auto-merge on.
    // What the dashboard's label and issue type mutations fail with, as GraphQL error messages, or
    // null when they succeed.
    issueLabelError: null,
    issueTypeError: null,
    graphql: async (query, variables) => {
      const { pullRequestId, mergeMethod } = variables;
      // The dashboard's lookup: labels by name, case aside, as $labelN, and the issue types.
      if (/^query/.test(query.trim()) && /repository\(/.test(query)) {
        const asked = Object.keys(variables).filter((key) => /^label\d+$/.test(key));
        record('lookUpIssueMeta', { labels: asked.map((key) => variables[key]), types: /issueTypes\(/.test(query) });
        const repository = {};
        for (const key of asked) {
          const name = labels.find((label) => label.toLowerCase() === variables[key].toLowerCase());
          repository[key] = name ? { id: `LA_${name}`, name } : null;
        }
        if (/issueTypes\(/.test(query)) {
          repository.issueTypes = issueTypes ? { nodes: issueTypes.map((name) => ({ id: `IT_${name}`, name, isEnabled: true })) } : null;
        }
        return { repository };
      }
      if (/addLabelsToLabelable|updateIssueIssueType/.test(query)) {
        const { issueId, labelIds, issueTypeId } = variables;
        record('decorateIssue', { issueId, labelIds, issueTypeId });
        const issue = issues.find((candidate) => candidate.node_id === issueId);
        const data = {};
        const errors = [];
        if (/addLabelsToLabelable/.test(query)) {
          if (github.issueLabelError) errors.push({ path: ['labels'], message: github.issueLabelError });
          else {
            issue.labels = [...issue.labels, ...labelIds.map((id) => ({ name: id.replace(/^LA_/, '') }))];
            data.labels = { clientMutationId: null };
          }
        }
        if (/updateIssueIssueType/.test(query)) {
          if (github.issueTypeError) errors.push({ path: ['type'], message: github.issueTypeError });
          else {
            issue.type = { id: issueTypeId, name: issueTypeId.replace(/^IT_/, '') };
            data.type = { issue: { issueType: { name: issue.type.name } } };
          }
        }
        // As Octokit's GraphqlResponseError: the errors with their paths, and the data of the rest.
        if (errors.length) throw Object.assign(new Error(`Request failed due to following response errors:\n${errors.map((error) => ` - ${error.message}`).join('\n')}`), { errors, data });
        return data;
      }
      const pull = pulls.find((candidate) => candidate.node_id === pullRequestId);
      if (/disablePullRequestAutoMerge/.test(query)) {
        record('disableAutoMerge', { pullRequestId });
        if (github.disableAutoMergeError) throw github.disableAutoMergeError;
        pull.auto_merge = null;
        return { disablePullRequestAutoMerge: { pullRequest: { number: pull.number } } };
      }
      record('enableAutoMerge', { pullRequestId, mergeMethod });
      if (!/enablePullRequestAutoMerge/.test(query)) throw new Error(`Unexpected GraphQL query: ${query}`);
      if (github.autoMergeError) throw github.autoMergeError;
      pull.auto_merge = { merge_method: mergeMethod.toLowerCase(), enabled_by: { login: BOT } };
      return { enablePullRequestAutoMerge: { pullRequest: { number: pull.number } } };
    },
    calls,
    refs,
    pulls,
    comments,
    issues,
    commit: (sha) => commits.get(sha),
    filesAt: (branch) => trees.get(commits.get(refs.get(branch)).tree),
    // A push to a branch that isn't this action's, e.g. a fix job's commit on the pull request.
    push: (branch, changes) => {
      const parent = refs.get(branch);
      const tree = { ...trees.get(commits.get(parent).tree), ...changes };
      // A file given as null is deleted.
      for (const [file, content] of Object.entries(tree)) if (content === null) delete tree[file];
      refs.set(branch, addCommit(addTree(tree), [parent]));
    },
    // A person closes a pull request, or merges it, which brings its branch's files to its base.
    close: (number) => { pulls.find((pull) => pull.number === number).state = 'closed'; },
    merge: (number) => {
      const pull = pulls.find((candidate) => candidate.number === number);
      Object.assign(pull, { state: 'closed', merged_at: '2026-01-01T00:00:00Z' });
      refs.set(pull.base.ref, refs.get(pull.head.ref));
    },
    // The custom property values from now on.
    setProperties: (values) => { properties = values; },
    rest: {
      repos: {
        get: async () => ({ data: { default_branch: defaultBranch, language } }),
        getBranch: async ({ branch }) => {
          const sha = refs.get(branch);
          return { data: { commit: { sha, commit: { tree: { sha: commits.get(sha).tree } } } } };
        },
        getContent: async ({ path: directory, ref }) => {
          const tree = trees.get(commits.get(ref).tree);
          if (tree[directory] !== undefined) return { data: { type: 'file', name: path.posix.basename(directory), sha: blobSha(tree[directory], objectFormat) } };
          const entries = Object.entries(tree)
            // The root is asked for as '', and dirname gives '.' for a file there.
            .filter(([file]) => path.posix.dirname(file) === (directory || '.'))
            .map(([file, content]) => ({ type: 'file', name: path.posix.basename(file), sha: blobSha(content, objectFormat) }));
          if (entries.length === 0) throw httpError(404, 'Not Found');
          return { data: entries };
        },
      },
      git: {
        getRef: async ({ ref }) => {
          const sha = refs.get(ref.replace(/^heads\//, ''));
          if (!sha) throw httpError(404, 'Not Found');
          return { data: { object: { sha } } };
        },
        getBlob: async ({ file_sha }) => ({ data: { content: Buffer.from(blobs.get(file_sha)).toString('base64'), encoding: 'base64' } }),
        createTree: async ({ base_tree, tree }) => {
          record('createTree', { paths: tree.map((entry) => entry.path) });
          const next = { ...trees.get(base_tree) };
          for (const entry of tree) {
            if (entry.sha === null) delete next[entry.path];
            else next[entry.path] = entry.content;
          }
          return { data: { sha: addTree(next) } };
        },
        createCommit: async ({ message, tree, parents }) => {
          record('createCommit', { message, parents });
          return { data: { sha: addCommit(tree, parents, message) } };
        },
        createRef: async ({ ref, sha }) => {
          const branch = ref.replace(/^refs\/heads\//, '');
          if (refs.has(branch)) throw httpError(422, 'Reference already exists');
          record('createRef', { branch, sha });
          refs.set(branch, sha);
          return { data: {} };
        },
        updateRef: async ({ ref, sha, force }) => {
          const branch = ref.replace(/^heads\//, '');
          record('updateRef', { branch, sha, force });
          refs.set(branch, sha);
          return { data: {} };
        },
        deleteRef: async ({ ref }) => {
          const branch = ref.replace(/^heads\//, '');
          record('deleteRef', { branch });
          refs.delete(branch);
          return { data: {} };
        },
      },
      pulls: {
        // github.mergeable is what GitHub reports: true, false or null while it works it out. A
        // function is called once per request, so a test can make it change between them.
        get: async ({ pull_number }) => {
          record('getPull', { number: pull_number });
          const pull = pulls.find((candidate) => candidate.number === pull_number);
          const mergeable = typeof github.mergeable === 'function' ? github.mergeable() : github.mergeable;
          return { data: { ...pull, mergeable } };
        },
        // Newest first, as GitHub lists them, and in pages.
        list: async ({ head, base, state, per_page = 30, page = 1 }) => {
          if (state === 'closed') record('listClosedPulls', { page });
          const found = pulls.filter((pull) => pull.state === state && (base === undefined || pull.base.ref === base) && `acme:${pull.head.ref}` === head).reverse();
          return { data: found.slice((page - 1) * per_page, page * per_page) };
        },
        create: async ({ title, body, head, base }) => {
          record('createPull', { title, head, base });
          const number = pulls.length + 1;
          const pull = { number, node_id: `PR_${number}`, user: { login: BOT }, auto_merge: null, merged_at: null, labels: [], title, body, state: 'open', head: { ref: head }, base: { ref: base }, html_url: `https://github.com/acme/app/pull/${number}` };
          pulls.push(pull);
          return { data: pull };
        },
        update: async ({ pull_number, ...changes }) => {
          record('updatePull', { number: pull_number, ...changes });
          const pull = pulls.find((candidate) => candidate.number === pull_number);
          for (const key of ['title', 'body', 'state']) if (changes[key] !== undefined) pull[key] = changes[key];
          return { data: pull };
        },
      },
      issues: {
        // The repository's labels are the labels option; an error in github.labelError fails adding.
        getLabel: async ({ name }) => {
          if (!labels.includes(name)) throw httpError(404, 'Not Found');
          return { data: { name } };
        },
        addLabels: async ({ issue_number, labels: added }) => {
          record('addLabels', { number: issue_number, labels: added });
          if (github.labelError) throw github.labelError;
          const pull = pulls.find((candidate) => candidate.number === issue_number);
          pull.labels = [...pull.labels, ...added.map((name) => ({ name }))];
          return { data: pull.labels };
        },
        // Open issues come in pages; github.issueError fails every issue request.
        listForRepo: async ({ state, per_page, page }) => {
          record('listIssues', { page });
          if (github.issueError) throw github.issueError;
          const open = issues.filter((issue) => issue.state === state);
          return { data: open.slice((page - 1) * per_page, page * per_page) };
        },
        create: async ({ title, body }) => {
          record('createIssue', { title });
          if (github.issueError) throw github.issueError;
          const number = 1000 + issues.length;
          const issue = { number, node_id: `I_${number}`, title, body, state: 'open', labels: [], type: null, user: { login: BOT, type: 'Bot' }, html_url: `https://github.com/acme/app/issues/${number}` };
          issues.push(issue);
          return { data: issue };
        },
        update: async ({ issue_number, title, body }) => {
          record('updateIssue', { number: issue_number });
          const issue = issues.find((candidate) => candidate.number === issue_number);
          Object.assign(issue, { title, body });
          return { data: issue };
        },
        createComment: async ({ issue_number, body }) => {
          record('createComment', { number: issue_number });
          comments.push({ number: issue_number, body });
          return { data: {} };
        },
      },
    },
  };
  return github;
}

const context = { repo: { owner: 'acme', repo: 'app' } };

function env(root, overrides = {}) {
  return {
    SYNC_SOURCE_REPOSITORY: SOURCE,
    SYNC_SOURCE_PATH: root,
    SYNC_SOURCE_SHA: SOURCE_SHA,
    GITHUB_WORKSPACE: '/nonexistent',
    GITHUB_SERVER_URL: 'https://github.com',
    GITHUB_RUN_ID: '42',
    ...overrides,
  };
}

module.exports = { BOT, SOURCE, SOURCE_SHA, httpError, mockCore, mockGithub, sourceCheckout, context, env };
