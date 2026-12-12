'use strict';
/**
 * Dependency-free tests: builds a temporary git repository with a hotfix/release
 * scenario and exercises the extension backend against a fake `vscode` module.
 *
 * Usage: node test/run.js
 */
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

// ---------- fake vscode ----------
const calls = [];
const posts = [];
// package.json defaults (real VS Code applies them by itself)
const config = {};
for (const [k, v] of Object.entries(require('../package.json').contributes.configuration.properties)) config[k.replace('branchLineage.', '')] = v.default;
// simulated settings.json per section and scope (1 = Global, 2 = Workspace), for the migration test
const settings = { gitForkGraph: { 1: {}, 2: {} }, branchLineage: { 1: {}, 2: {} } };
const vscodeMock = {
  Uri: {
    file: (p) => ({ scheme: 'file', fsPath: p, path: p }),
    from: (o) => ({ ...o }),
    joinPath: (u, ...p) => ({ fsPath: path.join(u.fsPath, ...p) }),
    parse: (s) => ({ toString: () => s }),
  },
  window: {
    createWebviewPanel: () => ({
      webview: { html: '', cspSource: '', asWebviewUri: (u) => u.fsPath, postMessage: (m) => posts.push(m), onDidReceiveMessage: () => {} },
      onDidDispose: () => {},
      reveal: () => {},
    }),
    showWarningMessage: async (...a) => calls.push(['warn', ...a]),
    showErrorMessage: async (...a) => calls.push(['error', ...a]),
    setStatusBarMessage: () => {},
    withProgress: (_o, f) => f(),
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: os.tmpdir() } }],
    getConfiguration: (section) =>
      section === 'branchLineage'
        ? {
            get: (k, d) => (k in config ? config[k] : d),
            inspect: (k) => ({ globalValue: settings.branchLineage[1][k], workspaceValue: settings.branchLineage[2][k] }),
            update: async (k, v, target) => (settings.branchLineage[target][k] = v),
          }
        : {
            get: () => undefined,
            inspect: (k) => ({ globalValue: settings[section][1][k], workspaceValue: settings[section][2][k] }),
            update: async () => {},
          },
  },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  commands: { executeCommand: async (...a) => calls.push(['cmd', ...a]) },
  env: { openExternal: async (u) => calls.push(['open', u.toString()]), clipboard: { writeText: async () => {} } },
  extensions: { getExtension: () => undefined },
  ViewColumn: { Active: 1 },
  ProgressLocation: { Notification: 1 },
  ThemeIcon: class {},
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'vscode' ? 'vscode' : origResolve.call(this, req, ...rest);
};
require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscodeMock };

const T = require('../extension.js')._test;

