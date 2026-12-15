# Branch Lineage

[![CI](https://github.com/grimaldi89/branch-lineage/actions/workflows/ci.yml/badge.svg)](https://github.com/grimaldi89/branch-lineage/actions/workflows/ci.yml)

A full graph of every branch in your repository (local, remote and tags), built to answer three questions:

- **Where did this branch fork from?** The real fork point, even after `main` has been merged into the branch.
- **What did each merged PR bring into `main`?** Its own commits, where it forked from and when it came back. Click it to light up only those commits in the graph.
- **Has this hotfix reached every release?** Branch by branch: contained, applied via cherry-pick, or missing.

It was built for teams that ship urgent fixes through a **hotfix branch** (or a backport): the fix goes into `main` through the usual review, then a new branch is cut from the commit that is running in production and receives only that fix, by cherry-pick. That's the release-branch flow of trunk-based development and GitLab Flow's "upstream first"; GitFlow's `hotfix/*` branches, cut from the production tag, raise the same questions. Branch Lineage makes it easy to check, before shipping, that the branch **started from the right commit** and **carries only the fix**.

![Branch Lineage](docs/screenshot.png)

## Installation

Search for **Branch Lineage** in the Extensions view of VS Code, or install it from the [Marketplace](https://marketplace.visualstudio.com/items?itemName=grimaldi89.branch-lineage).

Requirements: VS Code 1.75 or newer and `git` installed on the machine where the project lives. With git 2.41 or newer, the ↑/↓ counts for all branches come from a single `git for-each-ref`; older versions fall back to one call per branch.

> **WSL, Remote SSH and containers:** the extension runs on the project side. Install it *while the window is connected* to that environment.

> **Coming from "Git Fork Graph"?** It's the same extension under a new name. Your `gitForkGraph.*` settings are copied to `branchLineage.*` on first activation. Uninstall the old version.

## Quick start: shipping a fix through a hotfix branch

The fix has already been merged into `main` the usual way (branch, pull request, tests). Now it has to reach production without anything else that went into `main` since the last deploy.

1. **Open the graph:** Command Palette → **Branch Lineage: Open Branch Graph**, or click **Branch Lineage** in the status bar.
2. **Find the commit that is in production.** Type its hash or its tag (e.g. `v3.4.0`) in the search box. If you only know the deploy date, the date column and the tag badges help.
3. **Create the hotfix branch from it.** Right-click that commit → **Copy command: create branch here and switch to it**. Paste it in a terminal and replace `BRANCH-NAME` (e.g. `hotfix/3.4.1`):
   ```bash
   git switch -c hotfix/3.4.1 974559b24223a0ed6929e74a82e2ff04ccff889b
   ```
4. **Bring in only the fix.** Right-click the fix commit → **Copy command: cherry-pick this commit** (it uses `-x`, so the new commit records where it came from, and adds `-m 1` for merge commits). Run it on the hotfix branch.
5. **Check before shipping.** You are now on the hotfix branch, and the focus follows the checkout by default: pick `main` in the **Focus** selector at the top so the branch is compared with `main`. Then click the hotfix branch in the list on the left (branches matching `hotfix|emergenc|release|urgent` are pinned to the top and shown in red). The details panel answers both questions:
   - **Forked from** shows the commit, date and tag the branch started from. It should be the commit that is in production. In the graph, that commit gets an orange ring and a `fork of hotfix/3.4.1` badge.
   - **↑** counts the commits the branch carries. It should be just your fix, listed under **Unique commits** with 🍒 *already in focus* (the same change is already in `main`). Anything else listed there would go to production too. **↓** counts the commits of `main` that stay out.

![A hotfix branch cut from v3.4.0 that carries only the cherry-picked fix](docs/hotfix-branch.png)

Later, select the fix commit itself: the **Releases / hotfix** matrix in the details panel shows which release and hotfix branches already have it, which got it through a cherry-pick and which are still missing it, with a button that copies the command for the missing ones.

The extension only reads the repository and copies commands; you run them.

## How it compares

Branch Lineage is a companion to a git graph, not a replacement. Keep using [Git Graph](https://marketplace.visualstudio.com/items?itemName=mhutchie.git-graph), [GitLens](https://marketplace.visualstudio.com/items?itemName=eamodio.gitlens) or VS Code's built-in Source Control Graph to browse history and run git operations; use Branch Lineage for the questions a graph leaves to you:

| Question | With a regular git graph | With Branch Lineage |
|---|---|---|
| Where did this branch fork from? | Follow the lines by eye, or use `merge-base`, which moves to the latest merge once `main` is merged into the branch | The fork point along the branch's first-parent line, which stays put; nearest tag and date included |
| What exactly did a merged PR bring in? | You see the merge commit, then follow its second parent by eye to find which commits came with it and where they started | Every merge listed with its PR, fork point, merge date and commit count; click one to highlight just its commits |
| Has this hotfix reached every release? | Check each branch (`git branch --contains`), and spot cherry-picks yourself | One matrix: contains / via cherry-pick (with the equivalent commit) / missing, plus the command to fix a missing one |

## Opening it

- Command Palette: **Branch Lineage: Open Branch Graph**
- Or click **Branch Lineage** in the status bar, or the icon in the Source Control view title.

## What you see

**Graph (center)**
- The **focus branch** (the current checkout by default, usually `main`) always sits in the leftmost column, in green.
- Badges: local branch (blue), remote (purple), tag (yellow), focus (green) and hotfix/release branches (red, defined by a configurable pattern).
- `⑂N` marks a commit that N branches fork from.
- **Click a hash** to copy the full hash. Right-click a row to copy the full or short hash, the message, or a branch name.
- The same menu has **Copy command: create branch here**, which copies `git switch -c BRANCH-NAME <hash>` (or `git branch …`, without switching), and **Copy command: cherry-pick this commit**, which copies `git cherry-pick -x <hash>` (with `-m 1` for merge commits). Paste them into a terminal: the extension never runs them.
- `Ctrl+C` copies the selected commit's hash; ↑/↓ navigate and `Ctrl+F` opens search.

**Focus + branch list (left)**
- The **Focus** selector sets the reference branch. By default it **follows the current checkout**: on `main`, the list shows everything that forked from `main`, and it reloads by itself when you switch branches. You can also pin a branch such as `origin/main`.
- **Not in main yet:** branches with commits that are not in the focus branch yet. Each one shows how many commits only it has (`3 new`), where it forked from (the tag, when one sits on that commit, or the hash) and how many focus commits it is missing (`8 behind`).
- **Merged into main:** branches that came back into the focus branch through a merge commit. The name comes from the merge message (`Merge branch 'x'`, `Merge pull request #N from ...`, Gitea's `Merge pull request 'title' (#N) from x into main`, etc.). Each one shows the PR number, the merge date and how many commits it brought in. Everything is read from the merge commit itself, so it still works after the branch is deleted.
- **Already in main:** branches whose commits are all in the focus with no merge commit of their own (fast-forward, rebase or an idle branch), with `= main` or how far behind they are.
- Each section title has an **ⓘ** that explains it. Hover a branch for the rest: fork hash and date, the fork commit's message, the nearest tag and the merge commit.
- Branches matching the hotfix pattern are pinned to the top.
- Branches that were *squash merged* leave no branching trace in git, so they don't show up as merged.
- Click a branch to highlight it: its unique commits stand out, the rest of the graph is dimmed and the fork point gets an orange ring. A branch with nothing of its own (already in the focus) lights up everything it holds.

**Branches shown**
- The **Branches shown** button at the top picks which branches the graph loads: a checklist of local and remote branches with a filter and *all* / *none*. Commits that only hidden branches have leave the graph, and the branch list follows the choice. The focus branch is always shown.
- Right-click a branch, in the graph or the list, for **Hide from the graph** and **Show only this branch**. The footer says how many branches are shown and has a **show all** link.
- The choice is kept per repository. Choosing every branch turns the filter off, so new branches show up again.

**Details panel (bottom)**
- **Commit:** parents (clickable), whether it is already in the focus branch (or only its change, via cherry-pick, with a link to the equivalent commit), where it was cherry-picked from (the `-x` line), the first tag that contains it (handy when deploys create tags), the **branches forked from it**, the branches that contain it and the changed files.
- **Changed files:** click a file to open a **side-by-side diff** against the first parent (read-only). The **open** button opens the current version of the file. Renames, added, deleted and binary files are identified.
- **Releases / hotfix:** for each branch matching the hotfix pattern, shows whether the selected commit **is already in it** (✔), **was applied via cherry-pick** (🍒, with a link to the equivalent commit) or **is still missing** (✘). Answers "has this hotfix gone to every release?". Rows where it is missing have a **copy cherry-pick** button that copies `git switch <branch> && git cherry-pick -x <hash>`. A cherry-pick is recognized by the `-x` line (`cherry picked from commit …`), even if a conflict or a change to a nearby line made the patch different, or else by an identical patch. A pick made without `-x` whose patch changed can't be linked to the original, so it shows as missing; merge commits without `-x` show `?`.
- **Branch:** tip, fork point, comparison with the focus branch and the list of unique commits. Commits marked 🍒 already have an equivalent patch in the focus branch (for example, a hotfix brought back by cherry-pick).

**Open on remote**
- **open on remote** buttons in the details panel and context menu items open the commit, branch, merge commit or **pull request** in your browser. The PR number comes from the message: `Merge pull request #N`, Gitea's `'title' (#N)`, squash `(#N)`, etc.
- With several remotes, a commit opens on the remote that has it; if more than one does, you pick (the last choice comes first). A branch opens on its upstream.
- Supported URL formats: Gitea/Forgejo, GitHub (and Enterprise), GitLab (and self-hosted) and Bitbucket.

### Open on remote: setup

Most repositories need no setup. The web address is inferred from the remote URL:

| Remote URL | Opens |
|---|---|
| `https://github.com/owner/repo.git` | `https://github.com/owner/repo` |
| `git@gitlab.com:group/repo.git`, `ssh://git@host/owner/repo.git` | `https://gitlab.com/group/repo`, `https://host/owner/repo` |
| `~/.ssh/config` alias of GitHub, GitLab, Bitbucket or Codeberg, e.g. `github-work:owner/repo.git` | resolved with `ssh -G`: `https://github.com/owner/repo` |

When it can't be inferred (typically a self-hosted server on a custom port, or an ssh alias of one), the first **Open on remote** asks for the address, prefilled with a best guess, asks which kind of server it is, and saves it in the workspace settings. You can also set it by hand in `.vscode/settings.json`:

```jsonc
{
  // one address for every remote…
  "branchLineage.remoteWebUrl": "http://git.example.com:3000/owner/repo",
  // …or one per remote
  "branchLineage.remoteWebUrl": { "origin": "http://git.example.com:3000/owner/repo" },
  // only for servers whose name doesn't say it (github / gitlab / bitbucket); default: Gitea/Forgejo
  "branchLineage.remoteProvider": "gitlab"
}
```

> `.vscode/settings.json` is often committed. If the address is internal, keep it out of public repositories (for example, add the file to `.gitignore`) or use your user settings instead.

## How the fork point is computed

We follow the branch's main line (*first-parent*) from its tip until we reach the first commit that also exists in the focus branch. This stays correct even if `main` was merged into the branch later on, unlike `merge-base`, which would then point to the most recent merge.

## Settings (`branchLineage.*`)

| Setting | Default | Description |
|---|---|---|
| `focusBranch` | current checkout | Focus branch. Can also be changed with the **Focus** selector in the toolbar. |
| `mergedHistory` | 300 | How many recent merges of the focus branch are analyzed. |
| `maxCommits` | 3000 | Commits per batch; use **Load more commits** to fetch the next batch. |
| `showRemoteBranches` | true | Include `origin/*`. |
| `showTags` | true | Include tags. |
| `highlightPattern` | `hotfix\|emergenc\|release\|urgent` | Regex for hotfix and release branches (also defines the rows of the Releases / hotfix matrix). |
| `remoteWebUrl` | inferred | Repository web address for **Open on remote**: one string, or one per remote. See [setup](#open-on-remote-setup). |
| `remoteProvider` | `auto` | URL format: `gitea`, `github`, `gitlab`, `bitbucket`. `auto` decides by the server name. |
| `showStatusBarItem` | true | Show the status bar shortcut. |

The extension only reads the repository: it never checks out, resets or pushes. The only command that changes anything is **Fetch** (`git fetch --all --prune`), which updates remote branches.

## Large repositories

The branch list takes a fixed number of git calls however many branches and merges the repository has (about 20), and a reload only redoes what changed. On a synthetic repository with 30,000 commits, 830 branches and 300 merges, the list is ready in under a second; on Prometheus (22,000 commits, 480 branches), in about a quarter of a second.

Git answers faster when the repository has a *commit-graph* file. `git gc` and `git maintenance` write it, so most repositories that have been around for a while already have one; a fresh clone may not. The extension never writes to the repository, so it does not create it. To create it yourself:

```bash
git commit-graph write --reachable    # once
git maintenance start                 # or keep it up to date in the background
```

On that synthetic repository it takes the commit details panel (with the release matrix) from 1.3 s to 0.2 s.

## Development

There are no dependencies and no build step. Open this folder in VS Code and press **F5** (Extension Development Host).

```bash
node test/run.js                       # tests: create a temporary git repository and exercise the backend
node test/scenario.js                  # a team's week (PRs, deleted branches, release tag, hotfix) checked end to end
node test/scenario.js --keep ~/demo    # same, and keep the repository to open it in VS Code
node test/perf.js                      # a synthetic large repository: git calls per action and time limits
node test/perf.js --scale 3 --keep ~/big   # 3x bigger, and keep it
npx @vscode/vsce package               # builds branch-lineage-<version>.vsix
python3 scripts/build_vsix.py          # alternative without node
```

CI (GitHub Actions) runs the tests on Linux, Windows and macOS and packages the `.vsix`. Branches, pull requests and releases are described in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
