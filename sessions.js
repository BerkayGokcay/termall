'use strict';

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const CLIS = ['claude', 'gemini', 'codex', 'agy'];
const TITLE_MAX_LEN = 80;
const LIST_HEAD_BYTES = 65536;

/**
 * Return true if `p` looks like a Windows drive-letter or UNC path.
 */
function isWindowsPath(p) {
  if (!p || typeof p !== 'string') return false;
  return /^[a-zA-Z]:([\\/]|$)/.test(p) || p.startsWith('\\\\');
}

function stripQuotes(p) {
  let s = p.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    s = s.slice(1, -1);
  }
  return s;
}

/**
 * Normalize a path for comparison.
 * Windows paths (drive letter / UNC) or win32 platform: win32 normalization + lowercased.
 * POSIX paths on non-win32 platforms: posix normalization, case-sensitive, no trailing slash (except "/").
 */
function normalizePath(p, platform = process.platform) {
  if (!p || typeof p !== 'string') return '';
  let s = stripQuotes(p);
  if (!s) return '';

  if (isWindowsPath(s) || platform === 'win32') {
    s = path.win32.normalize(s.replace(/\//g, '\\'));
    // Strip trailing backslashes except for drive roots like C:\
    while (s.length > 3 && s.endsWith('\\')) {
      s = s.slice(0, -1);
    }
    return s.toLowerCase();
  }

  s = path.posix.normalize(s);
  while (s.length > 1 && s.endsWith('/')) {
    s = s.slice(0, -1);
  }
  return s;
}

/**
 * Normalize a session title into a single line <= 80 chars, or null.
 */
function cleanTitle(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.replace(/\s+/g, ' ').trim();
  if (!s) return null;
  if (s.length <= TITLE_MAX_LEN) return s;
  return s.slice(0, TITLE_MAX_LEN - 1).trimEnd() + '…';
}

/**
 * Read at most `maxBytes` from the start of a file as UTF-8.
 */
async function readHead(filePath, maxBytes = 8192) {
  let fh;
  try {
    fh = await fsp.open(filePath, 'r');
    const buf = Buffer.allocUnsafe(maxBytes);
    const { bytesRead } = await fh.read(buf, 0, maxBytes, 0);
    return buf.toString('utf8', 0, bytesRead);
  } catch {
    return null;
  } finally {
    if (fh) {
      try { await fh.close(); } catch {}
    }
  }
}

/**
 * Safe fs.promises.stat returning null on error.
 */
async function safeStat(filePath) {
  try {
    return await fsp.stat(filePath);
  } catch {
    return null;
  }
}

/**
 * Safe fs.promises.readdir withFileTypes returning [] on error.
 */
async function safeReaddir(dirPath) {
  try {
    return await fsp.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
}

// ---------------------------------------------------------------------------
// Claude Code (~/.claude/projects/<encoded-cwd>/<uuid>.jsonl)
// Verified against local claude installation and ~/.claude/projects.
// ---------------------------------------------------------------------------

function encodeClaudeCwd(cwd, platform = process.platform) {
  let s = stripQuotes(cwd);
  if (isWindowsPath(s) || platform === 'win32') {
    s = path.win32.normalize(s.replace(/\//g, '\\'));
    while (s.length > 3 && s.endsWith('\\')) {
      s = s.slice(0, -1);
    }
  } else {
    s = path.posix.normalize(s);
    while (s.length > 1 && s.endsWith('/')) {
      s = s.slice(0, -1);
    }
  }
  return s.replace(/[^a-zA-Z0-9-]/g, '-');
}

const CLAUDE_WRAPPER_RE = /<(local-command-caveat|command-name|command-message|command-args|local-command-stdout|system-reminder|task-notification)\b[^>]*>[\s\S]*?<\/\1>/gi;
const CLAUDE_WRAPPER_OPEN_RE = /^<(local-command-caveat|command-name|command-message|command-args|local-command-stdout|system-reminder|task-notification)\b/i;

function extractClaudeUserText(message) {
  if (!message || typeof message !== 'object') return null;
  const content = message.content;
  const parts = [];
  if (typeof content === 'string') {
    parts.push(content);
  } else if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== 'object') continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        parts.push(block.text);
      }
    }
  }
  for (const part of parts) {
    const stripped = part.replace(CLAUDE_WRAPPER_RE, ' ').trim();
    if (!stripped || CLAUDE_WRAPPER_OPEN_RE.test(stripped)) continue;
    const title = cleanTitle(stripped);
    if (title) return title;
  }
  return null;
}

function extractClaudeTitle(head) {
  if (!head) return null;
  let summaryTitle = null;
  let firstUserTitle = null;

  for (const line of head.split(/\r?\n/)) {
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;

    if (obj.type === 'summary' && typeof obj.summary === 'string') {
      const t = cleanTitle(obj.summary);
      if (t) summaryTitle = t;
    } else if (!firstUserTitle && obj.type === 'user' && !obj.isMeta) {
      const t = extractClaudeUserText(obj.message);
      if (t) firstUserTitle = t;
    }
  }

  return summaryTitle || firstUserTitle || null;
}

async function scanClaude(cwd, sinceMs, home, platform) {
  const projectsDir = path.join(home, '.claude', 'projects');
  const entries = await safeReaddir(projectsDir);
  if (!entries.length) return [];

  const isWin = isWindowsPath(stripQuotes(cwd)) || platform === 'win32';
  const targetEncoded = encodeClaudeCwd(cwd, platform);
  const targetCompare = isWin ? targetEncoded.toLowerCase() : targetEncoded;
  const matchDir = entries.find(
    (e) => e.isDirectory() && (isWin ? e.name.toLowerCase() : e.name) === targetCompare
  );
  if (!matchDir) return [];

  const dirPath = path.join(projectsDir, matchDir.name);
  const files = await safeReaddir(dirPath);

  const candidates = [];
  await Promise.all(
    files.map(async (f) => {
      if (!f.isFile()) return;
      if (!f.name.endsWith('.jsonl')) return;
      if (f.name.startsWith('agent-')) return;

      const filePath = path.join(dirPath, f.name);
      const st = await safeStat(filePath);
      if (!st || st.mtimeMs < sinceMs) return;

      candidates.push({
        cli: 'claude',
        id: f.name.slice(0, -'.jsonl'.length),
        mtime: st.mtimeMs,
        filePath,
      });
    })
  );

  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates;
}

async function latestClaude(cwd, sinceMs, home, platform) {
  const items = await scanClaude(cwd, sinceMs, home, platform);
  return items.length ? items[0].id : null;
}

async function listClaude(cwd, limit, home, platform) {
  const items = (await scanClaude(cwd, 0, home, platform)).slice(0, limit);
  return Promise.all(
    items.map(async (it) => {
      const head = await readHead(it.filePath, LIST_HEAD_BYTES);
      return {
        cli: it.cli,
        id: it.id,
        mtime: it.mtime,
        title: extractClaudeTitle(head),
      };
    })
  );
}

// ---------------------------------------------------------------------------
// Antigravity CLI (~/.gemini/antigravity-cli/)
// Verified against local agy installation and ~/.gemini/antigravity-cli.
// Metadata index: conversation_summaries.db (conversation_summaries table)
// Live mtime: conversations/<id>.db and conversations/<id>.db-wal
// ---------------------------------------------------------------------------

function uriToNormalizedPath(uri, platform = process.platform) {
  if (!uri || typeof uri !== 'string') return '';
  if (/^file:\/\//i.test(uri)) {
    try {
      const parsed = new URL(uri);
      let pathname = decodeURIComponent(parsed.pathname);
      if (parsed.hostname && parsed.hostname.toLowerCase() !== 'localhost') {
        return normalizePath(`\\\\${parsed.hostname}${pathname}`, platform);
      }
      if (/^\/[a-zA-Z]:([\\/]|$)/.test(pathname)) {
        pathname = pathname.slice(1);
      }
      return normalizePath(pathname, platform);
    } catch {
      // Fallback for malformed file:// URIs
      let stripped = uri.replace(/^file:\/\//i, '');
      if (/^\/[a-zA-Z]:([\\/]|$)/.test(stripped)) {
        stripped = stripped.slice(1);
      }
      try {
        return normalizePath(decodeURIComponent(stripped), platform);
      } catch {
        return normalizePath(stripped, platform);
      }
    }
  }
  return normalizePath(uri, platform);
}

async function scanAgy(cwd, sinceMs, home, platform) {
  const agyDir = path.join(home, '.gemini', 'antigravity-cli');
  const summaryDbPath = path.join(agyDir, 'conversation_summaries.db');
  if (!(await safeStat(summaryDbPath))) return [];

  let DatabaseSync;
  try {
    ({ DatabaseSync } = require('node:sqlite'));
  } catch {
    return [];
  }

  const targetCwd = normalizePath(cwd, platform);
  let rows;
  let db;
  try {
    db = new DatabaseSync(summaryDbPath, { readOnly: true });
    const cols = new Set(
      db.prepare('PRAGMA table_info(conversation_summaries)').all().map((c) => c.name)
    );
    const selectCols = ['conversation_id', 'workspace_uris'];
    if (cols.has('title')) selectCols.push('title');
    if (cols.has('preview')) selectCols.push('preview');

    rows = db
      .prepare(
        `SELECT ${selectCols.join(', ')} FROM conversation_summaries WHERE parent_conversation_id = ''`
      )
      .all();
  } catch {
    return [];
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }

  const convsDir = path.join(agyDir, 'conversations');
  const candidates = [];

  await Promise.all(
    rows.map(async (row) => {
      if (!row || !row.conversation_id || !row.workspace_uris) return;
      let uris;
      try {
        uris = JSON.parse(row.workspace_uris);
      } catch {
        return;
      }
      if (!Array.isArray(uris)) return;

      const matchesCwd = uris.some((u) => uriToNormalizedPath(u, platform) === targetCwd);
      if (!matchesCwd) return;

      const dbFile = path.join(convsDir, `${row.conversation_id}.db`);
      const walFile = path.join(convsDir, `${row.conversation_id}.db-wal`);
      const [stDb, stWal] = await Promise.all([safeStat(dbFile), safeStat(walFile)]);
      const mtimeMs = Math.max(stDb ? stDb.mtimeMs : -1, stWal ? stWal.mtimeMs : -1);
      if (mtimeMs < sinceMs || mtimeMs < 0) return;

      candidates.push({
        cli: 'agy',
        id: row.conversation_id,
        mtime: mtimeMs,
        title: cleanTitle(row.title) || cleanTitle(row.preview) || null,
      });
    })
  );

  candidates.sort((a, b) => b.mtime - a.mtime);
  return candidates;
}

async function latestAgy(cwd, sinceMs, home, platform) {
  const items = await scanAgy(cwd, sinceMs, home, platform);
  return items.length ? items[0].id : null;
}

async function listAgy(cwd, limit, home, platform) {
  return (await scanAgy(cwd, 0, home, platform)).slice(0, limit);
}

// ---------------------------------------------------------------------------
// OpenAI Codex CLI (~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl)
// unverified: codex CLI not installed and no ~/.codex/sessions directory on this machine
// ---------------------------------------------------------------------------

function extractCodexTitle(head) {
  if (!head) return null;
  const lines = head.split(/\r?\n/);
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;

    // Format 1: event_msg with payload.type === 'user_message'
    if (obj.type === 'event_msg' && obj.payload?.type === 'user_message') {
      const t = cleanTitle(obj.payload.message);
      if (t) return t;
    }

    // Format 2: response_item / message with role === 'user'
    const msg = obj.type === 'response_item' ? obj.payload : obj;
    if (msg && msg.role === 'user') {
      const content = msg.content;
      const texts = [];
      if (typeof content === 'string') {
        texts.push(content);
      } else if (Array.isArray(content)) {
        for (const b of content) {
          if (b && typeof b.text === 'string') texts.push(b.text);
        }
      }
      for (const txt of texts) {
        const trimmed = txt.trim();
        if (!trimmed || /^<(environment_context|INSTRUCTIONS|user_instructions)\b/i.test(trimmed)) continue;
        const t = cleanTitle(trimmed);
        if (t) return t;
      }
    }
  }
  return null;
}

async function scanCodex(cwd, sinceMs, home, limit, withTitle, platform) {
  // unverified: codex CLI not installed and no ~/.codex/sessions directory on this machine
  const sessionsRoot = path.join(home, '.codex', 'sessions');
  const years = (await safeReaddir(sessionsRoot))
    .filter((e) => e.isDirectory() && /^\d{4}$/.test(e.name))
    .sort((a, b) => b.name.localeCompare(a.name));

  const files = [];

  for (const y of years) {
    const yNum = Number(y.name);
    if (sinceMs > 0 && Date.UTC(yNum + 1, 0, 2) < sinceMs) break;

    const yearDir = path.join(sessionsRoot, y.name);
    const months = (await safeReaddir(yearDir))
      .filter((e) => e.isDirectory() && /^\d{2}$/.test(e.name))
      .sort((a, b) => b.name.localeCompare(a.name));

    for (const m of months) {
      const mNum = Number(m.name);
      if (sinceMs > 0 && Date.UTC(yNum, mNum, 2) < sinceMs) break;

      const monthDir = path.join(yearDir, m.name);
      const days = (await safeReaddir(monthDir))
        .filter((e) => e.isDirectory() && /^\d{2}$/.test(e.name))
        .sort((a, b) => b.name.localeCompare(a.name));

      for (const d of days) {
        const dNum = Number(d.name);
        // 2-day margin covers UTC+14 / local timezone differences
        if (sinceMs > 0 && Date.UTC(yNum, mNum - 1, dNum + 2) < sinceMs) break;

        const dayDir = path.join(monthDir, d.name);
        const dayFiles = await safeReaddir(dayDir);

        await Promise.all(
          dayFiles.map(async (f) => {
            if (!f.isFile()) return;
            if (!f.name.startsWith('rollout-') || !f.name.endsWith('.jsonl')) return;
            const filePath = path.join(dayDir, f.name);
            const st = await safeStat(filePath);
            if (!st || st.mtimeMs < sinceMs) return;
            files.push({ name: f.name, filePath, mtime: st.mtimeMs });
          })
        );
      }
    }
  }

  files.sort((a, b) => b.mtime - a.mtime);

  const targetCwd = normalizePath(cwd, platform);
  const results = [];
  const headBytes = withTitle ? LIST_HEAD_BYTES : 8192;

  for (const f of files) {
    if (results.length >= limit) break;
    const head = await readHead(f.filePath, headBytes);
    if (!head) continue;
    const firstLine = head.split(/\r?\n/, 1)[0];
    if (!firstLine) continue;

    let meta;
    try {
      meta = JSON.parse(firstLine);
    } catch {
      continue;
    }

    const payload = meta && typeof meta.payload === 'object' ? meta.payload : meta;
    if (!payload || !payload.cwd) continue;
    if (normalizePath(payload.cwd, platform) !== targetCwd) continue;

    let id = typeof payload.id === 'string' && payload.id ? payload.id : null;
    if (!id) {
      const mUuid = f.name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i);
      if (mUuid) id = mUuid[1];
    }
    if (!id) continue;

    results.push({
      cli: 'codex',
      id,
      mtime: f.mtime,
      title: withTitle ? extractCodexTitle(head) : null,
    });
  }

  return results;
}

