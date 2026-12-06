const $main = document.getElementById('main');
const panes = new Map(); // pane id -> { el, term, fit, node, alive, started }
let layout, shells, defaultShell, focused;

const mkPane = (shell, cwd) => ({ pane: crypto.randomUUID(), shell, cwd });
const icon = (name, cls = '') => {
  const s = document.createElement('span');
  s.className = ('icon ' + cls).trim();
  s.innerHTML = theme.icons[name] ?? ''; // static SVG from our own theme.js
  return s;
};
const curTab = () => layout.tabs[layout.active];
// Sent on every change (it's tiny); main debounces the disk write and flushes on close.
const persist = () => api.setLayout(layout);

const $drop = document.getElementById('drop');
let dragId = null; // pane being dragged by its header

const ro = new ResizeObserver(entries => {
  for (const e of entries) {
    const p = e.target._pane;
    if (!p?.term.element || !e.contentRect.width) continue; // hidden tab
    p.fit.fit();
    p.term.refresh(0, p.term.rows - 1);
  }
});

function getPane(node) {
  const id = node.pane;
  let p = panes.get(id);
  if (p) { p.node = node; return p; }
  const el = document.createElement('div');
  el.className = 'pane';
  const head = document.createElement('div');
  head.className = 'head';
  head.draggable = true;
  // Double-click the name to rename the terminal (empty = back to the folder name); elsewhere on the header: maximize.
  const title = editable('', '', v => { p.node.name = v || undefined; setTitle(p); });
  const branch = document.createElement('span'); // git branch of the pane's folder
  branch.className = 'branch';
  const bar = document.createElement('div'); // OSC 9;4 progress
  bar.className = 'progress';
  const cmd = document.createElement('span'); // last command run in this pane
  cmd.className = 'cmd';
  const ai = document.createElement('span'); // AI CLI badge: name · session id
  ai.className = 'ai';
  ai.onclick = e => { e.stopPropagation(); if (p.node.ai?.id) navigator.clipboard.writeText(p.node.ai.id); };
  const full = icon('expand', 'x full');
  full.title = 'Tam ekran aç / kapat (Ctrl+Shift+Enter)';
  full.onclick = e => { e.stopPropagation(); toggleModal(id); };
  const x = icon('close', 'x');
  x.onclick = () => closePane(id);
  head.append(title, branch, cmd, ai, full, x, bar);
  const body = document.createElement('div'); // xterm's parent: FitAddon measures this, so no header inside
  body.className = 'body';
  el.append(head, body);

  head.onclick = () => setFocus(id);
  head.ondblclick = () => toggleMax(id);
  head.ondragstart = e => { dragId = id; e.dataTransfer.effectAllowed = 'move'; };
  head.ondragend = () => { dragId = null; $drop.style.display = 'none'; };
  el.ondragover = e => {
    if (e.dataTransfer.types.includes('text/x-path')) return e.preventDefault(); // file from the explorer
    if (!dragId || dragId === id) return;
    e.preventDefault();
    showDrop(el, dropSide(e, el));
  };
  el.ondrop = e => {
    e.preventDefault();
    const file = e.dataTransfer.getData('text/x-path');
    if (file) { term.paste(`"${file}" `); return setFocus(id); }
    const tab = curTab();
    tab.root = tree.move(tab.root, dragId, id, dropSide(e, el));
    focused = dragId;
    render();
  };

  const term = new Terminal({
    ...settings.termOptions(), // theme, font, size, cursor, scrollback: the Görünüm panel (settings.js)
    allowProposedApi: true, // search match highlighting + "3/17" counter (addons.js)
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  addons.attach(term, el, () => panes.get(id)?.node.cwd);
  p = { el, body, title, branch, bar, cmd, ai, term, fit, node, alive: false, started: false, marks: [] };
  body._pane = p;
  panes.set(id, p);
  ro.observe(body);
  setTitle(p);

  term.onData(d => (p.alive ? api.write(id, d) : d === '\r' && start(p)));
  term.onResize(({ cols, rows }) => p.alive && api.resize(id, cols, rows));
  // Replayed history (p.replaying) contains old OSCs: swallow them, they describe a dead shell.
  term.onBell(() => notify(p, 'Zil çaldı'));
  // OSC 777;notify;title;body (and plain OSC 9;msg below): desktop-notification requests from CLIs.
  term.parser.registerOscHandler(777, data => {
    const [kind, t, b] = data.split(';');
    if (kind === 'notify' && !p.replaying) notify(p, b || t);
    return true;
  });
  term.parser.registerOscHandler(9, data => {
    if (p.replaying) return true;
    if (data.startsWith('4;')) { const [, st, v] = data.split(';'); setProgress(p, +st || 0, +v || 0); return true; }
    if (!data.startsWith('9;')) { notify(p, data); return true; }
    p.node.cwd = data.slice(2).replace(/^"|"$/g, '');
    if (!p.cmdOsc) markPrompt(p); // shells that never report commands (cmd, Git Bash): mark the prompt instead
    api.gitBranch(p.node.cwd).then(b => { if (b !== p.node.branch) { p.node.branch = b || undefined; setTitle(p); } });
    // A prompt means the previous command ended — unless it's the first prompt of a restored AI pane.
    if (p.resume) { api.write(id, p.resume + '\r'); p.resume = null; }
    else if (p.node.ai?.running) { p.node.ai.running = false; notify(p, `${p.node.ai.cli} kapandı`); }
    else if (p.cmdStart && Date.now() - p.cmdStart > LONG_CMD_MS) { // long command done while you looked elsewhere
      notify(p, `Bitti (${Math.round((Date.now() - p.cmdStart) / 1000)} sn): ${p.node.lastCmd}`);
    }
    p.cmdStart = 0;
    setTitle(p);
    if (focused === id) explorer.follow(p.node.cwd);
    renderTabs();
    persist();
    return true;
  });
  term.parser.registerOscHandler(7701, data => {
    if (p.replaying) return true;
    const line = new TextDecoder().decode(Uint8Array.from(atob(data), c => c.charCodeAt(0))).trim();
    const cli = aiCli(line), prev = p.node.ai;
    p.node.lastCmd = line;
    p.cmdOsc = true;
    p.cmdStart = Date.now();
    markPrompt(p); // Enter was just pressed: the cursor is on the prompt + command line
    if (cli) {
      // `claude --resume <id>` etc. keeps the known id until polling finds a newer one.
      const keep = prev?.cli === cli && prev.id && line.includes(prev.id);
      p.node.ai = { cli, id: keep ? prev.id : null, running: true, since: Date.now() };
    }
    setTitle(p);
    persist();
    return true;
  });
  term.attachCustomKeyEventHandler(onKey);
  body.addEventListener('wheel', e => { if (e.ctrlKey) { e.preventDefault(); e.stopPropagation(); zoom(e.deltaY < 0 ? 1 : -1); } }, { capture: true, passive: false });
  el.addEventListener('focusin', () => setFocus(id, false));
  // Right click: copy selection, or paste if nothing is selected (like Windows Terminal).
  el.addEventListener('contextmenu', async e => {
    e.preventDefault();
    if (term.hasSelection()) { await navigator.clipboard.writeText(term.getSelection()); term.clearSelection(); }
    else term.paste(await navigator.clipboard.readText());
  });
  return p;
}

async function start(p) {
  p.alive = true; // set before await so a second Enter doesn't spawn twice
  const ai = p.node.ai;
  // An AI CLI was still running when the app went down: retype its resume command at the first prompt.
  const resume = !p.started && ai?.running ? await api.aiResume(ai.cli, ai.id) : null;
  const r = await api.spawn({ id: p.node.pane, shell: p.node.shell, cwd: p.node.cwd, cols: p.term.cols, rows: p.term.rows });
  if (r.error) {
    p.alive = false;
    p.term.write(`\r\n\x1b[31m${r.error}\x1b[0m\r\n\x1b[90m[yeniden denemek için Enter]\x1b[0m\r\n`);
    return;
  }
  // Typed at the first prompt: AI resume, or the command a tab was opened for (Docker logs/shell). Not when
  // reattached after a renderer crash: the program is still running.
  if (r.fresh) p.resume = resume || p.initCmd || null;
  p.initCmd = null;
  if (!p.started && r.buf) {
    p.replaying = true;
    // A fresh conpty clears the screen when the shell starts: push the replayed output into scrollback first,
    // or a short history would be wiped right after being shown.
    // (\x1b[H: on Linux nothing clears, so put the new prompt at the top of the now-empty screen.)
    const push = r.fresh ? `\x1b[${p.term.rows};1H` + '\n'.repeat(p.term.rows) + '\x1b[H' : '';
    p.term.write(r.buf + push, () => (p.replaying = false));
  }
  p.started = true;
}

const AI_CLIS = ['claude', 'gemini', 'codex', 'agy'];
const aiCli = line => {
  const w = (line.split(/\s+/)[0] || '').split(/[\\/]/).pop().toLowerCase().replace(/\.(exe|cmd|ps1|bat)$/, '');
  return AI_CLIS.includes(w) ? w : null;
};

// Find the session id of running AI CLIs from their on-disk session stores (sessions.js in main).
setInterval(async () => {
  for (const p of panes.values()) {
    const ai = p.node.ai;
    if (!ai?.running || !p.alive) continue;
    const id = await api.aiSession(ai.cli, p.node.cwd, ai.since - 2000);
    if (id && id !== ai.id && p.node.ai === ai) { ai.id = id; setTitle(p); persist(); }
  }
}, 4000);

// Every prompt gets an xterm marker (it follows the line as output scrolls, and is dropped when the line leaves
// the scrollback), so Ctrl+Shift+↑/↓ can jump between commands in long output.
function markPrompt(p) {
  const buf = p.term.buffer.active;
  if (p.marks.at(-1)?.line === buf.baseY + buf.cursorY) return; // already marked (prompt, then its command)
  const m = p.term.registerMarker(0);
  if (!m) return;
  p.marks.push(m);
  m.onDispose(() => { const i = p.marks.indexOf(m); if (i >= 0) p.marks.splice(i, 1); });
}
function jumpPrompt(d, id = focused) {
  const p = panes.get(id);
  if (!p?.term.element) return;
  const buf = p.term.buffer.active, top = buf.viewportY;
  const lines = p.marks.map(m => m.line).filter(l => l >= 0);
  const target = d < 0 ? lines.filter(l => l < top).pop() : lines.find(l => l > top);
  if (target === undefined) return d > 0 && p.term.scrollToBottom();
  p.term.scrollToLine(target);
  // Briefly highlight the line we landed on.
  p.flash?.();                                  // quick repeated jumps: only the latest line is lit
  const m = p.term.registerMarker(target - (buf.baseY + buf.cursorY));
  const deco = m && p.term.registerDecoration({ marker: m, width: p.term.cols });
  deco?.onRender(el => el.classList.add('cmd-flash'));
  const off = () => { clearTimeout(t); deco?.dispose(); m?.dispose(); if (p.flash === off) p.flash = null; };
  const t = setTimeout(off, 900);
  p.flash = off;
}

function destroy(id) {
  const p = panes.get(id);
  if (p) { ro.unobserve(p.body); p.term.dispose(); p.el.remove(); panes.delete(id); } // remove: may sit in #park
  api.kill(id);
}

// Something in pane p wants the user's eye: mark pane + tab; desktop notification if the window is in the back.
const LONG_CMD_MS = 15_000;
function notify(p, body) {
  const id = p.node.pane;
  if (id === focused && document.hasFocus()) return; // already looking at it
  if (!p.attention) { p.attention = true; p.attentionAt = Date.now(); p.el.classList.add('attention'); renderTabs(); }
  if (!document.hasFocus() && Date.now() - (p.notifiedAt || 0) > 10_000) {
    p.notifiedAt = Date.now();
    api.attention(id, paneTitle(p.node) + (p.node.ai ? ` — ${p.node.ai.cli}` : ''), body);
  }
}

// AI TUIs animate while working and go quiet when they wait for input: a long burst then 4s silence = done.
function activity(p) {
  if (!p.node.ai?.running || p.replaying) return;
  p.lastOut = Date.now();
  if (!p.busySince) { p.busySince = p.lastOut; p.ai.classList.add('busy'); }
  clearTimeout(p.idleTimer);
  p.idleTimer = setTimeout(() => {
    const worked = p.lastOut - p.busySince > 3000;
    p.busySince = 0;
    p.ai.classList.remove('busy');
    if (worked && p.node.ai?.running) notify(p, `${p.node.ai.cli} işini bitirdi, girdi bekliyor`);
  }, 4000);
}

// OSC 9;4;state;percent (state 0 clear, 1 normal, 2 error, 3 indeterminate, 4 paused) — same as Windows Terminal.
function setProgress(p, state, value) {
  p.progress = state ? { state, value: Math.min(100, Math.max(0, value)) } : null;
  p.bar.className = 'progress' + (p.progress ? ' s' + state : '');
  p.bar.style.width = p.progress ? (state === 3 ? '100%' : (state === 2 && !value ? 100 : p.progress.value) + '%') : '0';
  // Taskbar shows the most urgent pane: error > paused > indeterminate > lowest percent.
  const all = [...panes.values()].map(q => q.progress).filter(Boolean);
  const pick = st => all.find(x => x.state === st);
  if (!all.length) api.progress(0, 'none');
  else if (pick(2)) api.progress((pick(2).value || 100) / 100, 'error');
  else if (pick(4)) api.progress((pick(4).value || 100) / 100, 'paused');
  else if (pick(3)) api.progress(1, 'indeterminate');
  else api.progress(Math.min(...all.map(x => x.value)) / 100, 'normal');
}

// Ctrl+wheel / Ctrl+± / Ctrl+0: same setting as the Görünüm panel's font size.
function zoom(step) {
  settings.set({ fontSize: step ? Math.min(32, Math.max(8, settings.current().fontSize + step)) : theme.font.size });
}

// Alt+Arrow: focus the nearest pane in that direction (by pane centers, favouring the same row/column).
function focusDir(dx, dy) {
  const c = panes.get(focused)?.el.getBoundingClientRect();
  if (!c) return;
  let best = null, bestD = Infinity;
  for (const id of tree.ids(curTab().root)) {
    const r = panes.get(id)?.el.getBoundingClientRect();
    if (id === focused || !r) continue;
    const x = r.left + r.width / 2 - (c.left + c.width / 2), y = r.top + r.height / 2 - (c.top + c.height / 2);
    if (dx ? Math.sign(x) !== dx : Math.sign(y) !== dy) continue;
    const d = dx ? Math.abs(x) + 2 * Math.abs(y) : Math.abs(y) + 2 * Math.abs(x);
    if (d < bestD) { bestD = d; best = id; }
  }
  if (best) setFocus(best);
}

function toggleMax(id = focused) {
  const p = panes.get(id);
  if (!p) return;
  const on = !p.el.classList.contains('max');
  for (const q of panes.values()) q.el.classList.remove('max');
  p.el.classList.toggle('max', on);
  p.term.focus();
}

// Full-window view of one pane over the sidebar/explorer ("modal"); the other panes keep running underneath.
// Not closed by Esc on purpose: AI CLIs (Claude Code: interrupt) and vim need Esc.
let modalId = null;
const $backdrop = document.getElementById('backdrop');
$backdrop.onclick = () => { const id = modalId; closeModal(); panes.get(id)?.term.focus(); };
const refit = p => requestAnimationFrame(() => p.term.element && p.fit.fit());
function closeModal() {
  const p = panes.get(modalId);
  modalId = null;
  $backdrop.hidden = true;
  if (p) { p.el.classList.remove('modal'); refit(p); }
}
function toggleModal(id = focused) {
  if (id === modalId) { closeModal(); return panes.get(id)?.term.focus(); }
  closeModal();
  const t = layout.tabs.find(t => tree.ids(t.root).includes(id));
  if (!t) return;
  if (t !== curTab()) activate(t); // starts the pane if its tab was never opened
  setFocus(id);
  const p = panes.get(id);
  modalId = id;
  p.el.classList.add('modal');
  $backdrop.hidden = false;
  refit(p);
}

// Background tabs: start panes whose AI CLI was running, so they resume right away instead of when opened.
function warmAiPanes() {
  const r = $main.getBoundingClientRect();
  const $park = document.getElementById('park');
  Object.assign($park.style, { width: r.width + 'px', height: r.height + 'px' });
  layout.tabs.forEach((t, i) => {
    if (i === layout.active) return;
    for (const id of tree.ids(t.root)) {
      const n = tree.find(t.root, id);
      if (!n.ai?.running) continue;
      const p = getPane(n);
      $park.append(p.el); // xterm needs a laid-out parent to measure; render() moves it when the tab is shown
      p.term.open(p.body);
      p.fit.fit();
      start(p);
    }
  });
}

function setFocus(id, focusTerm = true) {
  if (modalId && modalId !== id) closeModal(); // moving focus away leaves the full-window view
  // Sidebar highlight in place: re-rendering here would swap the row between the two clicks of a double-click.
  for (const r of document.querySelectorAll('.pane-row')) r.classList.toggle('active', r.dataset.pane === id);
  focused = id;
  for (const [k, q] of panes) {
    q.el.classList.toggle('focused', k === id);
    if (k !== id) q.el.classList.remove('max'); // moving focus away un-maximizes
  }
  const p = panes.get(id);
  if (p?.attention) { p.attention = false; p.el.classList.remove('attention'); renderTabs(); }
  if (p) explorer.follow(p.node.cwd);
  if (focusTerm) p?.term.focus();
}

// --- rendering ------------------------------------------------------------
function build(node) {
  if (node.pane) {
    const p = getPane(node);
    p.el.style.flex = '';
    return p.el;
  }
  const box = document.createElement('div');
  box.className = 'split ' + node.dir;
  const a = build(node.a), b = build(node.b), bar = document.createElement('div');
  bar.className = 'divider';
  const size = () => { a.style.flex = `${node.ratio} 1 0`; b.style.flex = `${1 - node.ratio} 1 0`; };
  size();
  bar.onmousedown = e => {
    e.preventDefault();
    const r = box.getBoundingClientRect();
    const move = ev => {
      const f = node.dir === 'row' ? (ev.clientX - r.left) / r.width : (ev.clientY - r.top) / r.height;
      node.ratio = Math.min(0.9, Math.max(0.1, f));
      size();
    };
    const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); persist(); };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  };
  box.append(a, bar, b);
  return box;
}

