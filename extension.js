'use strict';

const vscode = require('vscode');
const cp = require('child_process');
const path = require('path');
const crypto = require('crypto');

const SEP = '\x1f';
const REC = '\x1e';

/** Runs git and returns stdout. With allowFail, resolves to null on error. */
function runGit(cwd, args, { allowFail = false, input = null } = {}) {
  return new Promise((resolve, reject) => {
    const child = cp.execFile(
      'git',
      args,
      {
        cwd,
        maxBuffer: 512 * 1024 * 1024,
        encoding: 'utf8',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
      },
      (err, stdout, stderr) => {
        if (err) {
          if (allowFail) return resolve(null);
          const e = new Error(`git ${args[0]}: ${(stderr || err.message || '').trim()}`);
          return reject(e);
        }
        resolve(stdout);
      }
    );
    if (input !== null) {
      child.stdin.on('error', () => {}); // git may exit before reading everything; the callback reports it
      child.stdin.end(input);
    }
  });
}

async function pool(items, size, fn) {
  let next = 0;
  const workers = Array.from({ length: Math.min(size, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      await fn(items[i], i);
    }
  });
  await Promise.all(workers);
}

/** Changes whenever a ref or HEAD moves, so a batch read now would not continue the shown one. */
function refsSignature(refs, head) {
  return `${(head || '').trim()}\n${refs.map((r) => `${r.full} ${r.hash}`).join('\n')}`;
}

