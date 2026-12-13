'use strict';
/**
 * End-to-end scenario: a small team works for a week on a shared repository,
 * using only plain git commands (clone, branch, commit, push, pull requests merged
 * on the "server", branches deleted after merging, a release tag and a hotfix
 * cherry-picked onto a branch cut from the production tag).
 * Then the extension backend opens one developer's clone and every answer the UI
 * would show is checked.
 *
 * Usage: node test/scenario.js            (builds in a temp dir, removes it at the end)
 *        node test/scenario.js --keep DIR (keeps Ana's clone in DIR, and the server in DIR-server.git,
 *                                          to open it in VS Code)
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
const { GraphPanel } = require('../extension.js')._test;

// ---------- a team of developers ----------
const keepIdx = process.argv.indexOf('--keep');
const keepDir = keepIdx > 0 ? path.resolve(process.argv[keepIdx + 1]) : null;
const work = fs.mkdtempSync(path.join(os.tmpdir(), 'branch-lineage-scenario-'));
const emptyConfig = path.join(work, 'empty.gitconfig');
fs.writeFileSync(emptyConfig, '');
const server = path.join(work, 'server.git'); // plays GitHub/Gitea

let clock = Date.parse('2026-12-07T09:00:00Z') / 1000; // a Monday
const PEOPLE = {
  ana: ['Ana Souza', 'ana@example.com'], // tech lead: merges pull requests, cuts releases
  bruno: ['Bruno Lima', 'bruno@example.com'],
  carla: ['Carla Mendes', 'carla@example.com'],
  diego: ['Diego Rocha', 'diego@example.com'],
};
function gitAs(who, cwd, ...args) {
  clock += 37 * 60; // every command happens a bit later
  const [name, email] = PEOPLE[who];
  const date = `${clock} +0000`;
  return cp
    .execFileSync('git', args, {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: emptyConfig,
        GIT_AUTHOR_NAME: name,
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: name,
        GIT_COMMITTER_EMAIL: email,
        GIT_AUTHOR_DATE: date,
        GIT_COMMITTER_DATE: date,
      },
    })
    .trim();
}
class Dev {
  constructor(who) {
    this.who = who;
    this.dir = path.join(work, who);
    gitAs(who, work, 'clone', '-q', server, this.dir);
    this.git('config', 'core.autocrlf', 'false');
  }
  git(...args) {
    return gitAs(this.who, this.dir, ...args);
  }
  edit(file, text) {
    fs.mkdirSync(path.dirname(path.join(this.dir, file)), { recursive: true });
    fs.writeFileSync(path.join(this.dir, file), text);
  }
  commit(msg, files) {
    for (const [f, t] of Object.entries(files)) this.edit(f, t);
    this.git('add', '-A');
    this.git('commit', '-q', '-m', msg);
    return this.git('rev-parse', 'HEAD');
  }
  /** Pull request merged on the server with a merge commit, branch deleted afterwards (GitHub's defaults). */
  mergePR(number, branch, title) {
    this.git('fetch', '-q', '--prune');
    this.git('switch', '-q', 'main');
    this.git('pull', '-q', '--ff-only');
    this.git('merge', '-q', '--no-ff', `origin/${branch}`, '-m', `Merge pull request #${number} from acme/${branch}\n\n${title}`);
    this.git('push', '-q', 'origin', 'main');
    this.git('push', '-q', 'origin', '--delete', branch);
    return this.git('rev-parse', 'HEAD');
  }
}

// ---------- the week ----------
const files = {
  'src/invoice.py': 'def total(items):\n    return round(sum(items))\n',
  'src/session.py': 'TIMEOUT = 30\n',
  'src/pdf/footer.py': 'LAYOUT = "v1"\n\nTAX_ID = None\n',
  'VERSION': '2.4.0\n',
};
gitAs('ana', work, 'init', '-q', '--bare', '-b', 'main', server);
const ana = new Dev('ana');
ana.git('switch', '-q', '-c', 'main');
ana.commit('Initial billing service', files);
ana.git('push', '-q', '-u', 'origin', 'main');
const bruno = new Dev('bruno');
const carla = new Dev('carla');
const diego = new Dev('diego');
const S = {}; // hashes worth checking

// Monday: Carla starts invoice PDFs; Bruno pushes a small change straight to main.
carla.git('switch', '-q', '-c', 'feature/invoice-pdf');
S.pdfFirst = carla.commit('Generate invoice PDFs', { 'src/pdf/render.py': 'def render(inv): ...\n' });
S.pdfFork = carla.git('rev-parse', 'HEAD~1');
bruno.git('pull', '-q');
bruno.commit('Add invoice model', { 'src/model.py': 'class Invoice: ...\n' });
bruno.git('push', '-q');

