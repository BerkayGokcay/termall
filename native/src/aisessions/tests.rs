//! Fixture stores + a differential check against the Electron version's sessions.js (when node is available).
use super::*;
use std::fs;
use std::time::{Duration, SystemTime};

struct Fx {
    home: PathBuf,
    cwd_a: String,
    cwd_a_case: String,
    cwd_b: String,
    cwd_uni: String,
    t_mid: f64,
    t_future: f64,
}

fn write(path: &Path, body: &str, hours_ago: u64) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, body).unwrap();
    let t = SystemTime::now() - Duration::from_secs(hours_ago * 3600 + 7);
    fs::File::options().write(true).open(path).unwrap().set_modified(t).unwrap();
}

fn jl(v: &[Value]) -> String {
    v.iter().map(|x| x.to_string()).collect::<Vec<_>>().join("\n") + "\n"
}

fn fixtures(tag: &str) -> Fx {
    use serde_json::json;
    let home = std::env::temp_dir().join(format!("termall-ai-{tag}-{}", std::process::id()));
    let _ = fs::remove_dir_all(&home);
    let (cwd_a, cwd_a_case, cwd_b, cwd_uni) = if cfg!(windows) {
        (r"C:\Work\App".to_string(), r"c:/work/app/".to_string(), r"C:\Work\Other".to_string(), r"C:\Work\Ünï cödé 😀".to_string())
    } else {
        ("/work/app".to_string(), "/work/./app/".to_string(), "/work/other".to_string(), "/work/Ünï cödé 😀".to_string())
    };
    // Claude
    let proj = home.join(".claude").join("projects");
    let a = proj.join(encode_claude_cwd(&cwd_a));
    write(&a.join("c-old.jsonl"), &jl(&[json!({"type":"user","message":{"content":"eski   oturum\n başlığı"}})]), 30);
    write(
        &a.join("c-new.jsonl"),
        &jl(&[
            json!({"type":"user","isMeta":true,"message":{"content":"meta, atlanır"}}),
            json!({"type":"user","message":{"content":[{"type":"text","text":"<command-name>/clear</command-name>"},{"type":"text","text":"<system-reminder>x</system-reminder> gerçek <b>soru</b> burada"}]}}),
        ]),
        2,
    );
    write(&a.join("c-sum.jsonl"), &format!("{}not json\n{}", jl(&[json!({"type":"user","message":{"content":"ilk mesaj"}})]), jl(&[json!({"type":"summary","summary":"Özet başlık"}), json!({"type":"summary","summary":"Son özet kazanır"})])), 10);
    write(&a.join("c-long.jsonl"), &jl(&[json!({"type":"user","message":{"content":"x".repeat(50) + " " + &"y".repeat(60)}})]), 20);
    write(&a.join("agent-1.jsonl"), "{}", 1);
    write(&a.join("notes.txt"), "", 1);
    write(&proj.join(encode_claude_cwd(&cwd_uni)).join("c-uni.jsonl"), &jl(&[json!({"type":"user","message":{"content":"ünicode 😀 klasör"}})]), 3);
    // Codex
    let day = home.join(".codex").join("sessions").join("2026").join("12").join("05");
    write(
        &day.join("rollout-2026-12-05T10-00-00-11111111-2222-3333-4444-555555555555.jsonl"),
        &jl(&[
            json!({"type":"session_meta","payload":{"cwd":cwd_a,"id":"codex-new"}}),
            json!({"type":"response_item","payload":{"role":"user","content":[{"type":"input_text","text":"<environment_context>x</environment_context>"},{"type":"input_text","text":"codex sorusu"}]}}),
        ]),
        1,
    );
    write(
        &day.join("rollout-2026-12-05T09-00-00-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee.jsonl"),
        &jl(&[json!({"payload":{"cwd":cwd_a_case}}), json!({"type":"event_msg","payload":{"type":"user_message","message":"  olay   mesajı "}})]),
        5,
    );
    write(&day.join("rollout-other.jsonl"), &jl(&[json!({"payload":{"cwd":cwd_b,"id":"codex-other"}})]), 4);
    write(&day.join("rollout-bad.jsonl"), "{nope\n", 2);
    // Gemini
    let tmp = home.join(".gemini").join("tmp");
    write(&home.join(".gemini").join("projects.json"), &json!({"projects": {cwd_a.clone(): "slug-a"}}).to_string(), 50);
    write(&tmp.join("slug-a").join("chats").join("session-1.json"), &json!({"sessionId":"gem-new","messages":[{"type":"gemini","content":"x"},{"type":"user","content":[{"text":"gemini   sorusu"}]}]}).to_string(), 1);
    write(&tmp.join(sha256_hex(&normalize_path(&cwd_b))).join("chats").join("session-2.jsonl"), &jl(&[json!({"sessionId":"gem-other"}), json!({"role":"user","text":"diğer klasör"})]), 2);
    let big = format!("{{\"sessionId\":\"gem-big\",\"messages\":[{{\"type\":\"user\",\"content\":\"büyük \\\"json\\\" başlık\"}},{{\"type\":\"gemini\",\"content\":\"{}\"}}]}}", "z".repeat(70000));
    write(&tmp.join("marker").join(".project_root"), &cwd_a, 50);
    write(&tmp.join("marker").join("chats").join("session-3.json"), &big, 6);
    write(&tmp.join("marker").join("chats").join("other.json"), "{}", 1);
    let now = SystemTime::now().duration_since(SystemTime::UNIX_EPOCH).unwrap().as_millis() as f64;
    Fx { home, cwd_a, cwd_a_case, cwd_b, cwd_uni, t_mid: now - 4.0 * 3600e3, t_future: now + 3600e3 }
}

