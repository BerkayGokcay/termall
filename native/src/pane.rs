//! One terminal: a PTY running a shell, alacritty's terminal state machine, and a reader thread feeding it.
use crate::shells::Shell;
use alacritty_terminal::event::{Event, EventListener};
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::sync::FairMutex;
use alacritty_terminal::term::{Config, Term};
use alacritty_terminal::vte::ansi::Processor;
use base64::Engine;
use portable_pty::{native_pty_system, Child, CommandBuilder, MasterPty, PtySize};
use std::io::{Read, Write};
use std::path::Path;
use std::sync::{Arc, Mutex};

/// Raw output kept per pane for restoring the scrollback after a restart (same cap as the Electron version).
pub const MAX_HISTORY: usize = 200_000;

#[derive(Clone, Copy)]
pub struct Size {
    pub cols: usize,
    pub lines: usize,
}
impl Dimensions for Size {
    fn total_lines(&self) -> usize {
        self.lines
    }
    fn screen_lines(&self) -> usize {
        self.lines
    }
    fn columns(&self) -> usize {
        self.cols
    }
}

/// What the shell told us about itself, plus the raw output history.
#[derive(Default)]
pub struct Info {
    pub cwd: Option<String>,
    pub last_cmd: Option<String>,
    pub title: Option<String>,
    pub exited: bool,
    /// The previous command finished (a prompt arrived) — the UI consumes it (attention / notification).
    pub prompt_seq: u64,
    pub last_prompt: Option<std::time::Instant>,
    pub cmd_started: Option<std::time::Instant>,
    pub finished_long: Option<(String, u64)>,
    /// AI CLI running in this pane (claude, gemini, codex, agy): from the command line, until the next prompt.
    pub ai: Option<String>,
    /// An AI CLI just exited (the UI turns it into attention).
    pub ai_exited: Option<String>,
    pub history: Vec<u8>,
}

/// Events from the terminal state machine: answers to queries (cursor position, colors…) go back to the shell.
#[derive(Clone)]
pub struct Listener {
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    /// Replaying saved output: its old queries (cursor position, colors…) must not be answered into the new shell —
    /// the half-read reply swallowed the first key typed afterwards ("laude --resume …").
    replaying: Arc<std::sync::atomic::AtomicBool>,
    info: Arc<Mutex<Info>>,
    repaint: Arc<dyn Fn() + Send + Sync>,
}
impl EventListener for Listener {
    fn send_event(&self, event: Event) {
        match event {
            Event::PtyWrite(s) => {
                if !self.replaying.load(std::sync::atomic::Ordering::Relaxed) {
                    let _ = self.writer.lock().unwrap().write_all(s.as_bytes());
                }
            }
            Event::Title(t) => self.info.lock().unwrap().title = Some(t),
            Event::ResetTitle => self.info.lock().unwrap().title = None,
            Event::Wakeup => (self.repaint)(),
            _ => {}
        }
    }
}

pub struct Pane {
    pub term: Arc<FairMutex<Term<Listener>>>,
    pub info: Arc<Mutex<Info>>,
    writer: Arc<Mutex<Box<dyn Write + Send>>>,
    master: Box<dyn MasterPty + Send>,
    child: Box<dyn Child + Send + Sync>,
    pub size: Size,
    /// Fractional wheel scrolling carried over between frames.
    pub scroll_acc: f32,
}

/// Long commands: a prompt after a command that ran this long is reported (pane gets attention).
pub const LONG_CMD_SECS: u64 = 15;

impl Pane {
    pub fn spawn(
        shell: &Shell,
        cwd: Option<&str>,
        size: Size,
        scrollback: usize,
        history: Option<Vec<u8>>,
        repaint: Arc<dyn Fn() + Send + Sync>,
    ) -> anyhow::Result<Pane> {
        let pair = native_pty_system().openpty(PtySize { rows: size.lines as u16, cols: size.cols as u16, pixel_width: 0, pixel_height: 0 })?;
        let mut cmd = CommandBuilder::new(&shell.program);
        cmd.args(&shell.args);
        // portable-pty rebuilds PATH from the registry on Windows; keep ours (as node-pty did), it may hold dirs added at launch
        if let Some(p) = std::env::var_os("PATH") {
            cmd.env("PATH", p);
        }
        let dir = cwd.filter(|d| Path::new(d).is_dir()).map(Into::into).or_else(dirs::home_dir);
        if let Some(d) = &dir {
            cmd.cwd(d);
        }
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "TermAll");
        for (k, v) in &shell.env {
            cmd.env(k, v);
        }
        // Started from a launcher without a UTF-8 locale, shells mangle non-ASCII input (ç → ?).
        #[cfg(not(windows))]
        {
            let loc = ["LC_ALL", "LC_CTYPE", "LANG"].iter().find_map(|k| std::env::var(k).ok().filter(|v| !v.is_empty())).unwrap_or_default();
            if !loc.to_lowercase().replace('-', "").contains("utf8") {
                cmd.env("LC_CTYPE", "C.UTF-8");
            }
        }
        let child = pair.slave.spawn_command(cmd)?;
        drop(pair.slave);
        let writer: Arc<Mutex<Box<dyn Write + Send>>> = Arc::new(Mutex::new(pair.master.take_writer()?));
        let mut reader = pair.master.try_clone_reader()?;
        let info = Arc::new(Mutex::new(Info { cwd: dir.map(|d| d.to_string_lossy().into_owned()), ..Default::default() }));
        let replaying = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let listener = Listener { writer: writer.clone(), info: info.clone(), repaint: repaint.clone(), replaying: replaying.clone() };
        let config = Config { scrolling_history: scrollback, ..Default::default() };
        let term = Arc::new(FairMutex::new(Term::new(config, &size, listener)));

