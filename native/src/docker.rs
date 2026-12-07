//! docker CLI calls — a port of the Electron version's dockerapi.js. Every container / image ref is validated before it
//! reaches the command line; actions only run from the panel after the user clicks (removals after a confirmation).
use regex::Regex;
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::io::Read;
use std::process::{Command, Stdio};
use std::sync::LazyLock;
use std::time::{Duration, Instant};

static CONTAINER_REF: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$").unwrap());
static IMAGE_REF: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9][a-zA-Z0-9_./:@-]{0,255}$").unwrap());

pub fn valid_container(r: &str) -> bool {
    CONTAINER_REF.is_match(r)
}
pub fn valid_image(r: &str) -> bool {
    IMAGE_REF.is_match(r)
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Reason {
    Missing,
    Daemon,
    Error,
}

#[derive(Clone, Debug, Default)]
pub struct Container {
    pub id: String,
    pub name: String,
    pub image: String,
    pub state: String,
    pub status: String,
    pub ports: String,
    pub created: String,
    pub project: Option<String>,
}

#[derive(Clone, Debug, Default)]
pub struct Image {
    pub id: String,
    pub repository: String,
    pub tag: String,
    pub size: String,
    pub size_bytes: u64,
    pub created: String,
    pub created_at: String,
    pub in_use: bool,
}

#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Stat {
    pub cpu: f64,
    pub mem_used: u64,
    pub mem_limit: u64,
    pub pids: u64,
}

fn classify(stderr: &str, stdout: &str, missing: bool) -> (Reason, String) {
    let msg = [stderr.trim(), stdout.trim()].into_iter().find(|s| !s.is_empty()).unwrap_or("Docker error").to_string();
    if missing {
        return (Reason::Missing, msg);
    }
    let c = format!("{stderr}\n{stdout}").to_lowercase();
    let daemon = ["cannot connect to the docker daemon", "error during connect", "is the docker daemon running", "the system cannot find the file specified", "pipe/docker", "connection refused"]
        .iter()
        .any(|k| c.contains(k))
        || (c.contains("dial unix") && c.contains("no such file or directory"));
    (if daemon { Reason::Daemon } else { Reason::Error }, msg)
}

/// `docker <args>` with a time limit, no console window, output captured.
pub fn run(args: &[&str], timeout: Duration) -> Result<String, (Reason, String)> {
    let mut cmd = Command::new("docker");
    cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    }
    let mut child = cmd.spawn().map_err(|e| classify("", &e.to_string(), e.kind() == std::io::ErrorKind::NotFound))?;
    // read both pipes on threads so a full pipe can't block the child
    let pipe = |r: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut s = Vec::new();
            if let Some(mut r) = r {
                let _ = r.read_to_end(&mut s);
            }
            String::from_utf8_lossy(&s).into_owned()
        })
    };
    let (out, err) = (pipe(child.stdout.take().map(|r| Box::new(r) as _)), pipe(child.stderr.take().map(|r| Box::new(r) as _)));
    let start = Instant::now();
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break Some(s),
            Ok(None) if start.elapsed() < timeout => std::thread::sleep(Duration::from_millis(30)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break None;
            }
        }
    };
    let (out, err) = (out.join().unwrap_or_default(), err.join().unwrap_or_default());
    match status {
        Some(s) if s.success() => Ok(out),
        Some(_) => Err(classify(&err, &out, false)),
        None => Err((Reason::Error, format!("docker {}: zaman aşımı", args.first().unwrap_or(&"")))),
    }
}

const T: Duration = Duration::from_secs(15);
const ACTION_T: Duration = Duration::from_secs(30);

fn json_lines(s: &str) -> impl Iterator<Item = Value> + '_ {
    s.lines().filter_map(|l| serde_json::from_str::<Value>(l.trim()).ok()).filter(Value::is_object)
}

fn s(v: &Value, k: &str) -> String {
    match v.get(k) {
        Some(Value::String(x)) => x.clone(),
        Some(Value::Null) | None => String::new(),
        Some(x) => x.to_string(),
    }
}