function render() {
  $drop.style.display = 'none'; // the dragged header may be re-parented, so dragend isn't guaranteed
  closeModal(); // the layout is rebuilt (tab switch, split, close): back to the normal view
  const tab = curTab();
  $main.replaceChildren(build(tab.root));
  const ids = tree.ids(tab.root);
  for (const id of ids) {
    const p = panes.get(id);
    if (p.term.element) continue;
    p.term.open(p.body);
    p.fit.fit();
    start(p);
  }
  renderTabs();
  setFocus(ids.includes(focused) ? focused : ids[0]);
  persist();
}

const paneTitle = n => n.name || n.cwd?.split(/[\\/]/).filter(Boolean).pop() || shells[n.shell] || n.shell;
const tabTitle = t => t.name || paneTitle(tree.first(t.root));
function setTitle(p) {
  const n = p.node;
  if (!p.title.isContentEditable) p.title.textContent = paneTitle(n); // not while being renamed
  p.title.title = `${shells[n.shell] || n.shell} — ${n.cwd || '~'}\nÇift tık: yeniden adlandır · Sürükle: taşı`;
  p.branch.textContent = n.branch || '';
  p.branch.title = n.branch ? 'Git dalı: ' + n.branch : '';
  p.cmd.textContent = n.lastCmd || '';
  p.cmd.title = n.lastCmd ? 'Son komut: ' + n.lastCmd : '';
  renderTabsSoon(); // the sidebar lists every terminal with its folder / command / AI
  p.ai.hidden = !n.ai;
  if (!n.ai) return;
  p.ai.textContent = `${n.ai.cli} · ${n.ai.id ? n.ai.id.slice(0, 8) : '…'}`;
  p.ai.classList.toggle('running', n.ai.running);
  p.ai.title = `${n.ai.cli} oturumu: ${n.ai.id || 'henüz bulunamadı'}\n` +
    (n.ai.running ? 'Çalışıyor — uygulama kapanırsa açılışta kaldığı yerden devam eder' : 'Kapandı') +
    (n.ai.id ? "\nTıkla: ID'yi kopyala" : '');
}

