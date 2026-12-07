//! AI CLI session stores — a port of the Electron version's sessions.js (checked against it by a differential test).
//! latest(): the session a running CLI writes to (to resume it after a restart). list(): past sessions in a folder.
//!   Claude  ~/.claude/projects/<encoded cwd>/<uuid>.jsonl
//!   Codex   ~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl (first line: meta with cwd / id)
//!   Gemini  ~/.gemini/tmp/<slug | sha256(cwd)>/chats/session-*.json[l]
//!   agy     ~/.gemini/antigravity-cli/conversations/<id>.db — see latest_agy (no SQLite here)
use regex::Regex;
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

const TITLE_MAX_LEN: usize = 80;
const LIST_HEAD_BYTES: usize = 65536;

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Session {
    pub cli: String,
    pub id: String,
    pub mtime: f64,
    pub title: Option<String>,
}

fn is_windows_path(p: &str) -> bool {
    let b = p.as_bytes();
    (b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b.len() == 2 || b[2] == b'\\' || b[2] == b'/')) || p.starts_with("\\\\")
}

fn strip_quotes(p: &str) -> String {
    let s = p.trim();
    if s.len() >= 2 && ((s.starts_with('"') && s.ends_with('"')) || (s.starts_with('\'') && s.ends_with('\''))) {
        return s[1..s.len() - 1].to_string();
    }
    s.to_string()
}

/// Node's path.win32.normalize / path.posix.normalize (resolve . and .., collapse separators).
fn normalize_segments(s: &str, win: bool) -> String {
    let sep = if win { '\\' } else { '/' };
    let (prefix, rest) = if win {
        let b = s.as_bytes();
        if s.starts_with("\\\\") {
            // \\server\share\...
            let parts: Vec<&str> = s[2..].splitn(3, '\\').collect();
            if parts.len() >= 2 && !parts[0].is_empty() && !parts[1].is_empty() {
                (format!("\\\\{}\\{}\\", parts[0], parts[1]), parts.get(2).copied().unwrap_or("").to_string())
            } else {
                (String::new(), s.to_string())
            }
        } else if b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':' {
            let abs = b.len() > 2 && b[2] == b'\\';
            (format!("{}{}", &s[..2], if abs { "\\" } else { "" }), s[if abs { 3 } else { 2 }..].to_string())
        } else if s.starts_with('\\') {
            ("\\".into(), s[1..].to_string())
        } else {
            (String::new(), s.to_string())
        }
    } else if s.starts_with('/') {
        ("/".into(), s.trim_start_matches('/').to_string())
    } else {
        (String::new(), s.to_string())
    };
    let absolute = prefix.ends_with(sep);
    let mut out: Vec<&str> = Vec::new();
    for seg in rest.split(sep) {
        match seg {
            "" | "." => {}
            ".." => {
                if out.last().is_some_and(|l| *l != "..") {
                    out.pop();
                } else if !absolute {
                    out.push("..");
                }
            }
            x => out.push(x),
        }
    }
    let trailing = rest.ends_with(sep) && !out.is_empty();
    let mut r = prefix.clone() + &out.join(&sep.to_string());
    if trailing {
        r.push(sep);
    }
    if r.is_empty() {
        r = ".".into();
    }
    r
}

/// Same comparison form as sessions.js: Windows paths lowercased with backslashes, POSIX case-sensitive.
pub fn normalize_path(p: &str) -> String {
    let s = strip_quotes(p);
    if s.is_empty() {
        return String::new();
    }
    if is_windows_path(&s) || cfg!(windows) {
        let mut n = normalize_segments(&s.replace('/', "\\"), true);
        while n.chars().count() > 3 && n.ends_with('\\') {
            n.pop();
        }
        return n.to_lowercase();
    }
    let mut n = normalize_segments(&s, false);
    while n.len() > 1 && n.ends_with('/') {
        n.pop();
    }
    n
}

fn encode_claude_cwd(cwd: &str) -> String {
    let s = strip_quotes(cwd);
    let n = if is_windows_path(&s) || cfg!(windows) {
        let mut n = normalize_segments(&s.replace('/', "\\"), true);
        while n.chars().count() > 3 && n.ends_with('\\') {
            n.pop();
        }
        n
    } else {
        let mut n = normalize_segments(&s, false);
        while n.len() > 1 && n.ends_with('/') {
            n.pop();
        }
        n
    };
    // JS replaces per UTF-16 unit: a character outside the BMP becomes two dashes
    n.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' { c.to_string() } else { "-".repeat(c.len_utf16()) }).collect()
}