function chunk(arr, n) {
  const out = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

/** Extracts the branch name from a merge message (git, GitHub, GitLab, Azure DevOps, Bitbucket). */
function parseMergeName(subject) {
  let m;
  if ((m = subject.match(/^Merge pull request #(\d+) from ([^\s]+)/))) return m[2].replace(/^[^/]+\//, '') + ` (PR #${m[1]})`;
  // Gitea/Forgejo: "Merge pull request 'title' (#12) from branch into main"
  if ((m = subject.match(/^Merge pull request '.*' \(#(\d+)\) from ([^\s]+) into /))) return m[2].replace(/^[^:]+:/, '') + ` (PR #${m[1]})`;
  if ((m = subject.match(/^Merge remote-tracking branch '([^']+)'/))) return m[1];
  if ((m = subject.match(/^Merge branch '([^']+)'/))) return m[1];
  if ((m = subject.match(/^Merged in ([^\s]+)/))) return m[1];
  if ((m = subject.match(/^Merged PR (\d+):\s*(.*)/))) return `PR ${m[1]}: ${m[2]}`;
  if ((m = subject.match(/^Merge (?:tag|commit) '?([^'\s]+)'?/))) return m[1];
  return subject;
}

/** Hashes named in `(cherry picked from commit <hash>)` lines, added by `git cherry-pick -x`. */
function parseCherryPickedFrom(body) {
  return [...(body || '').matchAll(/\(cherry picked from commit ([0-9a-f]{7,40})\)/g)].map((m) => m[1]);
}

/** PR number mentioned in the message (GitHub, Gitea, Bitbucket, Azure DevOps, squash "(#N)"). */
function parsePrNumber(subject) {
  const m = (subject || '').match(/pull request #(\d+)|\(#(\d+)\)|^Merged PR (\d+)/i);
  return m ? Number(m[1] || m[2] || m[3]) : null;
}

/**
 * Converts a remote URL (https, ssh://, scp-like) into the repository's web URL.
 * Returns null when it cannot be inferred (e.g. an ~/.ssh/config alias like "gitea:owner/repo").
 */
function remoteToWebUrl(url) {
  if (!url) return null;
  let u = url.trim().replace(/\/+$/, '').replace(/\.git$/, '');
  let m;
  if ((m = u.match(/^(https?):\/\/(?:[^@/]+@)?(.+)$/))) return `${m[1]}://${m[2]}`;
  if ((m = u.match(/^(?:ssh|git|git\+ssh):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/))) return isRealHost(m[1]) ? `https://${m[1]}/${m[2]}` : null;
  if ((m = u.match(/^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/))) return isRealHost(m[1]) ? `https://${m[1]}/${m[2]}` : null;
  return null;
}
function isRealHost(h) {
  return h === 'localhost' || h.includes('.') || /^[\d:]+$/.test(h);
}

/** Host and repository path of a remote URL (https, ssh://, scp-like), or null. */
function splitRemote(url) {
  if (!url) return null;
  const u = url.trim().replace(/\/+$/, '').replace(/\.git$/, '');
  let m;
  if ((m = u.match(/^(https?):\/\/(?:[^@/]+@)?([^/]+)\/(.+)$/))) return { host: m[2], path: m[3] };
  if ((m = u.match(/^(?:ssh|git|git\+ssh):\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.+)$/))) return { host: m[1], path: m[2] };
  if ((m = u.match(/^(?:[^@/]+@)?([^:/]+):(?!\/)(.+)$/))) return { host: m[1], path: m[2] };
  return null;
}

/** Hosts whose web address is always https://<host>/<owner>/<repo>. */
const WELL_KNOWN_HOSTS = /(^|\.)(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org)$/i;

/** Real host name behind an ~/.ssh/config alias, from `ssh -G <alias>`; null if ssh is unavailable. */
const ssh = { command: ['ssh'] }; // tests point this at a private config file
function sshHostname(alias) {
  return new Promise((resolve) => {
    cp.execFile(ssh.command[0], [...ssh.command.slice(1), '-G', alias], { timeout: 4000, windowsHide: true }, (err, out) => {
      if (err) return resolve(null);
      const m = String(out).match(/^hostname\s+(\S+)/m);
      resolve(m ? m[1] : null);
    });
  });
}

/** branchLineage.remoteWebUrl is either a string (every remote) or { "<remote name>": "<url>" }. */
function configuredWebUrl(setting, remote) {
  if (typeof setting === 'string') return setting.trim() || null;
  if (setting && typeof setting === 'object') {
    const v = setting[remote] || setting['*'];
    return typeof v === 'string' && v.trim() ? v.trim() : null;
  }
  return null;
}

const SETUP_DOCS_URL = 'https://github.com/grimaldi89/branch-lineage#open-on-remote-setup';

function detectProvider(webUrl, setting) {
  if (setting && setting !== 'auto') return setting;
  const host = (webUrl.match(/^https?:\/\/([^/]+)/) || [])[1] || '';
  if (/github/i.test(host)) return 'github';
  if (/gitlab/i.test(host)) return 'gitlab';
  if (/bitbucket/i.test(host)) return 'bitbucket';
  return 'gitea';
}

/** Web URL of a commit, branch or PR for the given provider. */
function buildWebUrl(base, provider, kind, value) {
  const enc = (s) => String(s).split('/').map(encodeURIComponent).join('/');
  const paths = {
    github: { commit: 'commit/', branch: 'tree/', pr: 'pull/' },
    gitea: { commit: 'commit/', branch: 'src/branch/', pr: 'pulls/' },
    gitlab: { commit: '-/commit/', branch: '-/tree/', pr: '-/merge_requests/' },
    bitbucket: { commit: 'commits/', branch: 'branch/', pr: 'pull-requests/' },
  };
  const p = (paths[provider] || paths.gitea)[kind];
  return `${base.replace(/\/+$/, '')}/${p}${kind === 'branch' ? enc(value) : value}`;
}

/** Merges the output of `diff-tree -z --name-status` and `--numstat` into a list of files. */
function parseFileChanges(nameStatus, numstat) {
  const files = [];
  const ns = (nameStatus || '').split('\0');
  for (let i = 0; i < ns.length; ) {
    const st = ns[i++];
    if (!st) continue;
    const code = st[0];
    if (code === 'R' || code === 'C') files.push({ status: code, oldPath: ns[i++], path: ns[i++], add: 0, del: 0, binary: false });
    else files.push({ status: code, path: ns[i++], oldPath: null, add: 0, del: 0, binary: false });
  }
  const byPath = new Map(files.map((f) => [f.path, f]));
  const nm = (numstat || '').split('\0');
  for (let i = 0; i < nm.length; ) {
    const head = nm[i++];
    if (!head) continue;
    const [a, d, p] = head.split('\t');
    let file = p;
    if (!p) {
      i++; // old path of the rename
      file = nm[i++];
    }
    const f = byPath.get(file);
    if (!f) continue;
    if (a === '-') f.binary = true;
    else {
      f.add = Number(a) || 0;
      f.del = Number(d) || 0;
    }
  }
  return files;
}

/** File contents at a revision, for diffs: branch-lineage:/path?{root,ref,path}. */
const CONTENT_SCHEME = 'branch-lineage';
function revisionUri(root, ref, file) {
  return vscode.Uri.from({ scheme: CONTENT_SCHEME, path: '/' + file, query: JSON.stringify({ root, ref, path: file }) });
}
const contentProvider = {
  async provideTextDocumentContent(uri) {
    const { root, ref, path: file } = JSON.parse(uri.query);
    if (!ref) return '';
    return (await runGit(root, ['show', `${ref}:${file}`], { allowFail: true })) || '';
  },
};

async function findRepositories() {
  const roots = new Set();
  try {
    const gitExt = vscode.extensions.getExtension('vscode.git');
    if (gitExt) {
      const api = (gitExt.isActive ? gitExt.exports : await gitExt.activate()).getAPI(1);
      for (const r of api.repositories) roots.add(r.rootUri.fsPath);
    }
  } catch (_) {
    /* git extension unavailable: fall back to manual lookup */
  }
  const dirs = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
  const ed = vscode.window.activeTextEditor;
  if (ed && ed.document.uri.scheme === 'file') dirs.push(path.dirname(ed.document.uri.fsPath));
  for (const d of dirs) {
    const out = await runGit(d, ['rev-parse', '--show-toplevel'], { allowFail: true });
    if (out && out.trim()) roots.add(path.normalize(out.trim()));
  }
  return [...roots];
}

class GraphPanel {
  static mergeWalkLimit = 400000; // commits; past this, merges are analyzed one by one
  /** @type {Map<string, GraphPanel>} */
  static panels = new Map();

  static show(context, root) {
    const existing = GraphPanel.panels.get(root);
    if (existing) {
      existing.panel.reveal();
      return existing;
    }
    const p = new GraphPanel(context, root);
    GraphPanel.panels.set(root, p);
    return p;
  }

  constructor(context, root) {
    this.context = context;
    this.root = root;
    this.limit = this.cfg().get('maxCommits', 3000);
    this.loadSeq = 0;
    this.forkCache = new Map(); // "tip base" -> forkOf result; both are hashes, so it never goes stale
    this.branchForkCache = new Map(); // "tip base" -> fork point, from forksOf
    this.commitInfo = new Map(); // hash -> { t, s } (date, subject) of fork points
    this.nearestTag = new Map(); // hash -> nearest tag (git describe), cleared when the tags change
    this.tagSig = null;
    this.branches = [];
    this.mainRef = null;
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    this.panel = vscode.window.createWebviewPanel(
      'branchLineage',
      `Branch Lineage: ${path.basename(root)}`,
      vscode.ViewColumn.Active,
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [media] }
    );
    this.panel.iconPath = new vscode.ThemeIcon('type-hierarchy');
    this.panel.webview.html = this.html(media);
    this.panel.webview.onDidReceiveMessage((m) => this.onMessage(m).catch((e) => this.post({ type: 'error', message: String(e.message || e) })));
    this.disposables = [];
    this.panel.onDidDispose(() => {
      GraphPanel.panels.delete(root);
      clearTimeout(this.reloadTimer);
      this.disposables.forEach((d) => d.dispose());
    });
    this.watchHead();
  }

  /** Reloads automatically when the checkout (or the HEAD commit) changes. */
  watchHead() {
    try {
      const gitExt = vscode.extensions.getExtension('vscode.git');
      if (!gitExt || !gitExt.isActive) return;
      const api = gitExt.exports.getAPI(1);
      const key = (repo) => {
        const h = repo.state.HEAD;
        return h ? `${h.name}|${h.commit}` : '';
      };
      const attach = (repo) => {
        if (path.normalize(repo.rootUri.fsPath) !== path.normalize(this.root)) return false;
        let last = key(repo);
        this.disposables.push(
          repo.state.onDidChange(() => {
            const k = key(repo);
            if (k === last) return;
            last = k;
            clearTimeout(this.reloadTimer);
            this.reloadTimer = setTimeout(() => this.load({}), 700);
          })
        );
        return true;
      };
      if (!api.repositories.some(attach)) this.disposables.push(api.onDidOpenRepository((r) => attach(r)));
    } catch (_) {
      /* no git API: reload manually */
    }
  }

  cfg() {
    return vscode.workspace.getConfiguration('branchLineage');
  }

  git(args, opts) {
    return runGit(this.root, args, opts);
  }

  post(msg) {
    this.panel.webview.postMessage(msg);
  }

  /** Branch names chosen in "Branches shown", or null to show every branch. */
  visibleBranches() {
    const v = this.context.workspaceState.get(`visibleBranches:${this.root}`);
    return Array.isArray(v) ? v : null;
  }

  revArgs() {
    if (this.revSpec) return this.revSpec;
    const c = this.cfg();
    const args = ['--branches'];
    if (c.get('showRemoteBranches', true)) args.push('--remotes');
    if (c.get('showTags', true)) args.push('--tags');
    args.push('HEAD');
    return args;
  }

  async onMessage(m) {
    switch (m.type) {
      case 'ready':
      case 'refresh':
        return this.load({ select: m.select });
      case 'fetch':
        return this.fetch();
      case 'copy':
        await vscode.env.clipboard.writeText(m.text);
        vscode.window.setStatusBarMessage(`$(check) Copied: ${m.text.length > 60 ? m.text.slice(0, 57) + '…' : m.text}`, 3000);
        return;
      case 'commitDetails':
        return this.commitDetails(m.hash);
      case 'branchDetails':
        return this.branchDetails(m.ref);
      case 'setVisibleBranches':
        await this.context.workspaceState.update(`visibleBranches:${this.root}`, Array.isArray(m.names) ? m.names : undefined);
        return this.load({});
      case 'setMainRef':
        await this.context.workspaceState.update(`mainRef:${this.root}`, m.ref || undefined);
        return this.load({});
      case 'loadMore':
        return this.loadMore();
      case 'ensureLoaded':
        return this.ensureLoaded(m.hash);
      case 'openSettings':
        return vscode.commands.executeCommand('workbench.action.openSettings', 'branchLineage');
      case 'openDiff':
        return this.openDiff(m);
      case 'openFile':
        return vscode.commands.executeCommand('vscode.open', vscode.Uri.file(path.join(this.root, m.path)));
      case 'openRemote':
        return this.openRemote(m);
    }
  }

  /** Side-by-side diff of a file between the first parent and the commit. */
  async openDiff({ hash, parent, path: file, oldPath, status }) {
    const left = revisionUri(this.root, status === 'A' ? null : parent || null, oldPath || file);
    const right = revisionUri(this.root, status === 'D' ? null : hash, file);
    const name = path.basename(file);
    const title = `${name} (${parent ? parent.slice(0, 8) : 'empty'} ↔ ${hash.slice(0, 8)})`;
    await vscode.commands.executeCommand('vscode.diff', left, right, title, { preview: true });
  }

  async remoteNames() {
    return ((await this.git(['remote'], { allowFail: true })) || '').split('\n').filter(Boolean);
  }

  /**
   * Web address of a remote: from the setting, inferred from its URL, or through an ~/.ssh/config
   * alias (`ssh -G`). When it can't be known, `guess` holds a starting point for the setup prompt.
   */
  async resolveRemote(name) {
    const url = ((await this.git(['remote', 'get-url', name], { allowFail: true })) || '').trim();
    let base = configuredWebUrl(this.cfg().get('remoteWebUrl', ''), name) || remoteToWebUrl(url);
    let guess = null;
    if (!base) {
      const parts = splitRemote(url);
      if (parts) {
        const real = await sshHostname(parts.host);
        if (real && WELL_KNOWN_HOSTS.test(real)) base = `https://${real}/${parts.path}`;
        else guess = `https://${real || parts.host}/${parts.path}`;
      }
    }
    return { name, url, base, guess, provider: base ? detectProvider(base, this.cfg().get('remoteProvider', 'auto')) : null };
  }

  /** Remote and remote-side name of a branch: `origin/x` → origin, a local branch → its upstream. */
  async branchRemote(refName, remotes) {
    const direct = remotes.find((r) => refName.startsWith(r + '/'));
    if (direct) return { remote: direct, branch: refName.slice(direct.length + 1) };
    const up = await this.git(['rev-parse', '--abbrev-ref', `refs/heads/${refName}@{upstream}`], { allowFail: true });
    const upName = up && up.trim();
    const ur = upName && remotes.find((r) => upName.startsWith(r + '/'));
    if (ur) return { remote: ur, branch: upName.slice(ur.length + 1) };
    // No upstream: a remote branch with the same name still counts.
    for (const r of remotes) {
      if ((await this.git(['rev-parse', '--verify', '-q', `refs/remotes/${r}/${refName}`], { allowFail: true })) !== null) return { remote: r, branch: refName };
    }
    return { remote: null, branch: refName };
  }

  /**
   * Which remote to open a commit on: the only remote, or the only one whose branches contain it.
   * Otherwise ask, with the last choice first.
   */
  async pickRemote(remotes, hash) {
    if (remotes.length === 1) return remotes[0];
    let candidates = remotes;
    let notPushed = false;
    if (hash) {
      const out = await this.git(['branch', '-r', '--contains', hash, '--format=%(refname:short)'], { allowFail: true });
      const has = new Set(
        (out || '')
          .split('\n')
          .map((l) => remotes.find((r) => l.trim().startsWith(r + '/')))
          .filter(Boolean)
      );
      if (has.size === 1) return [...has][0];
      if (has.size > 1) candidates = remotes.filter((r) => has.has(r));
      else notPushed = true;
    }
    const key = `remote:${this.root}`;
    const last = this.context.workspaceState.get(key);
    const infos = await Promise.all(candidates.map((r) => this.resolveRemote(r)));
    infos.sort((a, b) => (b.name === last) - (a.name === last));
    const pick = await vscode.window.showQuickPick(
      infos.map((i) => ({ label: i.name, description: i.base || 'web address not set yet', detail: i.url, name: i.name })),
      {
        title: 'Branch Lineage: open on which remote?',
        placeHolder: notPushed ? 'This commit is not on any remote branch yet; it may not have been pushed' : 'The commit is on more than one remote',
      }
    );
    if (!pick) return null;
    await this.context.workspaceState.update(key, pick.name);
    return pick.name;
  }

  /** Asks for a remote's web address once and saves it for this workspace. */
  async setupRemote(info) {
    const choice = await vscode.window.showWarningMessage(
      `Branch Lineage: can't tell the web address of remote "${info.name}" (${info.url}). Set it once for this repository?`,
      'Set web address',
      'How to configure'
    );
    if (choice === 'How to configure') {
      await vscode.env.openExternal(vscode.Uri.parse(SETUP_DOCS_URL, true));
      return null;
    }
    if (choice !== 'Set web address') return null;
    const input = await vscode.window.showInputBox({
      title: `Branch Lineage: web address of remote "${info.name}"`,
      prompt: `The repository page as you open it in the browser (remote URL: ${info.url})`,
      value: info.guess || '',
      placeHolder: 'https://git.example.com/owner/repo',
      ignoreFocusOut: true,
      validateInput: (v) => (/^https?:\/\/[^/\s]+\/\S+$/.test(v.trim()) ? null : 'Enter the full address, e.g. https://git.example.com/owner/repo'),
    });
    if (!input) return null;
    const url = input.trim().replace(/\/+$/, '').replace(/\.git$/, '');
    const cfg = this.cfg();
    const target = vscode.workspace.workspaceFolders ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    const host = (url.match(/^https?:\/\/([^/]+)/) || [])[1] || '';
    if (cfg.get('remoteProvider', 'auto') === 'auto' && !/github|gitlab|bitbucket/i.test(host)) {
      const p = await vscode.window.showQuickPick(
        [
          { label: 'Gitea / Forgejo', value: 'gitea' },
          { label: 'GitLab (self-hosted)', value: 'gitlab' },
          { label: 'GitHub Enterprise', value: 'github' },
          { label: 'Bitbucket', value: 'bitbucket' },
        ],
        { title: `Branch Lineage: which server is ${host}?`, placeHolder: 'Used to build commit, branch and pull request links' }
      );
      if (!p) return null;
      if (p.value !== 'gitea') await cfg.update('remoteProvider', p.value, target);
    }
    const current = (cfg.inspect('remoteWebUrl') || {})[target === vscode.ConfigurationTarget.Workspace ? 'workspaceValue' : 'globalValue'];
    const map = current && typeof current === 'object' ? { ...current } : typeof current === 'string' && current.trim() ? { '*': current.trim() } : {};
    map[info.name] = url;
    await cfg.update('remoteWebUrl', map, target);
    vscode.window.showInformationMessage(
      `Branch Lineage: saved the web address of "${info.name}" in ${target === vscode.ConfigurationTarget.Workspace ? "this workspace's settings (.vscode/settings.json)" : 'your user settings'}.`
    );
    return url;
  }

  async openRemote({ kind, value, ref, hash }) {
    const remotes = await this.remoteNames();
    if (!remotes.length) {
      vscode.window.showWarningMessage('Branch Lineage: this repository has no remote, so there is no web page to open.');
      return;
    }
    let remote;
    let branch = null;
    if (kind === 'branch') {
      ({ remote, branch } = await this.branchRemote(value, remotes));
      if (!remote) {
        vscode.window.showInformationMessage(`Branch Lineage: "${value}" has not been pushed to any remote yet.`);
        return;
      }
    } else {
      remote = await this.pickRemote(remotes, hash || (kind === 'commit' ? value : ref));
      if (!remote) return;
    }
    const info = await this.resolveRemote(remote);
    if (!info.base) {
      info.base = await this.setupRemote(info);
      if (!info.base) return;
      info.provider = detectProvider(info.base, this.cfg().get('remoteProvider', 'auto'));
    }
    const target = buildWebUrl(info.base, info.provider, kind, kind === 'branch' ? branch : value);
    await vscode.env.openExternal(vscode.Uri.parse(target, true));
  }

  async fetch() {
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'git fetch --all --prune…' },
      async () => {
        try {
          await this.git(['fetch', '--all', '--prune']);
        } catch (e) {
          vscode.window.showErrorMessage(`Fetch failed: ${e.message}`);
        }
      }
    );
    await this.load({});
  }

  async readRefs() {
    const out = await this.git([
      'for-each-ref',
      '--format=%(objectname)%09%(*objectname)%09%(refname)%09%(committerdate:unix)',
      'refs/heads',
      'refs/remotes',
      'refs/tags',
    ]);
    const refs = [];
    for (const line of out.split('\n')) {
      if (!line) continue;
      const [obj, peeled, full, date] = line.split('\t');
      let type, name;
      if (full.startsWith('refs/heads/')) {
        type = 'head';
        name = full.slice(11);
      } else if (full.startsWith('refs/remotes/')) {
        type = 'remote';
        name = full.slice(13);
        if (name.endsWith('/HEAD')) continue;
      } else {
        type = 'tag';
        name = full.slice(10);
      }
      refs.push({ hash: peeled || obj, full, name, type, date: Number(date) || 0 });
    }
    return refs;
  }

  /**
   * Picks the focus branch. Default: follow the current checkout ("@checkout");
   * it can be pinned with the toolbar selector or the focusBranch setting.
   */
  resolveMainRef(refs, headBranch) {
    const branches = refs.filter((r) => r.type !== 'tag');
    const byName = new Map(branches.map((r) => [r.name, r]));
    const locals = new Map(branches.filter((r) => r.type === 'head').map((r) => [r.name, r]));
    const choice = this.context.workspaceState.get(`mainRef:${this.root}`) || this.cfg().get('focusBranch', '') || '@checkout';
    this.followCheckout = choice === '@checkout';
    if (this.followCheckout && headBranch && locals.has(headBranch)) return locals.get(headBranch);
    if (!this.followCheckout && byName.has(choice)) return byName.get(choice);
    for (const w of ['origin/main', 'origin/master', 'main', 'master', 'origin/develop', 'develop']) if (byName.has(w)) return byName.get(w);
    return branches[0] || null;
  }

  /** Commits of the graph, newest first (--date-order), skipping the first `skip`. */
  async readLog(revArgs, skip, max) {
    const out = await this.git([
      '-c',
      'log.showSignature=false',
      'log',
      '--date-order',
      '--no-color',
      ...(skip ? [`--skip=${skip}`] : []),
      `-n${max}`,
      `--format=${REC}%H${SEP}%P${SEP}%an${SEP}%ae${SEP}%at${SEP}%s`,
      ...revArgs,
      '--',
    ]);
    const commits = [];
    for (const rec of out.split(REC)) {
      if (!rec.trim()) continue;
      const [h, p, a, e, t, s] = rec.replace(/\n$/, '').split(SEP);
      commits.push({ h, p: p ? p.split(' ') : [], a, e, t: Number(t), s: s || '' });
    }
    return commits;
  }

  /**
   * "Load more commits": reads only the next batch and sends it to be appended. The branch list and
   * the merges don't depend on how many commits are shown, so they are not analyzed again. If the
   * refs moved since the last load (fetch, commit, checkout), the batch would not line up with what
   * is shown, so it falls back to a full load of everything plus one batch. A click while a batch
   * is on its way is ignored, so repeated clicks don't pile up.
   */
  async loadMore() {
    if (this.loadingMore) return;
    const batch = this.cfg().get('maxCommits', 3000);
    const st = this.loaded;
    if (!st || st.seq !== this.loadSeq || !st.hasMore) {
      this.limit += batch;
      return this.load({});
    }
    this.loadingMore = true;
    try {
      const [refs, head] = await Promise.all([this.readRefs(), this.git(['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true })]);
      if (st.seq !== this.loadSeq) return;
      if (!head || refsSignature(refs, head) !== st.sig || JSON.stringify(this.revArgs()) !== JSON.stringify(st.revArgs)) {
        this.limit = st.count + batch;
        await this.load({});
        return;
      }
      const commits = await this.readLog(st.revArgs, st.count, batch + 1);
      if (st.seq !== this.loadSeq) return;
      const hasMore = commits.length > batch;
      if (hasMore) commits.length = batch;
      this.limit = st.count + batch;
      st.count += commits.length;
      st.hasMore = hasMore;
      // With "Branches shown", a tag appears once its commit is loaded.
      let refsAdded = [];
      if (st.hiddenTags.length) {
        const got = new Set(commits.map((c) => c.h));
        refsAdded = st.hiddenTags.filter((r) => got.has(r.hash));
        st.hiddenTags = st.hiddenTags.filter((r) => !got.has(r.hash));
      }
      this.post({
        type: 'moreCommits',
        commits,
        refs: refsAdded.map(({ hash, name, type, date }) => ({ hash, name, type, date })),
        hasMore,
        limit: this.limit,
      });
    } finally {
      this.loadingMore = false;
    }
  }

  async load({ select } = {}) {
    const seq = ++this.loadSeq;
    this.post({ type: 'loading' });
    try {
      const c = this.cfg();
      const [refs, head, headBranchOut] = await Promise.all([
        this.readRefs(),
        this.git(['rev-parse', '--verify', '-q', 'HEAD'], { allowFail: true }),
        this.git(['symbolic-ref', '-q', '--short', 'HEAD'], { allowFail: true }),
      ]);
      if (!head) {
        this.post({ type: 'error', message: 'Repository has no commits.' });
        return;
      }
      const headBranch = headBranchOut ? headBranchOut.trim() : null;
      const mainRef = this.resolveMainRef(refs, headBranch);
      this.mainRef = mainRef;
      // "Branches shown": walk only the chosen branches, plus the focus and the checkout.
      const chosen = this.visibleBranches();
      const shown = chosen ? new Set(chosen) : null;
      const isShown = (r) => !shown || r.type === 'tag' || shown.has(r.name) || (mainRef && r.full === mainRef.full);
      this.revSpec = shown
        ? [...new Set([...refs.filter((r) => r.type !== 'tag' && isShown(r)).map((r) => r.full), 'HEAD'])]
        : null;
      const revArgs = this.revArgs();
      const commits = await this.readLog(revArgs, 0, this.limit + 1);
      if (seq !== this.loadSeq) return;
      const hasMore = commits.length > this.limit;
      if (hasMore) commits.length = this.limit;

      const showRemotes = c.get('showRemoteBranches', true);
      const showTags = c.get('showTags', true);
      const loaded = shown ? new Set(commits.map((x) => x.h)) : null;
      const visibleRefs = refs.filter(
        (r) => (r.type !== 'remote' || showRemotes) && (r.type !== 'tag' || showTags) && isShown(r) && (!loaded || r.type !== 'tag' || loaded.has(r.hash))
      );
      // What "Load more" needs to fetch only the next batch: where this one ended, and the refs it was read from.
      this.loaded = {
        seq,
        count: commits.length,
        hasMore,
        revArgs,
        sig: refsSignature(refs, head),
        hiddenTags: loaded && showTags ? refs.filter((r) => r.type === 'tag' && !loaded.has(r.hash)) : [],
      };

      // If the focus is a local branch with an upstream, warn when it is out of date.
      let upstream = null;
      if (mainRef && mainRef.type === 'head') {
        const up = await this.git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', `${mainRef.full}@{upstream}`], { allowFail: true });
        if (up && up.trim()) {
          const cnt = await this.git(['rev-list', '--left-right', '--count', `${mainRef.full}...${mainRef.full}@{upstream}`], { allowFail: true });
          const [ahead, behind] = (cnt || '0 0').trim().split(/\s+/).map(Number);
          upstream = { name: up.trim(), ahead: ahead || 0, behind: behind || 0 };
        }
      }

      this.post({
        type: 'graph',
        repo: path.basename(this.root),
        root: this.root,
        commits,
        refs: visibleRefs.map(({ hash, name, type, date }) => ({ hash, name, type, date })),
        head: head.trim(),
        headBranch,
        mainRef: mainRef ? { name: mainRef.name, hash: mainRef.hash, type: mainRef.type } : null,
        followCheckout: this.followCheckout,
        upstream,
        allBranches: refs.filter((r) => r.type !== 'tag').map((r) => r.name),
        visibleBranches: chosen,
        remoteBranches: refs.filter((r) => r.type === 'remote').map((r) => r.name),
        hasMore,
        limit: this.limit,
        highlightPattern: c.get('highlightPattern', ''),
        select,
      });

      const branchRefs = visibleRefs.filter((r) => r.type !== 'tag' && (!mainRef || r.full !== mainRef.full));
      const { branches, merges } = await this.analyze(branchRefs, mainRef, refs, seq);
      if (seq !== this.loadSeq) return;
      this.branches = branches;
      this.merges = merges;
      this.post({ type: 'branches', branches, merges, mergeLimit: c.get('mergedHistory', 300) });
    } catch (e) {
      if (seq === this.loadSeq) this.post({ type: 'error', message: String(e.message || e) });
    }
  }

  /**
   * Ahead/behind counts of every branch relative to `base` in a single call
   * (`%(ahead-behind:...)`, git 2.41+). Returns null on older git.
   */
  async aheadBehindAll(base) {
    if (GraphPanel.noAheadBehind) return null;
    const out = await this.git(['for-each-ref', `--format=%(refname)%09%(ahead-behind:${base})`, 'refs/heads', 'refs/remotes'], { allowFail: true });
    if (out === null) {
      GraphPanel.noAheadBehind = true;
      return null;
    }
    const map = new Map();
    for (const line of out.split('\n')) {
      const [full, counts] = line.split('\t');
      if (!full || !counts) continue;
      const [ahead, behind] = counts.trim().split(/\s+/).map(Number);
      if (Number.isFinite(ahead) && Number.isFinite(behind)) map.set(full, { ahead, behind });
    }
    return map;
  }

  /**
   * Fork point of many tips against one base, in one git call: every commit the tips have and base
   * doesn't, with its parents; each tip then follows its first parent until it leaves that set.
   * Same answer as forkOf(tip, base).fork. Cached by (tip, base) hashes.
   */
  async forksOf(tips, base) {
    const res = new Map();
    const todo = [];
    for (const t of new Set(tips)) {
      const k = `${t} ${base}`;
      if (this.branchForkCache.has(k)) res.set(t, this.branchForkCache.get(k));
      else todo.push(t);
    }
    if (!todo.length) return res;
    const out = await this.git(['rev-list', '--parents', '--stdin'], { allowFail: true, input: `${todo.join('\n')}\n^${base}\n` });
    if (out === null) return res;
    const firstParent = new Map();
    for (const line of out.split('\n')) if (line) firstParent.set(line.slice(0, 40), line.slice(41, 81) || null);
    if (this.branchForkCache.size > 20000) this.branchForkCache.clear();
    for (const t of todo) {
      let h = t;
      for (let i = 0; i <= firstParent.size && firstParent.has(h); i++) h = firstParent.get(h);
      const fork = h !== t && !firstParent.has(h) ? h : null;
      res.set(t, fork);
      this.branchForkCache.set(`${t} ${base}`, fork);
    }
    return res;
  }

  /**
   * Fills the forkOf cache for every two-parent merge on the focus's first-parent line, in one git call:
   * walking that line from the oldest merge up and marking what each commit brings in, a merge's second
   * parent brings exactly the commits its first parent did not have. Same answer as forkOf(p2, p1).
   * Falls back to forkOf (one call per merge) when the span to walk is too big.
   */
  async mergeSides(mergeCommits, tipHash) {
    const todo = mergeCommits.filter((m) => m.p.length === 2 && !this.forkCache.has(`${m.p[1]} ${m.p[0]}`));
    if (todo.length < 2) return;
    const base = todo[todo.length - 1].p[0]; // first parent of the oldest merge still to do
    const out = await this.git(['rev-list', '--parents', `-n${GraphPanel.mergeWalkLimit + 1}`, tipHash, `^${base}`], { allowFail: true });
    if (out === null) return;
    let lines = 0;
    for (let i = out.indexOf('\n'); i !== -1 && lines <= GraphPanel.mergeWalkLimit; i = out.indexOf('\n', i + 1)) lines++;
    if (lines > GraphPanel.mergeWalkLimit) return; // too big a span: forkOf, one merge at a time
    const parents = new Map(); // in git's order (newest first), with the position kept for sorting
    const pos = new Map();
    for (const line of out.split('\n')) {
      if (!line) continue;
      const [h, ...p] = line.split(' ');
      pos.set(h, parents.size);
      parents.set(h, p);
    }
    const chain = [];
    for (let h = tipHash; parents.has(h); h = parents.get(h)[0]) chain.push(h);
    chain.reverse();
    const want = new Set(todo.map((m) => m.h));
    const seen = new Set();
    const mark = (start) => {
      const added = [];
      const stack = [start];
      while (stack.length) {
        const h = stack.pop();
        if (seen.has(h) || !parents.has(h)) continue; // outside the span: the oldest first parent has it
        seen.add(h);
        added.push(h);
        for (const p of parents.get(h)) stack.push(p);
      }
      return added;
    };
    for (const c of chain) {
      const p = parents.get(c);
      if (want.has(c)) {
        const unique = mark(p[1]).sort((a, b) => pos.get(a) - pos.get(b));
        const set = new Set(unique);
        let h = p[1];
        for (let i = 0; i <= unique.length && set.has(h); i++) h = parents.get(h)[0];
        const fork = unique.length && !set.has(h) ? h : null;
        if (this.forkCache.size > 20000) this.forkCache.clear();
        this.forkCache.set(`${p[1]} ${p[0]}`, { unique: unique.slice(0, 2000), count: unique.length, fork });
      }
      mark(c);
    }
  }

  /**
   * Commits unique to `tip` relative to `base` (count, and the first 2000), and the fork point: the first
   * commit on tip's first-parent line that base has. One git call; `tip` and `base` are commit hashes, so
   * the answer never changes and is cached.
   */
  async forkOf(tip, base) {
    const key = `${tip} ${base}`;
    const hit = this.forkCache.get(key);
    if (hit) return hit;
    const out = await this.git(['rev-list', '--parents', tip, `^${base}`], { allowFail: true });
    if (out === null) return { unique: [], count: 0, fork: null };
    const firstParent = new Map();
    const unique = [];
    for (const line of out.split('\n')) {
      if (!line) continue;
      const h = line.slice(0, 40);
      unique.push(h);
      firstParent.set(h, line.slice(41, 81) || null);
    }
    let fork = null;
    if (unique.length) {
      let h = tip;
      for (let i = 0; i <= unique.length && firstParent.has(h); i++) h = firstParent.get(h);
      fork = firstParent.has(h) ? null : h;
    }
    const res = { unique: unique.slice(0, 2000), count: unique.length, fork };
    if (this.forkCache.size > 20000) this.forkCache.clear();
    this.forkCache.set(key, res);
    return res;
  }

  /**
   * - branches: every existing branch compared to the focus (ahead/behind, fork point).
   * - merges: branches already integrated into the focus by a merge commit (including
   *   deleted ones), with fork point and merge commit.
   * Both halves run at the same time; each takes a fixed number of git calls.
   */
  async analyze(branchRefs, mainRef, allRefs, seq) {
    if (!mainRef) return { branches: [], merges: [] };
    const [branches, merges] = await Promise.all([this.analyzeBranches(branchRefs, mainRef, seq), this.analyzeMerges(mainRef, seq)]);
    if (seq !== this.loadSeq) return { branches, merges };

    // Link still-existing (already integrated) branches to the merge that brought them in.
    const byCommit = new Map();
    for (const m of merges) for (const h of m.unique) if (!byCommit.has(h)) byCommit.set(h, m);
    for (const b of branches) {
      if (!b.merged) continue;
      const m = byCommit.get(b.tip);
      if (m) {
        m.refs.push(b.name);
        b.mergeId = m.id;
      }
    }
    await this.addForkInfo([...branches, ...merges], allRefs);
    return { branches, merges };
  }

  /** Every branch against the focus: ahead/behind (one for-each-ref) and fork point (one rev-list). */
  async analyzeBranches(branchRefs, mainRef, seq) {
    const main = mainRef.full;
    const branches = [];
    const bulk = await this.aheadBehindAll(main);
    await pool(branchRefs, 8, async (ref) => {
      if (seq !== this.loadSeq) return;
      const info = { name: ref.name, type: ref.type, tip: ref.hash, date: ref.date, ahead: 0, behind: 0, fork: null, merged: false };
      let ab = bulk && bulk.get(ref.full);
      if (!ab) {
        // git older than 2.41: one call per branch
        const counts = await this.git(['rev-list', '--left-right', '--count', `${main}...${ref.full}`], { allowFail: true });
        if (counts !== null) {
          const [behind, ahead] = counts.trim().split(/\s+/).map(Number);
          ab = { ahead: ahead || 0, behind: behind || 0 };
        }
      }
      if (!ab) {
        info.error = true;
        branches.push(info);
        return;
      }
      info.behind = ab.behind;
      info.ahead = ab.ahead;
      if (info.ahead === 0) info.merged = true;
      branches.push(info);
    });
    if (seq !== this.loadSeq) return branches;
    const open = branches.filter((b) => !b.merged && !b.error);
    const openForks = await this.forksOf(open.map((b) => b.tip), mainRef.hash);
    for (const b of open) b.fork = openForks.get(b.tip) || null;
    return branches;
  }

  /** Merges on the focus branch's first-parent line, with what each one brought in. */
  async analyzeMerges(mainRef, seq) {
    const mergeLimit = this.cfg().get('mergedHistory', 300);
    const mlog = await this.git(['log', '--first-parent', '--merges', `-n${mergeLimit}`, `--format=%H${SEP}%P${SEP}%at${SEP}%an${SEP}%s`, mainRef.hash, '--'], {
      allowFail: true,
    });
    const mergeCommits = (mlog || '')
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [h, p, t, a, s] = l.split(SEP);
        return { h, p: p.split(' '), t: Number(t), a, s };
      });
    await this.mergeSides(mergeCommits, mainRef.hash);
    const merges = [];
    await pool(mergeCommits, 8, async (m) => {
      if (seq !== this.loadSeq) return;
      for (let j = 1; j < m.p.length; j++) {
        const tip = m.p[j];
        const { unique, count, fork } = await this.forkOf(tip, m.p[0]);
        if (!count) continue;
        merges.push({
          id: `${m.h}:${j}`,
          name: parseMergeName(m.s),
          refs: [],
          merge: m.h,
          mergeDate: m.t,
          mergeAuthor: m.a,
          mergeSubject: m.s,
          pr: parsePrNumber(m.s),
          tip,
          fork,
          count,
          unique,
        });
      }
    });
    merges.sort((a, b) => b.mergeDate - a.mergeDate);
    return merges;
  }

  /**
   * Fork-point commit info (subject, date, nearest tag), in batches that run side by side.
   * Subject and date of a commit never change; the nearest tag only changes when the tags do.
   */
  async addForkInfo(items, allRefs) {
    const forks = [...new Set(items.map((b) => b.fork).filter(Boolean))];
    const tagSig = allRefs
      .filter((r) => r.type === 'tag')
      .map((r) => `${r.name} ${r.hash}`)
      .join('\n');
    if (tagSig !== this.tagSig) {
      this.tagSig = tagSig;
      this.nearestTag.clear();
    }
    if (this.commitInfo.size > 50000) this.commitInfo.clear();
    const jobs = [];
    for (const part of chunk(forks.filter((h) => !this.commitInfo.has(h)), 200)) {
      jobs.push(async () => {
        const out = await this.git(['log', '--no-walk=unsorted', `--format=%H${SEP}%at${SEP}%s`, ...part, '--'], { allowFail: true });
        for (const line of (out || '').split('\n')) {
          if (!line) continue;
          const [h, t, s] = line.split(SEP);
          this.commitInfo.set(h, { t: Number(t), s });
        }
      });
    }
    if (tagSig) {
      for (const part of chunk(forks.filter((h) => !this.nearestTag.has(h)), 200)) {
        jobs.push(async () => {
          const out = await this.git(['describe', '--tags', '--abbrev=0', '--always', ...part], { allowFail: true });
          if (!out) return;
          out.split('\n').forEach((tag, i) => {
            const h = part[i];
            if (h && tag) this.nearestTag.set(h, h.startsWith(tag) ? null : tag);
          });
        });
      }
    }
    await pool(jobs, 4, (job) => job());
    for (const b of items) {
      const fi = b.fork && this.commitInfo.get(b.fork);
      if (fi) {
        b.forkDate = fi.t;
        b.forkSubject = fi.s;
        b.forkTag = (tagSig && this.nearestTag.get(b.fork)) || null;
      }
    }
  }

  async ensureLoaded(hash) {
    const out = await this.git(['log', '--date-order', '--format=%H', ...this.revArgs(), '--']);
    const idx = out.split('\n').indexOf(hash);
    if (idx === -1) {
      this.post({ type: 'notice', message: `Commit ${hash.slice(0, 8)} is not reachable from the displayed refs.` });
      return;
    }
    if (idx >= this.limit) this.limit = idx + 500;
    await this.load({ select: hash });
  }

  async commitDetails(hash) {
    const showTags = this.cfg().get('showTags', true);
    const main = this.mainRef ? this.mainRef.full : null;
    const meta = await this.git(['show', '-s', `--format=%H${SEP}%P${SEP}%an${SEP}%ae${SEP}%at${SEP}%cn${SEP}%ce${SEP}%ct${SEP}%B`, hash]);
    const [h, p, an, ae, at, cn, ce, ct, body] = meta.split(SEP);
    const parents = p ? p.split(' ') : [];
    // Diff against the first parent; for the root commit, against the empty tree (--root).
    const range = parents.length ? [parents[0], h] : ['--root', h];
    const [nameStatus, numstat, branches, tags, inMain] = await Promise.all([
      this.git(['diff-tree', '-r', '-z', '-M', '--no-commit-id', '--name-status', ...range], { allowFail: true }),
      this.git(['diff-tree', '-r', '-z', '-M', '--no-commit-id', '--numstat', ...range], { allowFail: true }),
      this.git(['branch', '-a', '--contains', h, '--format=%(refname)'], { allowFail: true }),
      showTags ? this.git(['tag', '--contains', h, '--sort=creatordate'], { allowFail: true }) : Promise.resolve(''),
      main ? this.git(['merge-base', '--is-ancestor', h, main], { allowFail: true }) : Promise.resolve(null),
    ]);
    const tagList = (tags || '').split('\n').filter(Boolean);
    const containing = (branches || '')
      .split('\n')
      .map((s) => s.trim())
      .filter((s) => s.startsWith('refs/') && !s.endsWith('/HEAD'));
    const subject = (body || '').trim().split('\n')[0];
    const pickedFrom = parseCherryPickedFrom(body);
    this.post({
      type: 'commitDetails',
      hash: h,
      parents,
      author: an,
      authorEmail: ae,
      authorDate: Number(at),
      committer: cn,
      committerEmail: ce,
      commitDate: Number(ct),
      body: (body || '').trim(),
      pr: parsePrNumber(subject),
      files: parseFileChanges(nameStatus, numstat),
      branches: containing.map((s) => s.replace(/^refs\/(heads|remotes)\//, '')),
      firstTag: tagList[0] || null,
      tagCount: tagList.length,
      inMain: main ? inMain !== null : null,
      mainName: this.mainRef ? this.mainRef.name : null,
      cherryPickedFrom: pickedFrom,
    });
    // Slower checks (patch equivalence) arrive in a second message.
    const have = new Set(containing);
    const matrixRefs = this.releaseRefs(await this.readRefs());
    const lookIn = (matrixRefs || []).filter((r) => !have.has(r.full)).map((r) => r.full);
    if (main && inMain === null) lookIn.push(main);
    const copies = await this.pickCopies(h, lookIn);
    const [releases, mainStatus] = await Promise.all([
      this.releaseMatrix(h, parents, have, pickedFrom, matrixRefs, copies),
      main && inMain === null ? this.patchStatus(main, h, parents, pickedFrom, copies) : Promise.resolve(null),
    ]);
    if (releases || mainStatus) this.post({ type: 'commitReleases', hash: h, releases, mainStatus });
  }

  /**
   * For a commit that is not in `ref`'s history: is its change there anyway (cherry-pick)?
   * Returns { state: 'cherry' | 'missing' | 'unknown', via: hash of the equivalent commit or null }.
   * `via` is found through the `(cherry picked from commit …)` line that `git cherry-pick -x` adds,
   * in either direction.
   */
  /**
   * Commits that say "(cherry picked from commit <hash>" and are in some of `refs`, as ref -> newest such
   * commit. One walk over all the refs, stopping at `hash` (a copy can't be in its own original's past),
   * instead of one full-history grep per ref.
   */
  async pickCopies(hash, refs) {
    const res = new Map();
    if (!refs.length) return res;
    const out = await this.git(['log', '--stdin', '--format=%H', '-F', `--grep=(cherry picked from commit ${hash}`], {
      allowFail: true,
      input: `${refs.join('\n')}\n^${hash}\n`,
    });
    const picks = (out || '').split('\n').filter(Boolean).slice(0, 20);
    for (const pick of picks) {
      const holders = await this.git(['for-each-ref', '--contains', pick, '--format=%(refname)', ...refs], { allowFail: true });
      for (const r of (holders || '').split('\n')) if (r && !res.has(r)) res.set(r, pick);
    }
    return res;
  }

  async patchStatus(ref, hash, parents, pickedFrom, copies = null) {
    // 1. The -x line is proof on its own, even when the patch changed while resolving a conflict:
    //    a commit in `ref` says it was picked from `hash`, or `hash` says it was picked from a commit in `ref`.
    const copy = copies
      ? copies.get(ref)
      : await this.git(['log', ref, '-n1', '--format=%H', '-F', `--grep=(cherry picked from commit ${hash}`, '--'], { allowFail: true });
    if (copy && copy.trim()) return { state: 'cherry', via: copy.trim() };
    for (const orig of pickedFrom) {
      if ((await this.git(['merge-base', '--is-ancestor', orig, ref], { allowFail: true })) !== null) {
        const via = ((await this.git(['rev-parse', '--verify', '-q', `${orig}^{commit}`], { allowFail: true })) || '').trim();
        if (via) return { state: 'cherry', via };
      }
    }
    // 2. Same patch without -x. Patch ids don't cover merge commits or the root commit.
    if (parents.length !== 1) return { state: 'unknown', via: null };
    // `ref...hash ^parent` leaves `hash` alone on the right, so `=` marks it (it has an equivalent in ref)
    // and the equivalent commit on the left.
    const out = await this.git(['log', '--cherry-mark', '--left-right', '--no-merges', '--format=%m %H', `${ref}...${hash}`, `^${parents[0]}`, '--'], {
      allowFail: true,
    });
    if (out === null) return { state: 'unknown', via: null };
    const lines = out.split('\n').filter(Boolean);
    if (!lines.includes(`= ${hash}`)) return { state: 'missing', via: null };
    const eq = lines.find((l) => l.startsWith('= ') && l !== `= ${hash}`);
    return { state: 'cherry', via: eq ? eq.slice(2) : null };
  }

  /**
   * For each release/hotfix branch (highlightPattern): the commit is already in it (contains),
   * arrived via cherry-pick (equivalent patch), or is still missing.
   */
  /** The release/hotfix branches the matrix checks (highlightPattern), newest first; null without a pattern. */
  releaseRefs(allRefs) {
    const c = this.cfg();
    let re;
    try {
      const pat = c.get('highlightPattern', '');
      re = pat ? new RegExp(pat, 'i') : null;
    } catch (_) {
      re = null;
    }
    if (!re) return null;
    const showRemotes = c.get('showRemoteBranches', true);
    return allRefs
      .filter((r) => r.type !== 'tag' && (r.type !== 'remote' || showRemotes) && re.test(r.name))
      .sort((a, b) => b.date - a.date)
      .slice(0, 40);
  }

  async releaseMatrix(hash, parents, containing, pickedFrom = [], refs = undefined, copies = null) {
    if (refs === undefined) refs = this.releaseRefs(await this.readRefs());
    if (!refs) return null;
    const out = [];
    await pool(refs, 4, async (r) => {
      const row = { name: r.name, type: r.type, date: r.date, state: 'contains', via: null };
      if (!containing.has(r.full)) Object.assign(row, await this.patchStatus(r.full, hash, parents, pickedFrom, copies));
      out.push(row);
    });
    out.sort((a, b) => b.date - a.date || a.name.localeCompare(b.name));
    return out;
  }

  async branchDetails(refName) {
    const ref = (await this.readRefs()).find((r) => r.name === refName && r.type !== 'tag');
    if (!ref || !this.mainRef) return;
    const main = this.mainRef.full;
    const [uniq, cherry] = await Promise.all([
      this.git(['rev-list', `${main}..${ref.full}`], { allowFail: true }),
      this.git(['cherry', main, ref.full], { allowFail: true }),
    ]);
    const cherryPicked = [];
    for (const line of (cherry || '').split('\n')) if (line.startsWith('- ')) cherryPicked.push(line.slice(2).trim());
    // A commit picked with -x from a commit that is in the focus is there too, even when its patch differs
    // (a conflict was resolved, or the focus changed lines around it).
    const bodies = await this.git(['log', '--format=%H%x00%B%x1e', '-n', '2000', `${main}..${ref.full}`], { allowFail: true });
    const marked = new Set(cherryPicked);
    for (const rec of (bodies || '').split('\x1e')) {
      const [h, body] = rec.replace(/^\s+/, '').split('\x00');
      if (!h || marked.has(h)) continue;
      for (const orig of parseCherryPickedFrom(body || '')) {
        if ((await this.git(['merge-base', '--is-ancestor', orig, main], { allowFail: true })) !== null) {
          cherryPicked.push(h);
          marked.add(h);
          break;
        }
      }
    }
    this.post({
      type: 'branchDetails',
      ref: refName,
      unique: (uniq || '').split('\n').filter(Boolean),
      cherryPicked,
      info: this.branches.find((b) => b.name === refName) || (await this.refInfo(ref, main)),
    });
  }

  /** Branch info for a ref left out of the analysis (the focus itself, for one). */
  async refInfo(ref, main) {
    const info = { name: ref.name, type: ref.type, tip: ref.hash, date: ref.date, ahead: 0, behind: 0, fork: null, merged: true };
    const counts = await this.git(['rev-list', '--left-right', '--count', `${main}...${ref.full}`], { allowFail: true });
    if (counts !== null) [info.behind, info.ahead] = counts.trim().split(/\s+/).map((n) => Number(n) || 0);
    if (info.ahead) {
      info.merged = false;
      info.fork = (await this.forkOf(ref.hash, this.mainRef.hash)).fork;
    }
    return info;
  }

  html(media) {
    const w = this.panel.webview;
    const nonce = crypto.randomBytes(16).toString('base64');
    const css = w.asWebviewUri(vscode.Uri.joinPath(media, 'style.css'));
    const js = w.asWebviewUri(vscode.Uri.joinPath(media, 'main.js'));
    const layoutJs = w.asWebviewUri(vscode.Uri.joinPath(media, 'layout.js'));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${w.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${w.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Branch Lineage</title>
</head>
<body>
<div id="toolbar">
  <button id="btnSidebar" title="Show/hide branch list">☰ Branches</button>
  <span id="repoName"></span>
  <label class="base" title="Focus branch: the list shows every branch that forked from it">Focus <select id="mainRef"></select></label>
  <button id="btnShown" title="Choose which branches the graph shows">Branches shown: all</button>
  <input id="search" type="text" placeholder="Search hash, message, author or branch (Enter / Shift+Enter)">
  <span id="searchInfo"></span>
  <span class="spacer"></span>
  <span id="status"></span>
  <button id="btnRefresh" title="Reload">⟳ Refresh</button>
  <button id="btnFetch" title="git fetch --all --prune">⇣ Fetch</button>
  <button id="btnSettings" title="Settings">⚙</button>
</div>
<div id="main">
  <aside id="sidebar">
    <div class="sb-head">
      <input id="branchFilter" type="text" placeholder="Filter branches…">
      <label><input type="checkbox" id="onlyUnmerged"> show open branches only</label>
    </div>
    <div id="branchList"></div>
  </aside>
  <section id="graphArea">
    <div id="header" class="grid">
      <div class="h-graph">Graph<span id="resizer" title="Drag to resize"></span></div>
      <div>Description</div><div>Hash</div><div>Author</div><div>Date</div>
    </div>
    <div id="scroller"><div id="spacer"><div id="rowsLayer"></div><canvas id="canvas"></canvas></div></div>
    <div id="footer"><span id="countInfo"></span><button id="btnMore" class="hidden">Load more commits</button></div>
    <div id="details" class="hidden"></div>
  </section>
</div>
<div id="ctxMenu" class="hidden"></div>
<div id="shownPicker" class="hidden"></div>
<script nonce="${nonce}" src="${layoutJs}"></script>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
  }
}

async function openGraph(context) {
  const repos = await findRepositories();
  if (repos.length === 0) {
    vscode.window.showWarningMessage('Branch Lineage: no git repository found in the workspace.');
    return;
  }
  let root = repos[0];
  if (repos.length > 1) {
    const pick = await vscode.window.showQuickPick(
      repos.map((r) => ({ label: path.basename(r), description: r, root: r })),
      { placeHolder: 'Choose a repository' }
    );
    if (!pick) return;
    root = pick.root;
  }
  GraphPanel.show(context, root);
}

/**
 * The extension used to be called "Git Fork Graph" (settings gitForkGraph.*).
 * Copies whatever the user set there that does not exist yet in branchLineage.*.
 */
const SETTING_KEYS = ['focusBranch', 'mergedHistory', 'maxCommits', 'showRemoteBranches', 'showTags', 'highlightPattern', 'remoteWebUrl', 'remoteProvider', 'showStatusBarItem'];
async function migrateLegacySettings() {
  const oldCfg = vscode.workspace.getConfiguration('gitForkGraph');
  const newCfg = vscode.workspace.getConfiguration('branchLineage');
  const scopes = [
    ['globalValue', vscode.ConfigurationTarget.Global],
    ['workspaceValue', vscode.ConfigurationTarget.Workspace],
  ];
  for (const key of SETTING_KEYS) {
    const oldInfo = oldCfg.inspect(key);
    const newInfo = newCfg.inspect(key);
    if (!oldInfo || !newInfo) continue;
    for (const [field, target] of scopes) {
      if (oldInfo[field] === undefined || newInfo[field] !== undefined) continue;
      if (field === 'workspaceValue' && !vscode.workspace.workspaceFolders) continue;
      try {
        await newCfg.update(key, oldInfo[field], target);
      } catch (_) {
        /* scope unavailable: skip */
      }
    }
  }
}

function activate(context) {
  migrateLegacySettings();
  context.subscriptions.push(
    vscode.commands.registerCommand('branchLineage.open', () => openGraph(context)),
    vscode.workspace.registerTextDocumentContentProvider(CONTENT_SCHEME, contentProvider)
  );

  // Activity bar: an empty view whose welcome content has an "Open Branch Graph" button.
  // Clicking the icon also opens the graph (the graph itself is too wide for the sidebar).
  const home = vscode.window.createTreeView('branchLineage.home', { treeDataProvider: { getChildren: () => [], getTreeItem: (x) => x } });
  context.subscriptions.push(
    home,
    // only on a change: when VS Code restores a window with this view already open, don't pop the graph
    home.onDidChangeVisibility((e) => {
      if (e.visible) openGraph(context);
    })
  );

  const item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  item.text = '$(type-hierarchy) Branch Lineage';
  item.tooltip = 'Open the git branch lineage graph';
  item.command = 'branchLineage.open';
  const updateItem = () => {
    if (vscode.workspace.getConfiguration('branchLineage').get('showStatusBarItem', true)) item.show();
    else item.hide();
  };
  updateItem();
  context.subscriptions.push(
    item,
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (!e.affectsConfiguration('branchLineage')) return;
      updateItem();
      for (const p of GraphPanel.panels.values()) p.load({});
    })
  );
}

function deactivate() {}

module.exports = {
  activate,
  deactivate,
  // used by the tests (test/run.js)
  _test: { GraphPanel, migrateLegacySettings, parseCherryPickedFrom, splitRemote, configuredWebUrl, ssh, parseMergeName, parsePrNumber, remoteToWebUrl, detectProvider, buildWebUrl, parseFileChanges, contentProvider, revisionUri },
};