// Where in el the pointer is: an edge (left/right/top/bottom) or the middle (center = swap).
function dropSide(e, el) {
  const r = el.getBoundingClientRect();
  const x = (e.clientX - r.left) / r.width, y = (e.clientY - r.top) / r.height;
  if (x > 0.3 && x < 0.7 && y > 0.3 && y < 0.7) return 'center';
  return [['left', x], ['right', 1 - x], ['top', y], ['bottom', 1 - y]].sort((a, b) => a[1] - b[1])[0][0];
}
function showDrop(el, side) {
  const r = el.getBoundingClientRect();
  const [l, t, w, h] = { left: [0, 0, .5, 1], right: [.5, 0, .5, 1], top: [0, 0, 1, .5], bottom: [0, .5, 1, .5], center: [0, 0, 1, 1] }[side];
  Object.assign($drop.style, {
    display: 'block', left: r.left + l * r.width + 'px', top: r.top + t * r.height + 'px',
    width: w * r.width + 'px', height: h * r.height + 'px',
  });
}
document.addEventListener('dragover', e => { if (!e.target.closest?.('.pane')) $drop.style.display = 'none'; });

// Drop on a tab: pane joins that tab on the right. i < 0: pane gets a new tab of its own (in `group`).
function movePaneToTab(id, i, group = curTab().group) {
  const from = curTab(), node = tree.find(from.root, id), rest = tree.remove(from.root, id);
  if (!node || !rest) return; // a tab's only pane has no header to drag; guard anyway
  from.root = rest;
  if (i < 0) i = layout.tabs.push({ root: node, group }) - 1;
  else layout.tabs[i].root = { dir: 'row', ratio: 0.5, a: layout.tabs[i].root, b: node };
  layout.active = i;
  focused = id;
  render();
}
function tabDropTarget(el, i) {
  el.ondragover = e => { if (dragId && i !== layout.active) { e.preventDefault(); el.classList.add('droptarget'); } };
  el.ondragleave = () => el.classList.remove('droptarget');
  el.ondrop = e => { e.preventDefault(); movePaneToTab(dragId, i); };
  return el;
}

