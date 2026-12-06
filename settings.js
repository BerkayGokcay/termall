// Appearance ("Görünüm") settings manager and modal panel.
// Depends on global `themes` (from themes.js). Loaded before renderer.js.
const settings = (() => {
  const DEFAULTS = Object.freeze({
    theme: 'night',
    fontFamily: "'Cascadia Code', 'Cascadia Mono', Consolas, monospace",
    fontSize: 14,
    lineHeight: 1.0,
    foreground: null,
    accent: null,
    cursorStyle: 'block',
    cursorBlink: false,
    scrollback: 10000, // lines kept per terminal: the main per-terminal memory cost
    gpu: false, // hardware acceleration; off saves ~85 MB (GPU process), read by main at startup
  });
  const SCROLLBACK_STEPS = [2000, 5000, 10000, 20000, 50000];

  const FONT_CANDIDATES = [
    'Cascadia Code',
    'Cascadia Mono',
    'Consolas',
    'JetBrains Mono',
    'Fira Code',
    'Source Code Pro',
    'Hack',
    'Ubuntu Mono',
    'DejaVu Sans Mono',
    'Menlo',
  ];

  const CURSOR_STYLES = [
    { value: 'block', label: 'Blok' },
    { value: 'bar', label: 'Çizgi' },
    { value: 'underline', label: 'Alt çizgi' },
  ];

  const HEX_RE = /^#[0-9a-fA-F]{6}$/;

  let hooks = { get: null, save: null, applyTerm: null, applyWindow: null };
  let state = { ...DEFAULTS };
  let isOpen = false;
  let prevFocus = null;
  let installedFonts = null;

  // DOM refs
  let $overlay, $card, $themeGrid, $fontSelect, $sizeRange, $sizeNum;
  let $lhRange, $lhNum, $fgColor, $fgReset, $accColor, $accReset;
  let $cursorGroup, $blinkCheck, $sbSelect, $gpuCheck;

  function themeMap() {
    return typeof themes === 'object' && themes ? themes : {};
  }

  function resolveTheme(id) {
    const map = themeMap();
    return map[id] || map.night || Object.values(map)[0] || null;
  }

  function clamp(num, min, max, fallback) {
    const n = Number(num);
    if (!Number.isFinite(n)) return fallback;
    return Math.min(max, Math.max(min, n));
  }

  function normalize(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const map = themeMap();
    const themeId = typeof src.theme === 'string' && map[src.theme] ? src.theme : DEFAULTS.theme;
    const fontFamily =
      typeof src.fontFamily === 'string' && src.fontFamily.trim()
        ? src.fontFamily.trim()
        : DEFAULTS.fontFamily;
    const fontSize = Math.round(clamp(src.fontSize, 8, 32, DEFAULTS.fontSize));
    const lineHeight = Math.round(clamp(src.lineHeight, 1.0, 1.6, DEFAULTS.lineHeight) * 100) / 100;
    const foreground = typeof src.foreground === 'string' && HEX_RE.test(src.foreground) ? src.foreground.toLowerCase() : null;
    const accent = typeof src.accent === 'string' && HEX_RE.test(src.accent) ? src.accent.toLowerCase() : null;
    const cursorStyle = ['block', 'bar', 'underline'].includes(src.cursorStyle)
      ? src.cursorStyle
      : DEFAULTS.cursorStyle;
    const cursorBlink = typeof src.cursorBlink === 'boolean' ? src.cursorBlink : DEFAULTS.cursorBlink;
    const scrollback = SCROLLBACK_STEPS.includes(src.scrollback) ? src.scrollback : DEFAULTS.scrollback;
    const gpu = typeof src.gpu === 'boolean' ? src.gpu : DEFAULTS.gpu;

    return {
      theme: themeId,
      fontFamily,
      fontSize,
      lineHeight,
      foreground,
      accent,
      cursorStyle,
      cursorBlink,
      scrollback,
      gpu,
    };
  }

  function hexToRgba(hex, alpha) {
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }

  function buildTermOptions() {
    const t = resolveTheme(state.theme);
    const xtermTheme = t ? { ...t.xterm } : {};
    if (state.foreground) xtermTheme.foreground = state.foreground;
    if (state.accent) xtermTheme.cursor = state.accent;
    return {
      theme: xtermTheme,
      fontFamily: state.fontFamily,
      fontSize: state.fontSize,
      lineHeight: state.lineHeight,
      cursorStyle: state.cursorStyle,
      cursorBlink: state.cursorBlink,
      scrollback: state.scrollback,
    };
  }

  function applyAll() {
    const t = resolveTheme(state.theme);
    if (t && typeof document !== 'undefined' && document.documentElement) {
      const rootStyle = document.documentElement.style;
      for (const [key, val] of Object.entries(t.ui)) {
        rootStyle.setProperty(`--${key}`, val);
      }
      if (state.accent) {
        rootStyle.setProperty('--accent', state.accent);
        rootStyle.setProperty('--accent-soft', hexToRgba(state.accent, 0.16));
        rootStyle.setProperty('--accent-ring', hexToRgba(state.accent, 0.3));
      }
      if (state.foreground) {
        rootStyle.setProperty('--text-primary', state.foreground);
      }
    }

    if (typeof hooks.applyTerm === 'function') {
      hooks.applyTerm(buildTermOptions());
    }
    if (t && typeof hooks.applyWindow === 'function') {
      hooks.applyWindow({ ...t.window });
    }
  }

  function commit(patch) {
    state = normalize({ ...state, ...patch });
    applyAll();
    if (isOpen) syncControls();
    if (typeof hooks.save === 'function') {
      hooks.save({ ...state });
    }
  }

  // Reliable local font detection via canvas glyph width comparison against generic bases.
  function detectInstalledFonts() {
    if (installedFonts) return installedFonts;
    const found = [];
    let ctx = null;
    try {
      const canvas = document.createElement('canvas');
      ctx = canvas.getContext('2d');
    } catch {
      ctx = null;
    }

    if (!ctx) {
      installedFonts = ['Consolas', 'monospace'];
      return installedFonts;
    }

    const sample = 'mmmmmmmmmmlli10OQWM@#$%^&*()[]{}';
    const bases = ['monospace', 'sans-serif', 'serif'];
    const baseWidths = {};
    for (const base of bases) {
      ctx.font = `72px ${base}`;
      baseWidths[base] = ctx.measureText(sample).width;
    }

    for (const name of FONT_CANDIDATES) {
      let available = false;
      for (const base of bases) {
        ctx.font = `72px "${name}", ${base}`;
        if (ctx.measureText(sample).width !== baseWidths[base]) {
          available = true;
          break;
        }
      }
      if (available) found.push(name);
    }

    found.push('monospace');
    installedFonts = found;
    return installedFonts;
  }

  function fontStackFor(name) {
    if (name === 'monospace') return 'monospace';
    if (name === 'Cascadia Code') return DEFAULTS.fontFamily;
    const safe = /\s/.test(name) ? `'${name}'` : name;
    return `${safe}, monospace`;
  }

  function primaryFontName(stack) {
    if (!stack) return 'monospace';
    const first = stack.split(',')[0].trim().replace(/^['"]|['"]$/g, '');
    return first || 'monospace';
  }

  function createCloseSvg() {
    const ns = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(ns, 'svg');
    svg.setAttribute('viewBox', '0 0 16 16');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.6');
    svg.setAttribute('stroke-linecap', 'round');
    const path = document.createElementNS(ns, 'path');
    path.setAttribute('d', 'M4.25 4.25l7.5 7.5M11.75 4.25l-7.5 7.5');
    svg.appendChild(path);
    return svg;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function buildThemeCards() {
    const frag = document.createDocumentFragment();
    for (const [id, t] of Object.entries(themeMap())) {
      const card = el('button', 'st-theme-card');
      card.type = 'button';
      card.dataset.themeId = id;
      card.setAttribute('role', 'radio');
      card.setAttribute('aria-checked', 'false');

      const preview = el('div', 'st-theme-preview');
      preview.style.background = t.ui['bg-pane'];
      preview.style.borderColor = t.ui['border'];

      const bar = el('div', 'st-prev-bar');
      bar.style.background = t.ui['bg-head'];
      bar.style.borderBottomColor = t.ui['border'];

      const dot = el('span', 'st-prev-dot');
      dot.style.background = t.ui['accent'];
      const barTitle = el('span', 'st-prev-title', 'termall');
      barTitle.style.color = t.ui['text-muted'];
      bar.append(dot, barTitle);

      const line = el('div', 'st-prev-line');
      const pDir = el('span', '', '~ ');
      pDir.style.color = t.xterm.blue;
      const pBranch = el('span', '', 'main ');
      pBranch.style.color = t.ui['branch'];
      const pSym = el('span', '', '$ ');
      pSym.style.color = t.xterm.green;
      const pCmd = el('span', '', 'ls');
      pCmd.style.color = t.xterm.foreground;
      const pCur = el('span', 'st-prev-cursor');
      pCur.style.background = t.xterm.cursor;
      line.append(pDir, pBranch, pSym, pCmd, pCur);

      preview.append(bar, line);

      const labelRow = el('div', 'st-theme-meta');
      const accentDot = el('span', 'st-theme-accent');
      accentDot.style.background = t.ui['accent'];
      const name = el('span', 'st-theme-name', t.name);
      labelRow.append(accentDot, name);

      card.append(preview, labelRow);
      card.addEventListener('click', () => commit({ theme: id }));
      frag.appendChild(card);
    }
    $themeGrid.replaceChildren(frag);
  }

  function populateFontSelect() {
    const fonts = detectInstalledFonts();
    const frag = document.createDocumentFragment();
    for (const name of fonts) {
      const opt = document.createElement('option');
      opt.value = fontStackFor(name);
      opt.textContent = name === 'monospace' ? 'Varsayılan (monospace)' : name;
      opt.dataset.fontName = name;
      frag.appendChild(opt);
    }
    $fontSelect.replaceChildren(frag);
  }

  function buildDom() {
    $overlay = el('div');
    $overlay.id = 'settings-overlay';
    $overlay.hidden = true;

    $card = el('div', 'st-card');
    $card.setAttribute('role', 'dialog');
    $card.setAttribute('aria-modal', 'true');
    $card.setAttribute('aria-labelledby', 'st-title');
    $card.tabIndex = -1;

    // Header
    const head = el('div', 'st-head');
    const title = el('h2', 'st-title', 'Görünüm');
    title.id = 'st-title';
    const closeBtn = el('button', 'st-close');
    closeBtn.type = 'button';
    closeBtn.title = 'Kapat (Esc)';
    closeBtn.setAttribute('aria-label', 'Kapat');
    closeBtn.appendChild(createCloseSvg());
    closeBtn.addEventListener('click', () => close());
    head.append(title, closeBtn);

    // Body
    const body = el('div', 'st-body');

    // 1. Theme section
    const secTheme = el('section', 'st-section');
    secTheme.appendChild(el('div', 'st-label', 'Tema'));
    $themeGrid = el('div', 'st-theme-grid');
    $themeGrid.setAttribute('role', 'radiogroup');
    $themeGrid.setAttribute('aria-label', 'Tema');
    buildThemeCards();
    secTheme.appendChild($themeGrid);

    // 2. Typography section
    const secType = el('section', 'st-section');

    const rowFont = el('div', 'st-row');
    const lblFont = el('label', 'st-row-label', 'Yazı tipi');
    lblFont.htmlFor = 'st-font-select';
    $fontSelect = el('select', 'st-select');
    $fontSelect.id = 'st-font-select';
    populateFontSelect();
    $fontSelect.addEventListener('change', () => commit({ fontFamily: $fontSelect.value }));
    rowFont.append(lblFont, $fontSelect);

    const rowSize = el('div', 'st-row');
    const lblSize = el('label', 'st-row-label', 'Punto');
    lblSize.htmlFor = 'st-size-range';
    const sizeCtrl = el('div', 'st-range-wrap');
    $sizeRange = el('input', 'st-range');
    $sizeRange.id = 'st-size-range';
    $sizeRange.type = 'range';
    $sizeRange.min = '8';
    $sizeRange.max = '32';
    $sizeRange.step = '1';
    $sizeNum = el('input', 'st-num');
    $sizeNum.type = 'number';
    $sizeNum.min = '8';
    $sizeNum.max = '32';
    $sizeNum.step = '1';
    $sizeNum.setAttribute('aria-label', 'Punto değeri');
    $sizeRange.addEventListener('input', () => commit({ fontSize: Number($sizeRange.value) }));
    $sizeNum.addEventListener('change', () => commit({ fontSize: Number($sizeNum.value) }));
    sizeCtrl.append($sizeRange, $sizeNum);
    rowSize.append(lblSize, sizeCtrl);

    const rowLh = el('div', 'st-row');
    const lblLh = el('label', 'st-row-label', 'Satır aralığı');
    lblLh.htmlFor = 'st-lh-range';
    const lhCtrl = el('div', 'st-range-wrap');
    $lhRange = el('input', 'st-range');
    $lhRange.id = 'st-lh-range';
    $lhRange.type = 'range';
    $lhRange.min = '1.0';
    $lhRange.max = '1.6';
    $lhRange.step = '0.05';
    $lhNum = el('input', 'st-num');
    $lhNum.type = 'number';
    $lhNum.min = '1.0';
    $lhNum.max = '1.6';
    $lhNum.step = '0.05';
    $lhNum.setAttribute('aria-label', 'Satır aralığı değeri');
    $lhRange.addEventListener('input', () => commit({ lineHeight: Number($lhRange.value) }));
    $lhNum.addEventListener('change', () => commit({ lineHeight: Number($lhNum.value) }));
    lhCtrl.append($lhRange, $lhNum);
    rowLh.append(lblLh, lhCtrl);

    secType.append(rowFont, rowSize, rowLh);

    // 3. Colors section
    const secColors = el('section', 'st-section');

    const rowFg = el('div', 'st-row');
    const lblFg = el('label', 'st-row-label', 'Yazı rengi');
    lblFg.htmlFor = 'st-fg-color';
    const fgCtrl = el('div', 'st-color-wrap');
    $fgColor = el('input', 'st-color');
    $fgColor.id = 'st-fg-color';
    $fgColor.type = 'color';
    $fgReset = el('button', 'st-btn-ghost', 'Temadan');
    $fgReset.type = 'button';
    $fgColor.addEventListener('input', () => commit({ foreground: $fgColor.value }));
    $fgReset.addEventListener('click', () => commit({ foreground: null }));
    fgCtrl.append($fgColor, $fgReset);
    rowFg.append(lblFg, fgCtrl);

    const rowAcc = el('div', 'st-row');
    const lblAcc = el('label', 'st-row-label', 'Vurgu rengi');
    lblAcc.htmlFor = 'st-acc-color';
    const accCtrl = el('div', 'st-color-wrap');
    $accColor = el('input', 'st-color');
    $accColor.id = 'st-acc-color';
    $accColor.type = 'color';
    $accReset = el('button', 'st-btn-ghost', 'Temadan');
    $accReset.type = 'button';
    $accColor.addEventListener('input', () => commit({ accent: $accColor.value }));
    $accReset.addEventListener('click', () => commit({ accent: null }));
    accCtrl.append($accColor, $accReset);
    rowAcc.append(lblAcc, accCtrl);

    secColors.append(rowFg, rowAcc);

    // 4. Cursor section
    const secCursor = el('section', 'st-section');

    const rowCursor = el('div', 'st-row');
    rowCursor.appendChild(el('span', 'st-row-label', 'İmleç'));
    $cursorGroup = el('div', 'st-seg');
    $cursorGroup.setAttribute('role', 'radiogroup');
    $cursorGroup.setAttribute('aria-label', 'İmleç stili');
    for (const c of CURSOR_STYLES) {
      const btn = el('button', 'st-seg-btn', c.label);
      btn.type = 'button';
      btn.dataset.cursor = c.value;
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', 'false');
      btn.addEventListener('click', () => commit({ cursorStyle: c.value }));
      $cursorGroup.appendChild(btn);
    }
    rowCursor.appendChild($cursorGroup);

    const rowBlink = el('div', 'st-row');
    rowBlink.appendChild(el('span', 'st-row-label', ''));
    const blinkLabel = el('label', 'st-check-wrap');
    $blinkCheck = el('input', 'st-check');
    $blinkCheck.type = 'checkbox';
    $blinkCheck.addEventListener('change', () => commit({ cursorBlink: $blinkCheck.checked }));
    blinkLabel.append($blinkCheck, el('span', '', 'Yanıp sönsün'));
    rowBlink.appendChild(blinkLabel);

    secCursor.append(rowCursor, rowBlink);

    // Performance: scrollback (live) + hardware acceleration (needs a restart; main reads it at startup).
    const secPerf = el('section', 'st-section');
    const rowSb = el('div', 'st-row');
    rowSb.appendChild(el('span', 'st-row-label', 'Geri kaydırma'));
    $sbSelect = el('select', 'st-select');
    $sbSelect.setAttribute('aria-label', 'Terminal başına saklanan satır');
    for (const n of SCROLLBACK_STEPS) {
      const o = el('option', '', n.toLocaleString('tr') + ' satır' + (n === DEFAULTS.scrollback ? ' (varsayılan)' : ''));
      o.value = String(n);
      $sbSelect.appendChild(o);
    }
    $sbSelect.title = 'Her terminalin hafızada tuttuğu çıktı. Az satır = daha az bellek.';
    $sbSelect.addEventListener('change', () => commit({ scrollback: Number($sbSelect.value) }));
    rowSb.appendChild($sbSelect);
    const rowGpu = el('div', 'st-row');
    rowGpu.appendChild(el('span', 'st-row-label', ''));
    const gpuLabel = el('label', 'st-check-wrap');
    $gpuCheck = el('input', 'st-check');
    $gpuCheck.type = 'checkbox';
    $gpuCheck.addEventListener('change', () => commit({ gpu: $gpuCheck.checked }));
    gpuLabel.append($gpuCheck, el('span', '', 'Donanım hızlandırma (yeniden başlatınca)'));
    gpuLabel.title = 'Kapalı: ~85 MB daha az bellek. Açık: çok yoğun çıktıda biraz daha az işlemci.';
    rowGpu.appendChild(gpuLabel);
    secPerf.append(el('div', 'st-label', 'Performans'), rowSb, rowGpu);

    body.append(secTheme, secType, secColors, secCursor, secPerf);

    // Footer
    const foot = el('div', 'st-foot');
    const resetAllBtn = el('button', 'st-btn-reset', 'Varsayılanlara dön');
    resetAllBtn.type = 'button';
    resetAllBtn.addEventListener('click', () => commit({ ...DEFAULTS }));
    foot.appendChild(resetAllBtn);

    $card.append(head, body, foot);
    $overlay.appendChild($card);
    document.body.appendChild($overlay);

    // Click outside closes
    $overlay.addEventListener('mousedown', (e) => {
      if (e.target === $overlay) {
        e.preventDefault();
        close();
      }
    });

    // Isolate keyboard & context events inside the panel; Esc closes only when focus is inside.
    for (const ev of ['keyup', 'keypress', 'contextmenu']) {
      $overlay.addEventListener(ev, (e) => e.stopPropagation());
    }
    $overlay.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape' && $overlay.contains(document.activeElement)) {
        e.preventDefault();
        close();
      }
    });
  }

  function syncFontSelect() {
    const opts = Array.from($fontSelect.options);
    let match = opts.find((o) => o.value === state.fontFamily);
    if (!match) {
      const wanted = primaryFontName(state.fontFamily).toLowerCase();
      match = opts.find((o) => (o.dataset.fontName || '').toLowerCase() === wanted);
    }
    if (!match) {
      // Try matching any font listed in the stack
      const parts = state.fontFamily.split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '').toLowerCase());
      for (const p of parts) {
        match = opts.find((o) => (o.dataset.fontName || '').toLowerCase() === p);
        if (match) break;
      }
    }
    if (match) {
      $fontSelect.value = match.value;
    } else if (opts.length) {
      $fontSelect.selectedIndex = opts.length - 1;
    }
  }

  function syncControls() {
    if (!$overlay) return;
    const t = resolveTheme(state.theme);

    for (const card of $themeGrid.querySelectorAll('.st-theme-card')) {
      const active = card.dataset.themeId === state.theme;
      card.classList.toggle('active', active);
      card.setAttribute('aria-checked', String(active));
    }

    syncFontSelect();

    $sizeRange.value = String(state.fontSize);
    $sizeNum.value = String(state.fontSize);

    $lhRange.value = String(state.lineHeight);
    $lhNum.value = state.lineHeight.toFixed(2).replace(/0$/, '');

    const resolvedFg = state.foreground || (t ? t.xterm.foreground : '#e2e8f0');
    const resolvedAcc = state.accent || (t ? t.ui.accent : '#5b9cf6');
    $fgColor.value = HEX_RE.test(resolvedFg) ? resolvedFg : '#e2e8f0';
    $fgReset.disabled = !state.foreground;
    $accColor.value = HEX_RE.test(resolvedAcc) ? resolvedAcc : '#5b9cf6';
    $accReset.disabled = !state.accent;

    for (const btn of $cursorGroup.querySelectorAll('.st-seg-btn')) {
      const active = btn.dataset.cursor === state.cursorStyle;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-checked', String(active));
    }
    $blinkCheck.checked = state.cursorBlink;
    $sbSelect.value = String(state.scrollback);
    $gpuCheck.checked = state.gpu;
  }

  function open() {
    if (!$overlay) buildDom();
    if (isOpen) {
      $card.focus();
      return;
    }
    prevFocus = document.activeElement;
    isOpen = true;
    syncControls();
    $overlay.hidden = false;
    const activeCard = $themeGrid.querySelector('.st-theme-card.active');
    (activeCard || $card).focus();
  }

  function close() {
    if (!isOpen) return;
    isOpen = false;
    $overlay.hidden = true;
    if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) {
      prevFocus.focus();
    }
    prevFocus = null;
  }

  function toggle() {
    if (isOpen) close();
    else open();
  }

  function init(opts = {}) {
    hooks = {
      get: typeof opts.get === 'function' ? opts.get : null,
      save: typeof opts.save === 'function' ? opts.save : null,
      applyTerm: typeof opts.applyTerm === 'function' ? opts.applyTerm : null,
      applyWindow: typeof opts.applyWindow === 'function' ? opts.applyWindow : null,
    };
    const initial = hooks.get ? hooks.get() : {};
    state = normalize(initial);
    applyAll();
  }

  return {
    init,
    open,
    close,
    toggle,
    termOptions: buildTermOptions,
    current: () => ({ ...state }),
    set: commit, // apply + save a partial change (e.g. Ctrl+wheel font size)
  };
})();