async function latestCodex(cwd, sinceMs, home, platform) {
  const items = await scanCodex(cwd, sinceMs, home, 1, false, platform);
  return items.length ? items[0].id : null;
}

async function listCodex(cwd, limit, home, platform) {
  return scanCodex(cwd, 0, home, limit, true, platform);
}

// ---------------------------------------------------------------------------
// Gemini CLI (~/.gemini/tmp/<project_hash_or_slug>/chats/session-*.json[l])
// unverified: gemini CLI not installed and no ~/.gemini/tmp directory on this machine
// ---------------------------------------------------------------------------

function sha256Hex(str) {
  return crypto.createHash('sha256').update(str).digest('hex');
}

async function findGeminiProjectDirs(cwd, home, platform) {
  const tmpDir = path.join(home, '.gemini', 'tmp');
  const entries = await safeReaddir(tmpDir);
  if (!entries.length) return [];

  const isWin = isWindowsPath(stripQuotes(cwd)) || platform === 'win32';
  const targetCwd = normalizePath(cwd, platform);
  const dirs = new Set();

  // 1. Check ~/.gemini/projects.json slug registry (newer Gemini CLI)
  const projectsJsonPath = path.join(home, '.gemini', 'projects.json');
  const projRaw = await readHead(projectsJsonPath, 65536);
  if (projRaw) {
    try {
      const parsed = JSON.parse(projRaw);
      const map = parsed && typeof parsed.projects === 'object' ? parsed.projects : parsed;
      if (map && typeof map === 'object') {
        for (const [k, v] of Object.entries(map)) {
          if (typeof v === 'string' && normalizePath(k, platform) === targetCwd) {
            dirs.add(path.join(tmpDir, v));
          }
        }
      }
    } catch {}
  }

  // 2. Check legacy SHA-256 hash directory names
  const candidateHashes = new Set([
    sha256Hex(cwd),
    sha256Hex(targetCwd),
  ]);
  if (isWin) {
    const normalizedWin = path.win32
      .normalize(stripQuotes(cwd).replace(/\//g, '\\'))
      .replace(/\\+$/, (m, off) => (off <= 2 ? m : ''));
    candidateHashes.add(sha256Hex(normalizedWin));
  }
  if (platform === process.platform) {
    try {
      const realCwd = await fsp.realpath.native(cwd);
      if (realCwd) candidateHashes.add(sha256Hex(realCwd));
    } catch {}
  }

  for (const e of entries) {
    if (!e.isDirectory()) continue;
    const subPath = path.join(tmpDir, e.name);
    if (candidateHashes.has(e.name.toLowerCase())) {
      dirs.add(subPath);
      continue;
    }
    // 3. Check .project_root marker file inside each tmp/<dir>
    const rootMarker = await readHead(path.join(subPath, '.project_root'), 1024);
    if (rootMarker && normalizePath(rootMarker, platform) === targetCwd) {
      dirs.add(subPath);
    }
  }

  return Array.from(dirs);
}

function extractGeminiMessageText(msg) {
  if (!msg || typeof msg !== 'object') return null;
  if (msg.type !== 'user' && msg.role !== 'user') return null;
  const content = msg.content ?? msg.text;
  if (typeof content === 'string') return cleanTitle(content);
  if (Array.isArray(content)) {
    for (const part of content) {
      if (typeof part === 'string') {
        const t = cleanTitle(part);
        if (t) return t;
      } else if (part && typeof part.text === 'string') {
        const t = cleanTitle(part.text);
        if (t) return t;
      }
    }
  }
  return null;
}

function extractGeminiTitle(head, isJsonl) {
  if (!head) return null;
  if (isJsonl) {
    for (const line of head.split(/\r?\n/)) {
      if (!line) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch {
        continue;
      }
      const t = extractGeminiMessageText(obj);
      if (t) return t;
    }
    return null;
  }

  try {
    const obj = JSON.parse(head);
    if (obj && Array.isArray(obj.messages)) {
      for (const m of obj.messages) {
        const t = extractGeminiMessageText(m);
        if (t) return t;
      }
    }
    return null;
  } catch {
    // Truncated JSON (>64 KB): try extracting the first user content string
    const m = head.match(/"(?:type|role)"\s*:\s*"user"[\s\S]{0,200}?"(?:content|text)"\s*:\s*"((?:[^"\\]|\\.)+)"/);
    if (m) {
      try {
        return cleanTitle(JSON.parse('"' + m[1] + '"'));
      } catch {}
    }
    return null;
  }
}