// --- tab sidebar: tabs in user categories (layout.groups; tab.group = group id) ---
const GROUP_COLORS = ['#5b9cf6', '#7ad892', '#e6c373', '#f07178', '#c592f5', '#5ccfe6'];
let dragTab = null; // tab object being dragged in the sidebar
const $tabbar = document.getElementById('tabbar');

const groupOf = t => layout.groups.find(g => g.id === t.group) || null;
// Sidebar order: ungrouped tabs first, then each category in order (within one: order in layout.tabs).
const visualTabs = () => [
  ...layout.tabs.filter(t => !groupOf(t)),
  ...layout.groups.flatMap(g => layout.tabs.filter(t => t.group === g.id)),
];

function activate(t) {
  const g = groupOf(t);
  if (g) g.collapsed = false;
  layout.active = layout.tabs.indexOf(t);
  render();
}
function cycleTab(d) {
  const v = visualTabs(), i = v.indexOf(curTab());
  activate(v[(i + d + v.length) % v.length]);
}
// Move tab t into category groupId (null = none), before tab `before` (null = end).
function moveTab(t, groupId, before) {
  const cur = curTab();
  layout.tabs.splice(layout.tabs.indexOf(t), 1);
  if (groupId) t.group = groupId; else delete t.group;
  layout.tabs.splice(before ? layout.tabs.indexOf(before) : layout.tabs.length, 0, t);
  layout.active = layout.tabs.indexOf(cur);
  render();
}

function editable(text, hint, save) {
  const s = document.createElement('span');
  s.className = 'name';
  s.textContent = text;
  s.title = hint;
  s.ondblclick = e => { e.stopPropagation(); s.contentEditable = true; s.focus(); document.execCommand('selectAll'); };
  s.onkeydown = e => { if (e.key === 'Enter' || e.key === 'Escape') { e.preventDefault(); s.blur(); } };
  s.onblur = () => { s.contentEditable = false; save(s.textContent.trim()); persist(); renderTabs(); panes.get(focused)?.term.focus(); };
  return s;
}