/// One line, ≤ 80 UTF-16 units (like JS string length), else None.
pub fn clean_title(raw: &str) -> Option<String> {
    let s = raw.split(|c: char| c.is_whitespace() || c == '\u{feff}').filter(|x| !x.is_empty()).collect::<Vec<_>>().join(" ");
    if s.is_empty() {
        return None;
    }
    let units: Vec<u16> = s.encode_utf16().collect();
    if units.len() <= TITLE_MAX_LEN {
        return Some(s);
    }
    let cut = String::from_utf16_lossy(&units[..TITLE_MAX_LEN - 1]);
    Some(cut.trim_end().to_string() + "…")
}

fn clean_title_v(v: Option<&Value>) -> Option<String> {
    v.and_then(Value::as_str).and_then(clean_title)
}

fn read_head(path: &Path, max: usize) -> Option<String> {
    let mut f = std::fs::File::open(path).ok()?;
    let mut buf = Vec::with_capacity(max.min(1 << 16));
    f.by_ref().take(max as u64).read_to_end(&mut buf).ok()?;
    Some(String::from_utf8_lossy(&buf).into_owned())
}

fn mtime_ms(path: &Path) -> Option<f64> {
    let m = std::fs::metadata(path).ok()?.modified().ok()?;
    Some(m.duration_since(std::time::UNIX_EPOCH).ok()?.as_nanos() as f64 / 1e6)
}

fn read_dir(dir: &Path) -> Vec<(String, bool, bool)> {
    // name, is_dir, is_file (like Dirent: symlinks are neither)
    std::fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| {
                    let t = e.file_type().ok();
                    (e.file_name().to_string_lossy().into_owned(), t.is_some_and(|t| t.is_dir()), t.is_some_and(|t| t.is_file()))
                })
                .collect()
        })
        .unwrap_or_default()
}

fn lines(s: &str) -> impl Iterator<Item = &str> {
    s.split('\n').map(|l| l.strip_suffix('\r').unwrap_or(l))
}

fn sort_desc(v: &mut [Session]) {
    v.sort_by(|a, b| b.mtime.total_cmp(&a.mtime)); // stable, like Array.prototype.sort
}

// --- Claude ------------------------------------------------------------------------------------
const CLAUDE_TAGS: &str = "local-command-caveat|command-name|command-message|command-args|local-command-stdout|system-reminder|task-notification";
static CLAUDE_OPEN: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"(?i)<({CLAUDE_TAGS})\b[^>]*>")).unwrap());
static CLAUDE_OPEN_START: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"(?i)^<({CLAUDE_TAGS})\b")).unwrap());

/// JS: text.replace(/<(tags)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ') — leftmost opening tag, lazily to its own closing tag.
fn strip_claude_wrappers(text: &str) -> String {
    let mut out = String::new();
    let mut pos = 0;
    while pos < text.len() {
        let Some(m) = CLAUDE_OPEN.captures_at(text, pos) else { break };
        let whole = m.get(0).unwrap();
        let name = m.get(1).unwrap().as_str();
        let close = Regex::new(&format!(r"(?i)</{}>", regex::escape(name))).unwrap();
        match close.find_at(text, whole.end()) {
            Some(c) => {
                out.push_str(&text[pos..whole.start()]);
                out.push(' ');
                pos = c.end();
            }
            None => {
                // no closing tag: this '<' stays, keep scanning after it
                let next = whole.start() + 1;
                out.push_str(&text[pos..next]);
                pos = next;
            }
        }
    }
    out.push_str(&text[pos..]);
    out
}

fn claude_user_text(message: &Value) -> Option<String> {
    let content = message.get("content")?;
    let parts: Vec<&str> = match content {
        Value::String(s) => vec![s],
        Value::Array(a) => a.iter().filter(|b| b.get("type").and_then(Value::as_str) == Some("text")).filter_map(|b| b.get("text")?.as_str()).collect(),
        _ => vec![],
    };
    for part in parts {
        let stripped = strip_claude_wrappers(part);
        let stripped = stripped.trim();
        if stripped.is_empty() || CLAUDE_OPEN_START.is_match(stripped) {
            continue;
        }
        if let Some(t) = clean_title(stripped) {
            return Some(t);
        }
    }
    None
}

