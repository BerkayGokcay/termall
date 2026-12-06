// Command palette (Ctrl+Shift+P). Loaded before renderer.js. Contract: palette.open()
const palette = (() => {
  const PREFIX = { '>': 'cmd', '@': 'pane', '#': 'ai', '!': 'snip' };
  const SECTIONS = [
    { key: 'tab', title: 'Sekmeler' },
    { key: 'pane', title: 'Paneller' },
    { key: 'cmd', title: 'Komutlar' },
    { key: 'ai', title: 'AI oturumları' },
    { key: 'snip', title: 'Snippetler' },
  ];
  const SNIPPET_HINT = 'Snippet ekle: %APPDATA%\\terminal-app\\snippets.json';

  let $overlay, $input, $list;
  let items = [], shown = [], activeIdx = 0, isOpen = false, gen = 0;

  const fold = s => s.toLocaleLowerCase('tr');

  function fuzzy(query, text) {
    if (!query) return { score: 0, idx: [] };
    const q = fold(query), t = fold(text), idx = [];
    let qi = 0, score = 0, prev = -2;
    for (let ti = 0; ti < t.length && qi < q.length; ti++) {
      if (t[ti] !== q[qi]) continue;
      idx.push(ti);
      if (ti === prev + 1) score += 12;
      if (ti === 0 || /[\s/\\\-_:·.(]/.test(text[ti - 1])) score += 8;
      if (ti === 0) score += 6;
      score += 1;
      prev = ti;
      qi++;
    }
    return qi < q.length ? null : { score: score - (idx[idx.length - 1] - idx[0]) * 0.25 - text.length * 0.05, idx };
  }

  function highlight(text, indices) {
    const frag = document.createDocumentFragment();
    if (!indices?.length) { frag.append(text); return frag; }
    const set = new Set(indices);
    let i = 0;
    while (i < text.length) {
      const hit = set.has(i);
      let j = i + 1;
      while (j < text.length && set.has(j) === hit) j++;
      if (hit) { const m = document.createElement('mark'); m.className = 'pal-hl'; m.textContent = text.slice(i, j); frag.append(m); }
      else frag.append(text.slice(i, j));
      i = j;
    }
    return frag;
  }

  function relTime(mtime) {
    if (typeof mtime !== 'number' || !Number.isFinite(mtime)) return '';
    const s = Math.max(0, Math.floor((Date.now() - mtime) / 1000));
    if (s < 60) return 'az önce';
    const m = Math.floor(s / 60);
    if (m < 60) return `${m} dk`;
    const h = Math.floor(m / 60);
    if (h < 24) return `${h} sa`;
    const d = Math.floor(h / 24);
    return d === 1 ? 'dün' : `${d} gün`;
  }

  function findAiPane(sessionId) {
    if (!sessionId) return null;
    for (const t of layout.tabs) {
      for (const id of tree.ids(t.root)) {
        if (tree.find(t.root, id)?.ai?.id === sessionId) return id;
      }
    }
    return null;
  }

  function collectSync() {
    const out = [];
    for (const t of visualTabs()) {
      const ids = tree.ids(t.root), grp = groupOf(t)?.name;
      const att = ids.some(id => panes.get(id)?.attention);
      out.push({
        sec: 'tab',
        label: tabTitle(t),
        sub: [grp, ids.length > 1 ? `${ids.length} panel` : ''].filter(Boolean).join(' · '),
        badge: att ? { text: 'bekliyor', cls: 'warn' } : (t === layout.tabs[layout.active] ? { text: 'aktif', cls: 'muted' } : null),
        search: `${tabTitle(t)} ${grp || ''}`,
        run: () => activate(t),
      });
    }

    const paneItems = [];
    for (const t of layout.tabs) {
      for (const id of tree.ids(t.root)) {
        const node = tree.find(t.root, id);
        if (!node) continue;
        const att = Boolean(panes.get(id)?.attention);
        const aiText = node.ai?.cli ? node.ai.cli + (node.ai.running ? ' çalışıyor' : '') : '';
        const title = paneTitle(node);
        paneItems.push({
          sec: 'pane',
          label: title,
          sub: [node.lastCmd, aiText].filter(Boolean).join(' · '),
          attention: att,
          badge: att ? { text: 'bekliyor', cls: 'warn' } : (node.ai?.running ? { text: node.ai.cli, cls: 'ai' } : null),
          search: `${title} ${node.lastCmd || ''} ${aiText} ${att ? 'bekliyor' : ''}`,
          run: () => cmds.focusPane(id),
        });
      }
    }
    paneItems.sort((a, b) => Number(b.attention) - Number(a.attention));
    out.push(...paneItems);

    for (const c of commandList) {
      out.push({ sec: 'cmd', label: c.label, key: c.key || '', search: `${c.label} ${c.key || ''}`, run: c.run });
    }
    return out;
  }

  async function loadAsync(myGen, cwd) {
    const [aiRes, snipRes] = await Promise.all([
      cwd ? api.aiList(cwd).catch(() => []) : Promise.resolve([]),
      api.snippets().catch(() => []),
    ]);
    if (!isOpen || myGen !== gen) return;

    for (const s of (Array.isArray(aiRes) ? aiRes : [])) {
      const title = s.title || '(başlıksız)';
      const openId = findAiPane(s.id);
      items.push({
        sec: 'ai',
        label: title,
        sub: [s.cli, s.id?.slice(0, 8), relTime(s.mtime)].filter(Boolean).join(' · '),
        badge: openId ? { text: 'açık', cls: 'ai' } : null,
        search: `${title} ${s.cli} ${s.id || ''}`,
        run: () => { const liveId = findAiPane(s.id); if (liveId) cmds.focusPane(liveId); else openAiSession(s.cli, s.id, cwd); },
      });
    }

    const snips = Array.isArray(snipRes) ? snipRes : [];
    if (snips.length) {
      for (const sn of snips) {
        const name = sn.name || sn.text || '';
        const preview = (sn.text || '').replace(/\s+/g, ' ').trim();
        items.push({
          sec: 'snip',
          label: name,
          sub: preview !== name ? preview : '',
          monoSub: true,
          search: `${name} ${preview}`,
          run: () => { if (sn.text) panes.get(focused)?.term.paste(sn.text); },
        });
      }
    } else {
      items.push({ sec: 'snip', label: SNIPPET_HINT, hint: true, search: SNIPPET_HINT, run: () => {} });
    }
    renderList();
  }

  function buildDom() {
    $overlay = document.createElement('div');
    $overlay.id = 'palette-overlay';
    $overlay.hidden = true;

    const box = document.createElement('div');
    box.className = 'pal-box';
    const head = document.createElement('div');
    head.className = 'pal-head';

    $input = document.createElement('input');
    Object.assign($input, { type: 'text', className: 'pal-input', spellcheck: false, placeholder: 'Ara… (> komutlar, @ paneller, # AI, ! snippet)' });

    const closeBtn = document.createElement('button');
    Object.assign(closeBtn, { type: 'button', className: 'pal-close', title: 'Kapat (Esc)', innerHTML: theme.icons.close, onclick: () => close(true) });

    head.append($input, closeBtn);
    $list = document.createElement('div');
    $list.className = 'pal-list';
    box.append(head, $list);
    $overlay.append(box);
    document.body.append($overlay);

    $overlay.addEventListener('mousedown', e => { if (e.target === $overlay) { e.preventDefault(); close(true); } });
    for (const ev of ['keydown', 'keyup', 'keypress', 'contextmenu']) $overlay.addEventListener(ev, e => e.stopPropagation());
    $input.addEventListener('input', () => { activeIdx = 0; renderList(); });
    $overlay.addEventListener('keydown', onKeyDown);
  }

  function onKeyDown(e) {
    if (e.key === 'Escape' || (e.ctrlKey && e.shiftKey && e.code === 'KeyP')) { e.preventDefault(); return close(true); }
    if (e.key === 'Enter') { e.preventDefault(); return runActive(); }
    if (!shown.length) return;
    if (e.key === 'ArrowDown') { e.preventDefault(); move(1); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); }
    else if (e.key === 'PageDown') { e.preventDefault(); move(8, true); }
    else if (e.key === 'PageUp') { e.preventDefault(); move(-8, true); }
  }

  function move(delta, clamp = false) {
    activeIdx = clamp ? Math.max(0, Math.min(shown.length - 1, activeIdx + delta)) : (activeIdx + delta + shown.length) % shown.length;
    updateActive();
  }

  function updateActive() {
    const rows = $list.querySelectorAll('.pal-row');
    rows.forEach((r, i) => r.classList.toggle('active', i === activeIdx));
    rows[activeIdx]?.scrollIntoView({ block: 'nearest' });
  }

  function runActive() {
    const entry = shown[activeIdx];
    close(true);
    entry?.item.run();
  }

  function renderList() {
    const raw = $input.value.trimStart();
    const filterSec = PREFIX[raw[0]] || null;
    const q = (filterSec ? raw.slice(1) : raw).trim();
    const groups = new Map(SECTIONS.map(s => [s.key, []]));

    for (const item of items) {
      if (filterSec && item.sec !== filterSec) continue;
      if (!q) { groups.get(item.sec).push({ item, score: 0, idx: [] }); continue; }
      const mL = fuzzy(q, item.label), m = mL || fuzzy(q, item.search);
      if (m) groups.get(item.sec).push({ item, score: mL ? m.score + 20 : m.score, idx: mL ? mL.idx : [] });
    }

    const secs = SECTIONS.filter(s => groups.get(s.key).length);
    if (q) {
      for (const s of secs) groups.get(s.key).sort((a, b) => b.score - a.score);
      secs.sort((a, b) => groups.get(b.key)[0].score - groups.get(a.key)[0].score);
    }

    shown = [];
    const frag = document.createDocumentFragment();
    for (const s of secs) {
      const hdr = document.createElement('div');
      hdr.className = 'pal-group';
      hdr.textContent = s.title;
      frag.append(hdr);

      for (const entry of groups.get(s.key)) {
        const idx = shown.length;
        shown.push(entry);
        const { item } = entry;
        const row = document.createElement('div');
        row.className = 'pal-row' + (item.hint ? ' pal-hint' : '');

        const main = document.createElement('div');
        main.className = 'pal-main';
        const label = document.createElement('span');
        label.className = 'pal-label';
        label.append(highlight(item.label, entry.idx));
        main.append(label);
        if (item.sub) {
          const sub = document.createElement('span');
          sub.className = 'pal-sub' + (item.monoSub ? ' mono' : '');
          sub.textContent = item.sub;
          main.append(sub);
        }
        row.append(main);
        if (item.badge) { const b = document.createElement('span'); b.className = 'pal-badge ' + item.badge.cls; b.textContent = item.badge.text; row.append(b); }
        if (item.key) { const k = document.createElement('kbd'); k.className = 'pal-kbd'; k.textContent = item.key; row.append(k); }

        row.onmouseenter = () => { activeIdx = idx; updateActive(); };
        row.onmousedown = e => { e.preventDefault(); activeIdx = idx; runActive(); };
        frag.append(row);
      }
    }

    if (!shown.length) {
      const empty = document.createElement('div');
      empty.className = 'pal-empty';
      empty.textContent = 'Sonuç bulunamadı';
      frag.append(empty);
    }
    activeIdx = Math.min(activeIdx, Math.max(0, shown.length - 1));
    $list.replaceChildren(frag);
    updateActive();
  }

  function close(refocus) {
    if (!isOpen) return;
    isOpen = false;
    $overlay.hidden = true;
    if (refocus) panes.get(focused)?.term.focus();
  }

  return {
    open() {
      if (!$overlay) buildDom();
      isOpen = true;
      const myGen = ++gen;
      $input.value = '';
      activeIdx = 0;
      items = collectSync();
      $overlay.hidden = false;
      renderList();
      $input.focus();
      loadAsync(myGen, panes.get(focused)?.node.cwd);
    },
  };
})();