// Drop target for a category (header, or the ungrouped list): tabs move into it, panes become a new tab in it.
function groupDropZone(el, groupId) {
  el.ondragover = e => { if (dragTab || dragId) { e.preventDefault(); el.classList.add('droptarget'); } };
  el.ondragleave = () => el.classList.remove('droptarget');
  el.ondrop = e => {
    e.preventDefault();
    if (dragTab) moveTab(dragTab, groupId, null);
    else if (dragId) movePaneToTab(dragId, -1, groupId || undefined);
  };
}

function tabItem(t) {
  const i = layout.tabs.indexOf(t), ids = tree.ids(t.root);
  const el = document.createElement('div');
  el.className = 'tab' + (i === layout.active ? ' active' : '') + (ids.some(id => panes.get(id)?.attention) ? ' attention' : '');
  el.draggable = true;
  el.onclick = () => { if (i !== layout.active) activate(t); };
  const name = editable(tabTitle(t), 'Çift tık: yeniden adlandır · Sürükle: sırala / kategoriye taşı', v => { t.name = v; });
  el.append(name);
  const ais = [...new Set(ids.map(id => tree.find(t.root, id).ai).filter(a => a?.running).map(a => a.cli))];
  if (ais.length) {
    const tag = document.createElement('span');
    tag.className = 'tab-ai';
    tag.textContent = ais.join(' ');
    el.append(tag);
  }
  if (ids.length > 1) {
    const n = document.createElement('span');
    n.className = 'tab-count';
    n.textContent = ids.length;
    n.title = `${ids.length} panel`;
    el.append(n);
  }
  if (ids.length === 1) { // one terminal: the tab row is that terminal
    const n = tree.find(t.root, ids[0]);
    el.title = paneTip(n);
    el.append(fullBtn(ids[0]));
  }
  const x = icon('close', 'x');
  x.onclick = e => { e.stopPropagation(); closeTab(layout.tabs.indexOf(t)); };
  el.append(x);
  el.ondragstart = e => { dragTab = t; e.dataTransfer.effectAllowed = 'move'; };
  el.ondragend = () => { dragTab = null; $tabbar.querySelectorAll('.droptarget').forEach(d => d.classList.remove('droptarget')); renderTabsSoon(); };
  el.ondragover = e => {
    if ((dragTab && dragTab !== t) || (dragId && i !== layout.active)) { e.preventDefault(); e.stopPropagation(); el.classList.add('droptarget'); }
  };
  el.ondragleave = () => el.classList.remove('droptarget');
  el.ondrop = e => {
    e.preventDefault();
    e.stopPropagation();
    if (dragTab) moveTab(dragTab, groupOf(t)?.id, t);
    else if (dragId) movePaneToTab(dragId, layout.tabs.indexOf(t));
  };
  return el;
}

const paneTip = n => `${shells[n.shell] || n.shell} — ${n.cwd || '~'}` + (n.lastCmd ? `\nSon komut: ${n.lastCmd}` : '') +
  (n.ai ? `\n${n.ai.cli} oturumu: ${n.ai.id || '…'}${n.ai.running ? ' (çalışıyor)' : ''}` : '');
function fullBtn(id) {
  const b = icon('expand', 'x full');
  b.title = 'Tam ekran aç (Ctrl+Shift+Enter)';
  b.onclick = e => { e.stopPropagation(); toggleModal(id); };
  return b;
}
// One row per terminal under a tab that has several: folder, AI / last command; click = go there, dblclick = full window.
function paneRow(t, id) {
  const n = tree.find(t.root, id);
  const el = document.createElement('div');
  el.className = 'pane-row' + (t === curTab() && id === focused ? ' active' : '') +
    (panes.get(id)?.attention ? ' attention' : '') + (n.ai?.running ? ' busy' : '');
  el.dataset.pane = id;
  el.title = paneTip(n) + '\nTıkla: git · İsme çift tık: yeniden adlandır · ⤢: tam ekran';
  const name = editable(paneTitle(n), 'Çift tık: yeniden adlandır', v => { n.name = v || undefined; const p = panes.get(id); if (p) setTitle(p); });
  name.classList.add('pr-name');
  const meta = document.createElement('span');
  meta.className = 'pr-meta';
  meta.textContent = n.ai?.running ? n.ai.cli : n.lastCmd || '';
  el.append(name, meta, fullBtn(id));
  el.onclick = () => { if (t !== curTab()) activate(t); setFocus(id); };
  // Same-folder terminals look alike in the list: hovering outlines the pane it stands for.
  el.onmouseenter = () => panes.get(id)?.el.classList.add('peek');
  el.onmouseleave = () => panes.get(id)?.el.classList.remove('peek');
  return el;
}

function tabSection(g, tabs) {
  const sec = document.createElement('div');
  sec.className = 'tg' + (g?.collapsed ? ' collapsed' : '');
  if (g) {
    sec.dataset.group = g.id;
    sec.style.setProperty('--group', g.color);
    const head = document.createElement('div');
    head.className = 'tg-head' + (g.collapsed && tabs.some(t => tree.ids(t.root).some(id => panes.get(id)?.attention)) ? ' attention' : '');
    head.onclick = e => { if (e.target.isContentEditable) return; g.collapsed = !g.collapsed; persist(); renderTabs(); };
    const dot = document.createElement('span');
    dot.className = 'tg-dot';
    dot.title = 'Rengi değiştir';
    dot.onclick = e => { e.stopPropagation(); g.color = GROUP_COLORS[(GROUP_COLORS.indexOf(g.color) + 1) % GROUP_COLORS.length]; persist(); renderTabs(); };
    const count = document.createElement('span');
    count.className = 'tg-count';
    count.textContent = tabs.length;
    const add = icon('plus', 'tg-btn');
    add.title = 'Bu kategoride yeni sekme';
    add.onclick = e => { e.stopPropagation(); cmds.newTab(undefined, g.id); };
    const del = icon('close', 'tg-btn');
    del.title = 'Kategoriyi kaldır (sekmeler kapanmaz)';
    del.onclick = e => {
      e.stopPropagation();
      layout.groups.splice(layout.groups.indexOf(g), 1);
      tabs.forEach(t => delete t.group);
      persist();
      renderTabs();
    };
    head.append(icon('chevron', 'tg-chevron'), dot, editable(g.name, 'Çift tık: yeniden adlandır', v => { g.name = v || 'Kategori'; }), count, add, del);
    head.draggable = false;
    groupDropZone(head, g.id);
    sec.append(head);
  }
  const list = document.createElement('div');
  list.className = 'tg-tabs';
  if (!g) groupDropZone(list, null);
  if (!g?.collapsed) {
    list.append(...tabs.flatMap(t => {
      const ids = tree.ids(t.root);
      return [tabItem(t), ...(ids.length > 1 ? ids.map(id => paneRow(t, id)) : [])];
    }));
  }
  sec.append(list);
  return sec;
}