fn claude_title(head: &str) -> Option<String> {
    let (mut summary, mut first_user) = (None, None);
    for line in lines(head).filter(|l| !l.is_empty()) {
        let Ok(obj) = serde_json::from_str::<Value>(line) else { continue };
        if !obj.is_object() {
            continue;
        }
        let ty = obj.get("type").and_then(Value::as_str);
        if ty == Some("summary") && obj.get("summary").is_some_and(Value::is_string) {
            if let Some(t) = clean_title_v(obj.get("summary")) {
                summary = Some(t);
            }
        } else if first_user.is_none() && ty == Some("user") && !obj.get("isMeta").is_some_and(truthy) {
            if let Some(m) = obj.get("message").filter(|m| m.is_object()) {
                first_user = claude_user_text(m);
            }
        }
    }
    summary.or(first_user)
}

fn truthy(v: &Value) -> bool {
    match v {
        Value::Null => false,
        Value::Bool(b) => *b,
        Value::Number(n) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Value::String(s) => !s.is_empty(),
        _ => true,
    }
}

fn scan_claude(cwd: &str, since: f64, home: &Path) -> Vec<(Session, PathBuf)> {
    let projects = home.join(".claude").join("projects");
    let entries = read_dir(&projects);
    let win = is_windows_path(&strip_quotes(cwd)) || cfg!(windows);
    let target = encode_claude_cwd(cwd);
    let target = if win { target.to_lowercase() } else { target };
    let Some((dir_name, _, _)) = entries.iter().find(|(n, d, _)| *d && (if win { n.to_lowercase() } else { n.clone() }) == target) else { return vec![] };
    let dir = projects.join(dir_name);
    let mut v: Vec<(Session, PathBuf)> = read_dir(&dir)
        .into_iter()
        .filter(|(n, _, f)| *f && n.ends_with(".jsonl") && !n.starts_with("agent-"))
        .filter_map(|(n, _, _)| {
            let p = dir.join(&n);
            let m = mtime_ms(&p).filter(|m| *m >= since)?;
            Some((Session { cli: "claude".into(), id: n[..n.len() - 6].to_string(), mtime: m, title: None }, p))
        })
        .collect();
    v.sort_by(|a, b| b.0.mtime.total_cmp(&a.0.mtime));
    v
}