        let mut processor: Processor = Processor::new();
        if let Some(mut h) = history.filter(|h| !h.is_empty()) {
            // Old output first, then a separator; the new shell starts below it.
            h.extend_from_slice("\r\n\x1b[0m\x1b[90m── önceki oturum ──\x1b[0m\r\n".as_bytes());
            replaying.store(true, std::sync::atomic::Ordering::Relaxed);
            processor.advance(&mut *term.lock(), &h);
            replaying.store(false, std::sync::atomic::Ordering::Relaxed);
            info.lock().unwrap().history = h;
        }

        let (t, inf) = (term.clone(), info.clone());
        std::thread::Builder::new().name("pty-reader".into()).spawn(move || {
            let mut buf = vec![0u8; 64 * 1024];
            let mut osc = OscScanner::default();
            loop {
                let n = match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => n,
                };
                let chunk = &buf[..n];
                let found = osc.feed(chunk);
                processor.advance(&mut *t.lock(), chunk);
                {
                    let mut i = inf.lock().unwrap();
                    for o in found {
                        apply_osc(&mut i, o);
                    }
                    i.history.extend_from_slice(chunk);
                    if i.history.len() > 2 * MAX_HISTORY {
                        let cut = i.history.len() - MAX_HISTORY;
                        i.history.drain(..cut);
                    }
                }
                repaint();
            }
            inf.lock().unwrap().exited = true;
            repaint();
        })?;

        Ok(Pane { term, info, writer, master: pair.master, child, size, scroll_acc: 0.0 })
    }

    pub fn write(&self, bytes: &[u8]) {
        let mut w = self.writer.lock().unwrap();
        let _ = w.write_all(bytes);
        let _ = w.flush();
    }

    pub fn resize(&mut self, size: Size) {
        if size.cols == self.size.cols && size.lines == self.size.lines || size.cols < 2 || size.lines < 1 {
            return;
        }
        self.size = size;
        let _ = self.master.resize(PtySize { rows: size.lines as u16, cols: size.cols as u16, pixel_width: 0, pixel_height: 0 });
        self.term.lock().resize(size);
    }

    pub fn exited(&self) -> bool {
        self.info.lock().unwrap().exited
    }

    /// History cut to a valid UTF-8 boundary, for saving.
    pub fn history_string(&self) -> String {
        let i = self.info.lock().unwrap();
        let h = &i.history[i.history.len().saturating_sub(MAX_HISTORY)..];
        String::from_utf8_lossy(h).into_owned()
    }
}

impl Drop for Pane {
    fn drop(&mut self) {
        let _ = self.child.kill();
    }
}

pub const AI_CLIS: [&str; 4] = ["claude", "gemini", "codex", "agy"];

/// "claude --resume x" / "C:\…\codex.cmd" → Some("claude"/"codex").
pub fn ai_cli(line: &str) -> Option<String> {
    let first = line.split_whitespace().next()?;
    let name = first.rsplit(['/', '\\']).next()?.to_lowercase();
    let name = [".exe", ".cmd", ".ps1", ".bat"].iter().fold(name, |n, ext| n.strip_suffix(ext).map(str::to_string).unwrap_or(n));
    AI_CLIS.contains(&name.as_str()).then_some(name)
}

pub enum Osc {
    Cwd(String),
    Command(String),
}

fn apply_osc(i: &mut Info, o: Osc) {
    match o {
        Osc::Cwd(c) => {
            i.cwd = Some(c);
            i.prompt_seq += 1;
            i.last_prompt = Some(std::time::Instant::now());
            if let Some(cli) = i.ai.take() {
                i.ai_exited = Some(cli);
                i.cmd_started = None; // reported as "AI exited", not as a long command
            }
            if let Some(t) = i.cmd_started.take() {
                let secs = t.elapsed().as_secs();
                if secs >= LONG_CMD_SECS {
                    i.finished_long = Some((i.last_cmd.clone().unwrap_or_default(), secs));
                }
            }
        }
        Osc::Command(c) => {
            i.ai = ai_cli(&c);
            i.last_cmd = Some(c);
            i.cmd_started = Some(std::time::Instant::now());
        }
    }
}

