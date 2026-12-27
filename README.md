# Sync Workflows

Keeps a repository's copies of the workflows and workflow templates of a source repository up to
date, by opening one pull request and keeping it current.

It runs in the repository it updates, and pulls. Nothing is pushed from a central list.

## What is synced

A workflow is identified by its file name. A workflow in `.github/workflows` of the repository is
updated when the source has a file of the same name in either of:

- `.github/workflows`, copied as it is.
- `workflow-templates`, rendered first: `$default-branch` becomes the repository's default branch,
  and `$protected-branches`, `$cron-daily` and `$cron-weekly` keep the values of the copy the
  repository has; see below.

The rules:

- Only `.yml` and `.yaml` files are synced. `actions.lock`, a template's `.properties.json` and
  every other file in the two directories are never read or written.
- Without `add`, only copies the repository already has are updated, and no workflow is added.
- With `add`, the repository also gets every workflow in the source's `.github/workflows` that
  it lacks. It adds no workflow template: that is for the repositories that picked it. An
  excluded name is never added, which is how a repository keeps a workflow out.
- With `auto-enroll`, the repository is also offered the workflow templates that are for it by their
  `conditions`; see [Enrolling](#enrolling).
- A path in `files` is another file of the source, such as `.github/egress-firewall.yaml`. It is
  copied as it is to the same path, updated where the repository has it and, with `add`, added
  where it doesn't. A path the source doesn't have is skipped with a warning.
- A workflow is removed only when it is named as retired and the source no longer has it. That is how
  a workflow the source retired leaves the repositories that still have a copy. A name the source
  still has is kept, with a warning, and an excluded name is never touched. The names come from
  `remove`, from a list the source keeps itself, whose path is `remove-file`, or from both; see
  [Retiring a workflow](#retiring-a-workflow).
- A name in both source directories is taken from `.github/workflows`, with a warning.
- `$protected-branches`, `$cron-daily` and `$cron-weekly` have no single right value: GitHub
  fills them from branch protection and with a random time when the workflow is added. The values
  are adopted from the copy the repository has: each template line with one of them is matched to
  the copy's line of the same shape, regardless of spacing and quotes, and takes its values. Two
  identical lines, such as the `push` and `pull_request` branch filters, are matched in order. A line the copy has no match for, such
  as a schedule the template gained, takes `$protected-branches` from another line, and gets a
  cron time derived from the repository and file name, the same on every run. A template with a
  `$protected-branches` that has neither is skipped with a warning, so `auto-enroll` can't add one
  either. GitHub documents only `$default-branch` for workflow templates, and substitutes no
  variables of your own: any other `$name` is copied as it is.
- A copy is compared as a whole, so a local edit to it is reverted by the next sync, unless it
  only changes whitespace or, with `ignore-versions` and `ignore-comments`, versions and comments;
  see below.
- With `ignore-versions`, differences only in the versions the copies reference open no pull
  request: the ref of a `uses:`, with a version comment after it, and the value on the line after
  a `# renovate:` annotation. Renovate updates those, so a sync of nothing else would duplicate its
  pull request. When nothing else differs and no retired workflow is left, the sync opens nothing,
  and closes the sync pull request that is open. When anything else differs, the pull request
  brings every copy up to the source, the copies that differ only in versions included. Versions
  in a file from `files` are never ignored.
- With `ignore-comments`, differences only in YAML comments are held back the same way: they open
  no pull request, close the open one, and come along when anything else is due. With both
  inputs, a copy that differs only in comments and versions is held back too. A `#` inside quotes,
  inside a word such as a URL, or in a block scalar such as the script of a `run: |` is not a
  comment, so a change to it counts. Comments in a file from `files` are never ignored.
- Unless `ignore-whitespace` is `false`, a copy that differs only in whitespace is left as it is:
  the length of a run of spaces inside a line, such as the spaces that align comments, trailing
  whitespace and blank lines. Indentation counts, since it is YAML's structure. A repository that
  runs a formatter respaces what the sync brings in, so a sync of nothing else would only be
  formatted back, and the next would bring the same spacing in again. Such a copy, workflow or
  file, counts as matching, and an open pull request whose branch a formatter respaced is left
  alone. A copy that differs in anything else is replaced by the source's, spacing included.

## The pull request

When a copy differs or is missing, or a retired workflow is left, the action commits the new contents and the
removals on top of the default branch and points its branch, `sync/workflows`, at that commit.

- With no open pull request, it opens one. A branch left behind by a closed one is overwritten.
- With an open pull request, it overwrites the branch and rewrites the description.
- If the open pull request's branch already has every copy as it should be and no retired
  workflow, nothing is written, so its checks don't restart and commits added to it, such as a
  lockfile fix, stay.
- An open pull request that holds the changes but that GitHub reports as conflicting with the
  default branch, as when a lockfile fix on it and a change on the default branch both touch
  `actions.lock`, is rebuilt from the default branch all the same. That drops the commits added
  to it, and the repository's fix job runs again on the new commit. GitHub works mergeability out in the
  background; when it hasn't yet after a few seconds, the pull request is left alone, and a later
  run looks again.
- With `force`, the open pull request is rebuilt from the default branch in any case. That is how
  to recreate it by hand. Without differences there is nothing to rebuild, and `force` changes
  nothing.
- With `auto-merge` set to `merge`, `squash` or `rebase`, the pull request that is left open,
  created, updated or left alone, gets GitHub's auto-merge with that method, unless it has it
  already. GitHub merges it once the default branch's required checks and reviews pass. The
  repository must allow auto-merge in its settings. When GitHub refuses, as there, or because the
  pull request is mergeable at once with nothing required to wait for, that is a warning, and the
  pull request stays open for a person to merge.
- A pull request that adds a workflow or a file the repository doesn't have yet never gets
  auto-merge, and its description says so: a new workflow runs with the repository's permissions
  and secrets for the first time, so a person reviews and merges it. When the sync rebuilds a pull
  request that has auto-merge into one that adds something, it turns auto-merge off before it
  pushes, and fails without pushing when GitHub refuses. A pull request that is left alone keeps
  auto-merge a person turned on after reviewing it; auto-merge the sync turned on goes. Updates
  and removals merge themselves as before.
- Once the default branch matches the source, lacks nothing and has no retired workflow, the open pull request
  is closed and its branch deleted.

The commit and the pull request are titled `ci: sync workflows from <source>`. The description
links the source commit, lists each file with the file it came from and its changed line
counts, marks the new ones, shows each diff, and names the retired workflows it removes.

## Retiring a workflow

Deleting a workflow from the source doesn't delete the copies: the sync can't tell a workflow the
source withdrew from one that only the repository ever had. So the source says which ones it
withdrew, in a text file that `remove-file` points to, such as `.github/retired-workflows.txt`:

```text
# One file name per line. A # starts a comment.
old-lint.yml
old-release.yml # replaced by release.yml
```

To retire a workflow, delete it from the source and add its name to the list, in either order: a name
the source still has is kept. Leave the name there until no repository has a copy anymore. A line
that isn't a `.yml` or `.yaml` file name is skipped with a warning, and a source without the file
retires nothing. The checkout of the source has to include the file.

## Enrolling

A repository is enrolled in a workflow template when it has a copy. It picks one from GitHub's
Actions › New workflow or, with `auto-enroll`, gets it in the sync pull request when the template's
`.properties.json` has `conditions` that match the repository; their shape is described under
[The dashboard](#the-dashboard). A template with `filePatterns` too needs both to match, and
`filePatterns` alone never enroll a repository. Conditions that can't be checked are a warning and
enroll nothing.

Each template is offered once. Closing the pull request without merging it declines every template
it adds, and its description says so; anything else that is due comes in a new pull request without
them. A copy that is deleted after the merge isn't added again either. A person who wants the
template after all adds it by hand. The record is the closed pull requests of the sync's `branch`,
which name the templates they add in a marker in their description, so it starts over with another
branch name. A pull request the sync closes itself, as when the repository stopped matching, loses the
marker and declines nothing.

A repository that stops matching keeps its copy, and the sync keeps updating it.

## The dashboard

A pull request only exists while something differs, so it can't say what is up to date, what is
held back, or which templates a repository could still pick. With `dashboard`, the action also
keeps one issue, titled `Workflow Sync Dashboard`, in the manner of Renovate's Dependency Dashboard.
It shows:

- **Status**: nothing to sync, or the open sync pull request, what it updates, adds and removes,
  and whether it merges itself or waits for a person.
- **Workflows**: every workflow of the source's `.github/workflows`, each up to date, updated or
  added in the pull request, held back because it differs only in versions, comments or
  whitespace, excluded, or skipped.
- **Optional templates**: every workflow template that is for the repository, by the name and
  description its `.properties.json` gives, and whether the repository is enrolled, as it is when
  it has a copy. An enrolled template is always shown, with its copy's state like a workflow. One
  that isn't enrolled is for the repository when its `filePatterns` match a file in the
  repository's root, as GitHub's own suggestions do, and its `conditions` match the repository
  (see below); one without either is for every repository. One that is for the repository by
  either is marked as suggested, with the files that match. One that is neither enrolled nor for
  the repository isn't shown, only counted. With `auto-enroll`, one that was offered before links the
  pull request that was closed, or whose copy was deleted since. Enrolled ones come first, then those
  the pull request adds and the suggested ones, and a line counts the enrolled and the suggested.
- **Other files**, from `files`, such as the egress firewall's policy, and the **retired
  workflows** the pull request removes.
- **Not synced**: the workflows only the repository has, which the sync never touches.

A template's `.properties.json` may say which repositories it is for with `conditions`, in the
shape of a ruleset's conditions, so templates can be targeted the way rulesets are:

```json
{
  "name": "Go Release",
  "filePatterns": ["^go\\.mod$"],
  "conditions": {
    "repository_name": { "include": ["~ALL"], "exclude": ["*-archive"] },
    "repository_property": {
      "include": [{ "name": "release", "property_values": ["binary", "image"] }],
      "exclude": [{ "name": "frozen", "property_values": ["true"] }]
    }
  }
}
```

As in a ruleset, `repository_name` matches when one `include` pattern matches the repository's name
and no `exclude` pattern does; `~ALL` matches every name, `*` any run of characters and `?` one, and
names compare regardless of case. `repository_property` matches when every `include` entry matches
and no `exclude` entry does, where an entry matches when the repository's value of that custom
property, or one of its values for a multi-select, is among `property_values`. Given both, both have
to match. As in a ruleset, an entry with `"source": "system"` names one of GitHub's own properties
instead, and `language` can be checked, the repository's main language regardless of case:
`{ "name": "language", "source": "system", "property_values": ["Go"] }`. GitHub reports only the
largest language, so a repository that is mostly something else doesn't match. A `repository_id`, a
`ref_name` or another system property can't be checked: conditions that name one, or aren't in this
shape, are a warning, and the template is treated as if it had none. The custom property values are
read only when a template that isn't enrolled has a custom property in `repository_property`, which
needs nothing beyond the metadata read every token has; when GitHub refuses, that is a warning, and
those templates are shown. GitHub's own template picker doesn't read `conditions`.

The issue is found by a marker in its body, among the open issues an app opened, so an issue a
person writes that quotes the marker is never taken over. Its body has nothing that changes from run
to run, so it is only edited when what it shows changes. It is opened when there is none: closing it
only makes the next run open another, so a repository that doesn't want one turns `dashboard` off. A
dry run writes no issue and logs the body. The issue needs a token with issues write:
`dashboard-token`, or `github-token` without one. When GitHub refuses, that is a warning, and the
sync is done all the same.

With `dashboard-labels` and `dashboard-type`, the issue also carries those labels and that issue
type, each only where it exists: a label the repository doesn't have is skipped rather than created,
and so is an issue type its organization doesn't have. They are added whenever the issue lacks them,
so one a person takes off comes back with the next run. Both go through GraphQL rather than REST,
which drops them silently for a token without push access: one query looks up what the issue lacks,
and one mutation adds it, only when it lacks something. A refusal is a warning that names the label
or the type.

## Usage

```yaml
steps:
  - uses: actions/checkout@v7.0.1
    id: source
    with:
      repository: my-org/.github
      path: source
      sparse-checkout: |
        .github/workflows
        workflow-templates
      persist-credentials: false
  - uses: actions-fyi/sync-workflows@v1
    with:
      source-repository: my-org/.github
      source-path: source
      source-sha: ${{ steps.source.outputs.commit }}
      github-token: ${{ steps.app.outputs.token }}
```

The token needs contents, pull requests and workflows write on the repository, and issues write with `dashboard` and no `dashboard-token`. The job's own
`GITHUB_TOKEN` can't have the last one, so pass a GitHub App's token. A dry run only reads.

| Input | Default | |
| --- | --- | --- |
| `source-repository` | required | The source, `owner/name`. |
| `source-path` | `.` | The source's checkout, relative to the workspace. |
| `source-sha` | | The checked-out source commit, to link to. |
| `github-token` | `github.token` | Reads the repository, pushes the branch, opens the pull request. |
| `branch` | `sync/workflows` | The pull request's branch. It belongs to the action. |
| `title` | `ci: sync workflows from <source-repository>` | The commit subject and pull request title. |
| `labels` | | Labels the pull request carries, added when it's opened or updated and lacks them. A label the repository doesn't have is skipped. |
| `exclude` | | Workflow file names, and paths from `files`, never synced or added, separated by newlines or commas. |
| `files` | | Paths of other files of the source to sync to the same path. |
| `add` | `false` | Also add the workflows of the source's `.github/workflows`, and the `files`, the repository lacks. |
| `auto-enroll` | `false` | Also add, once, the workflow templates whose `conditions` match the repository; see [Enrolling](#enrolling). |
| `remove` | | File names the source retired, removed where a copy is left. |
| `remove-file` | | The path of a file in the source that lists more of them; see [Retiring a workflow](#retiring-a-workflow). |
| `ignore-versions` | `false` | Open no pull request for differences only in the versions the copies reference. |
| `ignore-comments` | `false` | Open no pull request for differences only in the YAML comments of the copies. |
| `ignore-whitespace` | `true` | Leave copies that differ only in whitespace, not indentation. |
| `dry-run` | `false` | Report the copies that differ, change nothing. |
| `force` | `false` | Rebuild the open pull request from the default branch even when it already holds the changes. |
| `auto-merge` | | `merge`, `squash` or `rebase`: turn on auto-merge for the pull request with that method, unless it adds a workflow or a file. Empty leaves it off. |
| `dashboard` | `false` | Keep a dashboard issue of the synced files and the enrolled templates; see above. Needs issues write. |
| `dashboard-title` | `Workflow Sync Dashboard` | The dashboard issue's title. |
| `dashboard-labels` | | Labels the dashboard issue carries, where the repository has them. |
| `dashboard-type` | | The dashboard issue's issue type, where the organization has it. |
| `dashboard-token` | | A token for the dashboard's issue alone. Empty means `github-token`. |

| Output | |
| --- | --- |
| `result` | `skipped`, `up-to-date`, `closed`, `created`, `updated`, `unchanged` or `dry-run`. |
| `changed` | A JSON array of the workflow file names, and the paths from `files`, that differ from the source or are added. |
| `added` | A JSON array of those in `changed` that the repository didn't have. |
| `removed` | A JSON array of the retired file names the repository still has. |
| `pull-request-number`, `pull-request-url` | The sync pull request, or empty. |
| `auto-merge` | `enabled` when the pull request has auto-merge on, `unavailable` when GitHub refused, `withheld` when it adds a workflow or a file, or empty. |

The action is a composite action with one `actions/github-script` step and plain CommonJS modules
in `src/`: no npm dependencies, no build, no `dist/`. Run the tests with `node --test test/*.test.js`.

## The actions-fyi setup

Two shared workflows here wrap the action for the org, with `actions-fyi/.github` as the source.

Both are called from one workflow, `workflow-sync.yml`, which lives in `actions-fyi/.github` and is
itself one of the synced workflows. Everything in `actions-fyi/.github` is distributed to the
org's repositories, so the source has no workflow of its own: a job that is only for the source
skips itself everywhere else.

```yaml
on:
  schedule:
    - cron: "43 3 * * *"
  repository_dispatch:
    types: [workflow-sync]
  workflow_dispatch:
    inputs:
      dry-run:
        type: boolean
        default: false
      force:
        type: boolean
        default: false
  push:
    branches: [main]
    paths:
      - .github/workflows/*.yml
      - .github/workflows/*.yaml
      - workflow-templates/*.yml
      - workflow-templates/*.yaml
      - .github/egress-firewall.yaml
      - .github/retired-workflows.txt
permissions: {}
jobs:
  workflows:
    if: >-
      github.event_name != 'push'
      || (github.repository != 'actions-fyi/.github'
        && (contains(github.event.head_commit.message, 'ci: sync workflows from actions-fyi/.github')
          || contains(join(github.event.head_commit.added, ' '), '.github/workflows/')
          || contains(join(github.event.head_commit.removed, ' '), '.github/workflows/')))
    permissions:
      contents: read
      id-token: write
    uses: actions-fyi/sync-workflows/.github/workflows/_workflow-sync.yml@v1.0.0
    with:
      dry-run: ${{ inputs.dry-run || false }}
      force: ${{ inputs.force || false }}
  dispatch:
    if: github.event_name == 'push' && github.repository == 'actions-fyi/.github'
    permissions:
      id-token: write
    uses: actions-fyi/sync-workflows/.github/workflows/_workflow-sync-dispatch.yml@v1.0.0
```

**`_workflow-sync.yml`** runs the sync in the calling repository, on the schedule, on demand and on the
`workflow-sync` event. Run on demand with `force`, it recreates the repository's open sync pull
request from its default branch. It skips itself in the source. Beyond updating the copies a repository has,
it:

- adds the workflows of the source's `.github/workflows` that the repository doesn't have yet;
- offers the repository, once, the workflow templates whose `conditions` match it;
- syncs `.github/egress-firewall.yaml`, the egress firewall's policy that the workflows run
  under, and adds it where it is missing. Where the repository's custom property `firewall` is
  `true`, its copy has `mode: enforce` instead of the source's `mode: log`;
- removes the workflows the source has retired, which its `.github/retired-workflows.txt` lists;
- keeps the dashboard issue, unless the repository's `WORKFLOW_SYNC_DASHBOARD` variable is
  `false`. It is written with a token of its own, so a dashboard that can't get one only warns.
  It carries the `maintenance` label and the `Dashboard` issue type, where the repository and the
  organization have them.

A repository keeps a workflow out, or keeps its own policy, by naming it in its
`WORKFLOW_SYNC_EXCLUDE` variable: workflow file names and the policy's path, separated by commas
or newlines.

**`_workflow-sync-dispatch.yml`** sends the `workflow-sync` event to the org's repositories, so a change to
the source doesn't wait for their daily run. Only the source runs it: on a push to its `main` that
changes a workflow, a workflow template, the firewall policy or the list of retired workflows. In every other repository a push that changes a
workflow starts the run, and the dispatch job skips. The workflows job syncs on it only when the
push merged a sync pull request, recognized by its title in the head commit's message, which a
squash, a rebase and a merge commit all keep, or when its head commit added or removed a workflow,
as enrolling in a workflow template does. Those are what change the dashboard, which would
otherwise show the merged pull request as open, or the template as not enrolled, until the next
daily run. A push that only edits a workflow, such as Renovate's, skips.

Both get their token from Octo STS, whose trust policies are in `.github/chainguard` of
`actions-fyi/.github` and name the shared workflow by its `job_workflow_ref`:

| Identity | Trusts | Permissions |
| --- | --- | --- |
| `workflow-sync` | `_workflow-sync.yml` of this repository, called from any repository's default branch | contents, pull requests, workflows: write |
| `workflow-sync-dashboard` | the same | issues: write |
| `workflow-sync-dispatch` | `_workflow-sync-dispatch.yml` of this repository, called from the default branch of `actions-fyi/.github` | contents: write |

This repository's own `workflow-sync.yml` calls `_workflow-sync.yml` with `$/`, so there the workflow runs
from `refs/heads/main`, not from a tag; the `workflow-sync` policy has to accept that ref for this
repository to sync itself.