#[test]
fn rust_side() {
    let f = fixtures("rs");
    assert_eq!(latest("claude", &f.cwd_a, 0.0, &f.home).as_deref(), Some("c-new"));
    assert_eq!(latest("claude", &f.cwd_a, f.t_future, &f.home), None);
    assert_eq!(latest("claude", &f.cwd_uni, 0.0, &f.home).as_deref(), Some("c-uni"));
    assert_eq!(latest("codex", &f.cwd_a, 0.0, &f.home).as_deref(), Some("codex-new"));
    assert_eq!(latest("gemini", &f.cwd_a, 0.0, &f.home).as_deref(), Some("gem-new"));
    assert_eq!(latest("gemini", &f.cwd_b, 0.0, &f.home).as_deref(), Some("gem-other"));
    assert_eq!(latest("nope", &f.cwd_a, 0.0, &f.home), None);
    let l = list(&f.cwd_a, 30, &f.home);
    let titles: Vec<_> = l.iter().map(|s| (s.id.as_str(), s.title.clone().unwrap_or_default())).collect();
    assert!(titles.contains(&("c-new", "gerçek <b>soru</b> burada".into())), "{titles:?}");
    assert!(titles.contains(&("c-sum", "Son özet kazanır".into())));
    assert!(titles.contains(&("gem-big", "büyük \"json\" başlık".into())), "truncated JSON fallback");
    assert!(titles.contains(&("aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", "olay mesajı".into())), "id from the file name");
    let long = l.iter().find(|s| s.id == "c-long").unwrap().title.clone().unwrap();
    assert!(long.encode_utf16().count() <= 80 && long.ends_with('…'));
    assert!(l.windows(2).all(|w| w[0].mtime >= w[1].mtime), "newest first");
    assert_eq!(resume_command("claude", Some("abc-1")).unwrap(), "claude --resume abc-1");
    assert_eq!(resume_command("claude", Some("x; rm -rf ~")).unwrap(), "claude --continue", "unsafe id dropped");
    assert_eq!(resume_command("codex", None).unwrap(), "codex resume --last");
    fs::remove_dir_all(&f.home).unwrap();
}

