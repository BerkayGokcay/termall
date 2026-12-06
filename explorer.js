// File explorer sidebar: a tree rooted at the focused pane's folder; follows it as you `cd`.
// Uses renderer.js globals (layout, panes, focused, cmds, persist, renderTabs, icon, api) — only after init().
// Loaded BEFORE renderer.js: renderer's async startup can run before a later <script> executes.
const explorer = (() => {
  const $ex = document.getElementById('explorer');
  const $list = $ex.querySelector('.ex-list');
  const $path = $ex.querySelector('.ex-path'); // address bar: shows the folder, accepts a pasted/typed path
  const expanded = new Set(); // full paths of open folders
  let root = null, selected = null, home = '', gen = 0;

  const isWin = p => /^[A-Za-z]:|^\\\\/.test(p); // C:\... or \\server\share
  const join = (dir, name) => (isWin(dir) ? dir.replace(/[\\/]+$/, '') + '\\' : dir.replace(/\/+$/, '') + '/') + name;
  const parent = p => {
    if (!isWin(p)) {
      const q = p.replace(/\/+$/, ''), i = q.lastIndexOf('/');
      return i <= 0 ? '/' : q.slice(0, i); // /home/u -> /home, /home -> /
    }
    const q = p.replace(/[\\/]+$/, ''), i = q.lastIndexOf('\\');
    return i < 0 ? p : i === 2 && q[1] === ':' ? q.slice(0, 3) : q.slice(0, i); // C:\Users -> C:\
  };
  const isOpen = () => !!layout.explorer?.open;

  // Shell-specific `cd`, quoted so spaces, quotes and $ in paths are safe.
  function cdLine(shell, p) {
    if (shell === 'cmd') return `cd /d "${p}"\r`;
    if (shell === 'powershell' || shell === 'pwsh') return `Set-Location -LiteralPath '${p.replace(/'/g, "''")}'\r`;
    if (shell === 'fish') return `cd '${p.replace(/[\\']/g, '\\$&')}'\r`;
    return `cd '${p.replace(/'/g, `'\\''`)}'\r`; // bash, zsh, sh (and Git Bash)
  }
  function inFocused(fn) {
    const p = panes.get(focused);
    if (!p) return;
    fn(p);
    p.term.focus();
  }
  const cd = dir => inFocused(p => p.alive && api.write(p.node.pane, cdLine(p.node.shell, dir)));
  const pastePath = path => inFocused(p => p.term.paste(`"${path}" `));

  function row(cls, depth, text) {
    const el = document.createElement('div');
    el.className = cls;
    el.style.setProperty('--depth', depth);
    if (text) el.textContent = text;
    return el;
  }

  async function addDir(into, dir, depth) {
    const items = await api.listDir(dir);
    if (items.error || !items.length) {
      into.push(row('ex-empty', depth, items.error ? `erişilemiyor (${items.error})` : 'boş'));
      return;
    }
    for (const it of items) {
      const p = join(dir, it.name), open = it.dir && expanded.has(p);
      const el = row(`ex-item ${it.dir ? 'ex-dir' : 'ex-file'}${open ? ' ex-open' : ''}${p === selected ? ' ex-selected' : ''}`, depth);
      const name = document.createElement('span');
      name.className = 'ex-name';
      name.textContent = it.name;
      el.append(icon('chevron', 'ex-chevron'), icon(it.dir ? (open ? 'folderOpen' : 'folder') : 'file', 'ex-icon'), name);
      el.title = p;
      el.draggable = true; // drop onto a terminal = paste the path
      el.ondragstart = e => { e.dataTransfer.setData('text/x-path', p); e.dataTransfer.effectAllowed = 'copy'; };
      el.onclick = () => {
        select(el, p);
        if (!it.dir) return;
        open ? expanded.delete(p) : expanded.add(p);
        refresh();
      };
      el.ondblclick = () => (it.dir ? cd(p) : api.openPath(p));
      el.oncontextmenu = async e => {
        e.preventDefault();
        select(el, p);
        ui.menu([
          ...(it.dir
            ? [{ label: 'Burada terminal aç (sağa böl)', click: () => cmds.split('row', p) }, { label: 'Bu klasöre geç (cd)', click: () => cd(p) }]
            : [{ label: 'Varsayılan uygulamayla aç', click: () => api.openPath(p) }]),
          { label: 'Yolu terminale yapıştır', click: () => pastePath(p) },
          'sep',
          { label: navigator.userAgent.includes('Windows') ? "Windows Gezgini'nde göster" : 'Dosya yöneticisinde göster', click: () => api.reveal(p) },
          { label: 'Yolu kopyala', click: () => navigator.clipboard.writeText(p) },
        ], { x: e.clientX, y: e.clientY });
      };
      into.push(el);
      if (open) await addDir(into, p, depth + 1);
    }
  }

  function select(el, p) {
    selected = p;
    $list.querySelector('.ex-selected')?.classList.remove('ex-selected');
    el.classList.add('ex-selected');
  }

  async function refresh() {
    if (!isOpen() || !root) return;
    aiSessions.follow(root); // keep the AI list on the same folder as the tree, whatever path changed root
    const my = ++gen, rows = [];
    showPath();
    await addDir(rows, root, 0);
    if (my === gen) $list.replaceChildren(...rows); // a newer refresh started meanwhile: drop this one
  }

  function apply() {
    $ex.hidden = !isOpen();
    $ex.style.width = layout.explorer.width + 'px';
    renderTabs();
    refresh();
  }

  // Drag the splitter to resize.
  document.getElementById('ex-resize').onmousedown = e => {
    e.preventDefault();
    const left = $ex.getBoundingClientRect().left;
    const move = ev => {
      layout.explorer.width = Math.round(Math.min(600, Math.max(160, ev.clientX - left)));
      $ex.style.width = layout.explorer.width + 'px';
    };
    const up = () => { removeEventListener('mousemove', move); removeEventListener('mouseup', up); persist(); };
    addEventListener('mousemove', move);
    addEventListener('mouseup', up);
  };
  $ex.querySelector('[data-act=up]').onclick = () => { root = parent(root); refresh(); };
  $ex.querySelector('[data-act=refresh]').onclick = () => refresh();
  $ex.querySelector('[data-act=copy]').onclick = () => { navigator.clipboard.writeText(root); flash($path, 'ex-ok'); };
  $ex.querySelector('[data-act=reveal]').onclick = async () => { if (!(await api.showDir(root))) flash($path, 'ex-bad'); };

  // Address bar. Enter: show that folder here · Ctrl+Enter: also `cd` the focused terminal · Esc: back.
  const flash = (el, cls) => { el.classList.add(cls); setTimeout(() => el.classList.remove(cls), 900); };
  function showPath() {
    if (document.activeElement === $path) return; // don't overwrite what the user is typing (a cd may land meanwhile)
    $path.value = root;
    $path.scrollLeft = $path.scrollWidth; // the end of a long path (the folder name) is what matters
    $path.title = root + '\nTıkla: yol yaz / yapıştır · Enter: git · Ctrl+Enter: terminal de oraya geçsin';
  }
  $path.onfocus = () => $path.select();
  $path.onblur = () => showPath();
  $path.onkeydown = async e => {
    if (e.key === 'Escape') { e.preventDefault(); $path.blur(); return panes.get(focused)?.term.focus(); }
    if (e.key !== 'Enter') return;
    e.preventDefault();
    const dir = await api.resolvePath($path.value, root);
    if (!dir) return flash($path, 'ex-bad');
    root = dir;
    $path.blur();
    if (e.ctrlKey) cd(dir);
    refresh();
  };
  // shortcut: no fs.watch; the tree re-reads on window focus, on cd and via the refresh button.
  addEventListener('focus', () => refresh());

  return {
    init(homeDir) {
      home = homeDir;
      $ex.querySelector('[data-act=up]').append(icon('up'));
      $ex.querySelector('[data-act=refresh]').append(icon('refresh'));
      $ex.querySelector('[data-act=copy]').append(icon('copy'));
      $ex.querySelector('[data-act=reveal]').append(icon('external'));
      layout.explorer ??= { open: false, width: 260 };
      root = home;
      aiSessions.init();
      aiSessions.follow(root);
      apply();
    },
    follow(cwd) {
      cwd ||= home;
      if (cwd === root) return;
      root = cwd;
      aiSessions.follow(cwd);
      refresh();
    },
    toggle() {
      layout.explorer.open = !layout.explorer.open;
      apply();
      persist();
      if (!layout.explorer.open) panes.get(focused)?.term.focus();
    },
  };
})();