// Tuesday: Carla brings main into her branch ("Update branch"), finishes and opens PR #38.
carla.git('fetch', '-q');
carla.git('merge', '-q', '--no-edit', 'origin/main');
carla.commit('Add PDF footer with tax id', { 'src/pdf/render.py': 'def render(inv): ...\ndef footer(inv): ...\n' });
carla.git('push', '-q', '-u', 'origin', 'feature/invoice-pdf');
S.pr38 = ana.mergePR(38, 'feature/invoice-pdf', 'Invoice PDFs');

// Wednesday: release 2.5.0 goes to production (tag), plus a long-lived release branch.
ana.commit('Release 2.5.0', { VERSION: '2.5.0\n' });
ana.git('tag', '-a', 'v2.5.0', '-m', 'Release 2.5.0');
ana.git('push', '-q', 'origin', 'main', 'v2.5.0');
S.prod = ana.git('rev-parse', 'HEAD');
ana.git('push', '-q', 'origin', 'main:release/2.5');

// Wednesday/Thursday: new work lands on main. None of it may reach production yet.
diego.git('pull', '-q');
diego.git('switch', '-q', '-c', 'feature/new-checkout');
S.checkout1 = diego.commit('New checkout flow: cart page', { 'src/checkout/cart.py': 'class Cart: ...\n' });
diego.commit('New checkout flow: payment step', { 'src/checkout/pay.py': 'def pay(): ...\n' });
diego.git('push', '-q', '-u', 'origin', 'feature/new-checkout');
S.pr41 = ana.mergePR(41, 'feature/new-checkout', 'New checkout flow');
carla.git('switch', '-q', 'main');
carla.git('pull', '-q');
carla.commit('New PDF footer with logo', { 'src/pdf/footer.py': 'LAYOUT = "v2 with logo"\n\nTAX_ID = None\n' });
carla.git('push', '-q');

// Thursday: a bug in production. The fix follows the normal flow: branch, PR #42, merged into main.
bruno.git('pull', '-q');
bruno.git('switch', '-q', '-c', 'fix/session-timeout');
S.fix = bruno.commit('Fix session timeout logging users out', { 'src/session.py': 'TIMEOUT = 1800\n' });
bruno.git('push', '-q', '-u', 'origin', 'fix/session-timeout');
carla.git('switch', '-q', '-c', 'fix/footer-tax-id');
carla.git('pull', '-q', 'origin', 'main');
S.fix2 = carla.commit('Fix tax id missing from PDF footer', { 'src/pdf/footer.py': 'LAYOUT = "v2 with logo"\n\nTAX_ID = "12.345.678/0001-90"\n' });
carla.git('push', '-q', '-u', 'origin', 'fix/footer-tax-id');
S.pr42 = ana.mergePR(42, 'fix/session-timeout', 'Fix session timeout');
S.pr43 = ana.mergePR(43, 'fix/footer-tax-id', 'Fix tax id in PDF footer');

// Friday: tested in dev and QA. Ana branches off the production tag and cherry-picks only the fixes (-x).
ana.git('switch', '-q', '-c', 'hotfix/2.5.1', 'v2.5.0');
ana.git('cherry-pick', '-x', S.fix);
S.picked = ana.git('rev-parse', 'HEAD');
// the footer fix was written on top of the new layout: applies cleanly, but its patch differs
ana.git('cherry-pick', '-x', S.fix2);
S.picked2 = ana.git('rev-parse', 'HEAD');
ana.commit('Bump version to 2.5.1', { VERSION: '2.5.1\n' });
ana.git('tag', '-a', 'v2.5.1', '-m', 'Hotfix 2.5.1');
ana.git('push', '-q', '-u', 'origin', 'hotfix/2.5.1', 'v2.5.1');
ana.git('switch', '-q', 'main');

// Still open: Diego's SSO branch, only on the server.
diego.git('switch', '-q', 'main');
diego.git('pull', '-q');
diego.git('switch', '-q', '-c', 'feature/sso-login');
S.sso = diego.commit('SSO login with OpenID Connect', { 'src/auth/sso.py': 'def login(): ...\n' });
diego.git('push', '-q', '-u', 'origin', 'feature/sso-login');

// Ana catches up and opens Branch Lineage in her clone.
ana.git('fetch', '-q', '--prune');
ana.git('pull', '-q', '--ff-only');

// ---------- checks ----------
let failures = 0;
async function check(name, fn) {
  try {
    await fn();
    console.log(`  ✔ ${name}`);
  } catch (e) {
    failures++;
    console.log(`  ✘ ${name}\n    ${(e.stack || e).toString().split('\n').slice(0, 4).join('\n    ')}`);
  }
}
const last = (type) => [...posts].reverse().find((m) => m.type === type);
const short = (h) => (h || '').slice(0, 8);