// Coalesces sidebar refreshes (every prompt updates a pane's folder/command) into one per frame.
let tabsFrame = 0;
// Skipped while a tab row is dragged (re-rendering would remove it); dragend catches up.
const renderTabsSoon = () => { tabsFrame ||= requestAnimationFrame(() => { tabsFrame = 0; if (!dragTab) renderTabs(); }); };
// ≡ menu (in-app, themed). Autostart state lives in main (OS login items / XDG autostart).
async function appMenu(anchor) {
  const autostart = await api.autostart();
  ui.menu([
    ...Object.entries(shells).map(([id, label]) => ({ label: 'Yeni sekme: ' + label, click: () => cmds.newTab(id) })),
    'sep',
    { label: 'Sağa böl', hint: 'Ctrl+Shift+D', click: () => cmds.split('row') },
    { label: 'Aşağı böl', hint: 'Ctrl+Shift+E', click: () => cmds.split('col') },
    { label: 'Paneli kapat', hint: 'Ctrl+Shift+W', click: () => cmds.close() },
    'sep',
    { label: 'Görünüm…', hint: 'Ctrl+,', click: () => settings.open() },
    { label: 'Docker…', hint: 'Ctrl+Shift+K', click: () => dockerPanel.open() },
    { label: 'Komut paleti…', hint: 'Ctrl+Shift+P', click: () => palette.open() },
    'sep',
    { label: navigator.userAgent.includes('Windows') ? 'Windows açılışında başlat' : 'Oturum açılışında başlat', checked: autostart, click: () => api.autostart(!autostart) },
    { label: 'Geliştirici araçları', click: () => api.devtools() },
  ], anchor);
}

function renderTabs() {
  if (document.activeElement?.isContentEditable) return; // don't clobber a rename in progress
  for (const p of panes.values()) p.el.classList.remove('peek'); // its row is replaced: no mouseleave will come
  layout.groups ||= [];
  const btn = (name, title, fn, cls = '') => {
    const el = document.createElement('div');
    Object.assign(el, { className: ('btn ' + cls).trim(), title, onclick: fn });
    el.append(icon(name));
    return el;
  };
  document.getElementById('tb-title').textContent = tabTitle(curTab());
  const n = waiting().length;
  document.title = n ? `(${n}) TermAll` : 'TermAll'; // taskbar shows how many panes wait for you
  const wait = btn('bell', 'Sıradaki bekleyen panele git (Ctrl+Shift+U)', () => cmds.nextAttention(), 'wait');
  wait.append(`${n} bekliyor`);
  wait.hidden = !n;
  document.getElementById('tb-actions').replaceChildren(
    wait,
    tabDropTarget(btn('plus', 'Yeni sekme (Ctrl+Shift+T) — paneli buraya bırak: kendi sekmesine taşı', () => cmds.newTab()), -1),
    btn('sidebar', 'Dosya gezgini (Ctrl+Shift+B)', () => explorer.toggle(), layout.explorer?.open ? 'active' : ''),
    btn('docker', 'Docker: konteynerler ve imajlar (Ctrl+Shift+K)', () => dockerPanel.toggle()),
    btn('brush', 'Görünüm: tema, yazı tipi, punto (Ctrl+,)', () => settings.toggle()),
    btn('menu', 'Menü', e => appMenu(e.currentTarget)),
  );
  const addGroup = document.createElement('div');
  addGroup.className = 'tg-add';
  addGroup.textContent = '+ Kategori ekle';
  addGroup.onclick = () => {
    const g = { id: crypto.randomUUID(), name: 'Yeni kategori', color: GROUP_COLORS[layout.groups.length % GROUP_COLORS.length] };
    layout.groups.push(g);
    persist();
    renderTabs();
    $tabbar.querySelector(`[data-group="${g.id}"] .tg-head .name`).dispatchEvent(new MouseEvent('dblclick'));
  };
  $tabbar.replaceChildren(
    tabSection(null, layout.tabs.filter(t => !groupOf(t))),
    ...layout.groups.map(g => tabSection(g, layout.tabs.filter(t => t.group === g.id))),
    addGroup,
  );
}

// --- commands -------------------------------------------------------------
function afterClose() {
  if (!layout.tabs.length) layout.tabs.push({ root: mkPane(defaultShell) });
  layout.active = Math.min(layout.active, layout.tabs.length - 1);
  render();
}

// Recently closed panes/tabs for Ctrl+Shift+Z. Nodes keep cwd + AI state, so a reopened AI pane resumes itself;
// main keeps their scrollback (closedBufs) under the same pane id.
const closed = [];
const remember = entry => { closed.push(entry); if (closed.length > 10) closed.shift(); };
const runningAis = root => tree.ids(root).map(id => tree.find(root, id).ai).filter(a => a?.running).map(a => a.cli);
async function confirmClose(root) {
  const ais = runningAis(root);
  return !ais.length || ui.confirm({
    title: `${ais.join(', ')} çalışıyor`,
    message: 'Kapatılsın mı?\nCtrl+Shift+Z ile kaldığı yerden geri açabilirsin.',
    ok: 'Kapat', danger: true,
  });
}

async function closeTab(i, ask = true) {
  const t = layout.tabs[i];
  if (ask && !(await confirmClose(t.root))) return;
  i = layout.tabs.indexOf(t); // the dialog is async: positions may have changed meanwhile
  if (i < 0) return;
  remember({ tab: t });
  tree.ids(t.root).forEach(destroy);
  layout.tabs.splice(i, 1);
  if (layout.active > i) layout.active--;
  afterClose();
}