// ---------- helpers ----------
let failures = 0;
async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✔ ${name}`);
  } catch (e) {
    failures++;
    console.log(`  ✘ ${name}\n    ${(e.stack || e).toString().split('\n').slice(0, 4).join('\n    ')}`);
  }
}

let clock = 1700000000;
function git(cwd, ...args) {
  clock += 60;
  const date = `${clock} +0000`;
  return cp
    .execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
    })
    .trim();
}
const write = (dir, f, s) => {
  fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
  fs.writeFileSync(path.join(dir, f), s);
};

// ---------- scenario ----------
function makeRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-lineage-test-'));
  const emptyConfig = path.join(dir, '..', path.basename(dir) + '.gitconfig');
  fs.writeFileSync(emptyConfig, ''); // isolate from ~/.gitconfig on every OS
  Object.assign(process.env, {
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 't@example.com',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyConfig,
  });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false'); // Windows runners ship with autocrlf=true
  write(dir, 'a.txt', 'line 1\nline 2\nline 3\n');
  write(dir, 'old.txt', 'content that will be renamed\n'.repeat(5));
  write(dir, 'remove.txt', 'bye\n');
  fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([0, 1, 2, 3, 0, 255]));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'initial');
  const root = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'tag', 'v1.0');

  // hotfix forks from v1.0
  git(dir, 'checkout', '-q', '-b', 'hotfix/emerg-1');
  write(dir, 'a.txt', 'line 1\nline 2 FIXED\nline 3\n');
  git(dir, 'commit', '-q', '-am', 'fix line 2');
  const fix = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'branch', 'release/1.0'); // release that already contains the fix

  // main moves on; release/2.0 forks before the cherry-pick
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'b.txt', 'new\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'add b');
  git(dir, 'branch', 'release/2.0');

  // fix brought back by cherry-pick; release/3.0 forks afterwards
  git(dir, 'cherry-pick', '-x', fix);
  const picked = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'branch', 'release/3.0');

  // commit with rename, delete, add and binary
  git(dir, 'mv', 'old.txt', 'new.txt');
  git(dir, 'rm', '-q', 'remove.txt');
  write(dir, 'dir/c.txt', 'c\n');
  fs.writeFileSync(path.join(dir, 'bin.dat'), Buffer.from([9, 0, 9, 0]));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'reorganize files');
  const reorg = git(dir, 'rev-parse', 'HEAD');

  // feature merged with a Gitea-style message, then deleted
  git(dir, 'checkout', '-q', '-b', 'feature/x');
  write(dir, 'x.txt', 'x\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'feature x');
  git(dir, 'checkout', '-q', 'main');
  write(dir, 'm.txt', 'm\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'another commit on main');
  git(dir, 'merge', '-q', '--no-ff', 'feature/x', '-m', "Merge pull request 'Feature X' (#7) from feature/x into main");
  const merge = git(dir, 'rev-parse', 'HEAD');
  git(dir, 'branch', '-q', '-D', 'feature/x');

  // open branch
  git(dir, 'checkout', '-q', '-b', 'feature/open');
  write(dir, 'y.txt', 'y\n');
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'work in progress');
  git(dir, 'checkout', '-q', 'main');
  return { dir, root, fix, picked, reorg, merge };
}

function newPanel(dir) {
  const context = { extensionUri: { fsPath: path.resolve(__dirname, '..') }, workspaceState: { get: () => undefined, update: async () => {} } };
  return new T.GraphPanel(context, dir);
}
const lastPost = (type) => [...posts].reverse().find((m) => m.type === type);

// ---------- tests ----------
(async () => {
  console.log('pure functions');
  await test('parseMergeName: Gitea, GitHub and git', () => {
    assert.strictEqual(T.parseMergeName("Merge pull request 'Title' (#12) from hotfix/a into main"), 'hotfix/a (PR #12)');
    assert.strictEqual(T.parseMergeName("Merge pull request 'x' (#3) from someone:feat into main"), 'feat (PR #3)');
    assert.strictEqual(T.parseMergeName('Merge pull request #5 from org/feature/y'), 'feature/y (PR #5)');
    assert.strictEqual(T.parseMergeName("Merge branch 'release/1.2'"), 'release/1.2');
  });
  await test('parseCherryPickedFrom', () => {
    const h = 'a'.repeat(40);
    assert.deepStrictEqual(T.parseCherryPickedFrom(`fix\n\n(cherry picked from commit ${h})`), [h]);
    assert.deepStrictEqual(T.parseCherryPickedFrom('plain message'), []);
  });
  await test('parsePrNumber', () => {
    assert.strictEqual(T.parsePrNumber("Merge pull request 'T' (#12) from a into main"), 12);
    assert.strictEqual(T.parsePrNumber('Merge pull request #5 from org/y'), 5);
    assert.strictEqual(T.parsePrNumber('Fix login (#44)'), 44);
    assert.strictEqual(T.parsePrNumber('Merged in feat (pull request #9)'), 9);
    assert.strictEqual(T.parsePrNumber('Merged PR 31: something'), 31);
    assert.strictEqual(T.parsePrNumber('plain commit'), null);
  });
  await test('remoteToWebUrl', () => {
    assert.strictEqual(T.remoteToWebUrl('https://github.com/o/r.git'), 'https://github.com/o/r');
    assert.strictEqual(T.remoteToWebUrl('https://user:tok@gitea.local/o/r.git'), 'https://gitea.local/o/r');
    assert.strictEqual(T.remoteToWebUrl('http://10.0.0.5:3000/owner/repo.git'), 'http://10.0.0.5:3000/owner/repo');
    assert.strictEqual(T.remoteToWebUrl('git@github.com:o/r.git'), 'https://github.com/o/r');
    assert.strictEqual(T.remoteToWebUrl('ssh://git@gitlab.com:2222/g/sub/r.git'), 'https://gitlab.com/g/sub/r');
    assert.strictEqual(T.remoteToWebUrl('gitea:owner/repo.git'), null, 'an ssh alias cannot be inferred');
  });
  await test('buildWebUrl per provider', () => {
    const b = 'http://h:3000/o/r';
    assert.strictEqual(T.buildWebUrl(b, 'gitea', 'branch', 'hotfix/a b'), 'http://h:3000/o/r/src/branch/hotfix/a%20b');
    assert.strictEqual(T.buildWebUrl(b, 'gitea', 'pr', 7), 'http://h:3000/o/r/pulls/7');
    assert.strictEqual(T.buildWebUrl(b, 'github', 'commit', 'abc'), 'http://h:3000/o/r/commit/abc');
    assert.strictEqual(T.buildWebUrl(b, 'gitlab', 'pr', 2), 'http://h:3000/o/r/-/merge_requests/2');
    assert.strictEqual(T.detectProvider('https://github.com/o/r', 'auto'), 'github');
    assert.strictEqual(T.detectProvider('http://192.168.0.1:3000/o/r', 'auto'), 'gitea');
    assert.strictEqual(T.detectProvider('https://github.com/o/r', 'gitlab'), 'gitlab');
  });

  await test('migrates legacy settings (gitForkGraph.*) without overwriting new ones', async () => {
    settings.gitForkGraph[1] = { remoteWebUrl: 'http://legacy/o/r', maxCommits: 500 };
    settings.gitForkGraph[2] = { focusBranch: 'origin/main', showTags: false };
    settings.branchLineage[1] = { maxCommits: 9000 };
    await T.migrateLegacySettings();
    assert.deepStrictEqual(settings.branchLineage[1], { maxCommits: 9000, remoteWebUrl: 'http://legacy/o/r' });
    assert.deepStrictEqual(settings.branchLineage[2], { focusBranch: 'origin/main', showTags: false });
  });

  console.log('backend on a real repository');
  const R = makeRepo();
  const panel = newPanel(R.dir);
  await panel.load({});
  const graph = lastPost('graph');
  const br = lastPost('branches');

  await test('load: graph and branch analysis', () => {
    assert.ok(graph && graph.commits.length >= 8);
    assert.strictEqual(graph.mainRef.name, 'main');
    const open = br.branches.find((b) => b.name === 'feature/open');
    assert.deepStrictEqual([open.ahead, open.behind, open.merged], [1, 0, false]);
    assert.strictEqual(open.fork, R.merge);
    const hot = br.branches.find((b) => b.name === 'hotfix/emerg-1');
    assert.strictEqual(hot.fork, R.root);
    assert.strictEqual(hot.forkTag, 'v1.0', 'forked exactly from v1.0');
  });

  await test('bulk ahead-behind == per-branch fallback', async () => {
    const fast = br.branches.map(({ name, ahead, behind, fork, merged }) => ({ name, ahead, behind, fork, merged }));
    T.GraphPanel.noAheadBehind = true;
    await panel.load({});
    T.GraphPanel.noAheadBehind = false;
    const slow = lastPost('branches').branches.map(({ name, ahead, behind, fork, merged }) => ({ name, ahead, behind, fork, merged }));
    const byName = (a, b) => a.name.localeCompare(b.name);
    assert.deepStrictEqual(fast.sort(byName), slow.sort(byName));
  });

  await test('Gitea merge: name, PR and deleted branch', () => {
    const m = br.merges.find((x) => x.merge === R.merge);
    assert.ok(m, 'merge found');
    assert.strictEqual(m.name, 'feature/x (PR #7)');
    assert.strictEqual(m.pr, 7);
    assert.deepStrictEqual(m.refs, []);
  });

  await test('commitDetails: files (rename, delete, add, binary)', async () => {
    await panel.commitDetails(R.reorg);
    const d = lastPost('commitDetails');
    const by = Object.fromEntries(d.files.map((f) => [f.path, f]));
    assert.strictEqual(by['new.txt'].status, 'R');
    assert.strictEqual(by['new.txt'].oldPath, 'old.txt');
    assert.strictEqual(by['remove.txt'].status, 'D');
    assert.strictEqual(by['remove.txt'].del, 1);
    assert.strictEqual(by['dir/c.txt'].status, 'A');
    assert.strictEqual(by['dir/c.txt'].add, 1);
    assert.strictEqual(by['bin.dat'].binary, true);
    assert.strictEqual(d.files.length, 4);
  });

  await test('commitDetails: root commit lists files as added', async () => {
    await panel.commitDetails(R.root);
    const d = lastPost('commitDetails');
    assert.strictEqual(d.parents.length, 0);
    assert.deepStrictEqual(d.files.map((f) => f.status + ' ' + f.path).sort(), ['A a.txt', 'A bin.dat', 'A old.txt', 'A remove.txt']);
  });

  await test('commitDetails: merge diffs against the first parent and carries the PR', async () => {
    await panel.commitDetails(R.merge);
    const d = lastPost('commitDetails');
    assert.strictEqual(d.pr, 7);
    assert.deepStrictEqual(d.files.map((f) => f.path), ['x.txt']);
  });

  await test('hotfix release matrix: contains / cherry-pick / missing', async () => {
    posts.length = 0;
    await panel.commitDetails(R.fix);
    const r = lastPost('commitReleases');
    assert.ok(r && r.hash === R.fix);
    const st = Object.fromEntries(r.releases.map((x) => [x.name, x.state]));
    assert.deepStrictEqual(st, {
      'hotfix/emerg-1': 'contains',
      'release/1.0': 'contains',
      'release/2.0': 'missing',
      'release/3.0': 'cherry',
    });
    assert.strictEqual(r.releases.find((x) => x.name === 'release/3.0').via, R.picked, 'equivalent commit found via the -x line');
  });

  await test('"In main?": not in history, but the change is there via cherry-pick', async () => {
    posts.length = 0;
    await panel.commitDetails(R.fix);
    assert.strictEqual(lastPost('commitDetails').inMain, false);
    assert.deepStrictEqual(lastPost('commitReleases').mainStatus, { state: 'cherry', via: R.picked });
  });

  await test('cherry-picked commit: shows its origin and finds the original in other branches', async () => {
    posts.length = 0;
    await panel.commitDetails(R.picked);
    const d = lastPost('commitDetails');
    assert.deepStrictEqual(d.cherryPickedFrom, [R.fix]);
    assert.strictEqual(d.inMain, true);
    const r = lastPost('commitReleases');
    assert.strictEqual(r.mainStatus, null, 'already in main: no extra check');
    const hot = r.releases.find((x) => x.name === 'hotfix/emerg-1');
    assert.deepStrictEqual([hot.state, hot.via], ['cherry', R.fix]);
    assert.strictEqual(r.releases.find((x) => x.name === 'release/2.0').state, 'missing');
  });

  await test('release matrix: merge is "unknown" when not contained', async () => {
    posts.length = 0;
    await panel.commitDetails(R.merge);
    const st = Object.fromEntries(lastPost('commitReleases').releases.map((x) => [x.name, x.state]));
    assert.strictEqual(st['release/2.0'], 'unknown');
  });

  await test('release matrix: empty pattern sends no matrix', async () => {
    const saved = config.highlightPattern;
    config.highlightPattern = '';
    posts.length = 0;
    await panel.commitDetails(R.fix);
    config.highlightPattern = saved;
    const r = lastPost('commitReleases');
    assert.strictEqual(r.releases, null, 'no matrix without a pattern');
    assert.strictEqual(r.mainStatus.state, 'cherry', '"In main?" is still checked');
  });

  await test('openDiff: revision URIs and content', async () => {
    calls.length = 0;
    await panel.openDiff({ hash: R.fix, parent: R.root, path: 'a.txt', status: 'M' });
    const [, cmd, left, right, title] = calls.find((c) => c[0] === 'cmd');
    assert.strictEqual(cmd, 'vscode.diff');
    assert.match(title, /^a\.txt \(/);
    assert.strictEqual(await T.contentProvider.provideTextDocumentContent(left), 'line 1\nline 2\nline 3\n');
    assert.strictEqual(await T.contentProvider.provideTextDocumentContent(right), 'line 1\nline 2 FIXED\nline 3\n');
  });

  await test('openDiff: added file and rename', async () => {
    calls.length = 0;
    await panel.openDiff({ hash: R.reorg, parent: 'HEAD~1', path: 'dir/c.txt', status: 'A' });
    await panel.openDiff({ hash: R.reorg, parent: R.reorg + '~1', path: 'new.txt', oldPath: 'old.txt', status: 'R' });
    const [a, r] = calls.filter((c) => c[0] === 'cmd');
    assert.strictEqual(await T.contentProvider.provideTextDocumentContent(a[2]), '');
    assert.strictEqual(await T.contentProvider.provideTextDocumentContent(a[3]), 'c\n');
    assert.strictEqual(await T.contentProvider.provideTextDocumentContent(r[2]), 'content that will be renamed\n'.repeat(5));
  });

  await test('openRemote: warns when there is no remote', async () => {
    calls.length = 0;
    await panel.openRemote({ kind: 'commit', value: R.fix });
    assert.match(calls[0][1], /no remote configured/);
  });

  await test('openRemote: ssh alias asks for remoteWebUrl', async () => {
    git(R.dir, 'remote', 'add', 'origin', 'gitea:owner/repo.git');
    calls.length = 0;
    await panel.openRemote({ kind: 'commit', value: R.fix });
    assert.match(calls[0][1], /remoteWebUrl/);
    assert.ok(!calls.some((c) => c[0] === 'open'));
  });

  await test('openRemote: configured remoteWebUrl (Gitea) — commit, PR and branch with upstream', async () => {
    config.remoteWebUrl = 'http://10.0.0.5:3000/owner/repo';
    // simulate origin/hotfix/emerg-1 as the local branch's upstream
    git(R.dir, 'update-ref', 'refs/remotes/origin/hotfix/emerg-1', R.fix);
    git(R.dir, 'branch', '-q', '--set-upstream-to=origin/hotfix/emerg-1', 'hotfix/emerg-1');
    calls.length = 0;
    await panel.openRemote({ kind: 'commit', value: R.fix });
    await panel.openRemote({ kind: 'pr', value: '7' });
    await panel.openRemote({ kind: 'branch', value: 'hotfix/emerg-1' });
    await panel.openRemote({ kind: 'branch', value: 'origin/hotfix/emerg-1' });
    config.remoteWebUrl = '';
    assert.deepStrictEqual(
      calls.filter((c) => c[0] === 'open').map((c) => c[1]),
      [
        `http://10.0.0.5:3000/owner/repo/commit/${R.fix}`,
        'http://10.0.0.5:3000/owner/repo/pulls/7',
        'http://10.0.0.5:3000/owner/repo/src/branch/hotfix/emerg-1',
        'http://10.0.0.5:3000/owner/repo/src/branch/hotfix/emerg-1',
      ]
    );
  });

  await test('openRemote: GitHub https URL inferred', async () => {
    git(R.dir, 'remote', 'set-url', 'origin', 'git@github.com:o/r.git');
    calls.length = 0;
    await panel.openRemote({ kind: 'branch', value: 'main' });
    assert.deepStrictEqual(calls.map((c) => c[1]), ['https://github.com/o/r/tree/main']);
  });

  try {
    fs.rmSync(R.dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (_) {
    /* Windows sometimes holds .git files open; the directory is temporary anyway */
  }
  console.log(failures ? `\n${failures} failure(s)` : '\nall tests passed');
  process.exit(failures ? 1 : 0);
})();