(async () => {
  console.log('scenario: a week of a small team, then the hotfix');
  const panel = new GraphPanel({ extensionUri: { fsPath: path.join(__dirname, '..') }, workspaceState: { get() {}, update() {} } }, ana.dir);
  await panel.load({});
  const graph = last('graph');
  const { branches, merges } = last('branches');
  const branch = (n) => branches.find((b) => b.name === n);
  const merge = (pr) => merges.find((m) => m.pr === pr);

  await check('focus follows the checkout: main', () => {
    assert.strictEqual(graph.mainRef.name, 'main');
  });

  await check('merged pull requests are listed even though their branches were deleted', () => {
    for (const [pr, name] of [
      [38, 'feature/invoice-pdf'],
      [41, 'feature/new-checkout'],
      [42, 'fix/session-timeout'],
      [43, 'fix/footer-tax-id'],
    ]) {
      const m = merge(pr);
      assert.ok(m, `PR #${pr}`);
      assert.strictEqual(m.name, `${name} (PR #${pr})`);
      assert.deepStrictEqual(m.refs, [], `${name} no longer exists`);
    }
  });

  await check('fork point survives "update branch" (main merged into the feature)', () => {
    const m = merge(38);
    assert.strictEqual(m.fork, S.pdfFork, 'where Carla started, not the later merge-base');
    assert.strictEqual(m.count, 3, '2 commits + the merge of main into the branch');
  });

  await check('hotfix branch: forked from the production tag', () => {
    const h = branch('hotfix/2.5.1');
    assert.ok(h && !h.merged, 'listed as open');
    assert.strictEqual(h.fork, S.prod);
    assert.strictEqual(h.forkTag, 'v2.5.0');
  });

  await check('hotfix branch: carries only the two fixes and the version bump', async () => {
    posts.length = 0;
    await panel.branchDetails('hotfix/2.5.1');
    const d = last('branchDetails');
    assert.strictEqual(d.unique.length, 3);
    // both fixes are marked 🍒 "already in main": one by identical patch, the footer one by its -x line
    // (its patch differs because main's new layout surrounds it); only the version bump is really new
    assert.deepStrictEqual(d.cherryPicked.sort(), [S.picked, S.picked2].sort());
    assert.strictEqual(d.info.ahead, 3);
  });

  await check('the fix: in main, and reached production through a cherry-pick', async () => {
    posts.length = 0;
    await panel.commitDetails(S.fix);
    assert.strictEqual(last('commitDetails').inMain, true);
    const rows = Object.fromEntries(last('commitReleases').releases.map((r) => [r.name, [r.state, short(r.via)]]));
    assert.deepStrictEqual(rows['hotfix/2.5.1'], ['cherry', short(S.picked)]);
    assert.deepStrictEqual(rows['origin/hotfix/2.5.1'], ['cherry', short(S.picked)]);
    assert.deepStrictEqual(rows['origin/release/2.5'], ['missing', ''], 'release/2.5 never got it');
  });

  await check('the footer fix: patch differs on the hotfix, still linked by -x', async () => {
    posts.length = 0;
    await panel.commitDetails(S.fix2);
    const row = last('commitReleases').releases.find((r) => r.name === 'hotfix/2.5.1');
    assert.deepStrictEqual([row.state, short(row.via)], ['cherry', short(S.picked2)]);
  });

  await check('the copy on the hotfix: shows where it came from and that main has it', async () => {
    posts.length = 0;
    await panel.commitDetails(S.picked);
    const d = last('commitDetails');
    assert.deepStrictEqual(d.cherryPickedFrom, [S.fix]);
    assert.strictEqual(d.inMain, false);
    assert.deepStrictEqual(last('commitReleases').mainStatus, { state: 'cherry', via: S.fix });
  });

  await check('work that must not reach production is not on the hotfix', async () => {
    posts.length = 0;
    await panel.commitDetails(S.checkout1);
    const rows = Object.fromEntries(last('commitReleases').releases.map((r) => [r.name, r.state]));
    assert.strictEqual(rows['hotfix/2.5.1'], 'missing');
  });

  await check('open work: the SSO branch, only on the server', () => {
    const b = branch('origin/feature/sso-login');
    assert.ok(b && !b.merged);
    assert.strictEqual(b.ahead, 1);
    assert.ok(!branch('feature/sso-login'), 'Ana never checked it out');
  });

  if (keepDir) {
    const keptServer = `${keepDir}-server.git`;
    for (const d of [keepDir, keptServer]) fs.rmSync(d, { recursive: true, force: true });
    fs.cpSync(server, keptServer, { recursive: true });
    fs.cpSync(ana.dir, keepDir, { recursive: true });
    gitAs('ana', keepDir, 'remote', 'set-url', 'origin', keptServer);
    console.log(`\nAna's clone kept at ${keepDir} (origin: ${keptServer})`);
  }
  try {
    fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 });
  } catch (_) {
    /* temporary */
  }
  console.log(failures ? `\n${failures} failure(s)` : '\nscenario passed');
  process.exit(failures ? 1 : 0);
})();
