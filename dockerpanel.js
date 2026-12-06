// Docker management panel (renderer) — supports docked sidebar and modal modes.
// Exposes global `dockerPanel` with init({ api, openTerminal, dockHost, onDockChange }),
// open(), close(), toggle(), isOpen(), mode(), setMode(m).
const dockerPanel = (() => {
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const INTERVAL_STORAGE_KEY = 'termall.docker.interval';
  const MODE_STORAGE_KEY = 'termall.docker.mode';
  const VIEW_STORAGE_KEY = 'termall.docker.view';
  const VALID_MODES = new Set(['dock', 'modal']);
  const CONTAINER_FILTERS = [
    { value: 'all', label: 'Tümü' },
    { value: 'running', label: 'Çalışan' },
    { value: 'stopped', label: 'Durmuş' },
    { value: 'paused', label: 'Duraklatılmış' },
  ];
  const CONTAINER_SORTS = [
    { value: 'name', label: 'Ada göre (A→Z)' },
    { value: 'newest', label: 'En yeni' },
    { value: 'oldest', label: 'En eski' },
    { value: 'cpu', label: 'CPU (yüksek→düşük)' },
    { value: 'mem', label: 'Bellek (yüksek→düşük)' },
  ];
  const IMAGE_FILTERS = [
    { value: 'all', label: 'Tümü' },
    { value: 'inUse', label: 'Kullanımda' },
    { value: 'unused', label: 'Kullanılmıyor' },
    { value: 'dangling', label: 'Etiketsiz' },
  ];
  const IMAGE_SORTS = [
    { value: 'newest', label: 'En yeni' },
    { value: 'oldest', label: 'En eski' },
    { value: 'size', label: 'Boyut (büyük→küçük)' },
    { value: 'name', label: 'Ada göre' },
  ];
  const VALID_CONTAINER_FILTERS = new Set(CONTAINER_FILTERS.map((o) => o.value));
  const VALID_CONTAINER_SORTS = new Set(CONTAINER_SORTS.map((o) => o.value));
  const VALID_IMAGE_FILTERS = new Set(IMAGE_FILTERS.map((o) => o.value));
  const VALID_IMAGE_SORTS = new Set(IMAGE_SORTS.map((o) => o.value));

  const BYTE_UNITS = Object.freeze({
    b: 1,
    kb: 1000,
    k: 1000,
    kib: 1024,
    mb: 1000 ** 2,
    m: 1000 ** 2,
    mib: 1024 ** 2,
    gb: 1000 ** 3,
    g: 1000 ** 3,
    gib: 1024 ** 3,
    tb: 1000 ** 4,
    t: 1000 ** 4,
    tib: 1024 ** 4,
    pb: 1000 ** 5,
    p: 1000 ** 5,
    pib: 1024 ** 5,
  });

  const DOCKER_DATE_RE =
    /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})(?:\s+\S+)?$/i;

  const AUTO_INTERVALS = [
    { ms: 0, label: 'Kapalı' },
    { ms: 5000, label: '5 sn' },
    { ms: 10000, label: '10 sn' },
    { ms: 30000, label: '30 sn' },
    { ms: 60000, label: '1 dk' },
  ];
  const VALID_INTERVAL_SET = new Set(AUTO_INTERVALS.map((o) => o.ms));

  let hooks = { api: null, openTerminal: null, dockHost: null, onDockChange: null };
  let currentMode = loadMode();
  let opened = false;
  let mountedInDock = false;
  let prevFocus = null;

  let activeTab = 'containers'; // 'containers' | 'images'
  let filterText = '';
  let viewState = loadViewState();
  let engineStatus = null; // null | { ok: true, version } | { ok: false, reason, message }
  let containerList = [];
  let imageList = [];
  let statsMap = Object.create(null);

  const collapsedGroups = new Set();
  const busyKeys = new Set();
  const rowErrors = Object.create(null);

  let autoIntervalMs = loadInterval();
  let autoTimer = null;
  let refreshInFlight = false;
  let lastRefreshAt = null;
  let refreshNonce = 0;

  // Confirm modal state
  let pendingConfirm = null;

  // DOM refs
  let $overlay, $card, $enginePill, $engineText, $headSummary, $modeBtn, $closeBtn;
  let $refreshBtn, $refreshSpinner, $lastRefresh, $autoButtons, $autoWarn, $autoWarnText;
  let $tabContainers, $tabImages, $filterInput, $filterClear, $viewBar, $chipGroup, $sortSelect, $body;
  let $confirmBackdrop, $confirmTitle, $confirmMsg, $confirmCancel, $confirmOk;

  function getStorage() {
    if (typeof window === 'undefined') return null;
    try {
      return window.localStorage || null;
    } catch (_) {
      return null;
    }
  }

  function loadMode() {
    try {
      const store = getStorage();
      if (!store) return 'dock';
      const raw = store.getItem(MODE_STORAGE_KEY);
      return VALID_MODES.has(raw) ? raw : 'dock';
    } catch (_) {
      return 'dock';
    }
  }

  function saveMode(m) {
    try {
      const store = getStorage();
      if (!store) return;
      store.setItem(MODE_STORAGE_KEY, m);
    } catch (_) {
      // Ignore storage errors (private mode / quota / disabled)
    }
  }

  function loadInterval() {
    try {
      const store = getStorage();
      if (!store) return 0;
      const raw = store.getItem(INTERVAL_STORAGE_KEY);
      if (raw === null || raw === '') return 0;
      const num = Number(raw);
      return VALID_INTERVAL_SET.has(num) ? num : 0;
    } catch (_) {
      return 0;
    }
  }

  function saveInterval(ms) {
    try {
      const store = getStorage();
      if (!store) return;
      store.setItem(INTERVAL_STORAGE_KEY, String(ms));
    } catch (_) {
      // Ignore storage errors (private mode / quota / disabled)
    }
  }

  function defaultViewState() {
    return {
      containers: { filter: 'all', sort: 'name' },
      images: { filter: 'all', sort: 'newest' },
    };
  }

  function loadViewState() {
    const def = defaultViewState();
    try {
      const store = getStorage();
      if (!store) return def;
      const raw = store.getItem(VIEW_STORAGE_KEY);
      if (!raw) return def;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return def;
      if (parsed.containers && typeof parsed.containers === 'object') {
        if (VALID_CONTAINER_FILTERS.has(parsed.containers.filter)) {
          def.containers.filter = parsed.containers.filter;
        }
        if (VALID_CONTAINER_SORTS.has(parsed.containers.sort)) {
          def.containers.sort = parsed.containers.sort;
        }
      }
      if (parsed.images && typeof parsed.images === 'object') {
        if (VALID_IMAGE_FILTERS.has(parsed.images.filter)) {
          def.images.filter = parsed.images.filter;
        }
        if (VALID_IMAGE_SORTS.has(parsed.images.sort)) {
          def.images.sort = parsed.images.sort;
        }
      }
      return def;
    } catch (_) {
      return def;
    }
  }

  function saveViewState(state) {
    try {
      const store = getStorage();
      if (!store) return;
      store.setItem(VIEW_STORAGE_KEY, JSON.stringify(state));
    } catch (_) {
      // Ignore storage errors (private mode / quota / disabled)
    }
  }

  // --- Pure helpers (exported for unit tests) ---

  function parseHumanBytes(str) {
    if (typeof str === 'number') {
      return Number.isFinite(str) && str >= 0 ? Math.round(str) : 0;
    }
    if (typeof str !== 'string') return 0;
    const trimmed = str.trim();
    if (!trimmed || trimmed === '--' || trimmed.toLowerCase() === 'n/a') return 0;

    const match = /^([0-9]+(?:\.[0-9]+)?)\s*([a-zA-Z]+)?$/.exec(trimmed);
    if (!match) return 0;

    const num = Number(match[1]);
    if (!Number.isFinite(num) || num <= 0) return 0;

    const unitKey = (match[2] || 'b').toLowerCase();
    const mult = BYTE_UNITS[unitKey];
    if (!mult) return 0;

    return Math.round(num * mult);
  }

  function parseDockerDate(input) {
    if (typeof input === 'number') {
      return Number.isFinite(input) ? input : null;
    }
    if (input instanceof Date) {
      const t = input.getTime();
      return Number.isFinite(t) ? t : null;
    }
    if (typeof input !== 'string') return null;
    const trimmed = input.trim();
    if (!trimmed) return null;

    const m = DOCKER_DATE_RE.exec(trimmed);
    if (m) {
      const year = Number(m[1]);
      const month = Number(m[2]);
      const day = Number(m[3]);
      const hour = Number(m[4]);
      const minute = Number(m[5]);
      const second = Number(m[6]);
      const frac = m[7] ? Number(m[7].slice(0, 3).padEnd(3, '0')) : 0;
      const tz = m[8];

      if (
        month < 1 || month > 12 ||
        day < 1 || day > 31 ||
        hour > 23 || minute > 59 || second > 59
      ) {
        return null;
      }

      let offsetMin = 0;
      if (tz.toUpperCase() !== 'Z') {
        const sign = tz[0] === '-' ? -1 : 1;
        const digits = tz.slice(1).replace(':', '');
        const offH = Number(digits.slice(0, 2));
        const offM = Number(digits.slice(2, 4));
        if (offH > 23 || offM > 59) return null;
        offsetMin = sign * (offH * 60 + offM);
      }

      const baseUtc = Date.UTC(year, month - 1, day, hour, minute, second, frac);
      const check = new Date(baseUtc);
      if (
        check.getUTCFullYear() !== year ||
        check.getUTCMonth() !== month - 1 ||
        check.getUTCDate() !== day
      ) {
        return null;
      }
      return baseUtc - offsetMin * 60000;
    }

    if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(trimmed)) {
      const parsed = Date.parse(trimmed.replace(' ', 'T'));
      if (Number.isFinite(parsed)) return parsed;
    }
    return null;
  }

  function formatRelativeDate(input, nowMs = Date.now()) {
    const ts = parseDockerDate(input);
    if (ts === null) return '';
    const diffSec = Math.floor((nowMs - ts) / 1000);
    if (diffSec < 60) return 'az önce';
    if (diffSec < 3600) return `${Math.floor(diffSec / 60)} dk önce`;
    if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} saat önce`;
    if (diffSec < 30 * 86400) return `${Math.floor(diffSec / 86400)} gün önce`;
    if (diffSec < 365 * 86400) return `${Math.floor(diffSec / (30 * 86400))} ay önce`;
    return `${Math.floor(diffSec / (365 * 86400))} yıl önce`;
  }

  function formatExactDate(input) {
    const ts = parseDockerDate(input);
    if (ts === null) return typeof input === 'string' ? input : '';
    const d = new Date(ts);
    try {
      return d.toLocaleString('tr-TR', {
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
        hour12: false,
      });
    } catch (_) {
      return d.toISOString();
    }
  }

  function compareText(a, b) {
    return String(a || '').localeCompare(String(b || ''), 'tr', {
      sensitivity: 'base',
      numeric: true,
    });
  }

  function lookupContainerStats(c, map) {
    if (!c || !map) return null;
    if (c.name && map[c.name]) return map[c.name];
    if (c.id && map[c.id]) return map[c.id];
    if (c.id && c.id.length >= 12 && map[c.id.slice(0, 12)]) {
      return map[c.id.slice(0, 12)];
    }
    return null;
  }

  function classifyContainerState(state) {
    const s = String(state || '').toLowerCase();
    if (s === 'running') return 'running';
    if (s === 'paused') return 'paused';
    if (s === 'exited' || s === 'created' || s === 'dead') return 'stopped';
    return 'other';
  }

  function countContainerStates(list) {
    const counts = { all: 0, running: 0, stopped: 0, paused: 0 };
    if (!Array.isArray(list)) return counts;
    counts.all = list.length;
    for (const c of list) {
      const kind = classifyContainerState(c && c.state);
      if (kind === 'running') counts.running++;
      else if (kind === 'stopped') counts.stopped++;
      else if (kind === 'paused') counts.paused++;
    }
    return counts;
  }

  function filterContainers(list, opts = {}) {
    if (!Array.isArray(list)) return [];
    const stateFilter = opts.state || 'all';
    const q = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';

    return list.filter((c) => {
      if (stateFilter !== 'all') {
        if (classifyContainerState(c && c.state) !== stateFilter) return false;
      }
      if (q) {
        const hay = [
          c.name,
          c.image,
          c.status,
          c.ports,
          c.compose && c.compose.project,
          c.compose && c.compose.service,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function compareContainers(a, b, sortBy, stats) {
    if (sortBy === 'newest' || sortBy === 'oldest') {
      const ta = parseDockerDate(a && a.created);
      const tb = parseDockerDate(b && b.created);
      if (ta === null && tb === null) return 0;
      if (ta === null) return 1;
      if (tb === null) return -1;
      return sortBy === 'newest' ? tb - ta : ta - tb;
    }

    if (sortBy === 'cpu' || sortBy === 'mem') {
      const sa = lookupContainerStats(a, stats);
      const sb = lookupContainerStats(b, stats);
      const va = sa && Number.isFinite(sortBy === 'cpu' ? sa.cpu : sa.memUsed)
        ? (sortBy === 'cpu' ? sa.cpu : sa.memUsed)
        : null;
      const vb = sb && Number.isFinite(sortBy === 'cpu' ? sb.cpu : sb.memUsed)
        ? (sortBy === 'cpu' ? sb.cpu : sb.memUsed)
        : null;
      if (va === null && vb === null) return 0;
      if (va === null) return 1;
      if (vb === null) return -1;
      return vb - va;
    }

    // Default: 'name' (A -> Z)
    return compareText(a && a.name, b && b.name);
  }

  function sortContainers(list, sortBy = 'name', stats = null) {
    if (!Array.isArray(list)) return [];
    return list.slice().sort((a, b) => compareContainers(a, b, sortBy, stats));
  }

  function groupAndSortContainers(list, sortBy = 'name', stats = null) {
    const groupMap = new Map();
    const standaloneRaw = [];
    if (Array.isArray(list)) {
      for (const c of list) {
        if (c && c.compose && c.compose.project) {
          const proj = c.compose.project;
          if (!groupMap.has(proj)) groupMap.set(proj, []);
          groupMap.get(proj).push(c);
        } else {
          standaloneRaw.push(c);
        }
      }
    }

    const groups = [];
    for (const [project, rawItems] of groupMap.entries()) {
      groups.push({
        project,
        items: sortContainers(rawItems, sortBy, stats),
      });
    }

    groups.sort((a, b) => {
      if (sortBy === 'name') {
        return compareText(a.project, b.project);
      }
      const bestCmp = compareContainers(a.items[0], b.items[0], sortBy, stats);
      if (bestCmp !== 0) return bestCmp;
      return compareText(a.project, b.project);
    });

    const standalone = sortContainers(standaloneRaw, sortBy, stats);
    return { groups, standalone };
  }

  function isDanglingImage(img) {
    if (!img) return true;
    const repo = img.repository;
    const tag = img.tag;
    return !repo || repo === '<none>' || !tag || tag === '<none>';
  }

  function countImageFilters(list) {
    const counts = { all: 0, inUse: 0, unused: 0, dangling: 0 };
    if (!Array.isArray(list)) return counts;
    counts.all = list.length;
    for (const img of list) {
      if (img && img.inUse) counts.inUse++;
      else counts.unused++;
      if (isDanglingImage(img)) counts.dangling++;
    }
    return counts;
  }

  function filterImages(list, opts = {}) {
    if (!Array.isArray(list)) return [];
    const filter = opts.filter || 'all';
    const q = typeof opts.query === 'string' ? opts.query.trim().toLowerCase() : '';

    return list.filter((img) => {
      if (filter === 'inUse' && !(img && img.inUse)) return false;
      if (filter === 'unused' && img && img.inUse) return false;
      if (filter === 'dangling' && !isDanglingImage(img)) return false;
      if (q) {
        const hay = `${img.repository || ''}:${img.tag || ''} ${img.id || ''} ${img.size || ''} ${img.created || ''} ${img.createdAt || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }

  function getImageSizeBytes(img) {
    if (!img) return 0;
    if (typeof img.sizeBytes === 'number' && Number.isFinite(img.sizeBytes) && img.sizeBytes >= 0) {
      return img.sizeBytes;
    }
    return parseHumanBytes(img.size);
  }

  function getImageTimestamp(img) {
    if (!img) return null;
    if (img.createdAt) {
      const ts = parseDockerDate(img.createdAt);
      if (ts !== null) return ts;
    }
    return parseDockerDate(img.created);
  }

  function compareImages(a, b, sortBy) {
    if (sortBy === 'newest' || sortBy === 'oldest') {
      const ta = getImageTimestamp(a);
      const tb = getImageTimestamp(b);
      if (ta === null && tb === null) return 0;
      if (ta === null) return 1;
      if (tb === null) return -1;
      return sortBy === 'newest' ? tb - ta : ta - tb;
    }

    if (sortBy === 'size') {
      return getImageSizeBytes(b) - getImageSizeBytes(a);
    }

    // 'name': sort by repository:tag, placing <none> repo/tag last
    const aRepoNone = !a || !a.repository || a.repository === '<none>';
    const bRepoNone = !b || !b.repository || b.repository === '<none>';
    if (aRepoNone !== bRepoNone) return aRepoNone ? 1 : -1;
    if (!aRepoNone && !bRepoNone) {
      const repoCmp = compareText(a.repository, b.repository);
      if (repoCmp !== 0) return repoCmp;
    }

    const aTagNone = !a || !a.tag || a.tag === '<none>';
    const bTagNone = !b || !b.tag || b.tag === '<none>';
    if (aTagNone !== bTagNone) return aTagNone ? 1 : -1;
    if (!aTagNone && !bTagNone) {
      return compareText(a.tag, b.tag);
    }
    return 0;
  }

  function sortImages(list, sortBy = 'newest') {
    if (!Array.isArray(list)) return [];
    return list.slice().sort((a, b) => compareImages(a, b, sortBy));
  }

  function formatPercent(val, digits = 1) {
    const n = Number.isFinite(val) ? val : 0;
    return `${n.toLocaleString('tr', {
      minimumFractionDigits: digits,
      maximumFractionDigits: digits,
    })} %`;
  }

  function formatBytes(bytes) {
    const b = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
    if (b === 0) return '0 B';
    if (b < 1024) return `${Math.round(b).toLocaleString('tr')} B`;
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let idx = 0;
    let val = b;
    while (val >= 1024 && idx < units.length - 1) {
      val /= 1024;
      idx++;
    }
    const maxFrac = val >= 100 ? 0 : 1;
    return `${val.toLocaleString('tr', { maximumFractionDigits: maxFrac })} ${units[idx]}`;
  }

  function formatExactBytes(bytes) {
    const b = Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes) : 0;
    return `${b.toLocaleString('tr')} B`;
  }

  function formatTime(date) {
    if (!(date instanceof Date)) return '—';
    try {
      return date.toLocaleTimeString('tr-TR', {
        hour12: false,
        hour: '2-digit',
        minute: '2-digit',
        second: '2-digit',
      });
    } catch (_) {
      const pad = (n) => String(n).padStart(2, '0');
      return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
    }
  }

  function getContainerStats(c) {
    return lookupContainerStats(c, statsMap);
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function svgIcon(paths, viewBox = '0 0 16 16') {
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('fill', 'none');
    svg.setAttribute('stroke', 'currentColor');
    svg.setAttribute('stroke-width', '1.5');
    svg.setAttribute('stroke-linecap', 'round');
    svg.setAttribute('stroke-linejoin', 'round');
    svg.setAttribute('aria-hidden', 'true');
    for (const def of paths) {
      const shape = document.createElementNS(SVG_NS, def.tag || 'path');
      for (const [k, v] of Object.entries(def)) {
        if (k === 'tag') continue;
        shape.setAttribute(k, v);
      }
      svg.appendChild(shape);
    }
    return svg;
  }

  const ICONS = {
    close: () => svgIcon([{ d: 'M4 4l8 8M12 4l-8 8' }]),
    refresh: () =>
      svgIcon([
        { d: 'M13.5 8a5.5 5.5 0 1 1-1.3-3.6' },
        { d: 'M13.5 2.5v3h-3' },
      ]),
    warn: () =>
      svgIcon([
        { d: 'M8 2.5L14 13H2L8 2.5z' },
        { d: 'M8 6.5v3' },
        { d: 'M8 11.2h.01' },
      ]),
    chevron: () => svgIcon([{ d: 'M4.5 6l3.5 4 3.5-4' }]),
    play: () => svgIcon([{ d: 'M5 3.5l7.5 4.5L5 12.5z', fill: 'currentColor', stroke: 'none' }]),
    stop: () =>
      svgIcon([{ tag: 'rect', x: '4', y: '4', width: '8', height: '8', rx: '1', fill: 'currentColor', stroke: 'none' }]),
    restart: () =>
      svgIcon([
        { d: 'M13 8a5 5 0 1 1-1.2-3.3' },
        { d: 'M13 3v2.5h-2.5' },
      ]),
    logs: () => svgIcon([{ d: 'M3 4h10M3 8h10M3 12h6' }]),
    terminal: () => svgIcon([{ d: 'M3.5 5l3 3-3 3M8 11h4.5' }]),
    trash: () => svgIcon([{ d: 'M3.5 4.5h9M6 4.5V3h4v1.5M5 4.5l.6 8.5h4.8l.6-8.5' }]),
    popout: () =>
      svgIcon([
        { d: 'M9.5 2.5h4v4' },
        { d: 'M8 8l5.5-5.5' },
        { d: 'M13 9v3.5a1 1 0 0 1-1 1H3.5a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1H7' },
      ]),
    dockRight: () =>
      svgIcon([
        { tag: 'rect', x: '2', y: '3', width: '12', height: '10', rx: '1.5' },
        { d: 'M10 3v10' },
        { tag: 'rect', x: '10.5', y: '3.5', width: '3', height: '9', fill: 'currentColor', stroke: 'none', opacity: '0.35' },
      ]),
  };

  function makeIconBtn(iconName, tooltip, onClick, opts = {}) {
    const btn = el('button', 'dk-icon-btn' + (opts.danger ? ' danger' : ''));
    btn.type = 'button';
    btn.title = tooltip;
    btn.setAttribute('aria-label', tooltip);
    if (opts.disabled) btn.disabled = true;
    btn.appendChild(ICONS[iconName]());
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      if (!btn.disabled) onClick();
    });
    return btn;
  }

  function buildDom() {
    $overlay = el('div');
    $overlay.id = 'docker-overlay';
    $overlay.hidden = true;

    $card = el('div', 'dk-card');
    $card.setAttribute('role', 'dialog');
    $card.setAttribute('aria-modal', 'true');
    $card.setAttribute('aria-labelledby', 'dk-title');
    $card.tabIndex = -1;

    // Header
    const head = el('div', 'dk-head');
    const headLeft = el('div', 'dk-head-left');
    const title = el('h2', 'dk-title', 'Docker');
    title.id = 'dk-title';

    $enginePill = el('span', 'dk-engine-pill');
    $enginePill.appendChild(el('span', 'dk-engine-dot'));
    $engineText = el('span', '', 'Kontrol ediliyor...');
    $enginePill.appendChild($engineText);

    $headSummary = el('div', 'dk-head-summary');
    $headSummary.hidden = true;

    headLeft.appendChild(title);
    headLeft.appendChild($enginePill);

    const headRight = el('div', 'dk-head-right');
    $modeBtn = makeIconBtn('popout', 'Pencerede aç', () => {
      setMode(currentMode === 'dock' ? 'modal' : 'dock');
    });
    $modeBtn.classList.add('dk-mode-btn');
    $closeBtn = makeIconBtn('close', 'Kapat', close);
    headRight.appendChild($modeBtn);
    headRight.appendChild($closeBtn);

    head.appendChild(headLeft);
    head.appendChild($headSummary);
    head.appendChild(headRight);

    // Refresh toolbar (top of panel)
    const refreshBar = el('div', 'dk-refresh-bar');
    const refreshLeft = el('div', 'dk-refresh-left');

    $refreshBtn = el('button', 'dk-btn dk-refresh-btn');
    $refreshBtn.type = 'button';
    $refreshBtn.title = 'Yenile (F5 / Ctrl+R)';
    $refreshBtn.appendChild(ICONS.refresh());
    $refreshBtn.appendChild(el('span', '', 'Yenile'));
    $refreshSpinner = el('span', 'dk-spinner dk-refresh-spinner');
    $refreshSpinner.setAttribute('aria-label', 'Yenileniyor');
    $refreshSpinner.hidden = true;
    $refreshBtn.addEventListener('click', () => refreshAll(true));

    $lastRefresh = el('span', 'dk-last-refresh', 'Son yenileme: —');

    refreshLeft.appendChild($refreshBtn);
    refreshLeft.appendChild($refreshSpinner);
    refreshLeft.appendChild($lastRefresh);

    const refreshRight = el('div', 'dk-refresh-right');
    refreshRight.appendChild(el('span', 'dk-auto-label', 'Otomatik yenileme'));

    const seg = el('div', 'dk-seg');
    seg.setAttribute('role', 'group');
    seg.setAttribute('aria-label', 'Otomatik yenileme');
    $autoButtons = new Map();
    for (const opt of AUTO_INTERVALS) {
      const btn = el('button', 'dk-seg-btn', opt.label);
      btn.type = 'button';
      btn.setAttribute('aria-pressed', String(autoIntervalMs === opt.ms));
      btn.addEventListener('click', () => setAutoInterval(opt.ms));
      seg.appendChild(btn);
      $autoButtons.set(opt.ms, btn);
    }
    refreshRight.appendChild(seg);

    refreshBar.appendChild(refreshLeft);
    refreshBar.appendChild(refreshRight);

    // Auto-refresh warning strip
    $autoWarn = el('div', 'dk-auto-warn');
    $autoWarn.setAttribute('role', 'status');
    $autoWarn.hidden = true;
    const warnIcon = el('span', 'dk-auto-warn-icon');
    warnIcon.appendChild(ICONS.warn());
    $autoWarnText = el('span', 'dk-auto-warn-text');
    $autoWarn.appendChild(warnIcon);
    $autoWarn.appendChild($autoWarnText);

    // Tabs + Filter toolbar
    const toolbar = el('div', 'dk-toolbar');
    const tabs = el('div', 'dk-tabs');
    tabs.setAttribute('role', 'tablist');

    $tabContainers = el('button', 'dk-tab active', 'Konteynerler (0)');
    $tabContainers.type = 'button';
    $tabContainers.setAttribute('role', 'tab');
    $tabContainers.setAttribute('aria-selected', 'true');
    $tabContainers.addEventListener('click', () => switchTab('containers'));

    $tabImages = el('button', 'dk-tab', 'İmajlar (0)');
    $tabImages.type = 'button';
    $tabImages.setAttribute('role', 'tab');
    $tabImages.setAttribute('aria-selected', 'false');
    $tabImages.addEventListener('click', () => switchTab('images'));

    tabs.appendChild($tabContainers);
    tabs.appendChild($tabImages);

    const filterWrap = el('div', 'dk-filter-wrap');
    $filterInput = el('input', 'dk-filter');
    $filterInput.type = 'text';
    $filterInput.placeholder = 'Filtrele...';
    $filterInput.setAttribute('aria-label', 'Filtrele');
    $filterInput.addEventListener('input', () => {
      filterText = $filterInput.value;
      $filterClear.hidden = !filterText;
      renderBody();
    });

    $filterClear = makeIconBtn('close', 'Filtreyi temizle', () => {
      filterText = '';
      $filterInput.value = '';
      $filterClear.hidden = true;
      $filterInput.focus();
      renderBody();
    });
    $filterClear.classList.add('dk-filter-clear');
    $filterClear.hidden = true;

    filterWrap.appendChild($filterInput);
    filterWrap.appendChild($filterClear);

    toolbar.appendChild(tabs);
    toolbar.appendChild(filterWrap);

    // View controls bar: filter chips + sort select
    $viewBar = el('div', 'dk-view-bar');
    $viewBar.hidden = true;

    $chipGroup = el('div', 'dk-chips');
    $chipGroup.setAttribute('role', 'group');
    $chipGroup.setAttribute('aria-label', 'Durum filtresi');

    const sortWrap = el('div', 'dk-sort-wrap');
    $sortSelect = el('select', 'dk-sort');
    $sortSelect.setAttribute('aria-label', 'Sıralama');
    $sortSelect.addEventListener('change', () => {
      const val = $sortSelect.value;
      if (activeTab === 'containers') {
        if (VALID_CONTAINER_SORTS.has(val)) {
          viewState.containers.sort = val;
          saveViewState(viewState);
          renderBody();
        }
      } else if (VALID_IMAGE_SORTS.has(val)) {
        viewState.images.sort = val;
        saveViewState(viewState);
        renderBody();
      }
    });
    sortWrap.appendChild($sortSelect);

    $viewBar.appendChild($chipGroup);
    $viewBar.appendChild(sortWrap);

    // Body
    $body = el('div', 'dk-body');

    // Confirm overlay inside card
    $confirmBackdrop = el('div', 'dk-confirm-backdrop');
    $confirmBackdrop.hidden = true;
    const confirmBox = el('div', 'dk-confirm-box');
    confirmBox.setAttribute('role', 'alertdialog');
    confirmBox.setAttribute('aria-modal', 'true');
    confirmBox.setAttribute('aria-labelledby', 'dk-confirm-title');

    $confirmTitle = el('h3', 'dk-confirm-title');
    $confirmTitle.id = 'dk-confirm-title';
    $confirmMsg = el('p', 'dk-confirm-msg');

    const confirmActions = el('div', 'dk-confirm-actions');
    $confirmCancel = el('button', 'dk-btn', 'Vazgeç');
    $confirmCancel.type = 'button';
    $confirmCancel.addEventListener('click', () => resolveConfirm(false));

    $confirmOk = el('button', 'dk-btn danger', 'Sil');
    $confirmOk.type = 'button';
    $confirmOk.addEventListener('click', () => resolveConfirm(true));

    confirmActions.appendChild($confirmCancel);
    confirmActions.appendChild($confirmOk);
    confirmBox.appendChild($confirmTitle);
    confirmBox.appendChild($confirmMsg);
    confirmBox.appendChild(confirmActions);
    $confirmBackdrop.appendChild(confirmBox);

    $confirmBackdrop.addEventListener('click', (e) => {
      if (e.target === $confirmBackdrop) resolveConfirm(false);
    });

    $card.appendChild(head);
    $card.appendChild(refreshBar);
    $card.appendChild($autoWarn);
    $card.appendChild(toolbar);
    $card.appendChild($viewBar);
    $card.appendChild($body);
    $card.appendChild($confirmBackdrop);
    $overlay.appendChild($card);

    // Backdrop click closes modal
    $overlay.addEventListener('click', (e) => {
      if (e.target === $overlay) close();
    });

    // Keyboard: Esc closes confirm (both modes) or modal (modal mode only);
    // F5 / Ctrl+R refreshes while focus is inside the panel (both modes).
    $card.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        if (pendingConfirm) {
          e.preventDefault();
          e.stopPropagation();
          resolveConfirm(false);
          return;
        }
        if (!mountedInDock) {
          e.preventDefault();
          e.stopPropagation();
          close();
        }
        return;
      }
      if (!pendingConfirm && (e.key === 'F5' || ((e.ctrlKey || e.metaKey) && (e.key === 'r' || e.key === 'R')))) {
        e.preventDefault();
        e.stopPropagation();
        refreshAll(true);
      }
    });

    document.body.appendChild($overlay);
    syncModeButton();
  }

  function showConfirm(title, message, okLabel = 'Sil') {
    // The app-wide dialog (ui.js) when present, so every confirmation in the app looks the same.
    if (typeof ui !== 'undefined' && ui.confirm) return ui.confirm({ title, message, ok: okLabel, danger: true });
    if (pendingConfirm) resolveConfirm(false);
    return new Promise((resolve) => {
      pendingConfirm = { resolve, prevFocus: document.activeElement };
      $confirmTitle.textContent = title;
      $confirmMsg.textContent = message;
      $confirmOk.textContent = okLabel;
      $confirmBackdrop.hidden = false;
      $confirmCancel.focus();
    });
  }

  function resolveConfirm(answer) {
    if (!pendingConfirm) return;
    const { resolve, prevFocus: back } = pendingConfirm;
    pendingConfirm = null;
    $confirmBackdrop.hidden = true;
    if (back && typeof back.focus === 'function' && $card && $card.contains(back)) {
      back.focus();
    } else if (opened && $card && !mountedInDock) {
      $card.focus();
    }
    resolve(answer);
  }

  function switchTab(tab) {
    if (activeTab === tab) return;
    activeTab = tab;
    syncTabs();
    syncViewBar();
    renderBody();
  }

  function effectiveContainerFilter(counts) {
    const f = viewState.containers.filter;
    if (f === 'paused' && counts.paused === 0) return 'all';
    return f;
  }

  function syncViewBar() {
    if (!$viewBar || !$chipGroup || !$sortSelect) return;
    if (!engineStatus || !engineStatus.ok) {
      $viewBar.hidden = true;
      return;
    }
    $viewBar.hidden = false;

    const focusedFilter =
      document.activeElement &&
      $chipGroup.contains(document.activeElement) &&
      document.activeElement.dataset
        ? document.activeElement.dataset.filter
        : null;

    clearNode($chipGroup);

    if (activeTab === 'containers') {
      $chipGroup.setAttribute('aria-label', 'Konteyner durum filtresi');
      const counts = countContainerStates(containerList);
      const activeFilter = effectiveContainerFilter(counts);

      for (const opt of CONTAINER_FILTERS) {
        const count = counts[opt.value] || 0;
        if (opt.value === 'paused' && count === 0) continue;
        const btn = el('button', 'dk-chip' + (activeFilter === opt.value ? ' active' : ''));
        btn.type = 'button';
        btn.dataset.filter = opt.value;
        btn.setAttribute('aria-pressed', String(activeFilter === opt.value));
        btn.appendChild(el('span', 'dk-chip-lbl', opt.label));
        btn.appendChild(el('span', 'dk-chip-cnt', `(${count})`));
        btn.addEventListener('click', () => {
          if (viewState.containers.filter === opt.value) return;
          viewState.containers.filter = opt.value;
          saveViewState(viewState);
          syncViewBar();
          renderBody();
        });
        $chipGroup.appendChild(btn);
      }

      if ($sortSelect.dataset.tab !== 'containers') {
        clearNode($sortSelect);
        for (const opt of CONTAINER_SORTS) {
          const o = el('option', '', opt.label);
          o.value = opt.value;
          $sortSelect.appendChild(o);
        }
        $sortSelect.dataset.tab = 'containers';
      }
      $sortSelect.value = viewState.containers.sort;
    } else {
      $chipGroup.setAttribute('aria-label', 'İmaj filtresi');
      const counts = countImageFilters(imageList);
      const activeFilter = viewState.images.filter;

      for (const opt of IMAGE_FILTERS) {
        const count = counts[opt.value] || 0;
        const btn = el('button', 'dk-chip' + (activeFilter === opt.value ? ' active' : ''));
        btn.type = 'button';
        btn.dataset.filter = opt.value;
        btn.setAttribute('aria-pressed', String(activeFilter === opt.value));
        btn.appendChild(el('span', 'dk-chip-lbl', opt.label));
        btn.appendChild(el('span', 'dk-chip-cnt', `(${count})`));
        btn.addEventListener('click', () => {
          if (viewState.images.filter === opt.value) return;
          viewState.images.filter = opt.value;
          saveViewState(viewState);
          syncViewBar();
          renderBody();
        });
        $chipGroup.appendChild(btn);
      }

      if ($sortSelect.dataset.tab !== 'images') {
        clearNode($sortSelect);
        for (const opt of IMAGE_SORTS) {
          const o = el('option', '', opt.label);
          o.value = opt.value;
          $sortSelect.appendChild(o);
        }
        $sortSelect.dataset.tab = 'images';
      }
      $sortSelect.value = viewState.images.sort;
    }

    if (focusedFilter) {
      const match = $chipGroup.querySelector(`[data-filter="${focusedFilter}"]`);
      if (match) match.focus({ preventScroll: true });
    }
  }

  function clearActiveFilters() {
    filterText = '';
    if ($filterInput) $filterInput.value = '';
    if ($filterClear) $filterClear.hidden = true;
    if (activeTab === 'containers') {
      viewState.containers.filter = 'all';
    } else {
      viewState.images.filter = 'all';
    }
    saveViewState(viewState);
    syncViewBar();
    renderBody();
  }

  function syncTabs() {
    if (!$tabContainers || !$tabImages) return;
    $tabContainers.textContent = `Konteynerler (${containerList.length})`;
    $tabImages.textContent = `İmajlar (${imageList.length})`;
    const isC = activeTab === 'containers';
    $tabContainers.classList.toggle('active', isC);
    $tabContainers.setAttribute('aria-selected', String(isC));
    $tabImages.classList.toggle('active', !isC);
    $tabImages.setAttribute('aria-selected', String(!isC));
  }

  function syncEnginePill() {
    if (!$enginePill || !$engineText) return;
    $enginePill.classList.remove('ok', 'down', 'warn');
    if (!engineStatus) {
      $engineText.textContent = 'Kontrol ediliyor...';
      return;
    }
    if (engineStatus.ok) {
      $enginePill.classList.add('ok');
      $engineText.textContent = engineStatus.version ? `Engine v${engineStatus.version}` : 'Çalışıyor';
    } else if (engineStatus.reason === 'missing') {
      $enginePill.classList.add('down');
      $engineText.textContent = 'Docker kurulu değil';
    } else if (engineStatus.reason === 'daemon') {
      $enginePill.classList.add('warn');
      $engineText.textContent = 'Engine kapalı';
    } else {
      $enginePill.classList.add('down');
      $engineText.textContent = 'Hata';
    }
  }

  function syncHeaderSummary() {
    if (!$headSummary) return;
    if (!engineStatus || !engineStatus.ok) {
      $headSummary.hidden = true;
      return;
    }
    const running = containerList.filter((c) => c.state === 'running');
    $headSummary.hidden = false;
    if (running.length === 0) {
      $headSummary.textContent = 'Çalışan yok';
      $headSummary.title = 'Çalışan konteyner bulunmuyor';
      return;
    }
    let totalCpu = 0;
    let totalMem = 0;
    let matched = 0;
    for (const c of running) {
      const s = getContainerStats(c);
      if (s) {
        totalCpu += Number.isFinite(s.cpu) ? s.cpu : 0;
        totalMem += Number.isFinite(s.memUsed) ? s.memUsed : 0;
        matched++;
      }
    }
    if (matched === 0) {
      $headSummary.textContent = `Toplam (${running.length}): —`;
      $headSummary.title = `${running.length} çalışan konteyner`;
      return;
    }
    $headSummary.textContent = `Toplam: CPU ${formatPercent(totalCpu)} · Bellek ${formatBytes(totalMem)}`;
    $headSummary.title = `${running.length} çalışan konteyner · CPU: ${formatPercent(totalCpu, 2)} · Bellek: ${formatExactBytes(totalMem)}`;
  }

  function syncLastRefresh() {
    if (!$lastRefresh) return;
    $lastRefresh.textContent = `Son yenileme: ${formatTime(lastRefreshAt)}`;
  }

  function syncAutoControls() {
    if ($autoButtons) {
      for (const [ms, btn] of $autoButtons.entries()) {
        const active = ms === autoIntervalMs;
        btn.classList.toggle('active', active);
        btn.setAttribute('aria-pressed', String(active));
      }
    }
    if ($autoWarn && $autoWarnText) {
      if (autoIntervalMs <= 0) {
        $autoWarn.hidden = true;
      } else {
        const freqText =
          autoIntervalMs === 60000
            ? '1 dakikada bir'
            : `her ${Math.round(autoIntervalMs / 1000)} saniyede`;
        $autoWarnText.textContent = `Otomatik yenileme açık: ${freqText} docker sorgulanıyor — CPU ve pil kullanımı artar. Kapatmak için 'Kapalı'yı seç.`;
        $autoWarn.hidden = false;
      }
    }
  }

  function setRefreshing(busy) {
    refreshInFlight = busy;
    if ($refreshBtn) {
      $refreshBtn.classList.toggle('spinning', busy);
      $refreshBtn.setAttribute('aria-busy', String(busy));
    }
    if ($refreshSpinner) {
      $refreshSpinner.hidden = !busy;
    }
  }

  function setAutoInterval(ms) {
    if (!VALID_INTERVAL_SET.has(ms)) ms = 0;
    autoIntervalMs = ms;
    saveInterval(ms);
    syncAutoControls();
    if (opened) {
      startAutoTimer();
    }
  }

  function startAutoTimer() {
    stopAutoTimer();
    if (!opened || autoIntervalMs <= 0) return;
    autoTimer = setInterval(() => {
      if (!opened || document.visibilityState !== 'visible' || refreshInFlight) return;
      refreshAll(false);
    }, autoIntervalMs);
  }

  function stopAutoTimer() {
    if (autoTimer !== null) {
      clearInterval(autoTimer);
      autoTimer = null;
    }
  }

  function clearNode(node) {
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function renderStateBox(title, desc, extraNode, showRetry) {
    const box = el('div', 'dk-state-box');
    box.appendChild(el('h3', 'dk-state-title', title));
    if (desc) box.appendChild(el('p', 'dk-state-desc', desc));
    if (extraNode) box.appendChild(extraNode);
    if (showRetry) {
      const btn = el('button', 'dk-btn primary', 'Tekrar dene');
      btn.type = 'button';
      btn.addEventListener('click', () => refreshAll(true));
      box.appendChild(btn);
    }
    $body.appendChild(box);
  }

  function dotClassForState(state) {
    const s = String(state || '').toLowerCase();
    if (s === 'running') return 'running';
    if (s === 'paused' || s === 'restarting') return 'paused';
    return 'exited';
  }

  function barToneClass(pct) {
    if (pct >= 90) return ' crit';
    if (pct >= 75) return ' high';
    return '';
  }

  function renderResourceCell(c, isRunning) {
    const cell = el('div', 'dk-res');
    if (!isRunning) {
      cell.classList.add('dk-res-stopped');
      const dash = el('span', 'dk-res-empty', '—');
      dash.title = 'Konteyner çalışmıyor';
      cell.appendChild(dash);
      return cell;
    }

    const s = getContainerStats(c);
    if (!s) {
      const dash = el('span', 'dk-res-empty', '—');
      dash.title = 'Kaynak kullanımı verisi yok';
      cell.appendChild(dash);
      return cell;
    }

    const cpuPct = Number.isFinite(s.cpu) ? s.cpu : 0;
    const memPct =
      Number.isFinite(s.memPerc) && s.memPerc > 0
        ? s.memPerc
        : s.memLimit > 0
        ? (s.memUsed / s.memLimit) * 100
        : 0;

    // CPU metric row
    const cpuRow = el('div', 'dk-metric');
    cpuRow.title = `CPU: ${formatPercent(cpuPct, 2)}${s.pids ? ` · PID: ${s.pids.toLocaleString('tr')}` : ''}`;
    cpuRow.appendChild(el('span', 'dk-metric-lbl', 'CPU'));
    const cpuBar = el('span', 'dk-bar');
    const cpuFill = el('span', 'dk-bar-fill' + barToneClass(cpuPct));
    cpuFill.style.width = `${Math.min(100, Math.max(0, cpuPct)).toFixed(1)}%`;
    cpuBar.appendChild(cpuFill);
    cpuRow.appendChild(cpuBar);
    cpuRow.appendChild(el('span', 'dk-metric-val', formatPercent(cpuPct)));
    cell.appendChild(cpuRow);

    // Memory metric row
    const memRow = el('div', 'dk-metric');
    memRow.title = `Bellek: ${formatExactBytes(s.memUsed)} / ${formatExactBytes(s.memLimit)} (${formatPercent(memPct, 2)})`;
    memRow.appendChild(el('span', 'dk-metric-lbl', 'RAM'));
    const memBar = el('span', 'dk-bar');
    const memFill = el('span', 'dk-bar-fill' + barToneClass(memPct));
    memFill.style.width = `${Math.min(100, Math.max(0, memPct)).toFixed(1)}%`;
    memBar.appendChild(memFill);
    memRow.appendChild(memBar);
    memRow.appendChild(el('span', 'dk-metric-val', `${formatBytes(s.memUsed)} / ${formatBytes(s.memLimit)}`));
    cell.appendChild(memRow);

    // Compact Net + Disk I/O line
    const ioText = `Ağ ↓${formatBytes(s.netRx)} ↑${formatBytes(s.netTx)} · Disk ↓${formatBytes(s.blockRead)} ↑${formatBytes(s.blockWrite)}`;
    const ioEl = el('div', 'dk-io', ioText);
    ioEl.title = `Ağ Alınan: ${formatExactBytes(s.netRx)} · Gönderilen: ${formatExactBytes(s.netTx)}\nDisk Okuma: ${formatExactBytes(s.blockRead)} · Yazma: ${formatExactBytes(s.blockWrite)}`;
    cell.appendChild(ioEl);

    return cell;
  }

  async function runContainerAction(action, container) {
    if (!hooks.api || typeof hooks.api.containerAction !== 'function') return;
    const key = `c:${container.id || container.name}`;
    if (busyKeys.has(key)) return;

    if (action === 'remove') {
      const ok = await showConfirm(
        'Konteyneri sil',
        `"${container.name}" konteyneri kalıcı olarak silinecek. Devam edilsin mi?`,
        'Sil'
      );
      if (!ok) return;
    }

    busyKeys.add(key);
    delete rowErrors[key];
    renderBody();

    try {
      const res = await hooks.api.containerAction(action, container.name || container.id);
      if (!res || !res.ok) {
        rowErrors[key] = (res && res.message) || 'İşlem başarısız oldu.';
      }
    } catch (err) {
      rowErrors[key] = (err && err.message) || 'İşlem başarısız oldu.';
    } finally {
      busyKeys.delete(key);
      if (opened) {
        await refreshAll(false);
      }
    }
  }

  async function openContainerTerminal(kind, container) {
    if (!hooks.api || typeof hooks.api.terminalCommand !== 'function' || typeof hooks.openTerminal !== 'function') {
      return;
    }
    const ref = container.name || container.id;
    const key = `c:${container.id || container.name}`;
    try {
      const cmd = await hooks.api.terminalCommand(kind, ref);
      if (!cmd) {
        rowErrors[key] = 'Geçersiz konteyner adı.';
        renderBody();
        return;
      }
      const title = kind === 'logs' ? `logs: ${container.name || ref}` : container.name || ref;
      hooks.openTerminal(cmd, title);
      if (!mountedInDock) close();
    } catch (err) {
      rowErrors[key] = (err && err.message) || 'Terminal açılamadı.';
      renderBody();
    }
  }

  async function runRemoveImage(img) {
    if (!hooks.api || typeof hooks.api.removeImage !== 'function') return;
    const hasTag = img.repository && img.repository !== '<none>' && img.tag && img.tag !== '<none>';
    const displayName = hasTag ? `${img.repository}:${img.tag}` : img.id.slice(0, 12);
    const ref = hasTag ? `${img.repository}:${img.tag}` : img.id;
    const key = `i:${img.id}:${img.repository}:${img.tag}`;
    if (busyKeys.has(key)) return;

    const ok = await showConfirm(
      'İmajı sil',
      `"${displayName}" imajı silinecek. Devam edilsin mi?`,
      'Sil'
    );
    if (!ok) return;

    busyKeys.add(key);
    delete rowErrors[key];
    renderBody();

    try {
      const res = await hooks.api.removeImage(ref);
      if (!res || !res.ok) {
        rowErrors[key] = (res && res.message) || 'İmaj silinemedi.';
      }
    } catch (err) {
      rowErrors[key] = (err && err.message) || 'İmaj silinemedi.';
    } finally {
      busyKeys.delete(key);
      if (opened) {
        await refreshAll(false);
      }
    }
  }

  function renderContainerRow(c) {
    const key = `c:${c.id || c.name}`;
    const isBusy = busyKeys.has(key);
    const isRunning = c.state === 'running';
    const isPaused = c.state === 'paused';

    const wrap = el('div', 'dk-row-wrap');
    const row = el('div', 'dk-row');

    const dot = el('span', `dk-dot ${dotClassForState(c.state)}`);
    dot.title = c.state || '';
    row.appendChild(dot);

    const main = el('div', 'dk-main');
    const nameLine = el('div', 'dk-name-line');
    const nameEl = el('span', 'dk-name', c.name || c.id.slice(0, 12));
    nameEl.title = c.name || c.id;
    nameLine.appendChild(nameEl);
    if (c.compose && c.compose.service && c.compose.service !== c.name) {
      nameLine.appendChild(el('span', 'dk-badge', c.compose.service));
    }
    main.appendChild(nameLine);

    const imgEl = el('div', 'dk-sub', c.image);
    imgEl.title = c.image;
    main.appendChild(imgEl);
    row.appendChild(main);

    const meta = el('div', 'dk-meta');
    const stEl = el('div', 'dk-status-text', c.status || c.state);
    stEl.title = c.status || c.state;
    meta.appendChild(stEl);

    if (c.ports) {
      const portsEl = el('div', 'dk-ports', c.ports);
      portsEl.title = c.ports;
      meta.appendChild(portsEl);
    }
    row.appendChild(meta);

    row.appendChild(renderResourceCell(c, isRunning));

    const actions = el('div', 'dk-actions');
    if (isBusy) {
      const sp = el('span', 'dk-spinner');
      sp.setAttribute('aria-label', 'İşlem sürüyor');
      actions.appendChild(sp);
    }

    if (isPaused) {
      actions.appendChild(
        makeIconBtn('play', 'Başlat', () => runContainerAction('unpause', c), { disabled: isBusy })
      );
    } else if (!isRunning) {
      actions.appendChild(
        makeIconBtn('play', 'Başlat', () => runContainerAction('start', c), { disabled: isBusy })
      );
    }

    if (isRunning || isPaused) {
      actions.appendChild(
        makeIconBtn('stop', 'Durdur', () => runContainerAction('stop', c), { disabled: isBusy })
      );
      actions.appendChild(
        makeIconBtn('restart', 'Yeniden başlat', () => runContainerAction('restart', c), { disabled: isBusy })
      );
    }

    actions.appendChild(
      makeIconBtn('logs', 'Loglar', () => openContainerTerminal('logs', c), { disabled: isBusy })
    );
    actions.appendChild(
      makeIconBtn('terminal', 'Terminal', () => openContainerTerminal('shell', c), {
        disabled: isBusy || !isRunning,
      })
    );
    actions.appendChild(
      makeIconBtn('trash', 'Sil', () => runContainerAction('remove', c), {
        danger: true,
        disabled: isBusy || isRunning,
      })
    );

    row.appendChild(actions);
    wrap.appendChild(row);

    if (rowErrors[key]) {
      wrap.appendChild(el('div', 'dk-row-err', rowErrors[key]));
    }
    return wrap;
  }

  function renderContainersTab() {
    if (containerList.length === 0) {
      renderStateBox(
        'Konteyner yok',
        'Henüz oluşturulmuş bir Docker konteyneri bulunmuyor.',
        null,
        false
      );
      return;
    }

    const counts = countContainerStates(containerList);
    const activeStateFilter = effectiveContainerFilter(counts);
    const filtered = filterContainers(containerList, {
      state: activeStateFilter,
      query: filterText,
    });

    if (filtered.length === 0) {
      const clearBtn = el('button', 'dk-btn primary', 'Filtreyi temizle');
      clearBtn.type = 'button';
      clearBtn.addEventListener('click', clearActiveFilters);
      renderStateBox(
        'Bu filtreye uyan konteyner yok',
        'Filtreyi değiştirerek veya temizleyerek tekrar deneyin.',
        clearBtn,
        false
      );
      return;
    }

    const { groups, standalone } = groupAndSortContainers(
      filtered,
      viewState.containers.sort,
      statsMap
    );

    for (const grp of groups) {
      const proj = grp.project;
      const items = grp.items;
      const runningCount = items.filter((c) => c.state === 'running').length;
      const isCollapsed = collapsedGroups.has(proj);

      const groupEl = el('section', 'dk-group' + (isCollapsed ? ' collapsed' : ''));
      const headBtn = el('button', 'dk-group-head');
      headBtn.type = 'button';
      headBtn.setAttribute('aria-expanded', String(!isCollapsed));
      headBtn.addEventListener('click', () => {
        if (collapsedGroups.has(proj)) collapsedGroups.delete(proj);
        else collapsedGroups.add(proj);
        renderBody();
      });

      const chev = el('span', 'dk-group-chev');
      chev.appendChild(ICONS.chevron());
      headBtn.appendChild(chev);
      headBtn.appendChild(el('span', 'dk-group-name', proj));
      headBtn.appendChild(el('span', 'dk-group-count', `${runningCount}/${items.length} çalışıyor`));

      const listEl = el('div', 'dk-group-list');
      for (const c of items) listEl.appendChild(renderContainerRow(c));

      groupEl.appendChild(headBtn);
      groupEl.appendChild(listEl);
      $body.appendChild(groupEl);
    }

    if (standalone.length > 0) {
      if (groups.length > 0) {
        const key = '__standalone__';
        const isCollapsed = collapsedGroups.has(key);
        const runningCount = standalone.filter((c) => c.state === 'running').length;

        const groupEl = el('section', 'dk-group' + (isCollapsed ? ' collapsed' : ''));
        const headBtn = el('button', 'dk-group-head');
        headBtn.type = 'button';
        headBtn.setAttribute('aria-expanded', String(!isCollapsed));
        headBtn.addEventListener('click', () => {
          if (collapsedGroups.has(key)) collapsedGroups.delete(key);
          else collapsedGroups.add(key);
          renderBody();
        });

        const chev = el('span', 'dk-group-chev');
        chev.appendChild(ICONS.chevron());
        headBtn.appendChild(chev);
        headBtn.appendChild(el('span', 'dk-group-name', 'Bağımsız'));
        headBtn.appendChild(el('span', 'dk-group-count', `${runningCount}/${standalone.length} çalışıyor`));

        const listEl = el('div', 'dk-group-list');
        for (const c of standalone) listEl.appendChild(renderContainerRow(c));

        groupEl.appendChild(headBtn);
        groupEl.appendChild(listEl);
        $body.appendChild(groupEl);
      } else {
        const listEl = el('div', 'dk-list');
        for (const c of standalone) listEl.appendChild(renderContainerRow(c));
        $body.appendChild(listEl);
      }
    }
  }

  function renderImagesTab() {
    if (imageList.length === 0) {
      renderStateBox(
        'İmaj yok',
        'Henüz indirilmiş bir Docker imajı bulunmuyor.',
        null,
        false
      );
      return;
    }

    const filtered = sortImages(
      filterImages(imageList, {
        filter: viewState.images.filter,
        query: filterText,
      }),
      viewState.images.sort
    );

    if (filtered.length === 0) {
      const clearBtn = el('button', 'dk-btn primary', 'Filtreyi temizle');
      clearBtn.type = 'button';
      clearBtn.addEventListener('click', clearActiveFilters);
      renderStateBox(
        'Bu filtreye uyan imaj yok',
        'Filtreyi değiştirerek veya temizleyerek tekrar deneyin.',
        clearBtn,
        false
      );
      return;
    }

    const listEl = el('div', 'dk-list');
    const nowMs = Date.now();
    for (const img of filtered) {
      const key = `i:${img.id}:${img.repository}:${img.tag}`;
      const isBusy = busyKeys.has(key);
      const wrap = el('div', 'dk-row-wrap');
      const row = el('div', 'dk-row dk-img-row');

      const main = el('div', 'dk-main');
      const nameLine = el('div', 'dk-name-line');
      const repoTag = `${img.repository || '<none>'}:${img.tag || '<none>'}`;
      const nameEl = el('span', 'dk-name', repoTag);
      nameEl.title = repoTag;
      nameLine.appendChild(nameEl);
      if (img.inUse) {
        nameLine.appendChild(el('span', 'dk-badge in-use', 'kullanımda'));
      }
      main.appendChild(nameLine);
      row.appendChild(main);

      const shortId = (img.id || '').replace(/^sha256:/i, '').slice(0, 12);
      const idEl = el('div', 'dk-mono dk-img-id', shortId);
      idEl.title = img.id || '';
      row.appendChild(idEl);

      row.appendChild(el('div', 'dk-mono dk-img-size', img.size || ''));
      const ts = getImageTimestamp(img);
      const relCreated = ts !== null ? formatRelativeDate(ts, nowMs) : (img.created || '');
      const exactCreated = ts !== null ? formatExactDate(ts) : (img.createdAt || img.created || '');
      const createdEl = el('div', 'dk-muted dk-img-created', relCreated);
      createdEl.title = exactCreated;
      row.appendChild(createdEl);

      const actions = el('div', 'dk-actions');
      if (isBusy) {
        const sp = el('span', 'dk-spinner');
        sp.setAttribute('aria-label', 'Siliniyor');
        actions.appendChild(sp);
      }
      actions.appendChild(
        makeIconBtn('trash', 'Sil', () => runRemoveImage(img), {
          danger: true,
          disabled: isBusy,
        })
      );
      row.appendChild(actions);
      wrap.appendChild(row);

      if (rowErrors[key]) {
        wrap.appendChild(el('div', 'dk-row-err', rowErrors[key]));
      }
      listEl.appendChild(wrap);
    }

    $body.appendChild(listEl);
  }

  function renderBody() {
    if (!$body) return;
    clearNode($body);

    if (!engineStatus) {
      renderStateBox('Docker kontrol ediliyor...', 'Docker Engine durumu sorgulanıyor.', null, false);
      return;
    }

    if (!engineStatus.ok) {
      if (engineStatus.reason === 'missing') {
        const code = el('span', 'dk-state-code', 'docker.com/get-started');
        renderStateBox(
          'Docker kurulu değil',
          'Bu bilgisayarda Docker CLI bulunamadı. Başlamak için Docker Desktop kurabilirsiniz:',
          code,
          true
        );
      } else if (engineStatus.reason === 'daemon') {
        renderStateBox(
          "Docker Engine çalışmıyor (Docker Desktop'ı başlat)",
          'Docker Desktop veya Docker Engine servisini başlattıktan sonra tekrar deneyin.',
          null,
          true
        );
      } else {
        renderStateBox(
          'Docker bağlantı hatası',
          engineStatus.message || 'Docker ile iletişim kurulamadı.',
          null,
          true
        );
      }
      return;
    }

    if (activeTab === 'containers') {
      renderContainersTab();
    } else {
      renderImagesTab();
    }
  }

  function hasRunningContainers() {
    return containerList.some((c) => c.state === 'running');
  }

  async function fetchStatus(nonce) {
    if (!hooks.api || typeof hooks.api.status !== 'function') return false;
    try {
      const st = await hooks.api.status();
      if (!opened || nonce !== refreshNonce) return false;
      engineStatus = st || { ok: false, reason: 'error', message: 'Durum alınamadı' };
      syncEnginePill();
      return Boolean(engineStatus.ok);
    } catch (err) {
      if (!opened || nonce !== refreshNonce) return false;
      engineStatus = { ok: false, reason: 'error', message: (err && err.message) || 'Durum alınamadı' };
      syncEnginePill();
      return false;
    }
  }

  async function refreshAll(forceStatus = false) {
    if (!opened || !hooks.api || refreshInFlight) return;
    const nonce = refreshNonce;
    setRefreshing(true);

    try {
      if (forceStatus || !engineStatus || !engineStatus.ok) {
        const ok = await fetchStatus(nonce);
        if (!opened || nonce !== refreshNonce) return;
        if (!ok) {
          containerList = [];
          imageList = [];
          statsMap = Object.create(null);
          lastRefreshAt = new Date();
          syncLastRefresh();
          syncHeaderSummary();
          syncTabs();
          syncViewBar();
          renderBody();
          return;
        }
      }

      const [cList, iList] = await Promise.all([
        typeof hooks.api.containers === 'function' ? hooks.api.containers() : [],
        typeof hooks.api.images === 'function' ? hooks.api.images() : [],
      ]);
      if (!opened || nonce !== refreshNonce) return;

      containerList = Array.isArray(cList) ? cList : [];
      imageList = Array.isArray(iList) ? iList : [];

      if (hasRunningContainers() && typeof hooks.api.stats === 'function') {
        try {
          const map = await hooks.api.stats();
          if (!opened || nonce !== refreshNonce) return;
          statsMap = map && typeof map === 'object' ? map : Object.create(null);
        } catch (_) {
          // Keep previous stats on transient error
        }
      } else {
        statsMap = Object.create(null);
      }

      lastRefreshAt = new Date();
      syncLastRefresh();
      syncHeaderSummary();
      syncTabs();
      syncViewBar();
      renderBody();
    } catch (_) {
      // Keep previous list on transient error
    } finally {
      if (nonce === refreshNonce) {
        setRefreshing(false);
      }
    }
  }

  function syncModeButton() {
    if (!$modeBtn) return;
    const docked = currentMode === 'dock';
    const tip = docked ? 'Pencerede aç' : 'Kenara yerleştir';
    $modeBtn.title = tip;
    $modeBtn.setAttribute('aria-label', tip);
    clearNode($modeBtn);
    $modeBtn.appendChild(docked ? ICONS.popout() : ICONS.dockRight());
  }

  function canDock() {
    return Boolean(hooks.dockHost);
  }

  function isDocked() {
    return currentMode === 'dock' && canDock();
  }

  function notifyDockChange(isOpen) {
    if (typeof hooks.onDockChange === 'function') {
      try {
        hooks.onDockChange(Boolean(isOpen));
      } catch (_) {
        // Ignore callback errors
      }
    }
  }

  function mountCard(asDock) {
    if (!$overlay) buildDom();
    const prevScrollTop = $body ? $body.scrollTop : 0;
    const prevScrollLeft = $body ? $body.scrollLeft : 0;
    const activeInside =
      document.activeElement && $card && $card.contains(document.activeElement) ? document.activeElement : null;

    if (asDock && hooks.dockHost) {
      $overlay.hidden = true;
      $card.classList.add('dk-docked');
      $card.classList.remove('dk-modal');
      $card.setAttribute('role', 'region');
      $card.removeAttribute('aria-modal');
      if ($card.parentNode !== hooks.dockHost) {
        hooks.dockHost.appendChild($card);
      }
      const wasDocked = mountedInDock;
      hooks.dockHost.hidden = false;
      mountedInDock = true;
      if (!wasDocked) {
        notifyDockChange(true);
      }
    } else {
      const wasDocked = mountedInDock;
      if (hooks.dockHost) {
        hooks.dockHost.hidden = true;
      }
      mountedInDock = false;
      if (wasDocked) {
        notifyDockChange(false);
      }
      $card.classList.remove('dk-docked');
      $card.classList.add('dk-modal');
      $card.setAttribute('role', 'dialog');
      $card.setAttribute('aria-modal', 'true');
      if ($card.parentNode !== $overlay) {
        $overlay.appendChild($card);
      }
      $overlay.hidden = false;
    }

    if ($body) {
      $body.scrollTop = prevScrollTop;
      $body.scrollLeft = prevScrollLeft;
    }
    if (activeInside && typeof activeInside.focus === 'function' && $card.contains(activeInside)) {
      activeInside.focus({ preventScroll: true });
    }
    syncModeButton();
  }

  function open() {
    if (!$overlay) buildDom();
    if (opened) {
      if (!mountedInDock) $card.focus();
      return;
    }
    const wantDock = isDocked();
    prevFocus = wantDock ? null : document.activeElement;
    opened = true;
    refreshNonce++;
    setRefreshing(false);
    mountCard(wantDock);
    syncTabs();
    syncEnginePill();
    syncHeaderSummary();
    syncLastRefresh();
    syncAutoControls();
    syncViewBar();
    renderBody();
    if (!wantDock) {
      $card.focus();
    }
    refreshAll(true);
    startAutoTimer();
  }

  function close() {
    if (!opened) return;
    if (pendingConfirm) resolveConfirm(false);
    const wasDocked = mountedInDock;
    opened = false;
    refreshNonce++;
    stopAutoTimer();
    setRefreshing(false);
    if ($overlay) $overlay.hidden = true;
    if (wasDocked) {
      if (hooks.dockHost) hooks.dockHost.hidden = true;
      mountedInDock = false;
      notifyDockChange(false);
    } else if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) {
      prevFocus.focus();
    }
    prevFocus = null;
  }

  function toggle() {
    if (opened) close();
    else open();
  }

  function isOpen() {
    return opened;
  }

  function mode() {
    return currentMode;
  }

  function setMode(m) {
    if (!VALID_MODES.has(m)) return currentMode;
    const changed = currentMode !== m;
    currentMode = m;
    saveMode(m);
    syncModeButton();
    if (opened && changed) {
      const wantDock = isDocked();
      if (wantDock !== mountedInDock) {
        if (!wantDock && !prevFocus) {
          prevFocus = document.activeElement;
        }
        mountCard(wantDock);
        if (!wantDock && (!document.activeElement || !$card.contains(document.activeElement))) {
          $card.focus();
        }
      }
    }
    return currentMode;
  }

  function init(opts = {}) {
    hooks = {
      api: opts.api || null,
      openTerminal: typeof opts.openTerminal === 'function' ? opts.openTerminal : null,
      dockHost: opts.dockHost || null,
      onDockChange: typeof opts.onDockChange === 'function' ? opts.onDockChange : null,
    };
  }

  const api = {
    init,
    open,
    close,
    toggle,
    isOpen,
    mode,
    setMode,
  };

  if (typeof module !== 'undefined' && module.exports) {
    api._helpers = {
      parseHumanBytes,
      parseDockerDate,
      formatRelativeDate,
      formatExactDate,
      classifyContainerState,
      countContainerStates,
      filterContainers,
      sortContainers,
      groupAndSortContainers,
      isDanglingImage,
      countImageFilters,
      filterImages,
      sortImages,
      getImageSizeBytes,
      getImageTimestamp,
    };
  }

  return api;
})();

if (typeof window !== 'undefined') {
  window.dockerPanel = dockerPanel;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = dockerPanel;
}