/// Server version, or why there's none.
pub fn status() -> Result<String, (Reason, String)> {
    let v = run(&["version", "--format", "{{.Server.Version}}"], Duration::from_secs(8))?;
    let v = v.trim();
    if v.is_empty() || v == "<no value>" {
        return Err((Reason::Daemon, "Docker Engine version unavailable".into()));
    }
    Ok(v.to_string())
}

pub fn parse_containers(out: &str) -> Vec<Container> {
    json_lines(out)
        .map(|r| {
            let labels: HashMap<&str, &str> = r.get("Labels").and_then(Value::as_str).unwrap_or("").split(',').filter_map(|p| p.split_once('=')).map(|(k, v)| (k.trim(), v.trim())).filter(|(k, _)| !k.is_empty()).collect();
            let created = [s(&r, "CreatedAt"), s(&r, "RunningFor")].into_iter().find(|x| !x.is_empty()).unwrap_or_default();
            Container {
                id: s(&r, "ID"),
                name: s(&r, "Names").split(',').next().unwrap_or("").trim_start_matches('/').trim().to_string(),
                image: s(&r, "Image"),
                state: s(&r, "State").to_lowercase(),
                status: s(&r, "Status"),
                ports: s(&r, "Ports"),
                created,
                project: labels.get("com.docker.compose.project").filter(|p| !p.is_empty()).map(|p| p.to_string()),
            }
        })
        .collect()
}

pub fn containers() -> Vec<Container> {
    run(&["ps", "-a", "--no-trunc", "--format", "{{json .}}"], T).map(|o| parse_containers(&o)).unwrap_or_default()
}

fn strip_sha(s: &str) -> String {
    let l = s.to_lowercase();
    l.strip_prefix("sha256:").unwrap_or(&l).to_string()
}

fn image_used(img: &Image, used: &HashSet<String>) -> bool {
    let (repo, tag) = (img.repository.as_str(), img.tag.as_str());
    if !repo.is_empty() && repo != "<none>" && !tag.is_empty() && tag != "<none>" {
        let full = format!("{repo}:{tag}");
        let latest = tag == "latest";
        if used.contains(&full) || (latest && used.contains(repo)) {
            return true;
        }
        if used.contains(&format!("docker.io/library/{full}")) || used.contains(&format!("library/{full}")) {
            return true;
        }
        if latest && (used.contains(&format!("docker.io/library/{repo}")) || used.contains(&format!("library/{repo}"))) {
            return true;
        }
    }
    let id = strip_sha(&img.id);
    id.len() >= 12
        && used.iter().map(|r| strip_sha(r)).any(|r| (12..=64).contains(&r.len()) && r.chars().all(|c| c.is_ascii_hexdigit()) && (r.starts_with(&id) || id.starts_with(&r)))
}

pub fn parse_images(out: &str, ps_images: &str) -> Vec<Image> {
    let used: HashSet<String> = ps_images.lines().map(str::trim).filter(|l| !l.is_empty()).map(str::to_string).collect();
    json_lines(out)
        .map(|r| {
            let or_none = |k| Some(s(&r, k)).filter(|x| !x.is_empty()).unwrap_or_else(|| "<none>".into());
            let mut i = Image {
                id: s(&r, "ID"),
                repository: or_none("Repository"),
                tag: or_none("Tag"),
                size: s(&r, "Size"),
                size_bytes: human_bytes(&s(&r, "Size")),
                created: [s(&r, "CreatedSince"), s(&r, "CreatedAt")].into_iter().find(|x| !x.is_empty()).unwrap_or_default(),
                created_at: s(&r, "CreatedAt"),
                in_use: false,
            };
            i.in_use = image_used(&i, &used);
            i
        })
        .collect()
}

pub fn images() -> Vec<Image> {
    let Ok(out) = run(&["images", "--format", "{{json .}}"], T) else { return vec![] };
    let ps = run(&["ps", "-a", "--format", "{{.Image}}"], T).unwrap_or_default();
    parse_images(&out, &ps)
}

fn percent(s: &str) -> f64 {
    s.trim().trim_end_matches('%').trim().parse::<f64>().ok().filter(|v| v.is_finite() && *v >= 0.0).unwrap_or(0.0)
}