// --- Codex -------------------------------------------------------------------------------------
fn days_from_civil(y: i64, m: i64, d: i64) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = y.div_euclid(400);
    let yoe = y - era * 400;
    let mp = (m + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

/// JS Date.UTC(year, monthIndex, day) with overflowing months / days.
fn date_utc(year: i64, month_index: i64, day: i64) -> f64 {
    let total = year * 12 + month_index;
    let (y, m) = (total.div_euclid(12), total.rem_euclid(12));
    (days_from_civil(y, m + 1, 1) + day - 1) as f64 * 86_400_000.0
}

static CODEX_SKIP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^<(environment_context|INSTRUCTIONS|user_instructions)\b").unwrap());
static UUID_TAIL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$").unwrap());

fn codex_title(head: &str) -> Option<String> {
    for line in lines(head).skip(1).filter(|l| !l.is_empty()) {
        let Ok(obj) = serde_json::from_str::<Value>(line) else { continue };
        if !obj.is_object() {
            continue;
        }
        let ty = obj.get("type").and_then(Value::as_str);
        if ty == Some("event_msg") && obj.get("payload").and_then(|p| p.get("type")).and_then(Value::as_str) == Some("user_message") {
            if let Some(t) = clean_title_v(obj.get("payload").and_then(|p| p.get("message"))) {
                return Some(t);
            }
        }
        let msg = if ty == Some("response_item") { obj.get("payload") } else { Some(&obj) };
        if let Some(msg) = msg.filter(|m| truthy(m)) {
            if msg.get("role").and_then(Value::as_str) == Some("user") {
                let texts: Vec<&str> = match msg.get("content") {
                    Some(Value::String(s)) => vec![s],
                    Some(Value::Array(a)) => a.iter().filter_map(|b| b.get("text")?.as_str()).collect(),
                    _ => vec![],
                };
                for txt in texts {
                    let tr = txt.trim();
                    if tr.is_empty() || CODEX_SKIP.is_match(tr) {
                        continue;
                    }
                    if let Some(t) = clean_title(tr) {
                        return Some(t);
                    }
                }
            }
        }
    }
    None
}

fn sorted_names(dir: &Path, digits: usize) -> Vec<String> {
    let mut v: Vec<String> = read_dir(dir).into_iter().filter(|(n, d, _)| *d && n.len() == digits && n.chars().all(|c| c.is_ascii_digit())).map(|e| e.0).collect();
    v.sort_by(|a, b| b.cmp(a));
    v
}

fn scan_codex(cwd: &str, since: f64, home: &Path, limit: usize, with_title: bool) -> Vec<Session> {
    let root = home.join(".codex").join("sessions");
    let mut files: Vec<(String, PathBuf, f64)> = Vec::new();
    'years: for y in sorted_names(&root, 4) {
        let yn: i64 = y.parse().unwrap();
        if since > 0.0 && date_utc(yn + 1, 0, 2) < since {
            break 'years;
        }
        let ydir = root.join(&y);
        for m in sorted_names(&ydir, 2) {
            let mn: i64 = m.parse().unwrap();
            if since > 0.0 && date_utc(yn, mn, 2) < since {
                break;
            }
            let mdir = ydir.join(&m);
            for d in sorted_names(&mdir, 2) {
                let dn: i64 = d.parse().unwrap();
                if since > 0.0 && date_utc(yn, mn - 1, dn + 2) < since {
                    break;
                }
                let ddir = mdir.join(&d);
                for (n, _, f) in read_dir(&ddir) {
                    if !f || !n.starts_with("rollout-") || !n.ends_with(".jsonl") {
                        continue;
                    }
                    let p = ddir.join(&n);
                    if let Some(mt) = mtime_ms(&p).filter(|m| *m >= since) {
                        files.push((n, p, mt));
                    }
                }
            }
        }
    }
    files.sort_by(|a, b| b.2.total_cmp(&a.2));
    let target = normalize_path(cwd);
    let mut out = Vec::new();
    for (name, path, mt) in files {
        if out.len() >= limit {
            break;
        }
        let Some(head) = read_head(&path, if with_title { LIST_HEAD_BYTES } else { 8192 }) else { continue };
        let first = lines(&head).next().unwrap_or("");
        if first.is_empty() {
            continue;
        }
        let Ok(meta) = serde_json::from_str::<Value>(first) else { continue };
        // JS: typeof meta.payload === 'object' (null and arrays count) ? meta.payload : meta
        let payload = match meta.get("payload") {
            Some(p @ (Value::Object(_) | Value::Array(_) | Value::Null)) => p.clone(),
            _ => meta.clone(),
        };
        let Some(pcwd) = payload.get("cwd").filter(|c| truthy(c)) else { continue };
        if normalize_path(pcwd.as_str().unwrap_or("")) != target {
            continue;
        }
        let id = payload
            .get("id")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(str::to_string)
            .or_else(|| UUID_TAIL.captures(&name).map(|c| c[1].to_string()));
        let Some(id) = id else { continue };
        out.push(Session { cli: "codex".into(), id, mtime: mt, title: if with_title { codex_title(&head) } else { None } });
    }
    out
}

// --- Gemini ------------------------------------------------------------------------------------
fn sha256_hex(s: &str) -> String {
    Sha256::digest(s.as_bytes()).iter().map(|b| format!("{b:02x}")).collect()
}

