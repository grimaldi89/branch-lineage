(function () {
  'use strict';

  const vscode = acquireVsCodeApi();
  const ROW = 24;
  const LANE = 14;
  const GPAD = 10;
  const NODE_R = 4;
  const PALETTE = ['#4fc1ff', '#c586c0', '#e5c07b', '#4ec9b0', '#ff7b72', '#d2a8ff', '#79c0ff', '#ffa657', '#56d4dd', '#f778ba', '#a5d6ff', '#7ee787'];
  const MAIN_COLOR = '#3fb950';
  const FORK_COLOR = '#ff9e3d';
  const MERGE_COLOR = '#3fb950';

  const $ = (s) => document.querySelector(s);
  const el = {
    repoName: $('#repoName'),
    mainRef: $('#mainRef'),
    search: $('#search'),
    searchInfo: $('#searchInfo'),
    status: $('#status'),
    sidebar: $('#sidebar'),
    branchFilter: $('#branchFilter'),
    onlyUnmerged: $('#onlyUnmerged'),
    branchList: $('#branchList'),
    scroller: $('#scroller'),
    spacer: $('#spacer'),
    rowsLayer: $('#rowsLayer'),
    canvas: $('#canvas'),
    countInfo: $('#countInfo'),
    btnMore: $('#btnMore'),
    details: $('#details'),
    ctxMenu: $('#ctxMenu'),
    btnShown: $('#btnShown'),
    shownPicker: $('#shownPicker'),
  };
  const ctx = el.canvas.getContext('2d');

  const saved = vscode.getState() || {};
  const S = {
    data: null,
    commits: [],
    index: new Map(),
    rows: [],
    children: new Map(),
    refsByHash: new Map(),
    maxLanes: 1,
    branches: null, // existing branches compared to the focus
    merges: null, // branches merged into the focus (including deleted ones)
    mergeLimit: 0,
    selected: saved.selected || null,
    sel: null, // highlighted entry: { key, label, kind, info, unique:Set, cherry:Set, highlight:Set, loading }
    pendingKey: saved.entry || null,
    matches: [],
    matchSet: new Set(),
    userGraphWidth: saved.graphWidth || null,
    sidebarHidden: !!saved.sidebarHidden,
    collapsed: saved.collapsed || {},
    highlightRe: null,
  };
  el.onlyUnmerged.checked = !!saved.onlyOpen;

  // ---------- utilities ----------
  const esc = (s) =>
    String(s == null ? '' : s).replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
  const pad = (n) => String(n).padStart(2, '0');
  function fmtDate(t) {
    if (!t) return '';
    const d = new Date(t * 1000);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }
  const fmtDay = (t) => fmtDate(t).slice(0, 10);
  const short = (h) => (h ? h.slice(0, 8) : '');
  const colorOf = (c) => (c === -1 ? MAIN_COLOR : PALETTE[c % PALETTE.length]);
  const lx = (k) => GPAD + k * LANE;
  const focusName = () => (S.data && S.data.mainRef ? S.data.mainRef.name : 'focus');
  function persist() {
    vscode.setState({
      selected: S.selected,
      entry: S.sel ? S.sel.key : S.pendingKey,
      graphWidth: S.userGraphWidth,
      sidebarHidden: S.sidebarHidden,
      collapsed: S.collapsed,
      onlyOpen: el.onlyUnmerged.checked,
    });
  }
  function copy(text) {
    vscode.postMessage({ type: 'copy', text });
    flash(`Copied: ${text.length > 50 ? text.slice(0, 47) + '…' : text}`);
  }
  let flashTimer;
  function flash(msg, isError) {
    el.status.textContent = msg;
    el.status.className = isError ? 'error' : '';
    clearTimeout(flashTimer);
    if (!isError) flashTimer = setTimeout(() => (el.status.textContent = ''), 3500);
  }
  function isSpecial(name) {
    return !!(S.highlightRe && name && S.highlightRe.test(name));
  }

  // ---------- incoming data ----------
  window.addEventListener('message', (ev) => {
    const m = ev.data;
    switch (m.type) {
      case 'loading':
        flash('Loading…');
        break;
      case 'graph':
        onGraph(m);
        break;
      case 'moreCommits':
        onMoreCommits(m);
        break;
      case 'branches':
        S.branches = m.branches;
        S.merges = m.merges;
        S.mergeLimit = m.mergeLimit;
        renderBranches();
        if (S.pendingKey) {
          const k = S.pendingKey;
          S.pendingKey = null;
          if (entryByKey(k)) selectEntry(k, false);
        }
        if (S.selected && !S.sel && detailsMode === 'commit') vscode.postMessage({ type: 'commitDetails', hash: S.selected });
        break;
      case 'commitDetails':
        if (m.hash === S.selected) renderCommitDetails(m);
        break;
      case 'commitReleases':
        S.releases = m;
        if (m.hash === S.selected && detailsMode === 'commit') {
          const box = el.details.querySelector('#relMatrix');
          if (box && m.releases) box.innerHTML = releasesHtml(m.releases);
          const cell = el.details.querySelector('#inMainCell');
          if (cell && m.mainStatus && S.lastCommit) cell.innerHTML = inMainHtml(S.lastCommit, m.mainStatus);
        }
        break;
      case 'branchDetails':
        onBranchDetails(m);
        break;
      case 'error':
        flash(m.message, true);
        if (S.data) setMoreButton(S.data.hasMore);
        break;
      case 'notice':
        flash(m.message);
        break;
    }
  });

  function onGraph(m) {
    S.data = m;
    S.commits = m.commits;
    try {
      S.highlightRe = m.highlightPattern ? new RegExp(m.highlightPattern, 'i') : null;
    } catch (_) {
      S.highlightRe = null;
    }
    S.children = new Map();
    S.refsByHash = new Map();
    addRefs(m.refs);
    setCommits(S.commits);

    el.repoName.textContent = m.repo;
    el.repoName.title = m.root;
    const checkoutLabel = m.headBranch ? `⟲ current checkout (${m.headBranch})` : '⟲ current checkout (detached HEAD)';
    el.mainRef.innerHTML =
      `<option value="@checkout"${m.followCheckout ? ' selected' : ''}>${esc(checkoutLabel)}</option>` +
      m.allBranches
        .slice()
        .sort()
        .map((n) => `<option value="${esc(n)}"${!m.followCheckout && m.mainRef && m.mainRef.name === n ? ' selected' : ''}>${esc(n)}</option>`)
        .join('');

    updateCountInfo();
    updateShownButton();
    setMoreButton(m.hasMore);

    S.branches = null;
    S.merges = null;
    if (S.sel) {
      S.pendingKey = S.sel.key;
      S.sel = null;
    }
    renderBranches();
    flash('');

    if (m.select) S.selected = m.select;
    if (S.selected && S.index.has(S.selected)) {
      const i = S.index.get(S.selected);
      if (m.select) ensureVisible(i, true);
      if (!S.pendingKey && (m.select || detailsMode === 'commit')) {
        detailsMode = 'commit';
        vscode.postMessage({ type: 'commitDetails', hash: S.selected });
      }
    } else if (!S.pendingKey) {
      S.selected = null;
      hideDetails();
    }
    render();
  }

  function addRefs(refs) {
    const order = { head: 0, remote: 1, tag: 2 };
    for (const r of refs) {
      if (!S.refsByHash.has(r.hash)) S.refsByHash.set(r.hash, []);
      const list = S.refsByHash.get(r.hash);
      list.push(r);
      list.sort((a, b) => order[a.type] - order[b.type] || a.name.localeCompare(b.name));
    }
  }

  /** Lays out the loaded commits; `added` (the newest batch) only extends the child counts. */
  function setCommits(commits, added = commits) {
    S.commits = commits;
    S.data.commits = commits;
    const lay = ForkLayout.computeLayout(commits, S.data.mainRef ? S.data.mainRef.hash : null);
    S.rows = lay.rows;
    S.index = lay.index;
    S.maxLanes = lay.maxLanes;
    for (const c of added) for (const p of c.p) S.children.set(p, (S.children.get(p) || 0) + 1);
    updateGraphWidth();
    el.spacer.style.height = commits.length * ROW + 'px';
    computeMatches();
  }

  function updateCountInfo() {
    const m = S.data;
    el.countInfo.innerHTML =
      esc(`${S.commits.length} commits${m.hasMore ? ' (more available)' : ''} · ${m.refs.length} refs`) +
      (m.visibleBranches ? ` · <b>${shownCount()} of ${m.allBranches.length} branches shown</b> <a href="#" data-showall>show all</a>` : '');
  }

  function setMoreButton(hasMore) {
    el.btnMore.disabled = false;
    el.btnMore.textContent = 'Load more commits';
    el.btnMore.classList.toggle('hidden', !hasMore);
  }

  /** "Load more commits": the next batch is appended; the branch list, selection and scroll stay. */
  function onMoreCommits(m) {
    if (!S.data) return;
    S.data.hasMore = m.hasMore;
    S.data.limit = m.limit;
    if (m.refs.length) {
      S.data.refs = S.data.refs.concat(m.refs);
      addRefs(m.refs);
    }
    setCommits(S.commits.concat(m.commits), m.commits);
    // A branch with nothing of its own lights up what it holds: the new batch may hold more of it.
    if (S.sel && S.sel.ancestorsOf) for (const h of ancestorsOf(S.sel.ancestorsOf)) S.sel.highlight.add(h);
    updateCountInfo();
    setMoreButton(m.hasMore);
    flash('');
    render();
  }

  // ---------- graph ----------
  function graphWidth() {
    if (S.userGraphWidth) return S.userGraphWidth;
    return Math.min(GPAD * 2 + (S.maxLanes - 1) * LANE + 4, 360);
  }
  function updateGraphWidth() {
    document.documentElement.style.setProperty('--gw', graphWidth() + 'px');
  }

  let rafPending = false;
  function render() {
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      renderNow();
    });
  }

  function renderNow() {
    const n = S.commits.length;
    const top = el.scroller.scrollTop;
    const h = el.scroller.clientHeight;
    if (!n) {
      el.rowsLayer.innerHTML = '';
      ctx.clearRect(0, 0, el.canvas.width, el.canvas.height);
      return;
    }
    const start = Math.max(0, Math.floor(top / ROW) - 4);
    const end = Math.min(n - 1, Math.ceil((top + h) / ROW) + 4);
    el.rowsLayer.style.transform = `translateY(${start * ROW}px)`;
    let html = '';
    for (let i = start; i <= end; i++) html += rowHtml(i);
    el.rowsLayer.innerHTML = html;
    drawCanvas(start, end, top, h);
  }

  function refBadges(hash) {
    const refs = S.refsByHash.get(hash);
    let out = '';
    const d = S.data;
    if (d.head === hash && !d.headBranch) out += `<span class="ref ref-head" title="HEAD (detached)">HEAD</span>`;
    if (!refs) return out;
    for (const r of refs) {
      const cls = ['ref', 'ref-' + r.type];
      let label = r.name;
      let title = { head: 'Local branch', remote: 'Remote branch', tag: 'Tag' }[r.type] + ': ' + r.name;
      if (d.mainRef && r.name === d.mainRef.name && r.type !== 'tag') {
        cls.push('ref-main');
        label = '◎ ' + label;
        title += ' (in focus)';
      }
      if (r.type === 'head' && r.name === d.headBranch) {
        cls.push('ref-current');
        label = '● ' + label;
        title += ' (current checkout)';
      }
      if (r.type !== 'tag' && isSpecial(r.name)) cls.push('ref-special');
      if (r.type === 'tag') label = '🏷 ' + label;
      out += `<span class="${cls.join(' ')}" data-ref="${esc(r.name)}" data-reftype="${r.type}" title="${esc(title)}">${esc(label)}</span>`;
    }
    return out;
  }

  function rowHtml(i) {
    const c = S.commits[i];
    const cls = ['row'];
    if (c.h === S.selected) cls.push('selected');
    if (S.matchSet.has(i)) cls.push('match');
    const sel = S.sel;
    let extra = '';
    if (sel) {
      if (!sel.highlight.has(c.h)) cls.push('dim');
      if (sel.unique.has(c.h)) cls.push('uniq');
      if (sel.info.fork === c.h) {
        cls.push('forkpoint');
        extra += `<span class="badge badge-fork" title="Fork point of ${esc(sel.label)}">⑂ fork of ${esc(sel.label)}</span>`;
      }
      if (sel.info.merge === c.h) extra += `<span class="badge badge-merged" title="Commit that merged ${esc(sel.label)} into ${esc(focusName())}">⤵ merge of ${esc(sel.label)}</span>`;
      if (sel.cherry.has(c.h)) extra += `<span class="badge badge-cherry" title="An equivalent commit (same patch) already exists in the focus — probably a cherry-pick">🍒 already in focus</span>`;
    }
    const kids = S.children.get(c.h) || 0;
    if (kids > 1) extra += `<span class="badge badge-split" title="Branching point: ${kids} child commits start here">⑂${kids}</span>`;
    if (c.p.length > 1) extra += `<span class="badge badge-merge" title="Merge commit">merge</span>`;
    return (
      `<div class="${cls.join(' ')} grid" data-i="${i}">` +
      `<div class="c-graph"></div>` +
      `<div class="c-desc">${refBadges(c.h)}${extra}<span class="subj">${esc(c.s)}</span></div>` +
      `<div class="c-hash" data-copy="${c.h}" title="Click to copy ${c.h}">${short(c.h)}</div>` +
      `<div class="c-author" title="${esc(c.a)} <${esc(c.e)}>">${esc(c.a)}</div>` +
      `<div class="c-date">${fmtDate(c.t)}</div>` +
      `</div>`
    );
  }

  const cssVar = (name, fallback) => getComputedStyle(document.body).getPropertyValue(name).trim() || fallback;

  function ring(x, y, r, color, width) {
    ctx.strokeStyle = color;
    ctx.lineWidth = width;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.stroke();
  }

  function drawCanvas(start, end, top, h) {
    const gw = graphWidth();
    const dpr = window.devicePixelRatio || 1;
    el.canvas.style.top = top + 'px';
    el.canvas.style.width = gw + 'px';
    el.canvas.style.height = h + 'px';
    if (el.canvas.width !== Math.round(gw * dpr) || el.canvas.height !== Math.round(h * dpr)) {
      el.canvas.width = Math.round(gw * dpr);
      el.canvas.height = Math.round(h * dpr);
    }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, gw, h);
    const bg = cssVar('--vscode-editor-background', '#1e1e1e');
    const fg = cssVar('--vscode-editor-foreground', '#cccccc');
    const hl = S.sel ? S.sel.highlight : null;

    ctx.lineCap = 'round';
    for (let i = Math.max(0, start - 1); i <= end; i++) {
      const row = S.rows[i];
      const y1 = i * ROW + ROW / 2 - top;
      for (const s of row.segs) {
        const x1 = lx(s.x1);
        const x2 = lx(s.x2);
        const y2 = s.tail ? y1 + ROW / 2 : y1 + ROW;
        const on = !hl || (hl.has(s.from) && hl.has(s.to));
        ctx.globalAlpha = on ? 1 : 0.18;
        ctx.strokeStyle = colorOf(s.c);
        ctx.lineWidth = hl && on ? 3 : 2;
        ctx.beginPath();
        ctx.moveTo(x1, y1);
        if (x1 === x2) ctx.lineTo(x2, y2);
        else ctx.bezierCurveTo(x1, y1 + ROW * 0.6, x2, y2 - ROW * 0.6, x2, y2);
        ctx.stroke();
      }
    }
    ctx.lineWidth = 2;
    for (let i = start; i <= end; i++) {
      const row = S.rows[i];
      const c = S.commits[i];
      const x = lx(row.col);
      const y = i * ROW + ROW / 2 - top;
      const color = colorOf(row.color);
      ctx.globalAlpha = !hl || hl.has(c.h) ? 1 : 0.25;
      ctx.beginPath();
      ctx.arc(x, y, NODE_R, 0, Math.PI * 2);
      if (c.p.length > 1) {
        ctx.fillStyle = bg;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = color;
        ctx.stroke();
      } else {
        ctx.fillStyle = color;
        ctx.fill();
      }
      ctx.globalAlpha = 1;
      if (S.sel && S.sel.info.fork === c.h) ring(x, y, NODE_R + 4, FORK_COLOR, 2.5);
      if (S.sel && S.sel.info.merge === c.h) ring(x, y, NODE_R + 4, MERGE_COLOR, 2.5);
      if (c.h === S.data.head) ring(x, y, NODE_R + 2.5, fg, 1.5);
    }
    ctx.globalAlpha = 1;
  }

  function ensureVisible(i, center) {
    const top = el.scroller.scrollTop;
    const h = el.scroller.clientHeight;
    const y = i * ROW;
    if (center || y < top || y + ROW > top + h) el.scroller.scrollTop = Math.max(0, y - h / 2 + ROW / 2);
  }

  // ---------- selection / details ----------
  let detailsMode = null;

  function selectCommit(i, { scroll = true, center = false } = {}) {
    const c = S.commits[i];
    if (!c) return;
    S.selected = c.h;
    persist();
    if (scroll) ensureVisible(i, center);
    render();
    detailsMode = 'commit';
    showDetails(`<div class="d-loading">Loading ${short(c.h)}…</div>`);
    vscode.postMessage({ type: 'commitDetails', hash: c.h });
  }

  function jumpTo(hash) {
    if (!hash) return;
    if (S.index.has(hash)) selectCommit(S.index.get(hash), { center: true });
    else {
      flash(`Loading history up to ${short(hash)}…`);
      vscode.postMessage({ type: 'ensureLoaded', hash });
    }
  }

  function showDetails(html) {
    el.details.innerHTML = html;
    el.details.classList.remove('hidden');
    render();
  }
  function hideDetails() {
    el.details.classList.add('hidden');
    detailsMode = null;
    render();
  }

  const copyBtn = (text, label = 'copy') => `<button class="mini" data-copy="${esc(text)}" title="Copy ${esc(text)}">${label}</button>`;
  const hashLink = (h) => `<a class="hash" data-jump="${h}" title="Go to ${h}">${short(h)}</a>${copyBtn(h)}`;
  const chip = (key, label, extra = '') => `<span class="chip${isSpecial(label) ? ' special' : ''}" data-entry="${esc(key)}" title="Highlight ${esc(label)}">${esc(label)}${extra}</span>`;

  const remoteBtn = (kind, value, ref, label = 'open on remote') =>
    `<button class="mini" data-remote="${kind}" data-value="${esc(value)}"${ref ? ` data-ref="${esc(ref)}"` : ''} title="Open in the browser">${label}</button>`;

  const STATUS_LABEL = { A: 'added', M: 'modified', D: 'deleted', R: 'renamed', C: 'copied', T: 'type changed' };
  function filesHtml(files) {
    if (!files || !files.length) return '<div class="muted"><i>no changes against the first parent</i></div>';
    let add = 0;
    let del = 0;
    const rows = files
      .map((f, i) => {
        add += f.add;
        del += f.del;
        const name = f.path.split('/').pop();
        const dir = f.path.slice(0, f.path.length - name.length);
        const from = f.oldPath ? ` <span class="muted">← ${esc(f.oldPath)}</span>` : '';
        const nums = f.binary ? '<span class="muted">binary</span>' : `<span class="add">+${f.add}</span> <span class="del">−${f.del}</span>`;
        const open = f.status !== 'D' ? `<button class="mini" data-openfile="${i}" title="Open the current version of the file">open</button>` : '';
        return `<li class="file" data-file="${i}" title="${esc(STATUS_LABEL[f.status] || f.status)}: ${esc(f.path)} — click to view the diff">
          <span class="fst fst-${esc(f.status)}">${esc(f.status)}</span>
          <span class="fname"><b>${esc(name)}</b> <span class="muted">${esc(dir)}</span>${from}</span>
          <span class="fnums">${nums}</span>${open}</li>`;
      })
      .join('');
    return `<div class="d-sub">${files.length} file(s) · <span class="add">+${add}</span> <span class="del">−${del}</span> <span class="muted">(click to view the diff)</span></div><ul class="file-list">${rows}</ul>`;
  }

  /** `git cherry-pick` for a commit; merge commits need `-m 1` (apply against the first parent). */
  const cherryPickCmd = (hash, parentCount) => `git cherry-pick -x ${parentCount > 1 ? '-m 1 ' : ''}${hash}`;

  function releasesHtml(list) {
    if (!list) return '<span class="muted">checking…</span>';
    if (!list.length) return '<i class="muted">no branch matches the highlight pattern</i>';
    const label = { contains: '<span class="ok">✔ contains</span>', cherry: '<span class="cherry">🍒 via cherry-pick</span>', missing: '<span class="no">✘ missing</span>', unknown: '<span class="muted">? (merge/root)</span>' };
    const via = (r) => (r.state === 'cherry' && r.via ? ` <span class="muted">as</span> <a class="hash" data-jump="${r.via}" title="Go to ${r.via}">${short(r.via)}</a>` : '');
    const c = S.lastCommit;
    const pick = (r) => {
      // Offer the command where the commit is not in the branch yet (root commits can't be cherry-picked).
      if (!c || !c.parents.length || (r.state !== 'missing' && r.state !== 'unknown')) return '';
      const local = r.type === 'remote' ? r.name.replace(/^[^/]+\//, '') : r.name;
      const cmd = `git switch ${local} && ${cherryPickCmd(c.hash, c.parents.length)}`;
      return `<button class="mini" data-copy="${esc(cmd)}" title="Copy: ${esc(cmd)}">copy cherry-pick</button>`;
    };
    return `<table class="rel">${list
      .map((r) => `<tr><td>${chip(keyForRef(r.name), r.name)}</td><td>${label[r.state] || r.state}${via(r)}</td><td>${pick(r)}</td></tr>`)
      .join('')}</table>`;
  }

  /** "In <focus>?": in its history, or only its change via cherry-pick (`st` arrives later). */
  function inMainHtml(m, st) {
    if (m.inMain == null) return '—';
    if (m.inMain) return '<span class="ok">✔ yes</span>';
    if (st && st.state === 'cherry')
      return `<span class="cherry">🍒 via cherry-pick</span>${st.via ? ` <span class="muted">as</span> ${hashLink(st.via)}` : ' <span class="muted">(equivalent patch)</span>'}`;
    return '<span class="no">✘ no</span>';
  }

  function renderCommitDetails(m) {
    if (detailsMode !== 'commit') return;
    S.lastCommit = m;
    const rel = S.releases && S.releases.hash === m.hash ? S.releases.releases : null;
    const hasPattern = !!(S.data && S.data.highlightPattern);
    const fn = esc(m.mainName || focusName());
    const born = [
      ...(S.branches || []).filter((b) => b.fork === m.hash && !b.merged).map((b) => chip('b:' + b.name, b.name, ` <span class="muted">open ↑${b.ahead}</span>`)),
      ...(S.merges || []).filter((x) => x.fork === m.hash).map((x) => chip('m:' + x.id, mergeLabel(x), ` <span class="muted">merged ${fmtDay(x.mergeDate)}</span>`)),
    ];
    const parents = m.parents.length ? m.parents.map(hashLink).join(' ') : '<i>none (root commit)</i>';
    const st = S.releases && S.releases.hash === m.hash ? S.releases.mainStatus : null;
    const inMain = inMainHtml(m, st);
    const picked = (m.cherryPickedFrom || []).map(hashLink).join(' ');
    const branchChips = m.branches.length ? m.branches.map((b) => chip(keyForRef(b), b)).join('') : '<i>no branch</i>';
    showDetails(`
      <div class="d-head">
        <span class="d-title">Commit <code>${esc(m.hash)}</code></span>
        ${copyBtn(m.hash, 'copy hash')}${copyBtn(m.hash.slice(0, 8), 'copy short')}
        ${remoteBtn('commit', m.hash)}${m.pr ? remoteBtn('pr', m.pr, m.hash, `open PR #${m.pr}`) : ''}
        <span class="spacer"></span><button class="mini" data-close>✕</button>
      </div>
      <div class="d-body">
        <div class="d-left">
          <table class="kv">
            <tr><td>Author</td><td>${esc(m.author)} &lt;${esc(m.authorEmail)}&gt; · ${fmtDate(m.authorDate)}</td></tr>
            ${m.committer !== m.author || m.commitDate !== m.authorDate ? `<tr><td>Committer</td><td>${esc(m.committer)} · ${fmtDate(m.commitDate)}</td></tr>` : ''}
            <tr><td>Parents</td><td>${parents}</td></tr>
            <tr><td>In ${fn}?</td><td id="inMainCell">${inMain}</td></tr>
            ${picked ? `<tr><td title="From the (cherry picked from commit …) line added by git cherry-pick -x">Cherry-picked from</td><td>${picked}</td></tr>` : ''}
            ${m.firstTag ? `<tr><td>First tag containing it</td><td><span class="ref ref-tag">🏷 ${esc(m.firstTag)}</span>${m.tagCount > 1 ? ` <span class="muted">(+${m.tagCount - 1} tags)</span>` : ''}</td></tr>` : ''}
            <tr><td>Branches forked here</td><td><div class="chips">${born.join('') || '<i>none</i>'}</div></td></tr>
            ${hasPattern ? `<tr><td title="Branches matching highlightPattern">Releases / hotfix</td><td id="relMatrix">${releasesHtml(rel)}</td></tr>` : ''}
            <tr><td>Contained in branches</td><td><div class="chips">${branchChips}</div></td></tr>
          </table>
          <pre class="msg">${esc(m.body)}</pre>
        </div>
        <div class="d-right">${filesHtml(m.files)}</div>
      </div>`);
  }

  // ---------- list entries (open / merged branches) ----------
  // keys: "b:<branch name>" for existing branches, "m:<merge id>" for branches merged by a merge commit.
  const mergeLabel = (x) => (x.refs.length ? x.refs[0] : x.name);

  function keyForRef(name) {
    const b = (S.branches || []).find((x) => x.name === name);
    if (b && b.mergeId) return 'm:' + b.mergeId;
    return 'b:' + name;
  }

  function entryByKey(key) {
    if (key.startsWith('b:')) {
      const name = key.slice(2);
      return (S.branches || []).find((b) => b.name === name) || null;
    }
    const id = key.slice(2);
    return (S.merges || []).find((x) => x.id === id) || null;
  }

  function renderBranches() {
    const f = el.branchFilter.value.trim().toLowerCase();
    const onlyOpen = el.onlyUnmerged.checked;
    const fn = focusName();
    const d = S.data;
    let html = '';
    if (d && d.upstream && d.upstream.behind > 0)
      html += `<div class="sb-warn">⚠ ${esc(fn)} is ${d.upstream.behind} commit(s) behind ${esc(d.upstream.name)}. Fetch/pull, or focus on ${esc(d.upstream.name)} to see the remote state.</div>`;
    const match = (...names) => !f || names.some((n) => n && n.toLowerCase().includes(f));
    const bySpecialThenDate = (da, db, na, nb) => (isSpecial(nb) ? 1 : 0) - (isSpecial(na) ? 1 : 0) || (db || 0) - (da || 0);

    if (!S.branches) {
      const list = (d ? d.refs : []).filter((r) => r.type !== 'tag' && !(d.mainRef && r.name === d.mainRef.name) && match(r.name));
      html += section('loading', `Branches (${list.length}) · analyzing…`, list.map((r) => entryHtml('b:' + r.name, r.name, r.type, '')).join(''));
      el.branchList.innerHTML = html;
      return;
    }

    // One short line under each name; the rest goes in the tooltip and in the panel that opens on click.
    const open = S.branches.filter((b) => !b.merged && match(b.name));
    open.sort((a, b) => bySpecialThenDate(a.date, b.date, a.name, b.name));
    html += section(
      'open',
      `Not in ${fn} yet (${open.length})`,
      open
        .map((b) => {
          if (b.error) return entryHtml('b:' + b.name, b.name, b.type, `<div class="br-meta muted">no history in common with ${esc(fn)}</div>`);
          const from = exactTag(b.fork) || short(b.fork);
          const meta = `<div class="br-meta">from <span class="fork">${esc(from || '—')}</span>${b.behind ? ` · ${b.behind} behind` : ''}</div>`;
          const tip =
            `${b.name}\n${b.ahead} commit(s) only on this branch, ${b.behind} commit(s) of ${fn} missing from it\n` +
            `Forked from ${short(b.fork) || '—'} ${fmtDay(b.forkDate)}${b.forkSubject ? ` — ${b.forkSubject}` : ''}${b.forkTag ? ` (${b.forkTag})` : ''}`;
          return entryHtml('b:' + b.name, b.name, b.type, meta, cnt(`${b.ahead} new`, `${b.ahead} commit(s) not in ${fn}`), tip);
        })
        .join(''),
      `Branches with commits that ${fn} does not have. "new" = commits only on the branch; "behind" = commits of ${fn} it does not have.`
    );

    if (!onlyOpen) {
      const merges = S.merges.filter((x) => match(x.name, ...x.refs));
      html += section(
        'merged',
        `Merged into ${fn} (${merges.length})`,
        merges
          .map((x) => {
            const name = x.name.replace(/ \(PR #\d+\)$/, '');
            const meta = `<div class="br-meta">${fmtDay(x.mergeDate)} · ${x.count} commit${x.count === 1 ? '' : 's'}${x.refs.length ? '' : ' · <span class="gone-txt">branch deleted</span>'}</div>`;
            const tip =
              `${mergeLabel(x)}${x.refs.length ? '' : '\nThe branch was deleted; rebuilt from the merge commit'}\n` +
              `Forked from ${short(x.fork)} ${fmtDay(x.forkDate)}${x.forkTag ? ` (${x.forkTag})` : ''}\nMerged by ${short(x.merge)} ${fmtDay(x.mergeDate)}`;
            return entryHtml('m:' + x.id, name, x.refs.length ? 'merged' : 'deleted', meta, x.pr ? `<span class="pr">#${x.pr}</span>` : '', tip);
          })
          .join('') + (merges.length >= S.mergeLimit ? `<div class="sb-foot">only the last ${S.mergeLimit} merges (mergedHistory setting)</div>` : ''),
        `Branches brought into ${fn} by a merge commit, including deleted ones. Looks at the last ${S.mergeLimit} merges (mergedHistory setting).`
      );

      const contained = S.branches.filter((b) => b.merged && !b.mergeId && match(b.name));
      contained.sort((a, b) => (b.date || 0) - (a.date || 0));
      html += section(
        'contained',
        `Already in ${fn} (${contained.length})`,
        contained
          .map((b) =>
            entryHtml(
              'b:' + b.name,
              b.name,
              b.type,
              '',
              b.behind ? cnt(`${b.behind} behind`, `${b.behind} commit(s) of ${fn} missing from this branch`, 'dim') : cnt(`= ${fn}`, `Same commit as ${fn}`, 'dim'),
              `${b.name}\nEverything on it is already in ${fn}, with no merge commit (fast-forward, rebase or an idle branch)\nTip ${short(b.tip)}`
            )
          )
          .join(''),
        `Everything on these branches is already in ${fn}, with no merge commit of their own: fast-forward, rebase, or a branch nobody has committed to since.`
      );
    }
    el.branchList.innerHTML = html;
  }

  function section(id, title, body, help) {
    const closed = !!S.collapsed[id];
    const info = help ? ` <span class="sec-help" title="${esc(help)}">ⓘ</span>` : '';
    return `<div class="sec${closed ? ' closed' : ''}"><div class="sec-h" data-sec="${id}">${closed ? '▸' : '▾'} ${esc(title)}${info}</div>${closed ? '' : `<div class="sec-b">${body || '<div class="sb-empty">none</div>'}</div>`}</div>`;
  }

  function cnt(text, title, cls = '') {
    return `<span class="cnt ${cls}" title="${esc(title)}">${esc(text)}</span>`;
  }

  /** The tag that sits exactly on this commit, if any. */
  function exactTag(hash) {
    const t = hash && (S.refsByHash.get(hash) || []).find((r) => r.type === 'tag');
    return t ? t.name : null;
  }

  function entryHtml(key, label, type, meta, suffix = '', tip = label) {
    const sel = S.sel && S.sel.key === key;
    const ico = { remote: '☁', head: '⎇', merged: '⤵', deleted: '⤵' }[type] || '⎇';
    const icoTitle = { remote: 'remote branch', head: 'local branch', merged: 'merged branch', deleted: 'merged branch, deleted' }[type] || '';
    return (
      `<div class="br${sel ? ' selected' : ''}${isSpecial(label) ? ' special' : ''}${type === 'deleted' ? ' deleted' : ''}" data-entry="${esc(key)}" title="${esc(tip)}">` +
      `<div class="br-name"><span class="ico" title="${icoTitle}">${ico}</span><span class="nm">${esc(label)}</span><span class="spacer"></span>${suffix}</div>` +
      meta +
      `</div>`
    );
  }

  /** Highlights a branch by name (uses the merge that brought it in, if already merged). */
  function selectBranch(name, scroll = true) {
    selectEntry(keyForRef(name), scroll);
  }

  function selectEntry(key, scroll = true) {
    if (S.sel && S.sel.key === key) return clearSelection();
    if (key.startsWith('m:')) {
      const x = entryByKey(key);
      if (!x) return;
      const unique = new Set(x.unique);
      S.sel = { key, kind: 'merge', label: mergeLabel(x), info: x, unique, cherry: new Set(), highlight: new Set([...unique, x.fork, x.merge]) };
      persist();
      renderBranches();
      if (scroll) {
        const target = [x.tip, x.merge, x.fork].find((h) => S.index.has(h));
        if (target) ensureVisible(S.index.get(target), true);
      }
      detailsMode = 'entry';
      renderMergeDetails(x);
      render();
      return;
    }
    const name = key.slice(2);
    const info = entryByKey(key) || { name, tip: null, fork: null };
    S.sel = { key, kind: 'branch', label: name, info, unique: new Set(), cherry: new Set(), highlight: new Set([info.tip, info.fork]), loading: true, scroll };
    persist();
    renderBranches();
    detailsMode = 'entry';
    showDetails(`<div class="d-loading">Analyzing ${esc(name)}…</div>`);
    vscode.postMessage({ type: 'branchDetails', ref: name });
  }

  function clearSelection() {
    S.sel = null;
    persist();
    renderBranches();
    if (detailsMode === 'entry') hideDetails();
    render();
  }

  function onBranchDetails(m) {
    const sel = S.sel;
    if (!sel || sel.kind !== 'branch' || sel.label !== m.ref) return;
    if (m.info) sel.info = m.info;
    sel.unique = new Set(m.unique);
    sel.cherry = new Set(m.cherryPicked);
    sel.highlight = new Set(m.unique);
    // Nothing of its own (already in the focus): light up what the branch holds instead of dimming everything.
    if (!m.unique.length && sel.info.tip) {
      sel.ancestorsOf = sel.info.tip;
      for (const h of ancestorsOf(sel.info.tip)) sel.highlight.add(h);
    }
    if (sel.info.tip) sel.highlight.add(sel.info.tip);
    if (sel.info.fork) sel.highlight.add(sel.info.fork);
    const firstLoad = sel.loading;
    sel.loading = false;
    if (firstLoad && sel.scroll) {
      const target = [sel.info.tip, sel.info.fork].find((h) => h && S.index.has(h));
      if (target) ensureVisible(S.index.get(target), true);
    }
    renderBranchDetails(m);
    render();
  }

  /** The commit and everything it reaches, within the loaded commits. */
  function ancestorsOf(tip) {
    const out = new Set();
    const stack = [tip];
    while (stack.length) {
      const h = stack.pop();
      if (out.has(h) || !S.index.has(h)) continue;
      out.add(h);
      for (const p of S.commits[S.index.get(h)].p) stack.push(p);
    }
    return out;
  }

  function uniqListHtml(hashes, total) {
    const items = hashes
      .map((h) => {
        const i = S.index.get(h);
        const c = i != null ? S.commits[i] : null;
        const cherry = S.sel && S.sel.cherry.has(h) ? ' <span class="badge badge-cherry">🍒 already in focus</span>' : '';
        return `<li>${hashLink(h)} ${c ? esc(c.s) : '<i class="muted">(outside the loaded range)</i>'}${cherry}</li>`;
      })
      .join('');
    const more = total > hashes.length ? `<li class="muted">… and ${total - hashes.length} more</li>` : '';
    return items + more || '<li class="muted">none</li>';
  }

  function forkRow(x) {
    return x.fork
      ? `${hashLink(x.fork)} <span class="muted">${fmtDate(x.forkDate)}</span> — ${esc(x.forkSubject || '')}${x.forkTag ? ` <span class="ref ref-tag">🏷 ${esc(x.forkTag)}</span>` : ''}`
      : '<i>no common ancestor</i>';
  }

  function renderBranchDetails(m) {
    if (detailsMode !== 'entry') return;
    const b = m.info;
    const fn = esc(focusName());
    if (!b) {
      showDetails(`<div class="d-loading">No information for ${esc(m.ref)}.</div>`);
      return;
    }
    const pending = m.unique.length - m.cherryPicked.length;
    const sameAsFocus = S.data && S.data.mainRef && b.tip === S.data.mainRef.hash;
    const status = sameAsFocus
      ? `<span class="ok">✔ same commit as ${fn}</span>`
      : b.merged
      ? `<span class="ok">✔ everything on this branch is already in ${fn}</span> (no merge commit: fast-forward/rebase)`
      : pending === 0 && m.unique.length
      ? `<span class="ok">✔ all ${m.unique.length} commits have an equivalent patch in ${fn} (cherry-pick)</span>`
      : `<span class="no">${pending} commit(s) not yet in ${fn}</span>${m.cherryPicked.length ? ` · ${m.cherryPicked.length} already applied via cherry-pick` : ''}`;
    showDetails(`
      <div class="d-head">
        <span class="d-title">Branch <b class="${isSpecial(b.name) ? 'special-text' : ''}">${esc(b.name)}</b> <span class="pill open">${b.merged ? 'contained' : 'open'}</span></span>
        ${copyBtn(b.name, 'copy name')}${remoteBtn('branch', b.name)}
        <span class="spacer"></span><button class="mini" data-clearsel>clear highlight</button><button class="mini" data-close>✕</button>
      </div>
      <div class="d-body">
        <div class="d-left">
          <table class="kv">
            <tr><td>Tip (latest commit)</td><td>${hashLink(b.tip)} <span class="muted">${fmtDate(b.date)}</span></td></tr>
            ${b.merged ? '' : `<tr><td>Forked from</td><td>${forkRow(b)}</td></tr>`}
            <tr><td>Compared to ${fn}</td><td>↑ <b>${b.ahead}</b> commit(s) only on this branch · ↓ <b>${b.behind}</b> commit(s) of ${fn} missing from this branch</td></tr>
            <tr><td>Status</td><td>${status}</td></tr>
          </table>
          <div class="hint">The fork point (orange ring) is the commit of <b>${fn}</b> where the branch's main line started. For a hotfix branch, it should be the commit that was in production when the branch was created.</div>
        </div>
        <div class="d-right">
          <div class="d-sub">Unique commits (${m.unique.length})</div>
          <ul class="uniq-list">${uniqListHtml(m.unique.slice(0, 300), m.unique.length)}</ul>
        </div>
      </div>`);
  }

  function renderMergeDetails(x) {
    const fn = esc(focusName());
    const label = mergeLabel(x);
    const refs = x.refs.length
      ? x.refs.map((r) => `<span class="ref ref-head">${esc(r)}</span>${copyBtn(r)}`).join(' ')
      : `<span class="muted">the branch was deleted — name taken from the merge message</span>`;
    showDetails(`
      <div class="d-head">
        <span class="d-title">Branch <b class="${isSpecial(label) ? 'special-text' : ''}">${esc(label)}</b> <span class="pill merged">merged</span></span>
        ${copyBtn(label, 'copy name')}${x.pr ? remoteBtn('pr', x.pr, x.merge, `open PR #${x.pr}`) : ''}${remoteBtn('commit', x.merge, null, 'open merge on remote')}
        <span class="spacer"></span><button class="mini" data-clearsel>clear highlight</button><button class="mini" data-close>✕</button>
      </div>
      <div class="d-body">
        <div class="d-left">
          <table class="kv">
            <tr><td>Branch</td><td>${refs}</td></tr>
            <tr><td>Forked from</td><td>${forkRow(x)}</td></tr>
            <tr><td>Latest commit</td><td>${hashLink(x.tip)}</td></tr>
            <tr><td>Merged into ${fn}</td><td>${hashLink(x.merge)} <span class="muted">${fmtDate(x.mergeDate)} by ${esc(x.mergeAuthor)}</span><br>${esc(x.mergeSubject)}</td></tr>
            <tr><td>Size</td><td>${x.count} commit(s) brought in by this merge</td></tr>
          </table>
          <div class="hint">Orange ring = where the branch forked from ${fn}; green ring = the commit that brought the branch back into ${fn}.</div>
        </div>
        <div class="d-right">
          <div class="d-sub">Branch commits (${x.count})</div>
          <ul class="uniq-list">${uniqListHtml(x.unique.slice(0, 300), x.count)}</ul>
        </div>
      </div>`);
  }

  // ---------- search ----------
  function computeMatches() {
    const q = el.search.value.trim().toLowerCase();
    S.matches = [];
    S.matchSet = new Set();
    if (q) {
      S.commits.forEach((c, i) => {
        const refs = (S.refsByHash.get(c.h) || []).map((r) => r.name).join(' ');
        const hay = `${c.h} ${c.s} ${c.a} ${c.e} ${refs}`.toLowerCase();
        if (hay.includes(q)) {
          S.matches.push(i);
          S.matchSet.add(i);
        }
      });
    }
    updateSearchInfo();
  }
  function updateSearchInfo() {
    if (!el.search.value.trim()) {
      el.searchInfo.textContent = '';
      return;
    }
    const cur = S.selected != null ? S.matches.indexOf(S.index.get(S.selected)) : -1;
    el.searchInfo.textContent = S.matches.length ? `${cur >= 0 ? cur + 1 : '–'}/${S.matches.length}` : 'none';
  }
  function gotoMatch(dir) {
    if (!S.matches.length) return;
    const curIdx = S.selected && S.index.has(S.selected) ? S.index.get(S.selected) : -1;
    let target;
    if (dir > 0) target = S.matches.find((i) => i > curIdx);
    if (dir > 0 && target == null) target = S.matches[0];
    if (dir < 0) target = [...S.matches].reverse().find((i) => i < curIdx);
    if (dir < 0 && target == null) target = S.matches[S.matches.length - 1];
    selectCommit(target, { center: true });
    updateSearchInfo();
  }

  // ---------- "Branches shown" ----------
  /** Names the graph walks: the chosen ones (or every branch) plus the focus, which is always shown. */
  function shownSet() {
    const m = S.data;
    const set = new Set(m.visibleBranches || m.allBranches);
    if (m.mainRef) set.add(m.mainRef.name);
    return set;
  }
  function shownCount() {
    const all = new Set(S.data.allBranches);
    return [...shownSet()].filter((n) => all.has(n)).length;
  }
  function updateShownButton() {
    const f = !!(S.data && S.data.visibleBranches);
    el.btnShown.textContent = f ? `Branches shown: ${shownCount()} of ${S.data.allBranches.length}` : 'Branches shown: all';
    el.btnShown.classList.toggle('filtered', f);
  }
  function setShown(names) {
    // Every branch chosen = no filter, so new branches show up too.
    const all = S.data.allBranches;
    const keep = names && all.every((n) => names.includes(n)) ? null : names;
    hidePicker();
    vscode.postMessage({ type: 'setVisibleBranches', names: keep });
  }
  function hideBranch(name) {
    setShown([...shownSet()].filter((n) => n !== name));
  }
  function showOnly(name) {
    setShown([name]);
  }
  function hidePicker() {
    el.shownPicker.classList.add('hidden');
  }
  function openPicker() {
    const m = S.data;
    if (!m) return;
    const checked = shownSet();
    const focus = m.mainRef ? m.mainRef.name : null;
    const remote = new Set(m.remoteBranches || []);
    const names = m.allBranches.slice().sort();
    const isRemote = (n) => remote.has(n);
    const row = (n) => {
      const locked = n === focus;
      return `<label class="${locked ? 'locked' : ''}" title="${locked ? 'The focus is always shown' : esc(n)}"><input type="checkbox" value="${esc(n)}"${checked.has(n) ? ' checked' : ''}${locked ? ' disabled' : ''}> <span class="${isSpecial(n) ? 'special-text' : ''}">${esc(n)}</span>${locked ? ' <span class="muted">(focus)</span>' : ''}</label>`;
    };
    const local = names.filter((n) => !isRemote(n));
    const remotes = names.filter(isRemote);
    el.shownPicker.innerHTML = `
      <div class="sp-head"><input type="text" id="spFilter" placeholder="Filter…"><button class="mini" data-sp="all">all</button><button class="mini" data-sp="none">none</button></div>
      <div class="sp-list">
        ${local.length ? `<div class="sp-grp">Local</div>${local.map(row).join('')}` : ''}
        ${remotes.length ? `<div class="sp-grp">Remote</div>${remotes.map(row).join('')}` : ''}
      </div>
      <div class="sp-foot"><span class="muted" id="spCount"></span><span class="spacer"></span><button data-sp="cancel">Cancel</button><button data-sp="apply">Apply</button></div>`;
    const r = el.btnShown.getBoundingClientRect();
    el.shownPicker.style.left = Math.max(4, Math.min(r.left, window.innerWidth - 344)) + 'px';
    el.shownPicker.style.top = r.bottom + 4 + 'px';
    el.shownPicker.classList.remove('hidden');
    const boxes = () => [...el.shownPicker.querySelectorAll('.sp-list input')];
    const count = () => ($('#spCount').textContent = `${boxes().filter((b) => b.checked).length} of ${names.length}`);
    count();
    const filter = $('#spFilter');
    filter.focus();
    filter.addEventListener('input', () => {
      const q = filter.value.trim().toLowerCase();
      for (const b of boxes()) b.closest('label').style.display = !q || b.value.toLowerCase().includes(q) ? '' : 'none';
    });
    el.shownPicker.onchange = count;
    el.shownPicker.onclick = (e) => {
      const act = e.target.closest('[data-sp]');
      if (!act) return;
      const visible = boxes().filter((b) => b.closest('label').style.display !== 'none' && !b.disabled);
      if (act.dataset.sp === 'all') visible.forEach((b) => (b.checked = true));
      if (act.dataset.sp === 'none') visible.forEach((b) => (b.checked = false));
      if (act.dataset.sp === 'cancel') hidePicker();
      if (act.dataset.sp === 'apply') setShown(boxes().filter((b) => b.checked).map((b) => b.value));
      count();
    };
  }

  // ---------- context menu ----------
  function showMenu(x, y, items) {
    el.ctxMenu.innerHTML = items.map((it, i) => (it === '-' ? '<div class="sep"></div>' : `<div class="item" data-mi="${i}">${esc(it.label)}</div>`)).join('');
    el.ctxMenu.classList.remove('hidden');
    const r = el.ctxMenu.getBoundingClientRect();
    el.ctxMenu.style.left = Math.min(x, window.innerWidth - r.width - 4) + 'px';
    el.ctxMenu.style.top = Math.min(y, window.innerHeight - r.height - 4) + 'px';
    el.ctxMenu.onclick = (e) => {
      const node = e.target.closest('[data-mi]');
      const it = node ? items[Number(node.dataset.mi)] : null;
      hideMenu();
      if (it && it.run) it.run();
    };
  }
  function hideMenu() {
    el.ctxMenu.classList.add('hidden');
  }

  function commitMenuItems(c) {
    const items = [
      { label: 'Copy full hash', run: () => copy(c.h) },
      { label: 'Copy short hash (8)', run: () => copy(c.h.slice(0, 8)) },
      { label: 'Copy message', run: () => copy(c.s) },
      { label: 'Copy "hash message"', run: () => copy(`${c.h.slice(0, 8)} ${c.s}`) },
      '-',
      { label: 'Copy command: create branch here and switch to it', run: () => copy(`git switch -c BRANCH-NAME ${c.h}`) },
      { label: 'Copy command: create branch here only', run: () => copy(`git branch BRANCH-NAME ${c.h}`) },
      ...(c.p.length ? [{ label: 'Copy command: cherry-pick this commit', run: () => copy(cherryPickCmd(c.h, c.p.length)) }] : []),
      '-',
      { label: 'Open commit on remote', run: () => openRemote('commit', c.h) },
    ];
    const pr = prNumber(c.s);
    if (pr) items.push({ label: `Open PR #${pr} on remote`, run: () => openRemote('pr', pr, c.h) });
    const refs = S.refsByHash.get(c.h) || [];
    if (refs.length) {
      items.push('-');
      for (const r of refs) {
        items.push({ label: `Copy name: ${r.name}`, run: () => copy(r.name) });
        if (r.type !== 'tag') {
          items.push({ label: `Highlight branch: ${r.name}`, run: () => selectBranch(r.name) });
          items.push({ label: `Focus on ${r.name}`, run: () => setFocus(r.name) });
          if (!S.data.mainRef || r.name !== S.data.mainRef.name) {
            items.push({ label: `Hide ${r.name} from the graph`, run: () => hideBranch(r.name) });
            items.push({ label: `Show only ${r.name} (and the focus)`, run: () => showOnly(r.name) });
          }
        }
      }
    }
    return items;
  }

  function entryMenuItems(key) {
    const x = entryByKey(key);
    if (!x) return [];
    const isMerge = key.startsWith('m:');
    const name = isMerge ? mergeLabel(x) : x.name;
    const items = [{ label: 'Copy branch name', run: () => copy(name) }];
    if (x.tip) items.push({ label: 'Copy tip commit hash', run: () => copy(x.tip) });
    if (x.fork) items.push({ label: 'Copy fork point hash', run: () => copy(x.fork) });
    if (isMerge) items.push({ label: 'Copy merge commit hash', run: () => copy(x.merge) });
    items.push('-');
    if (x.tip) items.push({ label: 'Go to tip commit', run: () => jumpTo(x.tip) });
    if (x.fork) items.push({ label: 'Go to fork point', run: () => jumpTo(x.fork) });
    if (isMerge) items.push({ label: 'Go to merge commit', run: () => jumpTo(x.merge) });
    const focusable = isMerge ? x.refs[0] : x.name;
    items.push('-');
    if (focusable) items.push({ label: 'Open branch on remote', run: () => openRemote('branch', focusable) });
    if (isMerge && x.pr) items.push({ label: `Open PR #${x.pr} on remote`, run: () => openRemote('pr', x.pr, x.merge) });
    if (isMerge) items.push({ label: 'Open merge commit on remote', run: () => openRemote('commit', x.merge) });
    if (focusable) items.push('-', { label: `Focus on ${focusable}`, run: () => setFocus(focusable) });
    if (!isMerge && x.name) {
      items.push({ label: 'Hide this branch from the graph', run: () => hideBranch(x.name) });
      items.push({ label: 'Show only this branch (and the focus)', run: () => showOnly(x.name) });
    }
    return items;
  }

  function setFocus(ref) {
    vscode.postMessage({ type: 'setMainRef', ref });
  }
  function openRemote(kind, value, ref) {
    vscode.postMessage({ type: 'openRemote', kind, value: String(value), ref });
  }
  function prNumber(s) {
    const m = (s || '').match(/pull request #(\d+)|\(#(\d+)\)|^Merged PR (\d+)/i);
    return m ? Number(m[1] || m[2] || m[3]) : null;
  }

  // ---------- events ----------
  el.scroller.addEventListener('scroll', render, { passive: true });
  window.addEventListener('resize', render);

  el.rowsLayer.addEventListener('click', (e) => {
    const cp = e.target.closest('[data-copy]');
    if (cp) {
      copy(cp.dataset.copy);
      return;
    }
    const ref = e.target.closest('[data-ref]');
    if (ref && ref.dataset.reftype !== 'tag') {
      selectBranch(ref.dataset.ref, false);
      return;
    }
    const row = e.target.closest('.row');
    if (row) selectCommit(Number(row.dataset.i), { scroll: false });
  });
  el.rowsLayer.addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.row');
    if (!row) return;
    e.preventDefault();
    showMenu(e.clientX, e.clientY, commitMenuItems(S.commits[Number(row.dataset.i)]));
  });

  el.branchList.addEventListener('click', (e) => {
    const sec = e.target.closest('[data-sec]');
    if (sec) {
      S.collapsed[sec.dataset.sec] = !S.collapsed[sec.dataset.sec];
      persist();
      renderBranches();
      return;
    }
    const en = e.target.closest('[data-entry]');
    if (en) selectEntry(en.dataset.entry);
  });
  el.branchList.addEventListener('contextmenu', (e) => {
    const en = e.target.closest('[data-entry]');
    if (!en) return;
    e.preventDefault();
    const items = entryMenuItems(en.dataset.entry);
    if (items.length) showMenu(e.clientX, e.clientY, items);
  });

  el.details.addEventListener('click', (e) => {
    const t = e.target;
    const cp = t.closest('[data-copy]');
    if (cp) return copy(cp.dataset.copy);
    const rb = t.closest('[data-remote]');
    if (rb) return openRemote(rb.dataset.remote, rb.dataset.value, rb.dataset.ref);
    const c = S.lastCommit;
    const of = t.closest('[data-openfile]');
    if (of && c) return vscode.postMessage({ type: 'openFile', path: c.files[Number(of.dataset.openfile)].path });
    const fl = t.closest('[data-file]');
    if (fl && c) {
      const f = c.files[Number(fl.dataset.file)];
      if (f.binary) return flash(`${f.path}: binary file, no text diff.`);
      return vscode.postMessage({ type: 'openDiff', hash: c.hash, parent: c.parents[0] || null, path: f.path, oldPath: f.oldPath, status: f.status });
    }
    const j = t.closest('[data-jump]');
    if (j) return jumpTo(j.dataset.jump);
    const en = t.closest('[data-entry]');
    if (en) return selectEntry(en.dataset.entry);
    if (t.closest('[data-clearsel]')) return clearSelection();
    if (t.closest('[data-close]')) {
      if (detailsMode === 'entry') clearSelection();
      hideDetails();
    }
  });

  document.addEventListener('click', (e) => {
    if (!e.target.closest('#ctxMenu')) hideMenu();
    if (!e.target.closest('#shownPicker, #btnShown')) hidePicker();
    const all = e.target.closest('[data-showall]');
    if (all) {
      e.preventDefault();
      setShown(null);
    }
  });

  el.btnShown.addEventListener('click', () => (el.shownPicker.classList.contains('hidden') ? openPicker() : hidePicker()));
  $('#btnRefresh').addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
  $('#btnFetch').addEventListener('click', () => vscode.postMessage({ type: 'fetch' }));
  $('#btnSettings').addEventListener('click', () => vscode.postMessage({ type: 'openSettings' }));
  el.btnMore.addEventListener('click', () => {
    if (el.btnMore.disabled) return;
    el.btnMore.disabled = true;
    el.btnMore.textContent = 'Loading more commits…';
    vscode.postMessage({ type: 'loadMore' });
  });
  el.mainRef.addEventListener('change', () => setFocus(el.mainRef.value));
  $('#btnSidebar').addEventListener('click', () => {
    S.sidebarHidden = !S.sidebarHidden;
    el.sidebar.classList.toggle('hidden', S.sidebarHidden);
    persist();
    render();
  });
  el.sidebar.classList.toggle('hidden', S.sidebarHidden);
  el.branchFilter.addEventListener('input', renderBranches);
  el.onlyUnmerged.addEventListener('change', () => {
    persist();
    renderBranches();
  });

  let searchTimer;
  el.search.addEventListener('input', () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      computeMatches();
      render();
    }, 150);
  });
  el.search.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      clearTimeout(searchTimer);
      computeMatches();
      gotoMatch(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      el.search.value = '';
      computeMatches();
      render();
    }
  });

  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      el.search.focus();
      el.search.select();
      return;
    }
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT') return;
    if (e.key === 'Escape') {
      hideMenu();
      hidePicker();
      if (S.sel) clearSelection();
      else hideDetails();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const cur = S.selected && S.index.has(S.selected) ? S.index.get(S.selected) : -1;
      const nxt = Math.max(0, Math.min(S.commits.length - 1, cur + (e.key === 'ArrowDown' ? 1 : -1)));
      selectCommit(nxt);
    } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && S.selected && !window.getSelection().toString()) {
      copy(S.selected);
    }
  });

  // Resize the graph column.
  $('#resizer').addEventListener('mousedown', (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = graphWidth();
    const move = (ev) => {
      S.userGraphWidth = Math.max(30, Math.min(1500, startW + ev.clientX - startX));
      updateGraphWidth();
      render();
    };
    const up = () => {
      document.removeEventListener('mousemove', move);
      document.removeEventListener('mouseup', up);
      persist();
    };
    document.addEventListener('mousemove', move);
    document.addEventListener('mouseup', up);
  });
  $('#resizer').addEventListener('dblclick', () => {
    S.userGraphWidth = null;
    updateGraphWidth();
    persist();
    render();
  });

  vscode.postMessage({ type: 'ready' });
})();
