'use strict';
/**
 * Large-repository test: builds a big synthetic repository with `git fast-import`
 * (tens of thousands of commits, about a thousand branches, hundreds of merges and tags,
 * release branches that received cherry-picks) and checks that the backend stays fast.
 *
 * Two kinds of checks:
 * - how many git processes each action starts. This does not depend on the machine, so it
 *   is strict: work that should take one git call for every branch must not go back to one call per branch.
 * - how long each action takes, against generous limits, to catch big slowdowns only
 *   (CI machines vary a lot).
 * It also checks that the batched answers equal the one-branch-at-a-time ones.
 *
 * Usage: node test/perf.js              (default size)
 *        node test/perf.js --scale 3    (3x bigger)
 *        node test/perf.js --keep DIR   (keeps the repository in DIR, to open it in VS Code)
 */
const assert = require('assert');
const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

// ---------- fake vscode (only what GraphPanel needs) ----------
const posts = [];
const config = {};
for (const [k, v] of Object.entries(require('../package.json').contributes.configuration.properties)) config[k.replace('branchLineage.', '')] = v.default;
const vscodeMock = {
  Uri: { file: (p) => ({ fsPath: p }), joinPath: (u, ...p) => ({ fsPath: path.join(u.fsPath, ...p) }), parse: (s) => s },
  window: {
    createWebviewPanel: () => ({
      webview: { html: '', cspSource: '', asWebviewUri: (u) => u.fsPath, postMessage: (m) => posts.push(m), onDidReceiveMessage() {} },
      onDidDispose() {},
      reveal() {},
    }),
  },
  workspace: { getConfiguration: () => ({ get: (k, d) => (k in config ? config[k] : d) }) },
  extensions: { getExtension: () => undefined },
  ViewColumn: { Active: 1 },
  ThemeIcon: class {},
};
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (req, ...rest) {
  return req === 'vscode' ? 'vscode' : origResolve.call(this, req, ...rest);
};
require.cache.vscode = { id: 'vscode', filename: 'vscode', loaded: true, exports: vscodeMock };
const T = require('../extension.js')._test;
const { computeLayout } = require('../media/layout.js');

// Count every git process the backend starts.
let gitCalls = [];
const realGit = T.GraphPanel.prototype.git;
T.GraphPanel.prototype.git = function (args, opts) {
  gitCalls.push(args);
  return realGit.call(this, args, opts);
};
const lastPost = (type) => [...posts].reverse().find((m) => m.type === type);

// ---------- options ----------
const argv = process.argv.slice(2);
const opt = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? null : argv[i + 1];
};
const SCALE = Number(opt('--scale') || 1);
const KEEP = opt('--keep');
const MAIN = Math.round(30000 * SCALE); // commits on main
const OPEN = Math.round(800 * SCALE); // open branches (half local, half remote)
const MERGE_EVERY = 80; // a merged (and deleted) pull request every N commits of main
const TAGS = Math.round(300 * SCALE);
const RELEASES = 30; // release branches, each cut from a tag, with cherry-picks

// Time limits, in ms. Generous on purpose: they catch a return to per-branch work, not small slowdowns.
const LIMIT = { graph: 5000, branches: 10000, reload: 5000, commit: 8000, branch: 15000, layout: 3000 };

// ---------- build the repository ----------
function git(cwd, args, input) {
  return cp.execFileSync('git', args, { cwd, input, encoding: 'utf8', maxBuffer: 1 << 30, env: { ...process.env, LC_ALL: 'C' } });
}