/// "12.5MiB", "1.2GB", "0B" → bytes (decimal and binary units, like dockerapi.js).
pub fn human_bytes(s: &str) -> u64 {
    static RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^([0-9]+(?:\.[0-9]+)?)\s*([a-zA-Z]+)?$").unwrap());
    let Some(m) = RE.captures(s.trim()) else { return 0 };
    let n: f64 = m[1].parse().unwrap_or(0.0);
    let mult = match m.get(2).map_or("b".into(), |u| u.as_str().to_lowercase()).as_str() {
        "b" => 1.0,
        "kb" | "k" => 1e3,
        "kib" => 1024.0,
        "mb" | "m" => 1e6,
        "mib" => 1024f64.powi(2),
        "gb" | "g" => 1e9,
        "gib" => 1024f64.powi(3),
        "tb" | "t" => 1e12,
        "tib" => 1024f64.powi(4),
        "pb" | "p" => 1e15,
        "pib" => 1024f64.powi(5),
        _ => return 0,
    };
    (n * mult).round() as u64
}

pub fn parse_stats(out: &str) -> HashMap<String, Stat> {
    let mut map = HashMap::new();
    for r in json_lines(out) {
        let name = s(&r, "Name").trim_start_matches('/').trim().to_string();
        let id = [s(&r, "ID"), s(&r, "Container")].into_iter().find(|x| !x.is_empty()).unwrap_or_default().trim().to_string();
        let mem = s(&r, "MemUsage");
        let (used, limit) = mem.split_once('/').map_or((human_bytes(&mem), 0), |(a, b)| (human_bytes(a), human_bytes(b)));
        let st = Stat { cpu: percent(&s(&r, "CPUPerc")), mem_used: used, mem_limit: limit, pids: s(&r, "PIDs").trim().parse().unwrap_or(0) };
        if !name.is_empty() {
            map.insert(name, st);
        }
        if !id.is_empty() {
            if id.len() > 12 {
                map.insert(id[..12].to_string(), st);
            }
            map.insert(id, st);
        }
    }
    map
}

pub fn stats() -> HashMap<String, Stat> {
    run(&["stats", "--no-stream", "--format", "{{json .}}"], T).map(|o| parse_stats(&o)).unwrap_or_default()
}

/// start / stop / restart / unpause / remove (removal is asked for in the panel first).
pub fn container_action(action: &str, r: &str) -> Result<(), String> {
    if !valid_container(r) {
        return Err("Geçersiz konteyner adı.".into());
    }
    let args: Vec<&str> = match action {
        "start" | "stop" | "restart" | "pause" | "unpause" => vec![action, r],
        "remove" => vec!["rm", r],
        _ => return Err("invalid".into()),
    };
    run(&args, ACTION_T).map(|_| ()).map_err(|e| e.1)
}

pub fn remove_image(r: &str) -> Result<(), String> {
    if !valid_image(r) {
        return Err("Geçersiz imaj adı.".into());
    }
    run(&["rmi", r], ACTION_T).map(|_| ()).map_err(|e| e.1)
}

