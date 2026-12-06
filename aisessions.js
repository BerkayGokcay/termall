// "AI oturumları" section of the sidebar. Loaded before renderer.js. Contract:
//   aiSessions.init()      — once, after layout is loaded
//   aiSessions.follow(cwd) — whenever the explorer root follows the focused pane's folder
// Only accesses renderer.js globals (api, panes, cmds, openAiSession, icon) after init().
const aiSessions = (() => {
  const STORAGE_KEY = 'terminal-app.aiSessions.collapsed';
  const POLL_MS = 30_000;

  let $root, $explorer, $head, $chevron, $count, $list;
  let currentCwd = null;
  let items = [];
  let gen = 0;
  let collapsed = false;
  let initialized = false;
  let pollTimer = null;

  function loadCollapsed() {
    try {
      return localStorage.getItem(STORAGE_KEY) === '1';
    } catch {
      return false;
    }
  }

  function saveCollapsed(val) {
    try {
      localStorage.setItem(STORAGE_KEY, val ? '1' : '0');
    } catch {}
  }

  function isSidebarVisible() {
    return !!($explorer && !$explorer.hidden);
  }

  function relativeTimeTr(mtime) {
    if (typeof mtime !== 'number' || !Number.isFinite(mtime)) return '';
    const diffSec = Math.max(0, Math.floor((Date.now() - mtime) / 1000));
    if (diffSec < 60) return 'az önce';
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} dk önce`;
    const diffHour = Math.floor(diffMin / 60);
    if (diffHour < 24) return `${diffHour} sa önce`;
    const diffDay = Math.floor(diffHour / 24);
    if (diffDay === 1) return 'dün';
    return `${diffDay} gün önce`;
  }

  function findOpenPaneId(sessionId) {
    if (!sessionId || typeof panes === 'undefined') return null;
    for (const [paneId, p] of panes) {
      if (p?.node?.ai?.id === sessionId) return paneId;
    }
    return null;
  }

  function applyCollapsed() {
    if (!$head || !$list) return;
    $head.classList.toggle('ais-collapsed', collapsed);
    $list.hidden = collapsed;
  }

  function renderList() {
    if (!$list || !$count) return;
    $count.textContent = String(items.length);

    if (!items.length) {
      const empty = document.createElement('div');
      empty.className = 'ais-empty';
      empty.textContent = 'Bu klasörde AI oturumu yok';
      $list.replaceChildren(empty);
      return;
    }

    const listCwd = currentCwd;
    const rows = items.map((item) => {
      const openPaneId = findOpenPaneId(item.id);
      const row = document.createElement('div');
      row.className = 'ais-row' + (openPaneId ? ' ais-open' : '');

      const fullTitle = item.title || '(başlıksız)';
      const actionHint = openPaneId
        ? 'Tıkla: açık panele odaklan · Sağ tık: ID kopyala'
        : 'Tıkla: yeni panelde devam et · Sağ tık: ID kopyala';
      row.title = `${fullTitle}\n${item.cli} · ${item.id}\n${actionHint}`;

      // Top line: CLI tag + title + optional "açık" badge
      const top = document.createElement('div');
      top.className = 'ais-top';

      const tag = document.createElement('span');
      tag.className = `ais-cli ais-cli-${item.cli}`;
      tag.textContent = item.cli;

      const title = document.createElement('span');
      title.className = 'ais-title' + (item.title ? '' : ' ais-untitled');
      title.textContent = fullTitle;

      top.append(tag, title);

      if (openPaneId) {
        const badge = document.createElement('span');
        badge.className = 'ais-badge';
        badge.textContent = 'açık';
        top.append(badge);
      }

      // Bottom line: short id + relative time
      const meta = document.createElement('div');
      meta.className = 'ais-meta';

      const shortId = document.createElement('span');
      shortId.className = 'ais-id';
      const shortText = item.id ? item.id.slice(0, 8) : '';
      shortId.textContent = shortText;

      const time = document.createElement('span');
      time.className = 'ais-time';
      time.textContent = relativeTimeTr(item.mtime);

      meta.append(shortId, time);
      row.append(top, meta);

      row.onclick = () => {
        const livePaneId = findOpenPaneId(item.id);
        if (livePaneId) {
          cmds.focusPane(livePaneId);
        } else {
          openAiSession(item.cli, item.id, listCwd);
          setTimeout(renderList, 50);
        }
      };

      row.oncontextmenu = async (e) => {
        e.preventDefault();
        e.stopPropagation();
        if (!item.id) return;
        try {
          await navigator.clipboard.writeText(item.id);
          shortId.textContent = 'kopyalandı';
          shortId.classList.add('ais-copied');
          clearTimeout(row._copyTimer);
          row._copyTimer = setTimeout(() => {
            shortId.textContent = shortText;
            shortId.classList.remove('ais-copied');
          }, 1200);
        } catch {}
      };

      return row;
    });

    $list.replaceChildren(...rows);
  }

  async function refresh() {
    if (!initialized || !currentCwd) return;
    const myGen = ++gen;
    const reqCwd = currentCwd;
    let res;
    try {
      res = await api.aiList(reqCwd);
    } catch {
      res = [];
    }
    if (myGen !== gen || reqCwd !== currentCwd) return;
    items = Array.isArray(res) ? res : [];
    renderList();
  }

  function buildDom() {
    $head = document.createElement('div');
    $head.className = 'ais-head';

    $chevron = icon('chevron', 'ais-chevron');

    const label = document.createElement('span');
    label.className = 'ais-label';
    label.textContent = 'AI OTURUMLARI';

    $count = document.createElement('span');
    $count.className = 'ais-count';
    $count.textContent = '0';

    const refreshBtn = document.createElement('button');
    refreshBtn.className = 'ais-btn';
    refreshBtn.type = 'button';
    refreshBtn.title = 'Yenile';
    refreshBtn.append(icon('refresh'));
    refreshBtn.onclick = (e) => {
      e.stopPropagation();
      refresh();
    };

    $head.onclick = () => {
      collapsed = !collapsed;
      saveCollapsed(collapsed);
      applyCollapsed();
      if (!collapsed) refresh();
    };

    $head.append($chevron, label, $count, refreshBtn);

    $list = document.createElement('div');
    $list.className = 'ais-list';

    $root.replaceChildren($head, $list);
    applyCollapsed();
  }

  return {
    init() {
      if (initialized) return;
      $root = document.getElementById('ai-sessions');
      $explorer = document.getElementById('explorer');
      if (!$root) return;
      initialized = true;
      collapsed = loadCollapsed();
      buildDom();

      addEventListener('focus', () => {
        if (isSidebarVisible()) refresh();
      });

      if ($explorer) {
        const mo = new MutationObserver(() => {
          if (isSidebarVisible()) refresh();
        });
        mo.observe($explorer, { attributes: true, attributeFilter: ['hidden'] });
      }

      pollTimer = setInterval(() => {
        if (isSidebarVisible()) refresh();
      }, POLL_MS);
    },

    follow(cwd) {
      if (!cwd || cwd === currentCwd) return;
      currentCwd = cwd;
      if (initialized) refresh();
    },
  };
})();
