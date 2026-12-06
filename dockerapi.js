'use strict';

const childProcess = require('child_process');

const CONTAINER_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const IMAGE_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,255}$/;
const VALID_ACTIONS = new Set(['start', 'stop', 'restart', 'pause', 'unpause', 'remove']);

const DEFAULT_TIMEOUT = 15000;
const ACTION_TIMEOUT = 30000;
const DEFAULT_MAX_BUFFER = 16 * 1024 * 1024;

let execFileImpl = childProcess.execFile;

function _setExecFile(fn) {
  execFileImpl = typeof fn === 'function' ? fn : childProcess.execFile;
}

function isValidContainerRef(ref) {
  return typeof ref === 'string' && CONTAINER_REF_RE.test(ref);
}

function isValidImageRef(ref) {
  return typeof ref === 'string' && IMAGE_REF_RE.test(ref);
}

function classifyError(err, stderr, stdout) {
  const errMsg = (err && err.message) || '';
  const combined = `${stderr || ''}\n${stdout || ''}\n${errMsg}`.toLowerCase();
  const cleanMsg = (stderr || '').trim() || (stdout || '').trim() || errMsg.trim() || 'Docker error';

  if (err && err.code === 'ENOENT') {
    return { reason: 'missing', message: cleanMsg };
  }

  if (
    combined.includes('cannot connect to the docker daemon') ||
    combined.includes('error during connect') ||
    combined.includes('is the docker daemon running') ||
    combined.includes('the system cannot find the file specified') ||
    combined.includes('pipe/docker') ||
    combined.includes('connection refused') ||
    (combined.includes('dial unix') && combined.includes('no such file or directory'))
  ) {
    return { reason: 'daemon', message: cleanMsg };
  }

  return { reason: 'error', message: cleanMsg };
}

function runDocker(args, opts = {}) {
  const timeout = typeof opts.timeout === 'number' ? opts.timeout : DEFAULT_TIMEOUT;
  const maxBuffer = typeof opts.maxBuffer === 'number' ? opts.maxBuffer : DEFAULT_MAX_BUFFER;

  return new Promise((resolve) => {
    try {
      execFileImpl(
        'docker',
        args,
        { timeout, windowsHide: true, maxBuffer },
        (err, stdout, stderr) => {
          const out = typeof stdout === 'string' ? stdout : String(stdout || '');
          const errOut = typeof stderr === 'string' ? stderr : String(stderr || '');
          if (err) {
            const { reason, message } = classifyError(err, errOut, out);
            resolve({ ok: false, reason, message, stdout: out, stderr: errOut });
            return;
          }
          resolve({ ok: true, stdout: out, stderr: errOut });
        }
      );
    } catch (err) {
      const { reason, message } = classifyError(err, '', '');
      resolve({ ok: false, reason, message, stdout: '', stderr: '' });
    }
  });
}

function parseJsonLines(stdout) {
  const items = [];
  if (!stdout) return items;
  const lines = stdout.split(/\r?\n/);
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    try {
      items.push(JSON.parse(line));
    } catch (_) {
      // Ignore malformed lines
    }
  }
  return items;
}

function parseLabels(labelStr) {
  const map = Object.create(null);
  if (typeof labelStr !== 'string' || !labelStr.trim()) return map;
  for (const part of labelStr.split(',')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) map[key] = val;
  }
  return map;
}

function stripSha256(str) {
  return typeof str === 'string' ? str.replace(/^sha256:/i, '').toLowerCase() : '';
}

function isImageUsedByRefs(img, usedRefs) {
  if (!usedRefs || usedRefs.size === 0) return false;
  const repo = img.repository;
  const tag = img.tag;
  const idHex = stripSha256(img.id);

  if (repo && repo !== '<none>' && tag && tag !== '<none>') {
    const full = `${repo}:${tag}`;
    if (usedRefs.has(full)) return true;
    if (tag === 'latest' && usedRefs.has(repo)) return true;
    if (usedRefs.has(`docker.io/library/${full}`) || usedRefs.has(`library/${full}`)) return true;
    if (tag === 'latest' && (usedRefs.has(`docker.io/library/${repo}`) || usedRefs.has(`library/${repo}`))) {
      return true;
    }
  }

  if (idHex && idHex.length >= 12) {
    for (const ref of usedRefs) {
      const refHex = stripSha256(ref);
      if (/^[0-9a-f]{12,64}$/.test(refHex)) {
        if (refHex.startsWith(idHex) || idHex.startsWith(refHex)) return true;
      }
    }
  }

  return false;
}

async function status() {
  const res = await runDocker(['version', '--format', '{{.Server.Version}}'], { timeout: 8000 });
  if (!res.ok) {
    return { ok: false, reason: res.reason, message: res.message };
  }
  const version = res.stdout.trim();
  if (!version || version === '<no value>') {
    return { ok: false, reason: 'daemon', message: 'Docker Engine version unavailable' };
  }
  return { ok: true, version };
}

