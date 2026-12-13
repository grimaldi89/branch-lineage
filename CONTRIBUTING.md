# Contributing

## Branches

```
feature/*, fix/*, chore/*  ──PR──▶  dev  ──PR──▶  main  ──tag v*──▶  Marketplace
hotfix/*  ─────────────────────────────PR──▶  main   (emergencies only)
```

- **`dev`** is where work is integrated. Branch from it, and open pull requests against it.
- **`main`** is what is released. It only takes pull requests from `dev`, or from a `hotfix/*` branch for an urgent fix. After a hotfix, merge `main` back into `dev`.
- Name branches after what they do: `feature/…`, `fix/…`, `chore/…`, `hotfix/…`.

## Rules (enforced by GitHub)

On both `dev` and `main`:

- Changes only arrive through a pull request; direct pushes, force pushes and deleting the branch are blocked.
- The pull request can only be merged when CI passes: **Tests** on Linux, Windows and macOS, and **Package .vsix** (the extension must package with the official `vsce`).
- On `dev`, the branch must be up to date with `dev` before merging. `main` doesn't require it: every release merge leaves a merge commit on `main` that `dev` never receives, so `dev` would always look out of date. The pull request's CI still tests the result of merging into the current `main`.
- Merge method: **merge commit** only. Branch Lineage itself rebuilds merged branches from merge commits; a squash would make the branch disappear from the graph. Merged branches are deleted automatically.

On `main` only:

- **Allowed source branch**: the pull request must come from `dev` or `hotfix/*` in this repository.

## Tests

```bash
node test/run.js
```

The tests create a temporary git repository and exercise the extension's backend with a fake `vscode` module. New behavior should come with a test.

## Releasing

1. Bump `version` in `package.json` on `dev`, through a pull request like any other change.
2. Open a pull request from `dev` to `main` and merge it once CI is green.
3. Tag the merge on `main` and push the tag:

   ```bash
   git switch main && git pull
   git tag v0.2.1 && git push github v0.2.1
   ```

The **Publish** workflow checks that the tag is on `main` and matches `package.json`, runs the tests, publishes to the VS Code Marketplace (Trusted Publishing, no stored token) and, if `OVSX_PAT` is set, to Open VSX, then attaches the `.vsix` to a GitHub release.