fn gemini_project_dirs(cwd: &str, home: &Path) -> Vec<PathBuf> {
    let tmp = home.join(".gemini").join("tmp");
    let entries = read_dir(&tmp);
    if entries.is_empty() {
        return vec![];
    }
    let win = is_windows_path(&strip_quotes(cwd)) || cfg!(windows);
    let target = normalize_path(cwd);
    let mut dirs: Vec<PathBuf> = Vec::new();
    let add = |p: PathBuf, dirs: &mut Vec<PathBuf>| {
        if !dirs.contains(&p) {
            dirs.push(p)
        }
    };
    if let Some(raw) = read_head(&home.join(".gemini").join("projects.json"), 65536) {
        if let Ok(parsed) = serde_json::from_str::<Value>(&raw) {
            let map = match parsed.get("projects") {
                Some(p @ (Value::Object(_) | Value::Array(_) | Value::Null)) if truthy(&parsed) => p.clone(),
                _ => parsed.clone(),
            };
            if let Value::Object(m) = map {
                for (k, v) in m {
                    if let Some(v) = v.as_str() {
                        if normalize_path(&k) == target {
                            add(tmp.join(v), &mut dirs);
                        }
                    }
                }
            }
        }
    }
    let mut hashes = vec![sha256_hex(cwd), sha256_hex(&target)];
    if win {
        let n = normalize_segments(&strip_quotes(cwd).replace('/', "\\"), true);
        // JS: .replace(/\\+$/, (m, off) => (off <= 2 ? m : '')) — trailing backslashes go unless they start at 0..2
        let trimmed = n.trim_end_matches('\\');
        let n = if trimmed.chars().count() <= 2 { n.clone() } else { trimmed.to_string() };
        hashes.push(sha256_hex(&n));
    }
    if let Ok(real) = std::fs::canonicalize(cwd) {
        let s = real.to_string_lossy().into_owned();
        hashes.push(sha256_hex(s.strip_prefix(r"\\?\").unwrap_or(&s)));
    }
    for (name, is_dir, _) in &entries {
        if !is_dir {
            continue;
        }
        let sub = tmp.join(name);
        if hashes.contains(&name.to_lowercase()) {
            add(sub, &mut dirs);
            continue;
        }
        if let Some(marker) = read_head(&sub.join(".project_root"), 1024) {
            if normalize_path(&marker) == target {
                add(sub, &mut dirs);
            }
        }
    }
    dirs
}

fn gemini_msg_text(msg: &Value) -> Option<String> {
    if !msg.is_object() {
        return None;
    }
    let user = msg.get("type").and_then(Value::as_str) == Some("user") || msg.get("role").and_then(Value::as_str) == Some("user");
    if !user {
        return None;
    }
    let content = msg.get("content").filter(|c| !c.is_null()).or_else(|| msg.get("text"));
    match content {
        Some(Value::String(s)) => clean_title(s),
        Some(Value::Array(a)) => a.iter().find_map(|p| match p {
            Value::String(s) => clean_title(s),
            _ => p.get("text").and_then(Value::as_str).and_then(clean_title),
        }),
        _ => None,
    }
}

static GEMINI_FALLBACK: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r#""(?:type|role)"\s*:\s*"user"(?s:.){0,200}?"(?:content|text)"\s*:\s*"((?:[^"\\]|\\.)+)""#).unwrap());
static SESSION_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r#""sessionId"\s*:\s*"([^"]+)""#).unwrap());

fn gemini_title(head: &str, jsonl: bool) -> Option<String> {
    if jsonl {
        return lines(head).filter(|l| !l.is_empty()).filter_map(|l| serde_json::from_str::<Value>(l).ok()).find_map(|o| gemini_msg_text(&o));
    }
    match serde_json::from_str::<Value>(head) {
        Ok(obj) => obj.get("messages").and_then(Value::as_array).and_then(|m| m.iter().find_map(gemini_msg_text)),
        Err(_) => {
            // truncated JSON (> 64 KB): the first user content string
            let m = GEMINI_FALLBACK.captures(head)?;
            serde_json::from_str::<String>(&format!("\"{}\"", &m[1])).ok().and_then(|s| clean_title(&s))
        }
    }
}

fn scan_gemini(cwd: &str, since: f64, home: &Path, limit: usize, with_title: bool) -> Vec<Session> {
    let mut files: Vec<(String, PathBuf, f64)> = Vec::new();
    for dir in gemini_project_dirs(cwd, home) {
        let chats = dir.join("chats");
        for (n, _, f) in read_dir(&chats) {
            if !f || !n.starts_with("session-") || !(n.ends_with(".json") || n.ends_with(".jsonl")) {
                continue;
            }
            let p = chats.join(&n);
            if let Some(mt) = mtime_ms(&p).filter(|m| *m >= since) {
                files.push((n, p, mt));
            }
        }
    }
    files.sort_by(|a, b| b.2.total_cmp(&a.2));
    let mut out = Vec::new();
    for (name, path, mt) in files {
        if out.len() >= limit {
            break;
        }
        let Some(head) = read_head(&path, if with_title { LIST_HEAD_BYTES } else { 4096 }) else { continue };
        let jsonl = name.ends_with(".jsonl");
        let mut id = None;
        if jsonl {
            if let Ok(o) = serde_json::from_str::<Value>(lines(&head).next().unwrap_or("")) {
                id = o.get("sessionId").and_then(Value::as_str).map(str::to_string);
            }
        }
        let id = id.or_else(|| SESSION_ID.captures(&head).map(|c| c[1].to_string()));
        let Some(id) = id else { continue };
        out.push(Session { cli: "gemini".into(), id, mtime: mt, title: if with_title { gemini_title(&head, jsonl) } else { None } });
    }
    out
}

// --- agy ---------------------------------------------------------------------------------------
/// shortcut: agy keeps its folder ↔ conversation index in SQLite (WAL mode), which needs a C compiler to read here.
/// We take the newest conversation written since the CLI started, without checking its folder; wrong only if two agy
/// sessions start in the same few seconds. Upgrade: a pure-Rust SQLite reader, then match workspace_uris like sessions.js.
fn latest_agy(since: f64, home: &Path) -> Option<String> {
    let dir = home.join(".gemini").join("antigravity-cli").join("conversations");
    let mut best: Option<(f64, String)> = None;
    for (n, _, f) in read_dir(&dir) {
        let Some(id) = n.strip_suffix(".db").or_else(|| n.strip_suffix(".db-wal")) else { continue };
        if !f {
            continue;
        }
        if let Some(m) = mtime_ms(&dir.join(&n)).filter(|m| *m >= since) {
            if best.as_ref().is_none_or(|b| m > b.0) {
                best = Some((m, id.to_string()));
            }
        }
    }
    best.map(|b| b.1)
}

// --- public ------------------------------------------------------------------------------------
pub fn latest(cli: &str, cwd: &str, since_ms: f64, home: &Path) -> Option<String> {
    if cwd.is_empty() {
        return None;
    }
    match cli {
        "claude" => scan_claude(cwd, since_ms, home).into_iter().next().map(|s| s.0.id),
        "codex" => scan_codex(cwd, since_ms, home, 1, false).into_iter().next().map(|s| s.id),
        "gemini" => scan_gemini(cwd, since_ms, home, 1, false).into_iter().next().map(|s| s.id),
        "agy" => latest_agy(since_ms, home),
        _ => None,
    }
}

/// Past sessions in a folder, newest first (Claude, Gemini, Codex; agy: see latest_agy).
pub fn list(cwd: &str, limit: usize, home: &Path) -> Vec<Session> {
    if cwd.is_empty() || limit == 0 {
        return vec![];
    }
    let mut all: Vec<Session> = scan_claude(cwd, 0.0, home)
        .into_iter()
        .take(limit)
        .map(|(mut s, p)| {
            s.title = read_head(&p, LIST_HEAD_BYTES).and_then(|h| claude_title(&h));
            s
        })
        .collect();
    all.extend(scan_gemini(cwd, 0.0, home, limit, true));
    all.extend(scan_codex(cwd, 0.0, home, limit, true));
    sort_desc(&mut all);
    all.truncate(limit);
    all
}

/// The command typed into a shell to continue a session. Ids that could smuggle shell syntax are dropped.
pub fn resume_command(cli: &str, id: Option<&str>) -> Option<String> {
    let id = id.filter(|i| !i.is_empty() && i.chars().all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'));
    Some(match (cli, id) {
        ("claude", Some(i)) => format!("claude --resume {i}"),
        ("claude", None) => "claude --continue".into(),
        ("agy", Some(i)) => format!("agy --resume {i}"),
        ("agy", None) => "agy --continue".into(),
        ("codex", Some(i)) => format!("codex resume {i}"),
        ("codex", None) => "codex resume --last".into(),
        ("gemini", Some(i)) => format!("gemini --resume {i}"),
        ("gemini", None) => "gemini --resume".into(),
        _ => return None,
    })
}

#[cfg(test)]
mod tests;
