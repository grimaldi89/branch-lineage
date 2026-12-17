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
const answers = [];
const posts = [];
const treeViews = [];
const registeredCommands = new Map();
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
    // Dialogs record the call and return the next queued answer (undefined = dismissed).
    showWarningMessage: async (...a) => (calls.push(['warn', ...a]), answers.shift()),
    showInformationMessage: async (...a) => (calls.push(['info', ...a]), answers.shift()),
    showInputBox: async (o) => (calls.push(['input', o]), answers.shift()),
    showQuickPick: async (items, o) => (calls.push(['pick', items, o]), answers.shift()),
    showErrorMessage: async (...a) => calls.push(['error', ...a]),
    setStatusBarMessage: () => {},
    withProgress: (_o, f) => f(),
    // used by activate()
    createTreeView: (id, opts) => {
      const view = { id, opts, listeners: [], onDidChangeVisibility: (f) => (view.listeners.push(f), { dispose() {} }), dispose() {} };
      treeViews.push(view);
      return view;
    },
    createStatusBarItem: () => ({ show() {}, hide() {}, dispose() {} }),
  },
  workspace: {
    workspaceFolders: [{ uri: { fsPath: os.tmpdir() } }],
    getConfiguration: (section) =>
      section === 'branchLineage'
        ? {
            get: (k, d) => (k in config ? config[k] : d),
            inspect: (k) => ({ globalValue: settings.branchLineage[1][k], workspaceValue: settings.branchLineage[2][k] }),
            update: async (k, v, target) => {
              settings.branchLineage[target][k] = v;
              config[k] = v;
            },
          }
        : {
            get: () => undefined,
            inspect: (k) => ({ globalValue: settings[section][1][k], workspaceValue: settings[section][2][k] }),
            update: async () => {},
          },
    registerTextDocumentContentProvider: () => ({ dispose() {} }),
    onDidChangeConfiguration: () => ({ dispose() {} }),
  },
  ConfigurationTarget: { Global: 1, Workspace: 2 },
  StatusBarAlignment: { Left: 1, Right: 2 },
  commands: {
    executeCommand: async (...a) => calls.push(['cmd', ...a]),
    registerCommand: (id, f) => (registeredCommands.set(id, f), { dispose() {} }),
  },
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
  await test('splitRemote and configuredWebUrl', () => {
    assert.deepStrictEqual(T.splitRemote('gitea:owner/repo.git'), { host: 'gitea', path: 'owner/repo' });
    assert.deepStrictEqual(T.splitRemote('ssh://git@host:2222/g/r.git'), { host: 'host', path: 'g/r' });
    assert.deepStrictEqual(T.splitRemote('https://h.com/o/r'), { host: 'h.com', path: 'o/r' });
    assert.strictEqual(T.configuredWebUrl(' http://a/o/r ', 'origin'), 'http://a/o/r');
    assert.strictEqual(T.configuredWebUrl({ origin: 'http://a/o/r' }, 'origin'), 'http://a/o/r');
    assert.strictEqual(T.configuredWebUrl({ origin: 'http://a/o/r' }, 'github'), null);
    assert.strictEqual(T.configuredWebUrl({ '*': 'http://b/o/r' }, 'github'), 'http://b/o/r');
    assert.strictEqual(T.configuredWebUrl('', 'origin'), null);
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

  await test('branchDetails on the focus itself: tip and "contained", not empty', async () => {
    await panel.branchDetails('main');
    const d = lastPost('branchDetails');
    assert.strictEqual(d.ref, 'main');
    assert.deepStrictEqual(d.unique, []);
    assert.ok(d.info, 'the focus has info even though it is not in the branch list');
    assert.strictEqual(d.info.tip, graph.mainRef.hash);
    assert.deepStrictEqual([d.info.ahead, d.info.behind, d.info.merged], [0, 0, true]);
  });

  await test('Branches shown: the graph walks only the chosen branches plus the focus; null shows all again', async () => {
    const state = new Map();
    const context = { extensionUri: { fsPath: path.resolve(__dirname, '..') }, workspaceState: { get: (k) => state.get(k), update: async (k, v) => void state.set(k, v) } };
    const p = new T.GraphPanel(context, R.dir);
    await p.onMessage({ type: 'setVisibleBranches', names: ['feature/open'] });
    const g = lastPost('graph');
    const hashes = new Set(g.commits.map((c) => c.h));
    const names = g.refs.map((r) => r.name);
    assert.deepStrictEqual(g.visibleBranches, ['feature/open']);
    assert.ok(hashes.has(graph.mainRef.hash), 'the focus is always walked');
    assert.ok(!hashes.has(R.fix), 'the hidden hotfix commit is not loaded');
    assert.ok(names.includes('feature/open') && names.includes('main'));
    assert.ok(!names.includes('hotfix/emerg-1') && !names.includes('release/1.0'), 'hidden branches have no label');
    assert.ok(names.includes('v1.0') || g.refs.every((r) => r.type !== 'tag'), 'a tag on a loaded commit keeps its label');
    assert.ok(g.allBranches.includes('hotfix/emerg-1'), 'the picker still lists every branch');
    assert.deepStrictEqual(lastPost('branches').branches.map((b) => b.name), ['feature/open'], 'the branch list follows the choice');
    await p.onMessage({ type: 'setVisibleBranches', names: null });
    const all = lastPost('graph');
    assert.strictEqual(all.visibleBranches, null);
    assert.ok(all.commits.some((c) => c.h === R.fix), 'everything is back');
  });

  await test('Load more: only the next batch, in the same order as one big load; the branches are not analyzed again', async () => {
    const keep = config.maxCommits;
    config.maxCommits = 3;
    try {
      const p = newPanel(R.dir);
      await p.load({});
      const first = lastPost('graph');
      assert.strictEqual(first.commits.length, 3);
      assert.ok(first.hasMore);
      const got = [...first.commits];
      const gitCalls = [];
      const real = p.git;
      p.git = (a, o) => (gitCalls.push(a), real.call(p, a, o));
      let more;
      do {
        posts.length = 0;
        gitCalls.length = 0;
        await p.onMessage({ type: 'loadMore' });
        more = lastPost('moreCommits');
        assert.ok(more, 'a batch is appended, not a full reload');
        assert.ok(!lastPost('graph') && !lastPost('branches'), 'the graph and the branch list are not sent again');
        assert.ok(more.commits.length <= 3);
        assert.ok(gitCalls.length <= 3, `${gitCalls.length} git calls`);
        got.push(...more.commits);
      } while (more.hasMore);
      assert.strictEqual(more.limit, got.length + 3 - more.commits.length);
      config.maxCommits = 1000;
      posts.length = 0;
      await newPanel(R.dir).load({});
      assert.deepStrictEqual(got, lastPost('graph').commits, 'the batches put together are the whole history, in order');
    } finally {
      config.maxCommits = keep;
    }
  });

  await test('Load more: a click while a batch is on its way is ignored', async () => {
    const keep = config.maxCommits;
    config.maxCommits = 3;
    try {
      const p = newPanel(R.dir);
      await p.load({});
      posts.length = 0;
      await Promise.all([p.onMessage({ type: 'loadMore' }), p.onMessage({ type: 'loadMore' }), p.onMessage({ type: 'loadMore' })]);
      assert.strictEqual(posts.filter((m) => m.type === 'moreCommits').length, 1);
      assert.strictEqual(lastPost('moreCommits').limit, 6);
    } finally {
      config.maxCommits = keep;
    }
  });

  await test('Load more: when the refs moved since the last load, everything is reloaded with one more batch', async () => {
    const keep = config.maxCommits;
    config.maxCommits = 3;
    try {
      const p = newPanel(R.dir);
      await p.load({});
      git(R.dir, 'branch', 'tmp/moved', 'main~1');
      posts.length = 0;
      await p.onMessage({ type: 'loadMore' });
      assert.ok(!lastPost('moreCommits'), 'no batch that would not line up');
      assert.strictEqual(lastPost('graph').commits.length, 6);
      assert.ok(lastPost('branches'), 'the branch list is analyzed again');
    } finally {
      git(R.dir, 'branch', '-D', 'tmp/moved');
      config.maxCommits = keep;
    }
  });

  await test('Load more with "Branches shown": a tag gets its label once its commit is loaded', async () => {
    const keep = [config.maxCommits, config.showTags];
    config.maxCommits = 3;
    config.showTags = true;
    try {
      const state = new Map([[`visibleBranches:${R.dir}`, ['feature/open']]]);
      const context = { extensionUri: { fsPath: path.resolve(__dirname, '..') }, workspaceState: { get: (k) => state.get(k), update: async (k, v) => void state.set(k, v) } };
      const p = new T.GraphPanel(context, R.dir);
      posts.length = 0;
      await p.load({});
      assert.ok(!lastPost('graph').refs.some((r) => r.name === 'v1.0'), 'the root commit is not loaded yet');
      const added = [];
      let more;
      do {
        posts.length = 0;
        await p.onMessage({ type: 'loadMore' });
        more = lastPost('moreCommits');
        added.push(...more.refs);
      } while (more.hasMore);
      assert.deepStrictEqual(added.map((r) => r.name), ['v1.0']);
      assert.strictEqual(added[0].hash, R.root);
    } finally {
      [config.maxCommits, config.showTags] = keep;
    }
  });

  await test('nearest tag of a fork point is cached, and refreshed when the tags change', async () => {
    const p = newPanel(R.dir);
    await p.load({});
    const before = lastPost('branches').branches.find((b) => b.name === 'feature/open');
    assert.strictEqual(before.fork, R.merge);
    git(R.dir, 'tag', 'v1.5', R.merge);
    try {
      await p.load({});
      const after = lastPost('branches').branches.find((b) => b.name === 'feature/open');
      assert.notStrictEqual(before.forkTag, 'v1.5');
      assert.strictEqual(after.forkTag, 'v1.5', 'the new tag on the fork point replaces the cached one');
    } finally {
      git(R.dir, 'tag', '-d', 'v1.5');
    }
    await p.load({});
    assert.strictEqual(lastPost('branches').branches.find((b) => b.name === 'feature/open').forkTag, before.forkTag, 'and goes away with it');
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

  await test('cherry-pick into main: -x after a conflict or a nearby change, no -x, no -x with a different patch', async () => {
    // release/2.5 gets fixes; main moves on and receives them by cherry-pick in different ways
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-lineage-pick-'));
    git(dir, 'init', '-q', '-b', 'main');
    git(dir, 'config', 'core.autocrlf', 'false');
    for (const f of ['s', 'r', 'f', 'h', 'v']) write(dir, `${f}.txt`, `${f} 1\n`);
    write(dir, 'n.txt', 'n 1\nlayout v1\nkeep\ntax id: missing\nend\n');
    git(dir, 'add', '.');
    git(dir, 'commit', '-q', '-m', 'release 2.5.0');
    git(dir, 'checkout', '-q', '-b', 'release/2.5');
    const fix = (f, text, msg) => (write(dir, `${f}.txt`, text), git(dir, 'commit', '-q', '-am', msg), git(dir, 'rev-parse', 'HEAD'));
    const A = fix('s', 's 1 fixed\n', 'fix A');
    const B = fix('r', 'r 1 fixed\n', 'fix B');
    const C = fix('f', 'f 1 fixed\n', 'fix C');
    const D = fix('h', 'h 1 fixed\n', 'fix D');
    const E = fix('v', 'v 2\n', 'fix E');
    const F = fix('n', 'n 1\nlayout v1\nkeep\ntax id: 123\nend\n', 'fix F');
    git(dir, 'checkout', '-q', 'main');
    write(dir, 'f.txt', 'f 2\n');
    write(dir, 'h.txt', 'h 2\n');
    write(dir, 'n.txt', 'n 1\nlayout v2\nkeep\ntax id: missing\nend\n'); // a line near F's change: no conflict, different patch
    git(dir, 'commit', '-q', '-am', 'main changes f, h and a line near F');
    const pick = (h, x, resolved) => {
      try {
        git(dir, 'cherry-pick', ...(x ? ['-x'] : []), h);
      } catch (_) {
        // conflict: resolved by hand, so the patch differs from the original
        write(dir, resolved[0], resolved[1]);
        git(dir, 'add', '.');
        cp.execFileSync('git', ['-c', 'core.editor=true', 'cherry-pick', '--continue'], { cwd: dir, stdio: 'ignore' });
      }
      return git(dir, 'rev-parse', 'HEAD');
    };
    const pA = pick(A, true);
    const pB = pick(B, false);
    const pC = pick(C, true, ['f.txt', 'f 2 fixed\n']);
    pick(D, false, ['h.txt', 'h 2 fixed\n']);
    const pF = pick(F, true);
    const p = newPanel(dir);
    await p.load({});
    const status = async (h) => {
      posts.length = 0;
      await p.commitDetails(h);
      const r = lastPost('commitReleases');
      return [r.mainStatus.state, r.mainStatus.via];
    };
    assert.deepStrictEqual(await status(A), ['cherry', pA], '-x, clean');
    assert.deepStrictEqual(await status(B), ['cherry', pB], 'no -x: same patch, equivalent commit found');
    assert.deepStrictEqual(await status(C), ['cherry', pC], '-x with a conflict: the patch changed, the -x line still links them');
    assert.deepStrictEqual(await status(D), ['missing', null], 'no -x and a different patch: nothing links them');
    assert.deepStrictEqual(await status(E), ['missing', null], 'not picked');
    assert.deepStrictEqual(await status(F), ['cherry', pF], '-x, clean, but main changed a nearby line: different patch, linked by -x');
    // the other way around: from main's copy, the release matrix finds the original
    for (const [copy, orig] of [[pA, A], [pB, B], [pC, C], [pF, F]]) {
      posts.length = 0;
      await p.commitDetails(copy);
      const row = lastPost('commitReleases').releases.find((x) => x.name === 'release/2.5');
      assert.deepStrictEqual([row.state, row.via], ['cherry', orig], `copy ${copy.slice(0, 7)}`);
    }
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch (_) {
      /* temporary */
    }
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

  // ssh -G with a private config, so aliases resolve the same way on every machine
  const sshConfig = path.join(os.tmpdir(), `branch-lineage-ssh-${process.pid}`);
  fs.writeFileSync(sshConfig, 'Host gh-work\n  HostName github.com\nHost gitea\n  HostName 10.0.0.5\n');
  T.ssh.command = ['ssh', '-F', sshConfig];
  let hasSsh = true;
  try {
    cp.execFileSync('ssh', ['-V'], { stdio: 'ignore' });
  } catch (_) {
    hasSsh = false;
  }
  const opened = () => calls.filter((c) => c[0] === 'open').map((c) => c[1]);
  const reset = () => {
    calls.length = 0;
    answers.length = 0;
  };

  await test('openRemote: warns when there is no remote', async () => {
    config.remoteWebUrl = ''; // the migration test above wrote one
    reset();
    await panel.openRemote({ kind: 'commit', value: R.fix });
    assert.match(calls[0][1], /no remote/);
  });

  await test('openRemote: self-hosted alias → guided setup, saved per remote, then opens directly', async () => {
    git(R.dir, 'remote', 'add', 'origin', 'gitea:owner/repo.git');
    git(R.dir, 'update-ref', 'refs/remotes/origin/hotfix/emerg-1', R.fix);
    reset();
    answers.push('Set web address', 'http://10.0.0.5:3000/owner/repo/', { label: 'Gitea / Forgejo', value: 'gitea' });
    await panel.openRemote({ kind: 'commit', value: R.fix });
    const input = calls.find((c) => c[0] === 'input')[1];
    assert.strictEqual(input.value, hasSsh ? 'https://10.0.0.5/owner/repo' : 'https://gitea/owner/repo', 'prefilled from ssh -G');
    assert.strictEqual(input.validateInput('not a url') !== null, true);
    assert.strictEqual(input.validateInput('http://10.0.0.5:3000/owner/repo'), null);
    assert.deepStrictEqual(settings.branchLineage[2].remoteWebUrl, { origin: 'http://10.0.0.5:3000/owner/repo' });
    assert.deepStrictEqual(opened(), [`http://10.0.0.5:3000/owner/repo/commit/${R.fix}`]);
    reset();
    await panel.openRemote({ kind: 'commit', value: R.fix });
    assert.deepStrictEqual(calls.map((c) => c[0]), ['open'], 'no prompt the second time');
  });

  await test('openRemote: setup can be dismissed or point to the docs', async () => {
    config.remoteWebUrl = '';
    reset();
    await panel.openRemote({ kind: 'commit', value: R.fix }); // warning dismissed
    assert.deepStrictEqual(opened(), []);
    reset();
    answers.push('How to configure');
    await panel.openRemote({ kind: 'commit', value: R.fix });
    assert.deepStrictEqual(opened(), ['https://github.com/grimaldi89/branch-lineage#open-on-remote-setup']);
  });

  await test('openRemote: remoteWebUrl as a plain string — commit, PR and branch with upstream', async () => {
    config.remoteWebUrl = 'http://10.0.0.5:3000/owner/repo';
    git(R.dir, 'branch', '-q', '--set-upstream-to=origin/hotfix/emerg-1', 'hotfix/emerg-1');
    reset();
    await panel.openRemote({ kind: 'commit', value: R.fix });
    await panel.openRemote({ kind: 'pr', value: '7', ref: R.fix });
    await panel.openRemote({ kind: 'branch', value: 'hotfix/emerg-1' });
    await panel.openRemote({ kind: 'branch', value: 'origin/hotfix/emerg-1' });
    assert.deepStrictEqual(opened(), [
      `http://10.0.0.5:3000/owner/repo/commit/${R.fix}`,
      'http://10.0.0.5:3000/owner/repo/pulls/7',
      'http://10.0.0.5:3000/owner/repo/src/branch/hotfix/emerg-1',
      'http://10.0.0.5:3000/owner/repo/src/branch/hotfix/emerg-1',
    ]);
  });

  await test('openRemote: branch that was never pushed', async () => {
    reset();
    await panel.openRemote({ kind: 'branch', value: 'feature/open' });
    assert.deepStrictEqual(opened(), []);
    assert.match(calls[0][1], /has not been pushed/);
  });

  await test('openRemote: GitHub URL inferred, no setup', async () => {
    config.remoteWebUrl = '';
    git(R.dir, 'remote', 'set-url', 'origin', 'git@github.com:o/r.git');
    git(R.dir, 'update-ref', 'refs/remotes/origin/main', 'main');
    reset();
    await panel.openRemote({ kind: 'branch', value: 'main' });
    assert.deepStrictEqual(calls.map((c) => c[1]), ['https://github.com/o/r/tree/main']);
  });

  await test('openRemote: ssh alias of github.com resolves without setup', async () => {
    if (!hasSsh) return console.log('    (skipped: ssh not available)');
    git(R.dir, 'remote', 'set-url', 'origin', 'gh-work:o/r.git');
    reset();
    await panel.openRemote({ kind: 'branch', value: 'main' });
    assert.deepStrictEqual(calls.map((c) => c[1]), ['https://github.com/o/r/tree/main']);
  });

  await test('openRemote: several remotes → the one that has the commit, else ask', async () => {
    git(R.dir, 'remote', 'set-url', 'origin', 'git@github.com:o/r.git');
    git(R.dir, 'remote', 'add', 'mirror', 'git@gitlab.com:o/r.git');
    reset();
    await panel.openRemote({ kind: 'commit', value: R.fix }); // only origin has it
    assert.deepStrictEqual(calls.map((c) => c[0]), ['open']);
    assert.deepStrictEqual(opened(), [`https://github.com/o/r/commit/${R.fix}`]);

    git(R.dir, 'update-ref', 'refs/remotes/mirror/hotfix', R.fix); // now on both
    reset();
    answers.push({ name: 'mirror' });
    await panel.openRemote({ kind: 'commit', value: R.fix });
    const pick = calls.find((c) => c[0] === 'pick');
    assert.deepStrictEqual(pick[1].map((i) => i.label).sort(), ['mirror', 'origin']);
    assert.deepStrictEqual(opened(), [`https://gitlab.com/o/r/-/commit/${R.fix}`]);

    const unpushed = git(R.dir, 'rev-parse', 'feature/open');
    reset();
    await panel.openRemote({ kind: 'commit', value: unpushed }); // dismissed
    assert.match(calls.find((c) => c[0] === 'pick')[2].placeHolder, /not on any remote/);
    assert.deepStrictEqual(opened(), []);
  });

  // ---------- manifest + activation ----------
  await test('manifest: activity bar icon, view and welcome button are wired up', () => {
    const root = path.join(__dirname, '..');
    const c = require('../package.json').contributes;
    const container = c.viewsContainers.activitybar.find((x) => x.id === 'branchLineage');
    assert.ok(container, 'activity bar container');
    const svg = fs.readFileSync(path.join(root, container.icon), 'utf8');
    assert.match(svg, /^<svg[^>]*viewBox="0 0 24 24"/, 'a 24x24 SVG');
    assert.doesNotMatch(svg, /(fill|stroke)="#/, 'monochrome: VS Code tints it, so no hard-coded colors');
    assert.deepStrictEqual(c.views.branchLineage.map((v) => v.id), ['branchLineage.home']);
    const welcome = c.viewsWelcome.find((w) => w.view === 'branchLineage.home');
    const commands = [...welcome.contents.matchAll(/\(command:([\w.]+)\)/g)].map((m) => m[1]);
    assert.deepStrictEqual(commands, ['branchLineage.open']);
    for (const id of commands) assert.ok(c.commands.some((x) => x.command === id), `${id} is contributed`);
    // every file package.json points to must ship in the .vsix (both packagers)
    const ignore = fs.readFileSync(path.join(root, '.vscodeignore'), 'utf8');
    const pyFiles = fs.readFileSync(path.join(root, 'scripts/build_vsix.py'), 'utf8').match(/^FILES = \[(.*)\]$/m)[1];
    for (const f of [container.icon, require('../package.json').icon]) {
      assert.ok(!ignore.split(/\r?\n/).some((l) => l.trim() && (l.trim() === f || l.trim() === path.dirname(f) + '/**')), `${f} not in .vscodeignore`);
      assert.ok(pyFiles.includes(`"${f}"`), `${f} in scripts/build_vsix.py`);
    }
  });

  await test('activate: clicking the activity bar icon opens the graph; restoring or hiding the view does not', async () => {
    const { activate } = require('../extension.js');
    const shown = [];
    const origShow = T.GraphPanel.show;
    const origFolders = vscodeMock.workspace.workspaceFolders;
    T.GraphPanel.show = (_ctx, root) => shown.push(root);
    vscodeMock.workspace.workspaceFolders = [{ uri: { fsPath: R.dir } }];
    try {
      const ctx = { subscriptions: [], extensionUri: { fsPath: path.join(__dirname, '..') }, workspaceState: { get() {}, update() {} } };
      activate(ctx);
      assert.ok(registeredCommands.has('branchLineage.open'));
      const view = treeViews.find((v) => v.id === 'branchLineage.home');
      assert.ok(view, 'tree view created');
      assert.deepStrictEqual(await view.opts.treeDataProvider.getChildren(), [], 'empty, so the welcome content shows');
      assert.ok(ctx.subscriptions.includes(view), 'disposed with the extension');

      const settle = async () => {
        for (let i = 0; i < 100 && !shown.length; i++) await new Promise((r) => setTimeout(r, 20));
      };
      await settle(); // activation alone (window restored with the view open) opens nothing
      assert.deepStrictEqual(shown, []);
      view.listeners.forEach((f) => f({ visible: false })); // view hidden
      await settle();
      assert.deepStrictEqual(shown, []);
      view.listeners.forEach((f) => f({ visible: true })); // icon clicked
      await settle();
      assert.strictEqual(shown.length, 1);
      assert.strictEqual(path.basename(shown[0]), path.basename(R.dir));
    } finally {
      T.GraphPanel.show = origShow;
      vscodeMock.workspace.workspaceFolders = origFolders;
    }
  });

  fs.rmSync(sshConfig, { force: true });
  try {
    fs.rmSync(R.dir, { recursive: true, force: true, maxRetries: 3 });
  } catch (_) {
    /* Windows sometimes holds .git files open; the directory is temporary anyway */
  }
  console.log(failures ? `\n${failures} failure(s)` : '\nall tests passed');
  process.exit(failures ? 1 : 0);
})();