/// Finds OSC 9;9 (cwd) and OSC 7701 (command line) in the output stream, across chunk boundaries.
/// The bytes still go to the terminal, which ignores these OSCs.
#[derive(Default)]
pub struct OscScanner {
    state: u8, // 0 text, 1 ESC, 2 in OSC, 3 ESC inside OSC
    buf: Vec<u8>,
}
impl OscScanner {
    pub fn feed(&mut self, bytes: &[u8]) -> Vec<Osc> {
        let mut out = Vec::new();
        for &b in bytes {
            match (self.state, b) {
                (0, 0x1b) => self.state = 1,
                (0, _) => {}
                (1, b']') => {
                    self.state = 2;
                    self.buf.clear();
                }
                (1, 0x1b) => {}
                (1, _) => self.state = 0,
                (2, 0x07) => {
                    self.state = 0;
                    out.extend(parse_osc(&self.buf));
                }
                (2, 0x1b) => self.state = 3,
                (2, _) => {
                    if self.buf.len() < 8192 {
                        self.buf.push(b)
                    }
                }
                (3, b'\\') => {
                    self.state = 0;
                    out.extend(parse_osc(&self.buf));
                }
                (3, b']') => {
                    self.state = 2;
                    self.buf.clear();
                }
                (3, _) => self.state = if b == 0x1b { 1 } else { 0 },
                _ => self.state = 0,
            }
        }
        out
    }
}

fn parse_osc(b: &[u8]) -> Option<Osc> {
    let s = std::str::from_utf8(b).ok()?;
    if let Some(p) = s.strip_prefix("9;9;") {
        let p = p.trim_matches('"');
        return (!p.is_empty()).then(|| Osc::Cwd(p.to_string()));
    }
    if let Some(c) = s.strip_prefix("7701;") {
        let raw = base64::engine::general_purpose::STANDARD.decode(c.trim()).ok()?;
        let line = String::from_utf8(raw).ok()?.trim().to_string();
        return (!line.is_empty()).then_some(Osc::Command(line));
    }
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn kinds(v: Vec<Osc>) -> Vec<String> {
        v.into_iter()
            .map(|o| match o {
                Osc::Cwd(c) => format!("cwd:{c}"),
                Osc::Command(c) => format!("cmd:{c}"),
            })
            .collect()
    }

    #[test]
    fn osc_bel_and_st_and_split_chunks() {
        let mut s = OscScanner::default();
        assert_eq!(kinds(s.feed(b"hi\x1b]9;9;\"C:\\Users\\x\"\x1b\\PS> ")), vec!["cwd:C:\\Users\\x"]);
        // split across chunks, BEL terminated
        assert!(s.feed(b"\x1b]9;9;/ho").is_empty());
        assert_eq!(kinds(s.feed(b"me/u\x07")), vec!["cwd:/home/u"]);
        // command line: base64 of "git status"
        assert_eq!(kinds(s.feed(b"\x1b]7701;Z2l0IHN0YXR1cw==\x07")), vec!["cmd:git status"]);
        // unrelated OSC (title) and CSI are ignored
        assert!(s.feed(b"\x1b]0;title\x07\x1b[31mred\x1b[0m").is_empty());
        // garbage base64 is ignored, not a panic
        assert!(s.feed(b"\x1b]7701;!!!\x07").is_empty());
    }

    #[test]
    fn ai_cli_detection() {
        assert_eq!(ai_cli("claude --resume abc").as_deref(), Some("claude"));
        assert_eq!(ai_cli(r"C:\tools\Codex.CMD").as_deref(), Some("codex"));
        assert_eq!(ai_cli("/usr/bin/gemini -p hi").as_deref(), Some("gemini"));
        assert_eq!(ai_cli("echo claude"), None);
        let mut i = Info::default();
        apply_osc(&mut i, Osc::Command("claude".into()));
        assert_eq!(i.ai.as_deref(), Some("claude"));
        apply_osc(&mut i, Osc::Cwd("/x".into()));
        assert!(i.ai.is_none());
        assert_eq!(i.ai_exited.as_deref(), Some("claude"));
    }

    #[test]
    fn long_command_is_reported_on_next_prompt() {
        let mut i = Info::default();
        apply_osc(&mut i, Osc::Command("cargo build".into()));
        i.cmd_started = Some(std::time::Instant::now() - std::time::Duration::from_secs(20));
        apply_osc(&mut i, Osc::Cwd("/x".into()));
        assert_eq!(i.finished_long.as_ref().map(|f| f.0.as_str()), Some("cargo build"));
        assert_eq!(i.prompt_seq, 1);
        // a short one is not
        i.finished_long = None;
        apply_osc(&mut i, Osc::Command("ls".into()));
        apply_osc(&mut i, Osc::Cwd("/x".into()));
        assert!(i.finished_long.is_none());
    }
}