async function closePane(id, ask = true) {
  let i = layout.tabs.findIndex(t => tree.find(t.root, id));
  if (i < 0) return;
  const node = tree.find(layout.tabs[i].root, id);
  if (ask && !(await confirmClose(node))) return;
  i = layout.tabs.findIndex(t => tree.find(t.root, id)); // re-read after the (async) dialog
  if (i < 0) return;
  const root = tree.remove(layout.tabs[i].root, id);
  if (!root) return closeTab(i, false); // last pane of the tab: already asked
  remember({ pane: node });
  destroy(id);
  layout.tabs[i].root = root;
  afterClose();
}

// Panes waiting for the user, oldest first.
const waiting = () => [...panes.values()].filter(p => p.attention).sort((a, b) => a.attentionAt - b.attentionAt);

// Reopen a past AI session: new pane on the right in its folder; start() types the resume command at the first prompt.
function openAiSession(cli, id, cwd) {
  const tab = curTab();
  const src = tree.find(tab.root, focused) || tree.first(tab.root);
  const n = { ...mkPane(src.shell, cwd), ai: { cli, id, running: true, since: Date.now() } };
  tab.root = tree.replace(tab.root, src.pane, old => ({ dir: 'row', ratio: 0.5, a: old, b: n }));
  focused = n.pane;
  render();
}

const cmds = {
  // New tabs land in the current tab's category unless one is given.
  newTab: (shell, group = curTab()?.group) => {
    layout.tabs.push({ root: mkPane(shell || defaultShell), group });
    layout.active = layout.tabs.length - 1;
    render();
  },
  // New tab named `title` that runs `cmd` at its first prompt (Docker panel: logs / shell of a container).
  commandTab: (cmd, title) => {
    const n = { ...mkPane(defaultShell), name: title };
    layout.tabs.push({ root: n, group: curTab()?.group });
    layout.active = layout.tabs.length - 1;
    getPane(n).initCmd = cmd;
    render();
  },
  docker: () => dockerPanel.toggle(),
  split: (dir, cwd) => {
    const tab = curTab();
    const src = tree.find(tab.root, focused) || tree.first(tab.root);
    const n = mkPane(src.shell, cwd || src.cwd);
    tab.root = tree.replace(tab.root, src.pane, old => ({ dir, ratio: 0.5, a: old, b: n }));
    focused = n.pane;
    render();
  },
  close: () => closePane(focused),
  focusPane: id => {
    const i = layout.tabs.findIndex(t => tree.find(t.root, id));
    if (i < 0) return;
    layout.active = i;
    focused = id;
    render();
  },
  next: () => cycleTab(1),
  prev: () => cycleTab(-1),
  reopen: () => {
    const e = closed.pop();
    if (!e) return;
    if (e.tab) {
      layout.tabs.push(e.tab);
      layout.active = layout.tabs.length - 1;
      focused = tree.first(e.tab.root).pane;
    } else {
      const tab = curTab();
      const src = tree.find(tab.root, focused) || tree.first(tab.root);
      tab.root = tree.replace(tab.root, src.pane, old => ({ dir: 'row', ratio: 0.5, a: old, b: e.pane }));
      focused = e.pane.pane;
    }
    render();
  },
  nextAttention: () => { const p = waiting()[0]; if (p) cmds.focusPane(p.node.pane); },
  copy: () => { const t = panes.get(focused)?.term; if (t?.hasSelection()) navigator.clipboard.writeText(t.getSelection()); },
  paste: () => navigator.clipboard.readText().then(s => panes.get(focused)?.term.paste(s)),
  settings: () => settings.toggle(),
};

const keys = {
  'Ctrl+Shift+KeyT': () => cmds.newTab(),
  'Ctrl+Shift+KeyD': () => cmds.split('row'),
  'Ctrl+Shift+KeyE': () => cmds.split('col'),
  'Ctrl+Shift+KeyW': cmds.close,
  'Ctrl+Shift+KeyB': () => explorer.toggle(),
  'Alt+ArrowLeft': () => focusDir(-1, 0),
  'Alt+ArrowRight': () => focusDir(1, 0),
  'Alt+ArrowUp': () => focusDir(0, -1),
  'Alt+ArrowDown': () => focusDir(0, 1),
  'Ctrl+Shift+KeyM': () => toggleMax(),
  'Ctrl+Shift+Enter': () => toggleModal(),
  'Ctrl+Shift+NumpadEnter': () => toggleModal(),
  'Ctrl+Shift+KeyZ': () => cmds.reopen(),
  'Ctrl+Shift+KeyU': () => cmds.nextAttention(),
  'Ctrl+Shift+KeyP': () => palette.open(),
  'Ctrl+Shift+KeyK': () => dockerPanel.toggle(),
  'Ctrl+Shift+ArrowUp': () => jumpPrompt(-1),
  'Ctrl+Shift+ArrowDown': () => jumpPrompt(1),
  'Ctrl+Shift+KeyF': () => { const p = panes.get(focused); if (p) addons.openSearch(p.term, p.el); },
  'Ctrl+Tab': cmds.next,
  'Ctrl+Shift+Tab': cmds.prev,
  'Ctrl+Shift+KeyC': cmds.copy,
  'Ctrl+Shift+KeyV': cmds.paste,
};

// Zoom goes by the printed key (e.key), not position: '+', '-', '0' sit on different keys in TR vs US layouts.
const zoomKeys = { '+': 1, '=': 1, '-': -1, '0': 0 };

