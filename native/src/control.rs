//! Local control channel for automated tests, only when TERMALL_CONTROL_PORT is set (never in normal use).
//! One command per line on 127.0.0.1:<port>, one reply line each:
//!   state | text <pane|focused> | write <pane|focused> <base64> | key <Name> [ctrl+shift+alt] | focus <pane>
//!   set <theme|fontSize|settings> <value> | screenshot <path.png> | save | quit
use alacritty_terminal::grid::Dimensions;
use alacritty_terminal::index::{Column, Line};
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::term::Term;
use base64::Engine;
use eframe::egui::{self, Key, Modifiers};
use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::Arc;
use std::time::Duration;

pub enum Cmd {
    State,
    Text(String),
    Write(String, Vec<u8>),
    Key(Key, Modifiers),
    Focus(String),
    Set(String, String),
    Screenshot(PathBuf),
    /// synthetic pointer gesture: press at the first point, move through the rest, release at the last
    Pointer(Vec<(f32, f32)>),
    Save,
    Quit,
}

pub struct Control {
    pub rx: Receiver<(Cmd, Sender<String>)>,
}

fn parse(line: &str) -> Result<Cmd, String> {
    let mut it = line.trim().splitn(3, ' ');
    let (c, a, b) = (it.next().unwrap_or(""), it.next().unwrap_or(""), it.next().unwrap_or(""));
    Ok(match c {
        "state" => Cmd::State,
        "text" => Cmd::Text(a.into()),
        "write" => Cmd::Write(a.into(), base64::engine::general_purpose::STANDARD.decode(b.trim()).map_err(|e| e.to_string())?),
        "key" => {
            let key = Key::from_name(a).ok_or("unknown key")?;
            let mut m = Modifiers::NONE;
            for part in b.split('+') {
                match part.trim() {
                    "ctrl" => m.ctrl = true,
                    "shift" => m.shift = true,
                    "alt" => m.alt = true,
                    _ => {}
                }
            }
            m.command = m.ctrl;
            Cmd::Key(key, m)
        }
        "focus" => Cmd::Focus(a.into()),
        "set" => Cmd::Set(a.into(), b.into()),
        "screenshot" => Cmd::Screenshot(format!("{a}{}{b}", if b.is_empty() { "" } else { " " }).into()),
        "click" | "drag" => {
            let n: Vec<f32> = line.split_whitespace().skip(1).map(|v| v.parse().map_err(|_| "bad number".to_string())).collect::<Result<_, _>>()?;
            if n.len() != if c == "click" { 2 } else { 4 } {
                return Err("usage: click x y | drag x1 y1 x2 y2".into());
            }
            Cmd::Pointer(n.chunks(2).map(|p| (p[0], p[1])).collect())
        }
        "save" => Cmd::Save,
        "quit" => Cmd::Quit,
        _ => return Err("unknown command".into()),
    })
}

impl Control {
    pub fn start(port: u16, wake: Arc<dyn Fn() + Send + Sync>) -> Control {
        let (tx, rx) = channel::<(Cmd, Sender<String>)>();
        std::thread::spawn(move || {
            let Ok(listener) = std::net::TcpListener::bind(("127.0.0.1", port)) else { return };
            for stream in listener.incoming().flatten() {
                let (tx, wake) = (tx.clone(), wake.clone());
                std::thread::spawn(move || {
                    let mut out = stream.try_clone().expect("clone");
                    for line in BufReader::new(stream).lines().map_while(Result::ok) {
                        let reply = match parse(&line) {
                            Ok(cmd) => {
                                let (rtx, rrx) = channel();
                                if tx.send((cmd, rtx)).is_err() {
                                    return;
                                }
                                wake();
                                rrx.recv_timeout(Duration::from_secs(15)).unwrap_or_else(|_| "error timeout".into())
                            }
                            Err(e) => format!("error {e}"),
                        };
                        if writeln!(out, "{}", reply.replace('\\', "\\\\").replace('\n', "\\n")).is_err() {
                            return;
                        }
                    }
                });
            }
        });
        Control { rx }
    }
}

/// Whole buffer (scrollback + screen) as text, one line per row, trailing spaces trimmed.
pub fn screen_text<T>(term: &Term<T>) -> String {
    let g = term.grid();
    let cols = g.columns();
    let mut out = Vec::new();
    for l in -(g.history_size() as i32)..g.screen_lines() as i32 {
        let row = &g[Line(l)];
        let mut s = String::new();
        for c in 0..cols {
            let cell = &row[Column(c)];
            if !cell.flags.contains(Flags::WIDE_CHAR_SPACER) {
                s.push(if cell.c == '\0' { ' ' } else { cell.c });
            }
        }
        out.push(s.trim_end().to_string());
    }
    while out.last().is_some_and(|s| s.is_empty()) {
        out.pop();
    }
    out.join("\n")
}

pub fn save_png(path: &Path, img: &egui::ColorImage) -> Result<(), String> {
    let f = std::fs::File::create(path).map_err(|e| e.to_string())?;
    let mut enc = png::Encoder::new(std::io::BufWriter::new(f), img.size()[0] as u32, img.size()[1] as u32);
    enc.set_color(png::ColorType::Rgba);
    enc.set_depth(png::BitDepth::Eight);
    let mut w = enc.write_header().map_err(|e| e.to_string())?;
    let data: Vec<u8> = img.pixels().iter().flat_map(|p| p.to_srgba_unmultiplied()).collect();
    w.write_image_data(&data).map_err(|e| e.to_string())
}