#[test]
fn date_utc_matches_js() {
    // Date.UTC(2026, 12, 2) rolls into January 2027; Date.UTC(2026, 1, 31) into March
    assert_eq!(date_utc(2026, 12, 2), 1_798_848_000_000.0);
    assert_eq!(date_utc(2026, 1, 31), 1_772_496_000_000.0); // values from node: Date.UTC(...)
    assert_eq!(date_utc(1970, 0, 1), 0.0);
}

#[test]
fn path_normalization() {
    if cfg!(windows) {
        assert_eq!(normalize_path(r#""C:\Work\.\a\..\App\""#), r"c:\work\app");
        assert_eq!(normalize_path("c:/"), r"c:\");
        assert_eq!(encode_claude_cwd(r"C:\Users\x y"), "C--Users-x-y");
    } else {
        assert_eq!(normalize_path("/a//b/./c/../"), "/a/b");
        assert_eq!(normalize_path("/"), "/");
    }
    assert_eq!(encode_claude_cwd("😀"), "--", "non-BMP = 2 UTF-16 units");
}

/// The port must answer exactly like sessions.js on the same stores.
#[test]
fn same_as_sessions_js() {
    let js = Path::new(env!("CARGO_MANIFEST_DIR")).join("..").join("sessions.js");
    if !js.exists() || std::process::Command::new("node").arg("--version").output().is_err() {
        eprintln!("skipped: node or ../sessions.js not available");
        return;
    }
    let f = fixtures("js");
    let mut queries: Vec<(String, String, String, f64)> = Vec::new(); // kind, cli, cwd, since
    for cwd in [&f.cwd_a, &f.cwd_a_case, &f.cwd_b, &f.cwd_uni, &"C:\\nope".to_string()] {
        queries.push(("list".into(), String::new(), cwd.clone(), 0.0));
        for cli in ["claude", "codex", "gemini"] {
            for since in [0.0, f.t_mid, f.t_future] {
                queries.push(("latest".into(), cli.into(), cwd.clone(), since));
            }
        }
    }
    let script = r#"
const s = require(process.argv[1]); const q = JSON.parse(process.argv[2]); const home = process.argv[3];
(async () => { const out = [];
  for (const [kind, cli, cwd, since] of q) out.push(kind === 'list' ? await s.list(cwd, 30, home) : await s.latest(cli, cwd, since, home));
  process.stdout.write(JSON.stringify(out)); })();"#;
    let out = std::process::Command::new("node")
        .args(["-e", script, js.to_str().unwrap(), &serde_json::to_string(&queries).unwrap(), f.home.to_str().unwrap()])
        .output()
        .unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let js_out: Vec<Value> = serde_json::from_slice(&out.stdout).unwrap();
    let mut checked = 0;
    for ((kind, cli, cwd, since), expect) in queries.iter().zip(js_out) {
        if kind == "list" {
            let mine = list(cwd, 30, &f.home);
            let theirs = expect.as_array().unwrap();
            assert_eq!(mine.len(), theirs.len(), "list {cwd}: {mine:?} vs {theirs:?}");
            for (m, t) in mine.iter().zip(theirs) {
                assert_eq!(m.cli, t["cli"].as_str().unwrap(), "list {cwd}");
                assert_eq!(m.id, t["id"].as_str().unwrap(), "list {cwd}");
                assert_eq!(m.title.as_deref(), t["title"].as_str(), "title of {} in {cwd}", m.id);
                assert!((m.mtime - t["mtime"].as_f64().unwrap()).abs() < 0.01, "mtime of {}", m.id);
            }
        } else {
            assert_eq!(latest(cli, cwd, *since, &f.home).as_deref(), expect.as_str(), "latest {cli} {cwd} since {since}");
        }
        checked += 1;
    }
    eprintln!("sessions.js parity: {checked} queries identical");
    fs::remove_dir_all(&f.home).unwrap();
}