pub fn terminal_command(kind: &str, r: &str) -> Option<String> {
    if !valid_container(r) {
        return None;
    }
    match kind {
        "logs" => Some(format!("docker logs -f --tail 200 {r}")),
        "shell" => Some(format!(r#"docker exec -it {r} sh -c "command -v bash >/dev/null && exec bash || exec sh""#)),
        _ => None,
    }
}

/// "2026-12-05 10:00:00 +0300 +03" / RFC 3339 → ms since epoch.
pub fn parse_date(s: &str) -> Option<f64> {
    static RE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?\s*(Z|[+-]\d{2}:?\d{2})(?:\s+\S+)?$").unwrap());
    let m = RE.captures(s.trim())?;
    let n = |i: usize| m[i].parse::<i64>().unwrap();
    let (y, mo, d, h, mi, se) = (n(1), n(2), n(3), n(4), n(5), n(6));
    if !(1..=12).contains(&mo) || !(1..=31).contains(&d) || h > 23 || mi > 59 || se > 59 {
        return None;
    }
    let frac = m.get(7).map_or(0, |f| format!("{:0<3}", &f.as_str()[..f.as_str().len().min(3)]).parse::<i64>().unwrap_or(0));
    let tz = &m[8];
    let off = if tz.eq_ignore_ascii_case("z") {
        0
    } else {
        let dg = tz[1..].replace(':', "");
        let (oh, om) = (dg[..2].parse::<i64>().ok()?, dg[2..4].parse::<i64>().ok()?);
        if oh > 23 || om > 59 {
            return None;
        }
        (if tz.starts_with('-') { -1 } else { 1 }) * (oh * 60 + om)
    };
    // days from civil (proleptic Gregorian)
    let (yy, mm) = if mo <= 2 { (y - 1, mo + 9) } else { (y, mo - 3) };
    let era = yy.div_euclid(400);
    let yoe = yy - era * 400;
    let doy = (153 * mm + 2) / 5 + d - 1;
    let days = era * 146097 + yoe * 365 + yoe / 4 - yoe / 100 + doy - 719468;
    Some(((days * 86400 + h * 3600 + mi * 60 + se) * 1000 + frac - off * 60000) as f64)
}

pub fn fmt_bytes(b: u64) -> String {
    let b = b as f64;
    match b {
        x if x < 1024.0 => format!("{x:.0} B"),
        x if x < 1024f64.powi(2) => format!("{:.1} KB", x / 1024.0),
        x if x < 1024f64.powi(3) => format!("{:.1} MB", x / 1024f64.powi(2)),
        x => format!("{:.2} GB", x / 1024f64.powi(3)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn refs_are_validated() {
        assert!(valid_container("web-1") && valid_container("a.b_c"));
        assert!(!valid_container("x; rm -rf /") && !valid_container("-f") && !valid_container(""));
        assert!(valid_image("ghcr.io/a/b:1.2@sha256:ab") && !valid_image("a b"));
        assert_eq!(terminal_command("logs", "$(id)"), None);
        assert!(container_action("remove", "--all").is_err() && container_action("kill", "web").is_err());
    }

    #[test]
    fn parsing() {
        let c = parse_containers(
            r#"{"ID":"abc","Names":"/web,alias","Image":"nginx","State":"Running","Status":"Up 2m","Ports":"80/tcp","CreatedAt":"2026-12-05 10:00:00 +0300 +03","Labels":"com.docker.compose.project=shop,x=y"}
garbage"#,
        );
        assert_eq!((c.len(), c[0].name.as_str(), c[0].state.as_str(), c[0].project.as_deref()), (1, "web", "running", Some("shop")));
        let imgs = parse_images(
            r#"{"ID":"sha256:0123456789abcdef","Repository":"nginx","Tag":"latest","Size":"187MB","CreatedAt":"2026-01-01 00:00:00 +0000 UTC"}
{"ID":"fedcba987654","Repository":"<none>","Tag":"<none>","Size":"1.5GiB"}
{"ID":"aaaaaaaaaaaa","Repository":"redis","Tag":"7"}"#,
            "nginx\nfedcba9876543210\n",
        );
        assert_eq!(imgs.iter().map(|i| i.in_use).collect::<Vec<_>>(), [true, true, false]);
        assert_eq!(imgs[0].size_bytes, 187_000_000);
        assert_eq!(imgs[1].size_bytes, 1_610_612_736);
        let st = parse_stats(r#"{"Name":"web","ID":"0123456789abcdef","CPUPerc":"12.5%","MemUsage":"10MiB / 1GiB","PIDs":"7"}"#);
        assert_eq!(st["web"], Stat { cpu: 12.5, mem_used: 10_485_760, mem_limit: 1_073_741_824, pids: 7 });
        assert!(st.contains_key("0123456789ab") && st.contains_key("0123456789abcdef"));
        assert_eq!(human_bytes("--"), 0);
        assert_eq!(classify("error during connect: ...", "", false).0, Reason::Daemon);
    }

    #[test]
    fn dates() {
        // values from node: Date.parse('2026-12-05T10:00:00+03:00') etc.
        assert_eq!(parse_date("2026-12-05 10:00:00 +0300 +03"), Some(1_796_454_000_000.0));
        assert_eq!(parse_date("2026-01-01T00:00:00.5Z"), Some(1_767_225_600_500.0));
        assert_eq!(parse_date("2026-13-01 00:00:00 +0000 UTC"), None);
        assert_eq!(parse_date("2 weeks ago"), None);
    }
}