// Commands shown in the palette (palette.js reads this; shells are appended at startup).
const commandList = [
  { label: 'Yeni sekme', key: 'Ctrl+Shift+T', run: () => cmds.newTab() },
  { label: 'Sağa böl', key: 'Ctrl+Shift+D', run: () => cmds.split('row') },
  { label: 'Aşağı böl', key: 'Ctrl+Shift+E', run: () => cmds.split('col') },
  { label: 'Paneli kapat', key: 'Ctrl+Shift+W', run: () => cmds.close() },
  { label: 'Kapatılanı geri aç', key: 'Ctrl+Shift+Z', run: () => cmds.reopen() },
  { label: 'Sıradaki bekleyen panele git', key: 'Ctrl+Shift+U', run: () => cmds.nextAttention() },
  { label: 'Paneli sekme içinde büyüt / geri al', key: 'Ctrl+Shift+M', run: () => toggleMax() },
  { label: 'Paneli tam ekran (modal) aç / kapat', key: 'Ctrl+Shift+Enter', run: () => toggleModal() },
  { label: 'Dosya gezginini aç/kapat', key: 'Ctrl+Shift+B', run: () => explorer.toggle() },
  { label: 'Terminalde ara', key: 'Ctrl+Shift+F', run: () => keys['Ctrl+Shift+KeyF']() },
  { label: 'Sonraki sekme', key: 'Ctrl+Tab', run: () => cmds.next() },
  { label: 'Önceki sekme', key: 'Ctrl+Shift+Tab', run: () => cmds.prev() },
  { label: 'Yazı boyutunu büyüt', key: 'Ctrl++', run: () => zoom(1) },
  { label: 'Yazı boyutunu küçült', key: 'Ctrl+-', run: () => zoom(-1) },
  { label: 'Yazı boyutunu sıfırla', key: 'Ctrl+0', run: () => zoom(0) },
  { label: 'Yeni kategori', run: () => document.querySelector('.tg-add')?.click() },
  { label: 'Görünüm: tema, yazı tipi, punto, renkler', key: 'Ctrl+,', run: () => settings.open() },
  { label: 'Docker: konteynerler ve imajlar', key: 'Ctrl+Shift+K', run: () => dockerPanel.open() },
  { label: 'Önceki komuta atla', key: 'Ctrl+Shift+↑', run: () => jumpPrompt(-1) },
  { label: 'Sonraki komuta atla', key: 'Ctrl+Shift+↓', run: () => jumpPrompt(1) },
];

function onKey(e) {
  if (e.type !== 'keydown') return true;
  if (e.ctrlKey && !e.altKey && e.key in zoomKeys && (!e.shiftKey || e.key === '+')) {
    e.preventDefault();
    zoom(zoomKeys[e.key]);
    return false;
  }
  if (e.ctrlKey && !e.shiftKey && !e.altKey && e.key === ',') { // by printed key: ',' moves between layouts
    e.preventDefault();
    settings.toggle();
    return false;
  }
  const f = keys[(e.ctrlKey ? 'Ctrl+' : '') + (e.shiftKey ? 'Shift+' : '') + (e.altKey ? 'Alt+' : '') + e.code];
  if (!f) return true;
  e.preventDefault();
  f();
  return false;
}
// Shortcuts when focus is outside a terminal (xterm's own handler covers the inside).
document.addEventListener('keydown', e => { if (!e.target.closest?.('.xterm')) onKey(e); });

// --- wiring ---------------------------------------------------------------
api.on('pty:data', (id, d) => {
  const p = panes.get(id);
  if (!p) return;
  p.term.write(d);
  activity(p);
});
api.on('pty:exit', (id, code) => {
  const p = panes.get(id);
  if (!p) return;
  p.alive = false;
  if (p.progress) setProgress(p, 0, 0);
  if (code === 0) return closePane(id, false); // user typed `exit`
  p.term.write(`\r\n\x1b[90m[işlem sonlandı (${code}) — yeniden başlatmak için Enter]\x1b[0m\r\n`);
});
api.on('cmd', (name, arg) => cmds[name]?.(arg));

(async () => {
  const s = await api.getState();
  shells = s.shells;
  defaultShell = s.defaultShell;
  for (const [id, label] of Object.entries(shells)) commandList.push({ label: 'Yeni sekme: ' + label, run: () => cmds.newTab(id) });
  layout = s.layout?.tabs?.length ? s.layout : { tabs: [], active: 0 };
  if (!layout.tabs.length) layout.tabs.push({ root: mkPane(defaultShell) });
  layout.active = Math.min(layout.active || 0, layout.tabs.length - 1);
  layout.groups ||= [];
  if (layout.fontSize && !layout.settings) layout.settings = { fontSize: layout.fontSize }; // size chosen before 0.3
  delete layout.fontSize;
  // Docker panel: every call goes through main (dockerapi.js validates refs); nothing runs while it is closed.
  const dk = fn => (...a) => api.docker(fn, ...a);
  // Docked mode lives in #docker-dock on the right, like the explorer on the left: width + open state persisted.
  layout.dockerDock ??= { open: false, width: 400 };
  const $dock = document.getElementById('docker-dock'), $dkResize = document.getElementById('dk-resize');
  const dockSize = () => { $dock.style.width = layout.dockerDock.width + 'px'; $dkResize.hidden = $dock.hidden; };
  $dkResize.onmousedown = e => {
    e.preventDefault();
    const right = $dock.getBoundingClientRect().right;
    const move = ev => { layout.dockerDock.width = Math.round(Math.min(900, Math.max(260, right - ev.clientX))); dockSize(); };
    const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); persist(); };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  };
  dockerPanel.init({
    api: Object.fromEntries(['status', 'containers', 'images', 'stats', 'containerAction', 'removeImage', 'terminalCommand'].map(f => [f, dk(f)])),
    // Modal: get out of the way of the new tab; docked: stay open next to it.
    openTerminal: (cmd, title) => { if (dockerPanel.mode?.() !== 'dock') dockerPanel.close(); cmds.commandTab(cmd, title); },
    dockHost: $dock,
    onDockChange: open => { layout.dockerDock.open = open; dockSize(); persist(); }, // terminals refit via ResizeObserver
  });
  dockSize();
  if (layout.dockerDock.open && dockerPanel.mode?.() === 'dock') dockerPanel.open(); // was docked when the app closed
  settings.init({
    get: () => layout.settings || {},
    save: v => { layout.settings = v; persist(); },
    applyTerm: opts => { // font / metrics changes need a refit; panes of hidden tabs refit when shown
      for (const p of panes.values()) { Object.assign(p.term.options, opts); if (p.term.element && p.body.isConnected) p.fit.fit(); }
    },
    applyWindow: w => api.windowColors(w),
  });
  explorer.init(s.home);
  render();
  warmAiPanes();
})();
