# Branch Lineage

[![CI](https://github.com/grimaldi89/branch-lineage/actions/workflows/ci.yml/badge.svg)](https://github.com/grimaldi89/branch-lineage/actions/workflows/ci.yml)

A full graph of every branch in your repository (local, remote and tags), built to answer three questions:

- **Where did this branch fork from?** The real fork point, even after `main` has been merged into the branch.
- **What has already come back to `main`?** Including branches that were deleted, rebuilt from their merge commit, and squash-merged branches that are still around.
- **Has this hotfix reached every release?** Branch by branch: contained, applied via cherry-pick, or missing.

It was designed for the *emergency release* flow, where a branch is cut from `main` at the last commit that went to production and is shipped straight to prod.

![Branch Lineage](docs/screenshot.png)

## How it compares

Branch Lineage is a companion to a git graph, not a replacement. Keep using [Git Graph](https://marketplace.visualstudio.com/items?itemName=mhutchie.git-graph), [GitLens](https://marketplace.visualstudio.com/items?itemName=eamodio.gitlens) or VS Code's built-in Source Control Graph to browse history and run git operations; use Branch Lineage for the questions a graph leaves to you:

| Question | With a regular git graph | With Branch Lineage |
|---|---|---|
| Where did this branch fork from? | Follow the lines by eye, or use `merge-base`, which moves to the latest merge once `main` is merged into the branch | The fork point along the branch's first-parent line, which stays put; nearest tag and date included |
| Which branches were merged, including deleted ones? | A deleted branch leaves only its merge commit behind; a squash-merged branch looks unmerged | Rebuilt from merge commits: name, pull request, fork point, merge date and commit count. Squash merges are matched to their squash commit |
| Has this hotfix reached every release? | Check each branch (`git branch --contains`), and spot cherry-picks yourself | One matrix: contains / via cherry-pick (with the equivalent commit) / missing, plus the command to fix a missing one |

## Opening it

- Command Palette: **Branch Lineage: Open Branch Graph**
- Or click **Branch Lineage** in the status bar, or the icon in the Source Control view title.

## What you see

**Graph (center)**
- The **focus branch** (`origin/main` by default) always sits in the leftmost column, in green.
- Badges: local branch (blue), remote (purple), tag (yellow), focus (green) and emergency branches (red, defined by a configurable pattern).
- `⑂N` marks a commit that N branches fork from.
- **Click a hash** to copy the full hash. Right-click a row to copy the full or short hash, the message, or a branch name.
- The same menu has **Copy command: create branch here**, which copies `git switch -c BRANCH-NAME <hash>` (or `git branch …`, without switching), and **Copy command: cherry-pick this commit**, which copies `git cherry-pick -x <hash>` (with `-m 1` for merge commits). Paste them into a terminal: the extension never runs them.
- `Ctrl+C` copies the selected commit's hash; ↑/↓ navigate and `Ctrl+F` opens search.

**Focus + branch list (left)**
- The **Focus** selector sets the reference branch. By default it **follows the current checkout**: on `main`, the list shows everything that forked from `main`, and it reloads by itself when you switch branches. You can also pin a branch such as `origin/main`.
- **Open:** branches with commits that are not in the focus branch yet. Each one shows its fork point (`⑂ hash` + date + nearest tag), `↑` commits only on the branch and `↓` focus commits the branch is missing.
- **Merged:** branches that came back into the focus branch through a merge commit, **including deleted ones**. Those are rebuilt from the merge, and the name comes from the message (`Merge branch 'x'`, `Merge pull request #N from ...`, Gitea's `Merge pull request 'title' (#N) from x into main`, etc.). Each one shows where it forked from, when it was merged and how many commits it brought in. Branches that were **squash merged** are listed here too, marked `squash`, with the squash commit in place of the merge commit.
- **Already contained (no merge commit):** branches integrated by fast-forward or rebase.
- Branches matching the emergency pattern are pinned to the top.
- **Squash merges** ("Squash and merge" on GitHub/GitLab, `git merge --squash`) leave no merge commit, so they are recognized by content while the branch still exists, locally or on a remote: everything the branch changed since it forked is compared with each of the last `mergedHistory` commits of the focus branch (`git patch-id`, ignoring context lines, so it still matches when the focus changed nearby lines before the squash). Once the branch is deleted, nothing in git ties the squash commit to it, so it can't be listed. A `git cherry-pick -x` of one of the branch's own commits is not counted as a squash; that is the 🍒 case below.
- Click a branch to highlight it: its unique commits stand out, the rest of the graph is dimmed and the fork point gets an orange ring.

**Details panel (bottom)**
- **Commit:** parents (clickable), whether it is already in the focus branch (or only its change, via cherry-pick, with a link to the equivalent commit), where it was cherry-picked from (the `-x` line), the first tag that contains it (handy when deploys create tags), the **branches forked from it**, the branches that contain it and the changed files.
- **Changed files:** click a file to open a **side-by-side diff** against the first parent (read-only). The **open** button opens the current version of the file. Renames, added, deleted and binary files are identified.
- **Releases / hotfix:** for each branch matching the emergency pattern, shows whether the selected commit **is already in it** (✔), **was applied via cherry-pick** (🍒, equivalent patch, with the equivalent commit when `-x` was used) or **is still missing** (✘). Answers "has this hotfix gone to every release?". Rows where it is missing have a **copy cherry-pick** button that copies `git switch <branch> && git cherry-pick -x <hash>`. Merge commits only show ✔ or `?`, because a cherry-picked merge can't be compared.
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
| `mergedHistory` | 300 | How many recent merges of the focus branch are analyzed (and how many recent commits are compared when looking for squash merges). |
| `maxCommits` | 3000 | Commits per batch; use **Load more commits** to fetch the next batch. |
| `showRemoteBranches` | true | Include `origin/*`. |
| `showTags` | true | Include tags. |
| `highlightPattern` | `hotfix\|emergenc\|release\|urgent` | Regex for emergency branches (also defines the rows of the Releases / hotfix matrix). |
| `remoteWebUrl` | inferred | Repository web address for **Open on remote**: one string, or one per remote. See [setup](#open-on-remote-setup). |
| `remoteProvider` | `auto` | URL format: `gitea`, `github`, `gitlab`, `bitbucket`. `auto` decides by the server name. |
| `showStatusBarItem` | true | Show the status bar shortcut. |

The extension only reads the repository: it never checks out, resets or pushes. The only command that changes anything is **Fetch** (`git fetch --all --prune`), which updates remote branches.

## Installation

Search for **Branch Lineage** in the Extensions view of VS Code (Marketplace) or of compatible editors (Open VSX: VSCodium, Cursor, etc.).

Requirements: VS Code 1.75 or newer and `git` installed on the machine where the project lives. With git 2.41 or newer, the ↑/↓ counts for all branches come from a single `git for-each-ref`; older versions fall back to one call per branch.

> **WSL, Remote SSH and containers:** the extension runs on the project side. Install it *while the window is connected* to that environment.

> **Coming from "Git Fork Graph"?** It's the same extension under a new name. Your `gitForkGraph.*` settings are copied to `branchLineage.*` on first activation. Uninstall the old version.

## Development

There are no dependencies and no build step. Open this folder in VS Code and press **F5** (Extension Development Host).

```bash
node test/run.js                       # tests: create a temporary git repository and exercise the backend
npx @vscode/vsce package               # builds branch-lineage-<version>.vsix
python3 scripts/build_vsix.py          # alternative without node
```

CI (GitHub Actions) runs the tests on Linux, Windows and macOS and packages the `.vsix`. Branches, pull requests and releases are described in [CONTRIBUTING.md](CONTRIBUTING.md).

## License

[MIT](LICENSE)