function build(dir) {
  git(dir, ['init', '-q', '-b', 'main']);
  git(dir, ['config', 'core.autocrlf', 'false']);
  const t0 = 1700000000;
  const out = [];
  const data = (s) => `data ${Buffer.byteLength(s)}\n${s}\n`;
  const who = (t) => `committer Dev <dev@example.com> ${t} +0000\n`;
  let fmark = 1000000;
  let pr = 0;
  for (let i = 1; i <= MAIN; i++) {
    const t = t0 + i * 600;
    if (i > 100 && i % MERGE_EVERY === 0) {
      // a pull request branch forked 50 commits ago, three commits, merged with a merge commit
      pr++;
      let from = `:${i - 50}`;
      for (let k = 0; k < 3; k++) {
        fmark++;
        out.push(`commit refs/heads/pr/${pr}\nmark :${fmark}\n${who(t - 300 + k)}${data(`pr ${pr} step ${k}`)}from ${from}\nM 100644 inline p/${pr % 200}.txt\n${data(`pr ${pr} ${k}\n`)}`);
        from = `:${fmark}`;
      }
      out.push(`commit refs/heads/main\nmark :${i}\n${who(t)}${data(`Merge pull request #${pr} from acme/feature/pr-${pr}`)}from :${i - 1}\nmerge ${from}\n`);
      continue;
    }
    out.push(`commit refs/heads/main\nmark :${i}\n${who(t)}${data(`change ${i}`)}${i > 1 ? `from :${i - 1}\n` : ''}M 100644 inline f/${i % 500}.txt\n${data(`c ${i}\n`)}`);
  }
  for (let j = 1; j <= OPEN; j++) {
    const at = ((j * 7919) % (MAIN - 10)) + 5;
    const ref = j % 2 ? `refs/heads/feature/o-${j}` : `refs/remotes/origin/feature/o-${j}`;
    let from = `:${at}`;
    for (let k = 0; k < 1 + (j % 4); k++) {
      fmark++;
      out.push(`commit ${ref}\nmark :${fmark}\n${who(t0 + at * 600 + 100 + k)}${data(`work ${j}.${k}`)}from ${from}\nM 100644 inline g/${j}.txt\n${data(`g ${j} ${k}\n`)}`);
      from = `:${fmark}`;
    }
  }
  for (let k = 1; k <= TAGS; k++) out.push(`reset refs/tags/v${k}\nfrom :${Math.floor((k * MAIN) / (TAGS + 1))}\n`);
  const marks = path.join(dir, '.git', 'marks');
  git(dir, ['fast-import', '--quiet', `--export-marks=${marks}`], out.join(''));
  // the pull request branches were deleted after merging
  git(dir, ['update-ref', '--stdin'], git(dir, ['for-each-ref', '--format=delete %(refname)', 'refs/heads/pr/']));

  // Release branches cut from tags; each receives later fixes from main by cherry-pick -x.
  const hash = new Map(
    fs
      .readFileSync(marks, 'utf8')
      .split('\n')
      .filter(Boolean)
      .map((l) => l.slice(1).split(' '))
      .map(([m, h]) => [Number(m), h])
  );
  const rel = [];
  const picked = [];
  for (let r = 1; r <= RELEASES; r++) {
    const tagAt = Math.floor((r * 10 * MAIN) / (TAGS + 1)); // the commit of tag v(10r)
    let from = `:${tagAt}`;
    for (let k = 1; k <= 4; k++) {
      const orig = Math.min(MAIN - 1, tagAt + k * 37 + 1);
      if (orig % MERGE_EVERY === 0) continue;
      fmark++;
      rel.push(
        `commit refs/remotes/origin/release/${r}\nmark :${fmark}\n${who(t0 + orig * 600 + 50)}${data(`change ${orig}\n\n(cherry picked from commit ${hash.get(orig)})`)}from ${from}\nM 100644 inline f/${orig % 500}.txt\n${data(`c ${orig}\n`)}`
      );
      from = `:${fmark}`;
      picked.push({ release: `origin/release/${r}`, orig: hash.get(orig) });
    }
  }
  git(dir, ['fast-import', '--quiet', `--import-marks=${marks}`], rel.join(''));
  fs.rmSync(marks);
  return { picked };
}

// ---------- tests ----------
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
const timed = async (f) => {
  const t = Date.now();
  await f();
  return Date.now() - t;
};
const count = (pred) => gitCalls.filter(pred).length;

(async () => {
  const dir = KEEP ? path.resolve(KEEP) : fs.mkdtempSync(path.join(os.tmpdir(), 'branch-lineage-perf-'));
  fs.mkdirSync(dir, { recursive: true });
  let t = Date.now();
  const { picked } = build(dir);
  const refCount = git(dir, ['for-each-ref']).split('\n').filter(Boolean).length;
  console.log(`large repository: ${MAIN} commits on main, ${OPEN} open branches, ${RELEASES} releases, ${refCount} refs (built in ${Date.now() - t}ms)`);

  const panel = new T.GraphPanel({ extensionUri: { fsPath: path.resolve(__dirname, '..') }, workspaceState: { get() {}, update: async () => {} } }, dir);

  // First load: the graph first, then the branch analysis.
  gitCalls = [];
  posts.length = 0;
  t = Date.now();
  let graphMs = 0;
  const loading = panel.load({});
  while (!lastPost('graph')) await new Promise((r) => setTimeout(r, 5));
  graphMs = Date.now() - t;
  await loading;
  const branchesMs = Date.now() - t;
  const graph = lastPost('graph');
  const br = lastPost('branches');
  const firstCalls = gitCalls;
  console.log(`  load: graph ${graphMs}ms, branches ${branchesMs}ms, ${firstCalls.length} git calls, graph message ${(JSON.stringify(graph).length / 1e6).toFixed(1)} MB`);

  await test('load finds every branch, merge and release', () => {
    assert.strictEqual(graph.commits.length, config.maxCommits);
    const open = br.branches.filter((b) => !b.merged);
    assert.strictEqual(open.length, OPEN + RELEASES);
    assert.strictEqual(br.merges.length, config.mergedHistory);
    assert.ok(br.merges.every((m) => m.count === 3 && m.fork), 'each pull request: 3 commits and a fork point');
  });

  await test('the whole load takes a fixed number of git calls, not one per branch or per merge', () => {
    assert.strictEqual(count((a) => a.includes('--stdin')), 1, 'one batched rev-list for the fork points of all the branches');
    assert.ok(firstCalls.length <= 30, `${firstCalls.length} git calls for ${refCount} refs and ${br.merges.length} merges`);
  });

  await test('batched answers equal the one-at-a-time ones (fork points and merges)', async () => {
    const fresh = new T.GraphPanel({ extensionUri: { fsPath: path.resolve(__dirname, '..') }, workspaceState: { get() {}, update: async () => {} } }, dir);
    const open = br.branches.filter((b) => !b.merged);
    for (const b of open.filter((_, i) => i % Math.ceil(open.length / 40) === 0)) {
      assert.strictEqual(b.fork, (await fresh.forkOf(b.tip, graph.mainRef.hash)).fork, b.name);
    }
    for (const m of br.merges.filter((_, i) => i % 10 === 0)) {
      const mc = git(dir, ['rev-parse', `${m.merge}^1`]).trim();
      const one = await fresh.forkOf(m.tip, mc);
      assert.deepStrictEqual([m.fork, m.count, m.unique], [one.fork, one.count, one.unique], m.name);
    }
  });

  await test('merges over a span too big to walk at once fall back to one call each, with the same answer', async () => {
    const limit = T.GraphPanel.mergeWalkLimit;
    T.GraphPanel.mergeWalkLimit = 100;
    try {
      const slow = new T.GraphPanel({ extensionUri: { fsPath: path.resolve(__dirname, '..') }, workspaceState: { get() {}, update: async () => {} } }, dir);
      posts.length = 0;
      await slow.load({});
      const strip = (ms) => ms.map(({ id, fork, count, unique, refs }) => ({ id, fork, count, unique, refs }));
      assert.deepStrictEqual(strip(lastPost('branches').merges), strip(br.merges));
    } finally {
      T.GraphPanel.mergeWalkLimit = limit;
    }
  });

  await test(`load times (graph < ${LIMIT.graph}ms, branches < ${LIMIT.branches}ms)`, () => {
    assert.ok(graphMs < LIMIT.graph, `graph ${graphMs}ms`);
    assert.ok(branchesMs < LIMIT.branches, `branches ${branchesMs}ms`);
  });

  // Reload (checkout, fetch, focus change): merges and fork points come from the cache.
  gitCalls = [];
  const reloadMs = await timed(() => panel.load({}));
  console.log(`  reload: ${reloadMs}ms, ${gitCalls.length} git calls`);
  await test(`reload reuses what did not change (< 20 git calls, < ${LIMIT.reload}ms)`, () => {
    assert.ok(gitCalls.length < 20, `${gitCalls.length} git calls`);
    assert.ok(reloadMs < LIMIT.reload, `${reloadMs}ms`);
  });

  // Commit details with the release matrix, on a commit that went to a release by cherry-pick -x.
  const { release, orig } = picked[picked.length - 1];
  gitCalls = [];
  posts.length = 0;
  const commitMs = await timed(() => panel.commitDetails(orig));
  const rel = lastPost('commitReleases');
  console.log(`  commit details + release matrix: ${commitMs}ms, ${gitCalls.length} git calls`);
  await test('release matrix: one history search for -x copies, whatever the number of releases', () => {
    const row = rel.releases.find((r) => r.name === release);
    assert.ok(row && row.state === 'cherry' && row.via, `${release} shows the cherry-pick`);
    assert.strictEqual(count((a) => a.some((x) => String(x).startsWith('--grep='))), 1);
    assert.ok(commitMs < LIMIT.commit, `${commitMs}ms`);
  });

  // Branch details on the open branch furthest behind.
  const oldest = br.branches.filter((b) => !b.merged).sort((a, b) => b.behind - a.behind)[0];
  gitCalls = [];
  const branchMs = await timed(() => panel.branchDetails(oldest.name));
  console.log(`  branch details (${oldest.name}, ${oldest.behind} behind): ${branchMs}ms, ${gitCalls.length} git calls`);
  await test(`branch details on a branch far behind (< ${LIMIT.branch}ms)`, () => {
    assert.ok(lastPost('branchDetails').unique.length === oldest.ahead);
    assert.ok(branchMs < LIMIT.branch, `${branchMs}ms`);
  });

  // "Load more": only the next batch; the branch list is not analyzed again.
  gitCalls = [];
  posts.length = 0;
  const moreMs = await timed(() => panel.onMessage({ type: 'loadMore' }));
  const more = lastPost('moreCommits');
  console.log(`  load more: ${moreMs}ms, ${gitCalls.length} git calls, batch message ${(JSON.stringify(more).length / 1e6).toFixed(1)} MB`);
  await test(`load more fetches one batch and nothing else (3 git calls, < ${LIMIT.graph}ms)`, () => {
    assert.ok(more && more.commits.length === config.maxCommits && !lastPost('graph') && !lastPost('branches'));
    assert.ok(gitCalls.length <= 3, `${gitCalls.length} git calls`);
    assert.ok(moreMs < LIMIT.graph, `${moreMs}ms`);
  });

  // The webview lays out every loaded commit; "Load more" up to the whole history.
  config.maxCommits = MAIN;
  const big = new T.GraphPanel({ extensionUri: { fsPath: path.resolve(__dirname, '..') }, workspaceState: { get() {}, update: async () => {} } }, dir);
  posts.length = 0;
  await big.load({});
  const all = lastPost('graph');
  let lay;
  const layoutMs = await timed(() => (lay = computeLayout(all.commits, all.mainRef.hash)));
  console.log(`  layout of ${all.commits.length} commits: ${layoutMs}ms, ${lay.maxLanes} lanes, graph message ${(JSON.stringify(all).length / 1e6).toFixed(1)} MB`);
  await test(`layout of the whole history (< ${LIMIT.layout}ms)`, () => {
    assert.strictEqual(lay.rows.length, all.commits.length);
    assert.ok(layoutMs < LIMIT.layout, `${layoutMs}ms`);
  });

  if (!KEEP) fs.rmSync(dir, { recursive: true, force: true });
  else console.log(`\nrepository kept in ${dir}`);
  console.log(failures ? `\n${failures} failure(s)` : '\nperf passed');
  process.exit(failures ? 1 : 0);
})();