async function scanGemini(cwd, sinceMs, home, limit, withTitle, platform) {
  // unverified: gemini CLI not installed and no ~/.gemini/tmp directory on this machine
  const projectDirs = await findGeminiProjectDirs(cwd, home, platform);
  if (!projectDirs.length) return [];

  const files = [];
  for (const projDir of projectDirs) {
    const chatsDir = path.join(projDir, 'chats');
    const entries = await safeReaddir(chatsDir);
    await Promise.all(
      entries.map(async (f) => {
        if (!f.isFile()) return;
        if (!f.name.startsWith('session-')) return;
        if (!f.name.endsWith('.json') && !f.name.endsWith('.jsonl')) return;
        const filePath = path.join(chatsDir, f.name);
        const st = await safeStat(filePath);
        if (!st || st.mtimeMs < sinceMs) return;
        files.push({ name: f.name, filePath, mtime: st.mtimeMs });
      })
    );
  }

  files.sort((a, b) => b.mtime - a.mtime);

  const results = [];
  const headBytes = withTitle ? LIST_HEAD_BYTES : 4096;

  for (const f of files) {
    if (results.length >= limit) break;
    const head = await readHead(f.filePath, headBytes);
    if (!head) continue;

    const isJsonl = f.name.endsWith('.jsonl');
    let id = null;
    if (isJsonl) {
      try {
        const obj = JSON.parse(head.split(/\r?\n/, 1)[0]);
        if (obj && typeof obj.sessionId === 'string') id = obj.sessionId;
      } catch {}
    }
    if (!id) {
      const m = head.match(/"sessionId"\s*:\s*"([^"]+)"/);
      if (m) id = m[1];
    }
    if (!id) continue;

    results.push({
      cli: 'gemini',
      id,
      mtime: f.mtime,
      title: withTitle ? extractGeminiTitle(head, isJsonl) : null,
    });
  }

  return results;
}