async function containers() {
  const res = await runDocker(['ps', '-a', '--no-trunc', '--format', '{{json .}}']);
  if (!res.ok) return [];

  return parseJsonLines(res.stdout).map((row) => {
    const labels = parseLabels(row.Labels);
    const project = labels['com.docker.compose.project'];
    const service = labels['com.docker.compose.service'];
    const rawName = typeof row.Names === 'string' ? row.Names.split(',')[0] : '';
    return {
      id: String(row.ID || ''),
      name: rawName.replace(/^\//, '').trim(),
      image: String(row.Image || ''),
      state: String(row.State || '').toLowerCase(),
      status: String(row.Status || ''),
      ports: String(row.Ports || ''),
      created: String(row.CreatedAt || row.RunningFor || ''),
      compose: project ? { project, service: service || '' } : null,
    };
  });
}

async function images() {
  const [imgRes, psRes] = await Promise.all([
    runDocker(['images', '--format', '{{json .}}']),
    runDocker(['ps', '-a', '--format', '{{.Image}}']),
  ]);
  if (!imgRes.ok) return [];

  const usedRefs = new Set();
  if (psRes.ok && psRes.stdout) {
    for (const line of psRes.stdout.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed) usedRefs.add(trimmed);
    }
  }

  return parseJsonLines(imgRes.stdout).map((row) => {
    const item = {
      id: String(row.ID || ''),
      repository: String(row.Repository || '<none>'),
      tag: String(row.Tag || '<none>'),
      size: String(row.Size || ''),
      sizeBytes: parseHumanBytes(row.Size),
      created: String(row.CreatedSince || row.CreatedAt || ''),
      createdAt: String(row.CreatedAt || ''),
      inUse: false,
    };
    item.inUse = isImageUsedByRefs(item, usedRefs);
    return item;
  });
}

function parsePercent(str) {
  if (typeof str !== 'string') return 0;
  const trimmed = str.trim();
  if (!trimmed || trimmed === '--' || trimmed.toLowerCase() === 'n/a') return 0;
  const cleaned = trimmed.endsWith('%') ? trimmed.slice(0, -1).trim() : trimmed;
  const val = Number(cleaned);
  return Number.isFinite(val) && val >= 0 ? val : 0;
}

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
  if (!Number.isFinite(num) || num < 0) return 0;
  if (num === 0) return 0;

  const unitKey = (match[2] || 'b').toLowerCase();
  const mult = BYTE_UNITS[unitKey];
  if (!mult) return 0;

  return Math.round(num * mult);
}

function parseBytePair(str) {
  if (typeof str !== 'string' || !str.trim()) return [0, 0];
  const parts = str.split('/');
  if (parts.length < 2) return [parseHumanBytes(parts[0]), 0];
  return [parseHumanBytes(parts[0]), parseHumanBytes(parts[1])];
}

const DOCKER_DATE_RE =
  /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})(?:\s+\S+)?$/i;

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

  // Fallback for ISO-like timestamps without explicit timezone
  if (/^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}/.test(trimmed)) {
    const parsed = Date.parse(trimmed.replace(' ', 'T'));
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function parsePids(val) {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val >= 0 ? Math.trunc(val) : 0;
  }
  if (typeof val !== 'string') return 0;
  const trimmed = val.trim();
  if (!trimmed || trimmed === '--' || trimmed.toLowerCase() === 'n/a') return 0;
  const n = Number.parseInt(trimmed, 10);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

async function stats() {
  const res = await runDocker(['stats', '--no-stream', '--format', '{{json .}}'], { timeout: 15000 });
  if (!res.ok) return {};

  const map = Object.create(null);
  for (const row of parseJsonLines(res.stdout)) {
    const name = String(row.Name || '').replace(/^\//, '').trim();
    const id = String(row.ID || row.Container || '').trim();
    if (!name && !id) continue;

    const [memUsed, memLimit] = parseBytePair(row.MemUsage);
    const [netRx, netTx] = parseBytePair(row.NetIO);
    const [blockRead, blockWrite] = parseBytePair(row.BlockIO);
    let memPerc = parsePercent(row.MemPerc);
    if (memPerc === 0 && memUsed > 0 && memLimit > 0 && (!row.MemPerc || String(row.MemPerc).trim() === '--')) {
      memPerc = Number(((memUsed / memLimit) * 100).toFixed(2));
    }

    const entry = {
      cpu: parsePercent(row.CPUPerc),
      memUsed,
      memLimit,
      memPerc,
      netRx,
      netTx,
      blockRead,
      blockWrite,
      pids: parsePids(row.PIDs),
    };

    if (name) map[name] = entry;
    if (id) {
      map[id] = entry;
      if (id.length > 12) {
        map[id.slice(0, 12)] = entry;
      }
    }
  }
  return map;
}

async function containerAction(action, ref, opts = {}) {
  if (typeof action !== 'string' || !VALID_ACTIONS.has(action)) {
    return { ok: false, message: 'invalid' };
  }
  if (!isValidContainerRef(ref)) {
    return { ok: false, message: 'invalid' };
  }

  let args;
  if (action === 'remove') {
    args = opts && opts.force === true ? ['rm', '-f', ref] : ['rm', ref];
  } else {
    args = [action, ref];
  }

  const res = await runDocker(args, { timeout: ACTION_TIMEOUT });
  if (!res.ok) {
    return { ok: false, message: res.message };
  }
  return { ok: true, message: res.stdout.trim() };
}

async function removeImage(ref, opts = {}) {
  if (!isValidImageRef(ref)) {
    return { ok: false, message: 'invalid' };
  }
  const args = opts && opts.force === true ? ['rmi', '-f', ref] : ['rmi', ref];
  const res = await runDocker(args, { timeout: ACTION_TIMEOUT });
  if (!res.ok) {
    return { ok: false, message: res.message };
  }
  return { ok: true, message: res.stdout.trim() };
}

function terminalCommand(kind, ref) {
  if (!isValidContainerRef(ref)) return null;
  if (kind === 'logs') {
    return `docker logs -f --tail 200 ${ref}`;
  }
  if (kind === 'shell') {
    return `docker exec -it ${ref} sh -c "command -v bash >/dev/null && exec bash || exec sh"`;
  }
  return null;
}

module.exports = {
  status,
  containers,
  images,
  stats,
  containerAction,
  removeImage,
  terminalCommand,
  isValidContainerRef,
  isValidImageRef,
  parseHumanBytes,
  parseBytePair,
  parsePercent,
  parseDockerDate,
  _setExecFile,
};