async function latestGemini(cwd, sinceMs, home, platform) {
  const items = await scanGemini(cwd, sinceMs, home, 1, false, platform);
  return items.length ? items[0].id : null;
}

async function listGemini(cwd, limit, home, platform) {
  return scanGemini(cwd, 0, home, limit, true, platform);
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

async function latest(cli, cwd, sinceMs, home = os.homedir(), platform = process.platform) {
  try {
    if (!cli || typeof cli !== 'string') return null;
    if (!cwd || typeof cwd !== 'string') return null;
    const since = typeof sinceMs === 'number' && Number.isFinite(sinceMs) ? sinceMs : 0;
    const homeDir = home || os.homedir();
    const plat = platform || process.platform;

    switch (cli) {
      case 'claude':
        return await latestClaude(cwd, since, homeDir, plat);
      case 'agy':
        return await latestAgy(cwd, since, homeDir, plat);
      case 'codex':
        return await latestCodex(cwd, since, homeDir, plat);
      case 'gemini':
        return await latestGemini(cwd, since, homeDir, plat);
      default:
        return null;
    }
  } catch {
    return null;
  }
}

async function list(cwd, limit = 30, home = os.homedir(), platform = process.platform) {
  try {
    if (!cwd || typeof cwd !== 'string') return [];
    const lim = typeof limit === 'number' && Number.isFinite(limit) ? Math.floor(limit) : 30;
    if (lim <= 0) return [];
    const homeDir = home || os.homedir();
    const plat = platform || process.platform;

    const perCli = await Promise.all([
      listClaude(cwd, lim, homeDir, plat).catch(() => []),
      listGemini(cwd, lim, homeDir, plat).catch(() => []),
      listCodex(cwd, lim, homeDir, plat).catch(() => []),
      listAgy(cwd, lim, homeDir, plat).catch(() => []),
    ]);

    return perCli
      .flat()
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, lim);
  } catch {
    return [];
  }
}

function resumeCommand(cli, id) {
  // The result is typed into a shell: an id from a file name/content must not smuggle in shell syntax.
  if (id && !/^[A-Za-z0-9_-]+$/.test(id)) id = null;
  switch (cli) {
    case 'claude':
      return id ? `claude --resume ${id}` : 'claude --continue';
    case 'agy':
      return id ? `agy --resume ${id}` : 'agy --continue';
    case 'codex':
      // unverified: codex CLI not installed and no ~/.codex/sessions directory on this machine
      return id ? `codex resume ${id}` : 'codex resume --last';
    case 'gemini':
      // unverified: gemini CLI not installed and no ~/.gemini/tmp directory on this machine
      return id ? `gemini --resume ${id}` : 'gemini --resume';
    default:
      return null;
  }
}

module.exports = {
  latest,
  list,
  resumeCommand,
  CLIS,
};
