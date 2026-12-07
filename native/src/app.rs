//! The window: categories (tabs) in the sidebar, split panes, shortcuts, settings, session save/restore.
use crate::control::{Cmd, Control};
use crate::dockerpanel::{self, DockerPanel};
use crate::explorer::{self, Explorer};
use crate::palette::{self, Palette, Sec};
use crate::pane::{Pane, Size};
use crate::aisessions;
use crate::session::{self, Ai, Dir, Layout, Leaf, Node, Session, Tab};
use crate::shells::{self, Shell};
use crate::termview::{self, ViewState};
use crate::theme::{self, Theme};
use alacritty_terminal::grid::Scroll;
use alacritty_terminal::term::TermMode;
use eframe::egui::{self, Color32, CornerRadius, FontId, Key, Modifiers, Pos2, Rect, RichText, Sense, Stroke, Vec2};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant};

const HEAD_H: f32 = 26.0;
const GAP: f32 = 6.0;
const SCROLLBACK_STEPS: [usize; 5] = [2_000, 5_000, 10_000, 20_000, 50_000];

pub struct App {
    dir: PathBuf,
    shells: Vec<Shell>,
    themes: Vec<Theme>,
    layout: Layout,
    panes: HashMap<String, Pane>,
    history: HashMap<String, String>,
    focused: String,
    zoomed: Option<String>,
    /// synthetic pointer events from the control port, one batch per frame
    synth: std::collections::VecDeque<Vec<egui::Event>>,
    attention: HashSet<String>,
    leaf_rects: Vec<(String, Rect)>,
    /// Cells of the whole pane area (last frame). New panes start at this size and only shrink into place: when a
    /// terminal grows it pulls restored output back from the scrollback, moving the cursor below the rows ConPTY knows,
    /// and ConPTY then stalls on its startup cursor query (the shell of a reopened pane never showed up).
    max_cells: Size,
    renaming: Option<(usize, String)>,
    settings_open: bool,
    sidebar: bool,
    last_save: Instant,
    last_saved_json: String,
    title: String,
    repaint: Arc<dyn Fn() + Send + Sync>,
    control: Option<Control>,
    seq: u64,
    explorer: Explorer,
    docker: DockerPanel,
    palette: Palette,
    /// Recently closed panes for Ctrl+Shift+Z: tab index, leaf (cwd, shell…), output.
    closed: Vec<(usize, Leaf, String)>,
    confirm: Option<Confirm>,
    window_focused: bool,
    explorer_drawn: f32,
    /// Typed at a pane's first prompt: an AI resume command, or the command a pane was opened for.
    init_cmd: HashMap<String, String>,
    /// AI session ids found in the background: (pane, cli, id).
    ai_rx: std::sync::mpsc::Receiver<(String, String, String)>,
    ai_tx: std::sync::mpsc::Sender<(String, String, String)>,
    ai_poll: Instant,
    /// Past AI sessions of the focused folder, loaded when the palette opens.
    ai_list: Vec<aisessions::Session>,
}

/// Where the AI CLIs keep their sessions (tests point it at a fake home: TERMALL_AI_HOME).
fn ai_home() -> Option<PathBuf> {
    std::env::var_os("TERMALL_AI_HOME").map(PathBuf::from).or_else(dirs::home_dir)
}

fn now_ms() -> f64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as f64).unwrap_or(0.0)
}

/// In-app confirmation (no OS dialogs).
struct Confirm {
    title: String,
    message: String,
    ok: &'static str,
    then: Then,
}
#[derive(Clone)]
enum Then {
    ClosePane(String),
    CloseTab(usize),
    RemoveContainer(String),
    RemoveImage(String),
}

/// Everything the app can do from shortcuts, the palette and menus.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum C {
    NewTab,
    SplitRow,
    SplitCol,
    Close,
    Zoom,
    Explorer,
    Docker,
    Sidebar,
    Settings,
    Palette,
    NextTab,
    PrevTab,
    FontUp,
    FontDown,
    FontReset,
    Reopen,
    Copy,
    Paste,
}
pub const COMMANDS: &[(C, &str, &str)] = &[
    (C::NewTab, "Yeni kategori", "Ctrl+Shift+T"),
    (C::SplitRow, "Sağa böl", "Ctrl+Shift+D"),
    (C::SplitCol, "Aşağı böl", "Ctrl+Shift+E"),
    (C::Close, "Paneli kapat", "Ctrl+Shift+W"),
    (C::Reopen, "Kapatılanı geri aç", "Ctrl+Shift+Z"),
    (C::Zoom, "Paneli tam ekran aç / kapat", "Ctrl+Shift+Enter"),
    (C::Explorer, "Dosya gezginini aç / kapat", "Ctrl+Shift+B"),
    (C::Docker, "Docker: konteynerler ve imajlar", "Ctrl+Shift+K"),
    (C::Sidebar, "Kenar çubuğunu gizle / göster", "Ctrl+Shift+S"),
    (C::Palette, "Komut paleti", "Ctrl+Shift+P"),
    (C::Settings, "Görünüm", "Ctrl+,"),
    (C::NextTab, "Sonraki kategori", "Ctrl+Tab"),
    (C::PrevTab, "Önceki kategori", "Ctrl+Shift+Tab"),
    (C::FontUp, "Yazıyı büyüt", "Ctrl+="),
    (C::FontDown, "Yazıyı küçült", "Ctrl+-"),
    (C::FontReset, "Yazı boyutunu sıfırla", "Ctrl+0"),
    (C::Copy, "Seçimi kopyala", "Ctrl+Shift+C"),
    (C::Paste, "Yapıştır", "Ctrl+Shift+V"),
];

#[derive(Clone)]
enum Pick {
    Ai(String, String),
    Tab(usize),
    Pane(String),
    Cmd(C),
    Snippet(String),
}

#[derive(serde::Deserialize)]
struct Snippet {
    name: String,
    text: String,
}

fn folder(cwd: Option<&str>) -> String {
    cwd.map(|c| {
        let t = c.trim_end_matches(['/', '\\']);
        t.rsplit(['/', '\\']).next().filter(|s| !s.is_empty()).unwrap_or(c).to_string()
    })
    .unwrap_or_else(|| "~".into())
}

impl App {
    pub fn new(cc: &eframe::CreationContext) -> App {
        let ctx = cc.egui_ctx.clone();
        ctx.options_mut(|o| o.zoom_with_keyboard = false);
        crate::fonts::install(&ctx);
        let dir = session::data_dir();
        let _ = std::fs::create_dir_all(&dir);
        let s = session::load(&dir);
        let c2 = ctx.clone();
        let repaint: Arc<dyn Fn() + Send + Sync> = Arc::new(move || c2.request_repaint());
        let (ai_tx, ai_rx) = std::sync::mpsc::channel();
        let control = std::env::var("TERMALL_CONTROL_PORT").ok().and_then(|p| p.parse().ok()).map(|port| Control::start(port, repaint.clone()));
        let mut app = App {
            shells: shells::available(&dir),
            themes: theme::all(),
            dir,
            layout: s.layout,
            panes: HashMap::new(),
            history: s.history,
            focused: String::new(),
            zoomed: None,
            synth: Default::default(),
            attention: HashSet::new(),
            leaf_rects: Vec::new(),
            max_cells: Size { cols: 300, lines: 120 }, // before the first frame: larger than any window
            renaming: None,
            settings_open: false,
            sidebar: true,
            last_save: Instant::now(),
            last_saved_json: String::new(),
            title: String::new(),
            repaint: repaint.clone(),
            control,
            seq: 0,
            explorer: Explorer::new(dirs::home_dir().unwrap_or_default()),
            docker: DockerPanel::new(repaint.clone()),
            palette: Palette::new(),
            closed: Vec::new(),
            confirm: None,
            window_focused: true,
            explorer_drawn: 0.0,
            init_cmd: HashMap::new(),
            ai_rx,
            ai_tx,
            ai_poll: Instant::now(),
            ai_list: Vec::new(),
        };
        if app.layout.tabs.is_empty() {
            let leaf = app.new_leaf(None, None);
            app.layout.tabs.push(Tab { name: None, root: Node::Leaf(leaf) });
        }
        app.layout.active = app.layout.active.min(app.layout.tabs.len() - 1);
        // Every pane starts now (restored shells come back where they were, with their old output above).
        let leaves: Vec<Leaf> = app.layout.tabs.iter().flat_map(|t| {
            let mut v = Vec::new();
            t.root.walk(&mut |l| v.push(l.clone()));
            v
        }).collect();
        for l in &leaves {
            if let Some(ai) = l.ai.as_ref().filter(|a| a.running) {
                if let Some(cmd) = aisessions::resume_command(&ai.cli, ai.id.as_deref()) {
                    app.init_cmd.insert(l.pane.clone(), cmd);
                }
            }
            app.start(l);
        }
        app.focused = app.layout.tabs[app.layout.active].root.first().pane.clone();
        app.apply_theme(&ctx);
        app
    }

    fn theme(&self) -> &Theme {
        self.themes.iter().find(|t| t.id == self.layout.settings.theme).unwrap_or(&self.themes[0])
    }

    fn shell(&self, id: &str) -> &Shell {
        self.shells.iter().find(|s| s.id == id).unwrap_or(&self.shells[0])
    }

    fn new_id(&mut self) -> String {
        self.seq += 1;
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0);
        format!("p{t:x}{:x}", self.seq)
    }

    fn new_leaf(&mut self, shell: Option<String>, cwd: Option<String>) -> Leaf {
        let shell = shell.unwrap_or_else(|| self.shells[0].id.to_string());
        Leaf { pane: self.new_id(), shell, cwd, ..Default::default() }
    }

    fn start(&mut self, l: &Leaf) {
        let history = self.history.remove(&l.pane).map(String::into_bytes);
        let shell = self.shell(&l.shell);
        match Pane::spawn(shell, l.cwd.as_deref(), self.max_cells, self.layout.settings.scrollback, history, self.repaint.clone()) {
            Ok(p) => {
                if let Some(c) = &l.last_cmd {
                    p.info.lock().unwrap().last_cmd = Some(c.clone());
                }
                self.panes.insert(l.pane.clone(), p);
            }
            Err(e) => log(&self.dir, &format!("spawn {}: {e:#}", l.shell)),
        }
    }

    fn tab_of(&self, id: &str) -> Option<usize> {
        self.layout.tabs.iter().position(|t| t.root.find(id).is_some())
    }

    fn set_focus(&mut self, id: &str) {
        if let Some(i) = self.tab_of(id) {
            self.layout.active = i;
            self.focused = id.to_string();
            self.attention.remove(id);
            if self.zoomed.as_deref().is_some_and(|z| z != id) {
                self.zoomed = None;
            }
        }
    }

    // --- commands -----------------------------------------------------------
    fn new_tab(&mut self, shell: Option<String>) {
        let cwd = self.pane_cwd(&self.focused.clone());
        let leaf = self.new_leaf(shell, cwd);
        self.start(&leaf);
        let id = leaf.pane.clone();
        self.layout.tabs.push(Tab { name: None, root: Node::Leaf(leaf) });
        self.set_focus(&id);
    }

    fn split(&mut self, dir: Dir) {
        let f = self.focused.clone();
        let Some(t) = self.tab_of(&f) else { return };
        let shell = self.layout.tabs[t].root.find(&f).map(|l| l.shell.clone());
        let leaf = self.new_leaf(shell, self.pane_cwd(&f));
        self.start(&leaf);
        let id = leaf.pane.clone();
        self.layout.tabs[t].root.split(&f, dir, leaf);
        self.zoomed = None;
        self.set_focus(&id);
    }

    /// Close with a confirmation when an AI CLI is running in it.
    fn request_close_pane(&mut self, id: &str) {
        let ai = self.panes.get(id).and_then(|p| p.info.lock().unwrap().ai.clone());
        match ai {
            Some(cli) => {
                self.confirm = Some(Confirm {
                    title: format!("{cli} çalışıyor"),
                    message: "Kapatılsın mı?\nCtrl+Shift+Z ile kaldığı yerden geri açabilirsin.".into(),
                    ok: "Kapat",
                    then: Then::ClosePane(id.to_string()),
                })
            }
            None => self.close_pane(id),
        }
    }

    fn request_close_tab(&mut self, i: usize) {
        let ais: Vec<String> = self.layout.tabs[i].root.ids().iter().filter_map(|id| self.panes.get(id)?.info.lock().unwrap().ai.clone()).collect();
        if ais.is_empty() {
            return self.close_tab(i);
        }
        self.confirm = Some(Confirm {
            title: format!("{} çalışıyor", ais.join(", ")),
            message: "Kategori kapatılsın mı?\nCtrl+Shift+Z ile terminalleri geri açabilirsin.".into(),
            ok: "Kapat",
            then: Then::CloseTab(i),
        });
    }

    fn close_pane(&mut self, id: &str) {
        let Some(t) = self.tab_of(id) else { return };
        if let Some(mut leaf) = self.layout.tabs[t].root.find(id).cloned() {
            let hist = self.panes.get(id).map(|p| p.history_string()).unwrap_or_default();
            leaf.cwd = self.pane_cwd(id).or(leaf.cwd);
            self.closed.push((t, leaf, hist));
            if self.closed.len() > 10 {
                self.closed.remove(0);
            }
        }
        let root = std::mem::replace(&mut self.layout.tabs[t].root, Node::Leaf(Leaf::default()));
        self.panes.remove(id);
        self.attention.remove(id);
        match root.remove(id) {
            Some(r) => self.layout.tabs[t].root = r,
            None => {
                self.layout.tabs.remove(t);
                if self.layout.tabs.is_empty() {
                    let leaf = self.new_leaf(None, None);
                    self.start(&leaf);
                    self.layout.tabs.push(Tab { name: None, root: Node::Leaf(leaf) });
                }
                self.layout.active = self.layout.active.min(self.layout.tabs.len() - 1);
            }
        }
        if self.focused == id || self.tab_of(&self.focused).is_none() {
            let t = self.tab_of(id).unwrap_or(self.layout.active).min(self.layout.tabs.len() - 1);
            let first = self.layout.tabs[t].root.first().pane.clone();
            self.set_focus(&first);
        }
        if self.zoomed.as_deref() == Some(id) {
            self.zoomed = None;
        }
    }

    fn close_tab(&mut self, i: usize) {
        for id in self.layout.tabs[i].root.ids() {
            self.close_pane(&id);
        }
    }

    /// Ctrl+Shift+Z: the last closed pane comes back (its folder and output) next to the focused pane,
    /// or as its own category if its category is gone.
    fn reopen(&mut self) {
        let Some((t, mut leaf, hist)) = self.closed.pop() else { return };
        leaf.pane = self.new_id();
        self.history.insert(leaf.pane.clone(), hist);
        // a closed AI pane comes back into its session
        if let Some(cmd) = leaf.ai.as_ref().filter(|a| a.running).and_then(|a| aisessions::resume_command(&a.cli, a.id.as_deref())) {
            self.init_cmd.insert(leaf.pane.clone(), cmd);
        }
        self.start(&leaf);
        let id = leaf.pane.clone();
        let f = self.focused.clone();
        match self.tab_of(&f).filter(|&ft| ft == t || t >= self.layout.tabs.len()) {
            Some(ft) if t < self.layout.tabs.len() => {
                self.layout.tabs[ft].root.split(&f, Dir::Row, leaf);
            }
            _ => self.layout.tabs.push(Tab { name: None, root: Node::Leaf(leaf) }),
        }
        self.set_focus(&id);
    }

    fn run(&mut self, ctx: &egui::Context, c: C) {
        match c {
            C::NewTab => self.new_tab(None),
            C::SplitRow => self.split(Dir::Row),
            C::SplitCol => self.split(Dir::Col),
            C::Close => self.request_close_pane(&self.focused.clone()),
            C::Reopen => self.reopen(),
            C::Zoom => self.zoomed = if self.zoomed.is_some() { None } else { Some(self.focused.clone()) },
            C::Explorer => self.layout.explorer.open = !self.layout.explorer.open,
            C::Docker => self.layout.docker.open = !self.layout.docker.open,
            C::Sidebar => self.sidebar = !self.sidebar,
            C::Palette => {
                self.palette.toggle();
                if self.palette.open {
                    // past AI sessions of the focused folder (reads only the head of ≤ 30 files per CLI)
                    let cwd = self.pane_cwd(&self.focused).unwrap_or_default();
                    self.ai_list = ai_home().map(|h| aisessions::list(&cwd, 30, &h)).unwrap_or_default();
                }
            }
            C::Settings => self.settings_open = !self.settings_open,
            C::NextTab => self.cycle_tab(1),
            C::PrevTab => self.cycle_tab(-1),
            C::FontUp => self.set_font_size(self.layout.settings.font_size + 1.0),
            C::FontDown => self.set_font_size(self.layout.settings.font_size - 1.0),
            C::FontReset => self.set_font_size(14.0),
            C::Copy => {
                self.copy_selection(ctx);
            }
            C::Paste => ctx.send_viewport_cmd(egui::ViewportCommand::RequestPaste),
        }
    }

    fn snippets(&self) -> Vec<Snippet> {
        let mut files = vec![self.dir.join("snippets.json")];
        if let Some(c) = dirs::config_dir() {
            files.push(c.join("terminal-app").join("snippets.json")); // the Electron version's file
        }
        files.iter().find_map(|f| std::fs::read_to_string(f).ok()).and_then(|s| serde_json::from_str(s.trim_start_matches('\u{feff}')).ok()).unwrap_or_default()
    }

    fn palette_items(&self) -> Vec<palette::Item<Pick>> {
        let mut v = Vec::new();
        for (i, tab) in self.layout.tabs.iter().enumerate() {
            let ids = tab.root.ids();
            let att = ids.iter().any(|id| self.attention.contains(id));
            v.push(palette::Item {
                sec: Sec::Tab,
                label: self.tab_label(i),
                sub: if ids.len() > 1 { format!("{} panel", ids.len()) } else { String::new() },
                key: String::new(),
                badge: if att { Some(("bekliyor".into(), true)) } else if i == self.layout.active { Some(("aktif".into(), false)) } else { None },
                action: Some(Pick::Tab(i)),
            });
        }
        let mut panes = Vec::new();
        for tab in &self.layout.tabs {
            for id in tab.root.ids() {
                let leaf = tab.root.find(&id).unwrap();
                let (cwd, cmd, ai) = self.panes.get(&id).map(|p| { let i = p.info.lock().unwrap(); (i.cwd.clone(), i.last_cmd.clone(), i.ai.clone()) }).unwrap_or_default();
                let att = self.attention.contains(&id);
                panes.push((att, palette::Item {
                    sec: Sec::Pane,
                    label: leaf.name.clone().unwrap_or_else(|| folder(cwd.as_deref())),
                    sub: [cmd, ai.as_ref().map(|a| format!("{a} çalışıyor"))].into_iter().flatten().collect::<Vec<_>>().join(" · "),
                    key: String::new(),
                    badge: if att { Some(("bekliyor".into(), true)) } else { ai.map(|a| (a, false)) },
                    action: Some(Pick::Pane(id.clone())),
                }));
            }
        }
        panes.sort_by_key(|(att, _)| !*att);
        v.extend(panes.into_iter().map(|p| p.1));
        for (c, label, key) in COMMANDS {
            v.push(palette::Item { sec: Sec::Cmd, label: label.to_string(), sub: String::new(), key: key.to_string(), badge: None, action: Some(Pick::Cmd(*c)) });
        }
        for s in &self.ai_list {
            let open = self.layout.tabs.iter().any(|t| { let mut f = false; t.root.walk(&mut |l| f |= l.ai.as_ref().and_then(|a| a.id.as_deref()) == Some(&s.id)); f });
            let age = ((now_ms() - s.mtime) / 1000.0).max(0.0) as u64;
            let when = if age < 3600 { format!("{} dk", age / 60) } else if age < 86400 { format!("{} sa", age / 3600) } else if age < 2 * 86400 { "dün".into() } else { format!("{} gün", age / 86400) };
            v.push(palette::Item {
                sec: Sec::Ai,
                label: s.title.clone().unwrap_or_else(|| "(başlıksız)".into()),
                sub: format!("{} · {} · {when}", s.cli, &s.id[..s.id.len().min(8)]),
                key: String::new(),
                badge: open.then(|| ("açık".into(), false)),
                action: Some(Pick::Ai(s.cli.clone(), s.id.clone())),
            });
        }
        let snips = self.snippets();
        if snips.is_empty() {
            let hint = format!("Snippet ekle: {}", self.dir.join("snippets.json").display());
            v.push(palette::Item { sec: Sec::Snip, label: hint, sub: String::new(), key: String::new(), badge: None, action: None });
        }
        for s in snips {
            let preview: String = s.text.split_whitespace().collect::<Vec<_>>().join(" ");
            v.push(palette::Item { sec: Sec::Snip, sub: if preview != s.name { preview } else { String::new() }, label: s.name, key: String::new(), badge: None, action: Some(Pick::Snippet(s.text)) });
        }
        v
    }

    /// A past AI session: its pane if it's open, else a new pane on the right that resumes it.
    fn open_ai_session(&mut self, cli: &str, sid: &str) {
        let mut open = None;
        for t in &self.layout.tabs {
            t.root.walk(&mut |l| {
                if l.ai.as_ref().and_then(|a| a.id.as_deref()) == Some(sid) {
                    open = Some(l.pane.clone());
                }
            });
        }
        if let Some(id) = open {
            return self.set_focus(&id);
        }
        let f = self.focused.clone();
        let Some(ti) = self.tab_of(&f) else { return };
        let shell = self.layout.tabs[ti].root.find(&f).map(|l| l.shell.clone());
        let mut leaf = self.new_leaf(shell, self.pane_cwd(&f));
        leaf.ai = Some(Ai { cli: cli.into(), id: Some(sid.into()), running: true, since: now_ms() });
        if let Some(cmd) = aisessions::resume_command(cli, Some(sid)) {
            self.init_cmd.insert(leaf.pane.clone(), cmd);
        }
        self.start(&leaf);
        let id = leaf.pane.clone();
        self.layout.tabs[ti].root.split(&f, Dir::Row, leaf);
        self.set_focus(&id);
    }

    fn leaf_ai_json(&self) -> serde_json::Map<String, serde_json::Value> {
        let mut m = serde_json::Map::new();
        for t in &self.layout.tabs {
            t.root.walk(&mut |l| {
                if let Some(a) = &l.ai {
                    m.insert(l.pane.clone(), serde_json::to_value(a).unwrap_or_default());
                }
            });
        }
        m
    }

    fn tab_label(&self, i: usize) -> String {
        let tab = &self.layout.tabs[i];
        tab.name.clone().unwrap_or_else(|| folder(self.pane_cwd(&tab.root.first().pane).as_deref()))
    }

    fn paste_into_focused(&mut self, text: &str) {
        let br = self.panes.get(&self.focused).is_some_and(|p| p.term.lock().mode().contains(TermMode::BRACKETED_PASTE));
        self.type_into_focused(&termview::paste_bytes(text, br));
    }

    fn quote_path(&self, p: &std::path::Path) -> String {
        format!("\"{}\" ", p.display())
    }

    fn confirm_ui(&mut self, ctx: &egui::Context) {
        let Some(c) = &self.confirm else { return };
        let t = self.theme().clone();
        let (title, message, ok, then) = (c.title.clone(), c.message.clone(), c.ok, c.then.clone());
        let mut answer = None;
        let (enter, esc) = ctx.input(|i| (i.key_pressed(Key::Enter), i.key_pressed(Key::Escape)));
        if enter {
            answer = Some(true);
        } else if esc {
            answer = Some(false);
        }
        let modal = egui::Modal::new(egui::Id::new("confirm")).frame(egui::Frame::NONE.fill(t.bg_sidebar).stroke(Stroke::new(1.0, t.border)).corner_radius(10).inner_margin(18)).show(ctx, |ui| {
            ui.set_width(380.0);
            ui.label(RichText::new(&title).strong().size(15.0).color(t.text_bright));
            ui.add_space(6.0);
            for line in message.lines() {
                ui.label(RichText::new(line).color(t.text_secondary));
            }
            ui.add_space(12.0);
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                let okb = ui.add(egui::Button::new(RichText::new(ok).color(Color32::WHITE).strong()).fill(t.danger).min_size(Vec2::new(70.0, 28.0)));
                if okb.clicked() {
                    answer = Some(true);
                }
                if ui.add(egui::Button::new("Vazgeç").min_size(Vec2::new(70.0, 28.0))).clicked() {
                    answer = Some(false);
                }
            });
        });
        if modal.should_close() && answer.is_none() {
            answer = Some(false); // click outside
        }
        if let Some(yes) = answer {
            self.confirm = None;
            if yes {
                self.confirmed(then);
            }
        }
    }

    fn confirmed(&mut self, then: Then) {
        match then {
            Then::ClosePane(id) => self.close_pane(&id),
            Then::CloseTab(i) if i < self.layout.tabs.len() => self.close_tab(i),
            Then::RemoveContainer(r) => self.docker.remove_container(r),
            Then::RemoveImage(r) => self.docker.remove_image(r),
            _ => {}
        }
    }

    /// A new category running one command (Docker logs / shell), named after it.
    fn command_tab(&mut self, cmd: String, title: String) {
        let cwd = self.pane_cwd(&self.focused.clone());
        let leaf = self.new_leaf(None, cwd);
        self.init_cmd.insert(leaf.pane.clone(), cmd);
        self.start(&leaf);
        let id = leaf.pane.clone();
        self.layout.tabs.push(Tab { name: Some(title), root: Node::Leaf(leaf) });
        self.set_focus(&id);
    }

    fn restart(&mut self, id: &str) {
        let Some(t) = self.tab_of(id) else { return };
        let Some(mut l) = self.layout.tabs[t].root.find(id).cloned() else { return };
        l.cwd = self.pane_cwd(id);
        self.panes.remove(id);
        self.start(&l);
    }

    fn pane_cwd(&self, id: &str) -> Option<String> {
        self.panes.get(id).and_then(|p| p.info.lock().unwrap().cwd.clone())
    }

    fn cycle_tab(&mut self, d: isize) {
        let n = self.layout.tabs.len() as isize;
        let i = (self.layout.active as isize + d).rem_euclid(n) as usize;
        let id = self.layout.tabs[i].root.first().pane.clone();
        self.set_focus(&id);
    }

    /// Alt+Arrow: the nearest pane in that direction (by the rects drawn last frame).
    fn move_focus(&mut self, dx: f32, dy: f32) {
        let Some((_, from)) = self.leaf_rects.iter().find(|(id, _)| *id == self.focused) else { return };
        let c = from.center();
        let best = self
            .leaf_rects
            .iter()
            .filter(|(id, r)| *id != self.focused && ((r.center() - c).x * dx > 1.0 || (r.center() - c).y * dy > 1.0))
            .min_by(|a, b| (a.1.center() - c).length().total_cmp(&(b.1.center() - c).length()))
            .map(|(id, _)| id.clone());
        if let Some(id) = best {
            self.set_focus(&id);
        }
    }

    fn set_font_size(&mut self, s: f32) {
        self.layout.settings.font_size = s.clamp(8.0, 32.0);
    }

    fn copy_selection(&self, ctx: &egui::Context) -> bool {
        let Some(p) = self.panes.get(&self.focused) else { return false };
        let text = p.term.lock().selection_to_string().filter(|s| !s.is_empty());
        match text {
            Some(t) => {
                ctx.copy_text(t);
                p.term.lock().selection = None;
                true
            }
            None => false,
        }
    }

    fn type_into_focused(&mut self, bytes: &[u8]) {
        let f = self.focused.clone();
        if let Some(p) = self.panes.get(&f) {
            if p.exited() {
                if bytes == b"\r" {
                    self.restart(&f);
                }
                return;
            }
            {
                let mut t = p.term.lock();
                t.scroll_display(Scroll::Bottom);
                t.selection = None;
            }
            p.write(bytes);
        }
    }

    /// App shortcuts; true = handled (not sent to the terminal).
    fn shortcut(&mut self, ctx: &egui::Context, key: Key, m: Modifiers) -> bool {
        let cs = m.ctrl && m.shift && !m.alt;
        let c1 = m.ctrl && !m.shift && !m.alt;
        let cmd = match key {
            Key::T if cs => Some(C::NewTab),
            Key::D if cs => Some(C::SplitRow),
            Key::E if cs => Some(C::SplitCol),
            Key::W if cs => Some(C::Close),
            Key::Z if cs => Some(C::Reopen),
            Key::C if cs => Some(C::Copy),
            Key::V if cs => Some(C::Paste),
            Key::Enter if cs => Some(C::Zoom),
            Key::B if cs => Some(C::Explorer),
            Key::K if cs => Some(C::Docker),
            Key::S if cs => Some(C::Sidebar),
            Key::P if cs => Some(C::Palette),
            Key::Tab if m.ctrl => Some(if m.shift { C::PrevTab } else { C::NextTab }),
            Key::Comma if c1 => Some(C::Settings),
            Key::Equals | Key::Plus if m.ctrl && !m.alt => Some(C::FontUp),
            Key::Minus if c1 => Some(C::FontDown),
            Key::Num0 if c1 => Some(C::FontReset),
            _ => None,
        };
        if let Some(c) = cmd {
            self.run(ctx, c);
            return true;
        }
        match key {
            Key::ArrowLeft if m.alt && !m.ctrl => self.move_focus(-1.0, 0.0),
            Key::ArrowRight if m.alt && !m.ctrl => self.move_focus(1.0, 0.0),
            Key::ArrowUp if m.alt && !m.ctrl => self.move_focus(0.0, -1.0),
            Key::ArrowDown if m.alt && !m.ctrl => self.move_focus(0.0, 1.0),
            Key::PageUp if m.shift && !m.ctrl => self.scroll_focused(Scroll::PageUp),
            Key::PageDown if m.shift && !m.ctrl => self.scroll_focused(Scroll::PageDown),
            Key::Escape if self.settings_open => self.settings_open = false,
            _ => return false,
        }
        true
    }

    fn scroll_focused(&self, s: Scroll) {
        if let Some(p) = self.panes.get(&self.focused) {
            p.term.lock().scroll_display(s);
        }
    }

    fn handle_input(&mut self, ctx: &egui::Context) {
        if ctx.egui_wants_keyboard_input() || self.palette.open || self.confirm.is_some() {
            return; // typing into a text field (rename)
        }
        let events = ctx.input(|i| i.events.clone());
        for ev in events {
            match ev {
                egui::Event::Key { key, pressed: true, modifiers, .. } => {
                    if self.shortcut(ctx, key, modifiers) {
                        continue;
                    }
                    let app_cursor = self.panes.get(&self.focused).is_some_and(|p| p.term.lock().mode().contains(TermMode::APP_CURSOR));
                    if let Some(b) = termview::key_bytes(key, modifiers, app_cursor) {
                        self.type_into_focused(&b);
                    }
                }
                egui::Event::Text(t) => {
                    let m = ctx.input(|i| i.modifiers);
                    if !(m.alt && !m.ctrl) {
                        self.type_into_focused(t.as_bytes());
                    }
                }
                egui::Event::Copy => {
                    if !self.copy_selection(ctx) {
                        self.type_into_focused(&[3]); // Ctrl+C without a selection = interrupt
                    }
                }
                egui::Event::Cut => self.type_into_focused(&[0x18]),
                egui::Event::Paste(s) => self.paste_into_focused(&s),
                _ => {}
            }
        }
    }

    // --- periodic -------------------------------------------------------------
    fn leaf_mut(&mut self, id: &str) -> Option<&mut Leaf> {
        self.layout.tabs.iter_mut().find_map(|t| t.root.find_mut(id))
    }

    /// AI state per pane: started / exited from the shell's command lines; session ids found in the background.
    fn poll_ai(&mut self) {
        let ids: Vec<String> = self.panes.keys().cloned().collect();
        for id in &ids {
            let (running, cmd) = { let i = self.panes[id].info.lock().unwrap(); (i.ai.clone(), i.last_cmd.clone()) };
            let resuming = self.init_cmd.contains_key(id); // not "exited" before its resume command was even typed
            let Some(leaf) = self.leaf_mut(id) else { continue };
            match (running, &mut leaf.ai) {
                (Some(cli), Some(ai)) if ai.cli == cli && ai.running => {}
                (Some(cli), cur) => {
                    // `claude --resume <id>` keeps the known id until polling finds a newer one
                    let keep = cur.as_ref().filter(|a| a.cli == cli).and_then(|a| a.id.clone()).filter(|i| cmd.as_deref().is_some_and(|c| c.contains(i.as_str())));
                    *cur = Some(Ai { cli, id: keep, running: true, since: now_ms() });
                }
                (None, Some(ai)) if ai.running && !resuming => ai.running = false,
                _ => {}
            }
        }
        for (pane, cli, sid) in self.ai_rx.try_iter().collect::<Vec<_>>() {
            if let Some(ai) = self.leaf_mut(&pane).and_then(|l| l.ai.as_mut()).filter(|a| a.cli == cli && a.running) {
                ai.id = Some(sid);
            }
        }
        if self.ai_poll.elapsed() < Duration::from_secs(4) {
            return;
        }
        self.ai_poll = Instant::now();
        let mut jobs = Vec::new();
        for t in &self.layout.tabs {
            t.root.walk(&mut |l| {
                if let Some(ai) = l.ai.as_ref().filter(|a| a.running) {
                    if let Some(cwd) = self.panes.get(&l.pane).and_then(|p| p.info.lock().unwrap().cwd.clone()) {
                        jobs.push((l.pane.clone(), ai.cli.clone(), cwd, ai.since - 2000.0, ai.id.clone()));
                    }
                }
            });
        }
        if jobs.is_empty() {
            return;
        }
        let (tx, wake) = (self.ai_tx.clone(), self.repaint.clone());
        std::thread::spawn(move || {
            let Some(home) = ai_home() else { return };
            for (pane, cli, cwd, since, known) in jobs {
                if let Some(id) = aisessions::latest(&cli, &cwd, since, &home).filter(|i| Some(i) != known.as_ref()) {
                    let _ = tx.send((pane, cli, id));
                    wake();
                }
            }
        });
    }

    fn poll_panes(&mut self, ctx: &egui::Context) {
        // commands waiting for a pane's first prompt (AI resume, Docker logs/shell…)
        // A moment after the first prompt, so the shell's line editor is reading input.
        let settle = Duration::from_millis(300);
        let ready: Vec<String> = self
            .init_cmd
            .keys()
            .filter(|id| self.panes.get(*id).is_some_and(|p| p.info.lock().unwrap().last_prompt.is_some_and(|t| t.elapsed() >= settle)))
            .cloned()
            .collect();
        if self.init_cmd.len() > ready.len() {
            ctx.request_repaint_after(Duration::from_millis(100)); // check again soon
        }
        for id in ready {
            if let (Some(cmd), Some(p)) = (self.init_cmd.remove(&id), self.panes.get(&id)) {
                p.write(format!("{cmd}\r").as_bytes());
            }
        }
        self.poll_ai();
        let window_focused = ctx.input(|i| i.viewport().focused.unwrap_or(true));
        if window_focused && !self.window_focused {
            self.explorer.refresh(); // files may have changed while we were in the background
        }
        self.window_focused = window_focused;
        if let Some(cwd) = self.pane_cwd(&self.focused) {
            self.explorer.follow(&cwd);
        }
        let mut alert = false;
        for (id, p) in &self.panes {
            let (done, ai_exit) = { let mut i = p.info.lock().unwrap(); (i.finished_long.take(), i.ai_exited.take()) };
            if (done.is_some() || ai_exit.is_some()) && (*id != self.focused || !window_focused) {
                self.attention.insert(id.clone());
                alert |= !window_focused;
            }
        }
        if alert {
            ctx.send_viewport_cmd(egui::ViewportCommand::RequestUserAttention(egui::UserAttentionType::Informational));
        }
        let title = format!("TermAll — {}", folder(self.pane_cwd(&self.focused).as_deref()));
        if title != self.title {
            ctx.send_viewport_cmd(egui::ViewportCommand::Title(title.clone()));
            self.title = title;
        }
    }

    fn snapshot(&mut self) -> Session {
        let mut layout = self.layout.clone();
        for t in &mut layout.tabs {
            t.root.walk_mut(&mut |l| {
                if let Some(p) = self.panes.get(&l.pane) {
                    let i = p.info.lock().unwrap();
                    l.cwd = i.cwd.clone().or(l.cwd.take());
                    l.last_cmd = i.last_cmd.clone();
                }
            });
        }
        let history = self.panes.iter().map(|(id, p)| (id.clone(), p.history_string())).collect();
        Session { layout, history }
    }

    pub fn save_now(&mut self) {
        let s = self.snapshot();
        if let Err(e) = session::save(&self.dir, &s) {
            log(&self.dir, &format!("save: {e}"));
        }
        self.last_saved_json = serde_json::to_string(&s.layout).unwrap_or_default();
        self.last_save = Instant::now();
    }

    fn autosave(&mut self, ctx: &egui::Context) {
        // Layout changes: within 1 s. Output/cwd only: every 30 s.
        let layout_json = serde_json::to_string(&self.layout).unwrap_or_default();
        let due = self.last_save.elapsed() > Duration::from_secs(30) || (layout_json != self.last_saved_json && self.last_save.elapsed() > Duration::from_secs(1));
        if due {
            self.save_now();
        }
        ctx.request_repaint_after(Duration::from_secs(30));
    }

    // --- control channel (automated tests only: TERMALL_CONTROL_PORT) ---------
    fn run_control(&mut self, ctx: &egui::Context) {
        let Some(c) = &self.control else { return };
        let cmds: Vec<(Cmd, std::sync::mpsc::Sender<String>)> = c.rx.try_iter().collect();
        for (cmd, tx) in cmds {
            let reply = match cmd {
                Cmd::State => serde_json::json!({
                    "active": self.layout.active,
                    "focused": self.focused,
                    "zoomed": self.zoomed,
                    "explorer": { "open": self.layout.explorer.open, "root": self.explorer.root, "width": self.explorer_drawn },
                    "docker": {
                        "open": self.layout.docker.open,
                        "engine": match &self.docker.engine { None => "checking", Some(Ok(_)) => "ok", Some(Err((r, _))) => match r { crate::docker::Reason::Missing => "missing", crate::docker::Reason::Daemon => "daemon", crate::docker::Reason::Error => "error" } },
                        "containers": self.docker.containers.len(),
                        "images": self.docker.images.len(),
                        "loading": self.docker.loading(),
                        "hits": self.docker.hits.iter().map(|(k, r)| (k.clone(), serde_json::json!([r.center().x, r.center().y]))).collect::<serde_json::Map<_, _>>(),
                    },
                    "palette": self.palette.open,
                    "confirm": self.confirm.as_ref().map(|c| c.title.clone()),
                    "closed": self.closed.len(),
                    "leafAi": self.leaf_ai_json(),
                    "initCmd": self.init_cmd.len(),
                    "ai": self.panes.iter().filter_map(|(id, p)| p.info.lock().unwrap().ai.clone().map(|a| (id.clone(), a))).collect::<HashMap<_, _>>(),
                    "theme": self.layout.settings.theme,
                    "fontSize": self.layout.settings.font_size,
                    "attention": self.attention.iter().collect::<Vec<_>>(),
                    "tabs": self.layout.tabs.iter().map(|t| serde_json::json!({"name": t.name, "panes": t.root.ids()})).collect::<Vec<_>>(),
                    "panes": self.panes.iter().map(|(id, p)| { let i = p.info.lock().unwrap();
                        (id.clone(), serde_json::json!({"cwd": i.cwd, "lastCmd": i.last_cmd, "exited": i.exited, "cols": p.size.cols, "lines": p.size.lines})) })
                        .collect::<serde_json::Map<_, _>>(),
                    "rects": self.leaf_rects.iter().map(|(id, r)| (id.clone(), serde_json::json!([r.min.x, r.min.y, r.width(), r.height()]))).collect::<serde_json::Map<_, _>>(),
                })
                .to_string(),
                Cmd::Text(id) => {
                    let id = if id == "focused" { self.focused.clone() } else { id };
                    self.panes.get(&id).map(|p| crate::control::screen_text(&p.term.lock())).unwrap_or_else(|| "error no pane".into())
                }
                Cmd::Write(id, bytes) => {
                    if id == "focused" {
                        self.type_into_focused(&bytes);
                    } else if let Some(p) = self.panes.get(&id) {
                        p.write(&bytes);
                    }
                    "ok".into()
                }
                Cmd::Key(key, m) => {
                    if !self.shortcut(ctx, key, m) {
                        let ac = self.panes.get(&self.focused).is_some_and(|p| p.term.lock().mode().contains(TermMode::APP_CURSOR));
                        if let Some(b) = termview::key_bytes(key, m, ac) {
                            self.type_into_focused(&b);
                        }
                    }
                    "ok".into()
                }
                Cmd::Focus(id) => {
                    self.set_focus(&id);
                    "ok".into()
                }
                Cmd::Set(k, v) => {
                    match k.as_str() {
                        "theme" => self.layout.settings.theme = v,
                        "fontSize" => self.set_font_size(v.parse().unwrap_or(14.0)),
                        "settings" => self.settings_open = v == "1",
                        "docker" => self.layout.docker.open = v == "1",
                        "dockerQuery" => self.docker.query = v,
                        "explorerRoot" => {
                            if let Some(d) = crate::sys::resolve(&v, &self.explorer.root) {
                                self.explorer.root = d;
                                self.explorer.refresh();
                            }
                        }
                        "confirm" => {
                            // answer an open confirmation: "yes" / "no"
                            if let Some(c) = self.confirm.take() {
                                if v == "yes" {
                                    self.confirmed(c.then);
                                }
                            }
                        }
                        _ => {}
                    }
                    "ok".into()
                }
                Cmd::Screenshot(path) => {
                    let cb = egui::ScreenshotCallback::new(move |img| {
                        let r = crate::control::save_png(&path, &img);
                        let _ = tx.send(r.map(|_| "ok".to_string()).unwrap_or_else(|e| format!("error {e}")));
                    });
                    ctx.send_viewport_cmd(egui::ViewportCommand::Screenshot(cb));
                    ctx.request_repaint();
                    continue;
                }
                Cmd::Pointer(pts) => {
                    let at = |(x, y): (f32, f32)| Pos2::new(x, y);
                    let btn = |p, pressed| egui::Event::PointerButton { pos: p, button: egui::PointerButton::Primary, pressed, modifiers: Default::default() };
                    let (first, last) = (at(pts[0]), at(*pts.last().unwrap()));
                    self.synth.push_back(vec![egui::Event::PointerMoved(first)]);
                    self.synth.push_back(vec![btn(first, true)]);
                    if pts.len() > 1 {
                        for k in 1..=6 {
                            self.synth.push_back(vec![egui::Event::PointerMoved(first + (last - first) * (k as f32 / 6.0))]);
                        }
                    }
                    self.synth.push_back(vec![btn(last, false)]);
                    self.synth.push_back(vec![egui::Event::PointerGone]);
                    "ok".into()
                }
                Cmd::Save => {
                    self.save_now();
                    "ok".into()
                }
                Cmd::Quit => {
                    ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                    "ok".into()
                }
            };
            let _ = tx.send(reply);
            ctx.request_repaint(); // the next frame shows (and measures) what the command changed
        }
    }

    // --- drawing ------------------------------------------------------------------
    fn apply_theme(&self, ctx: &egui::Context) {
        let t = self.theme();
        let mut v = if t.id == "light" { egui::Visuals::light() } else { egui::Visuals::dark() };
        v.panel_fill = t.bg_sidebar;
        v.window_fill = t.bg_sidebar;
        v.extreme_bg_color = t.bg_pane;
        v.faint_bg_color = t.bg_hover;
        v.window_stroke = Stroke::new(1.0, t.border);
        v.override_text_color = Some(t.text);
        v.selection.bg_fill = t.accent_soft;
        v.selection.stroke = Stroke::new(1.0, t.accent);
        v.hyperlink_color = t.accent;
        v.widgets.noninteractive.bg_stroke = Stroke::new(1.0, t.border);
        v.widgets.inactive.weak_bg_fill = t.bg_head;
        v.widgets.inactive.bg_fill = t.bg_head;
        v.widgets.hovered.weak_bg_fill = t.bg_hover;
        v.widgets.hovered.bg_fill = t.bg_hover;
        v.widgets.active.weak_bg_fill = t.accent_soft;
        v.widgets.active.bg_fill = t.accent_soft;
        ctx.set_visuals(v);
    }

    fn sidebar_ui(&mut self, ui: &mut egui::Ui) {
        let t = self.theme().clone();
        ui.add_space(8.0);
        ui.horizontal(|ui| {
            ui.add_space(4.0);
            ui.label(RichText::new("TermAll").strong().size(15.0).color(t.text_bright));
        });
        ui.add_space(8.0);
        let mut action: Option<Box<dyn FnOnce(&mut App)>> = None;
        egui::ScrollArea::vertical().auto_shrink([false, false]).max_height(ui.available_height() - 64.0).show(ui, |ui| {
            for (i, tab) in self.layout.tabs.iter().enumerate() {
                let active = i == self.layout.active;
                let ids = tab.root.ids();
                let label = tab.name.clone().unwrap_or_else(|| {
                    folder(self.panes.get(&ids[0]).and_then(|p| p.info.lock().unwrap().cwd.clone()).as_deref())
                });
                if i > 0 {
                    let (r, _) = ui.allocate_exact_size(Vec2::new(ui.available_width(), 9.0), Sense::hover());
                    ui.painter().hline(r.x_range().shrink(8.0), r.center().y, Stroke::new(1.0, t.border));
                }
                // category row
                let (rect, resp) = ui.allocate_exact_size(Vec2::new(ui.available_width(), 28.0), Sense::click());
                let p = ui.painter();
                if active || resp.hovered() {
                    p.rect_filled(rect, CornerRadius::same(6), if active { t.bg_head_focused } else { t.bg_hover });
                }
                if active {
                    p.rect_filled(Rect::from_min_size(rect.min + Vec2::new(0.0, 6.0), Vec2::new(3.0, 16.0)), 2.0, t.accent);
                }
                if let Some((ri, buf)) = &mut self.renaming {
                    if *ri == i {
                        let mut child = ui.new_child(egui::UiBuilder::new().max_rect(rect.shrink2(Vec2::new(8.0, 3.0))));
                        let r = child.add(egui::TextEdit::singleline(buf).desired_width(f32::INFINITY));
                        r.request_focus();
                        if r.lost_focus() {
                            let (i, name) = (*ri, buf.trim().to_string());
                            action = Some(Box::new(move |a| {
                                a.layout.tabs[i].name = (!name.is_empty()).then_some(name);
                                a.renaming = None;
                            }));
                        }
                        continue;
                    }
                }
                p.text(rect.left_center() + Vec2::new(12.0, 0.0), egui::Align2::LEFT_CENTER, &label, FontId::proportional(13.5),
                    if active { t.text_bright } else { t.text });
                let close = Rect::from_center_size(rect.right_center() - Vec2::new(14.0, 0.0), Vec2::splat(18.0));
                if resp.hovered() || active {
                    p.text(close.center(), egui::Align2::CENTER_CENTER, "×", FontId::proportional(15.0), t.text_muted);
                }
                if resp.clicked() {
                    let over_close = resp.interact_pointer_pos().is_some_and(|q| close.contains(q));
                    let first = ids[0].clone();
                    action = Some(if over_close { Box::new(move |a| a.request_close_tab(i)) } else { Box::new(move |a| a.set_focus(&first)) });
                }
                if resp.double_clicked() {
                    let l = label.clone();
                    action = Some(Box::new(move |a| a.renaming = Some((i, l))));
                }
                resp.on_hover_text("Çift tıkla: yeniden adlandır");
                // terminals of this category
                for id in &ids {
                    let leaf = tab.root.find(id).unwrap();
                    let (cwd, cmd, exited) = self.panes.get(id).map(|p| { let i = p.info.lock().unwrap(); (i.cwd.clone(), i.last_cmd.clone(), i.exited) }).unwrap_or_default();
                    let (r, resp) = ui.allocate_exact_size(Vec2::new(ui.available_width(), 22.0), Sense::click());
                    let focused = *id == self.focused;
                    let p = ui.painter();
                    if focused || resp.hovered() {
                        p.rect_filled(r.shrink2(Vec2::new(6.0, 1.0)), CornerRadius::same(5), if focused { t.accent_soft } else { t.bg_hover });
                    }
                    let dot = if self.attention.contains(id) { t.attention } else if exited { t.text_muted } else { t.branch };
                    p.circle_filled(r.left_center() + Vec2::new(22.0, 0.0), 3.0, dot);
                    let name = leaf.name.clone().unwrap_or_else(|| folder(cwd.as_deref()));
                    let g = p.layout_no_wrap(name, FontId::proportional(12.5), if focused { t.text_bright } else { t.text_secondary });
                    let w = g.size().x;
                    p.galley(r.left_center() + Vec2::new(32.0, -g.size().y / 2.0), g, t.text);
                    if let Some(c) = &cmd {
                        let avail = r.width() - 48.0 - w;
                        if avail > 30.0 {
                            let c: String = c.chars().take((avail / 6.5) as usize).collect();
                            p.text(r.left_center() + Vec2::new(40.0 + w, 0.0), egui::Align2::LEFT_CENTER, c, FontId::monospace(11.0), t.text_muted);
                        }
                    }
                    if resp.clicked() {
                        let id = id.clone();
                        action = Some(Box::new(move |a| a.set_focus(&id)));
                    }
                    if resp.double_clicked() {
                        let id = id.clone();
                        action = Some(Box::new(move |a| { a.set_focus(&id); a.zoomed = Some(id); }));
                    }
                    resp.on_hover_text(cwd.unwrap_or_default());
                }
            }
        });
        if let Some(f) = action {
            f(self);
        }
        ui.with_layout(egui::Layout::bottom_up(egui::Align::Min), |ui| {
            ui.add_space(8.0);
            ui.horizontal(|ui| {
                ui.add_space(6.0);
                if ui.button("Görünüm").on_hover_text("Ctrl+,").clicked() {
                    self.settings_open = !self.settings_open;
                }
                if ui.selectable_label(self.layout.explorer.open, "Gezgin").on_hover_text("Ctrl+Shift+B").clicked() {
                    self.layout.explorer.open = !self.layout.explorer.open;
                }
                if ui.selectable_label(self.layout.docker.open, "Docker").on_hover_text("Ctrl+Shift+K").clicked() {
                    self.layout.docker.open = !self.layout.docker.open;
                }
                if ui.button("Palet").on_hover_text("Ctrl+Shift+P").clicked() {
                    self.palette.toggle();
                }
            });
            {
                let shells: Vec<(String, String)> = self.shells.iter().map(|s| (s.id.to_string(), s.label.to_string())).collect();
                let (row, _) = ui.allocate_exact_size(Vec2::new(ui.available_width(), 32.0), Sense::hover());
                let rect = row.shrink2(Vec2::new(6.0, 0.0));
                let resp = ui.interact(rect, ui.scope_id().with("new-cat"), Sense::click())
                    .on_hover_text("Ctrl+Shift+T · sağ tık: kabuk seç");
                let p = ui.painter();
                let hot = resp.hovered();
                p.rect(rect, CornerRadius::same(6), if hot { t.accent_soft } else { t.bg_hover },
                    Stroke::new(1.0, if hot { t.accent } else { t.border }), egui::StrokeKind::Inside);
                p.text(rect.left_center() + Vec2::new(12.0, -1.0), egui::Align2::LEFT_CENTER, "+", FontId::proportional(17.0), t.accent);
                p.text(rect.left_center() + Vec2::new(28.0, 0.0), egui::Align2::LEFT_CENTER, "Yeni kategori", FontId::proportional(13.0),
                    if hot { t.text_bright } else { t.text });
                p.text(rect.right_center() - Vec2::new(10.0, 0.0), egui::Align2::RIGHT_CENTER, "Ctrl+Shift+T", FontId::proportional(11.0), t.text_muted);
                if hot {
                    ui.ctx().set_cursor_icon(egui::CursorIcon::PointingHand);
                }
                if resp.clicked() {
                    self.new_tab(None);
                }
                egui::Popup::context_menu(&resp).show(|ui| {
                    for (id, label) in shells {
                        if ui.button(label).clicked() {
                            self.new_tab(Some(id));
                        }
                    }
                });
            }
            ui.add_space(4.0);
        });
    }

    fn settings_ui(&mut self, ctx: &egui::Context) {
        let mut open = self.settings_open;
        let t = self.theme().clone();
        egui::Window::new("Görünüm").open(&mut open).collapsible(false).resizable(false).default_width(320.0).show(ctx, |ui| {
            ui.label(RichText::new("Tema").color(t.text_secondary));
            ui.horizontal_wrapped(|ui| {
                for th in &self.themes {
                    let sel = th.id == self.layout.settings.theme;
                    let (r, resp) = ui.allocate_exact_size(Vec2::new(92.0, 54.0), Sense::click());
                    let p = ui.painter();
                    p.rect_filled(r, 6.0, th.bg);
                    p.rect_stroke(r, 6.0, Stroke::new(if sel { 2.0 } else { 1.0 }, if sel { th.accent } else { t.border }), egui::StrokeKind::Inside);
                    for (k, c) in [th.ansi[1], th.ansi[2], th.ansi[3], th.ansi[4], th.accent].iter().enumerate() {
                        p.circle_filled(r.left_top() + Vec2::new(12.0 + k as f32 * 12.0, 14.0), 4.0, *c);
                    }
                    p.text(r.left_bottom() + Vec2::new(8.0, -8.0), egui::Align2::LEFT_BOTTOM, &th.name, FontId::proportional(12.0), th.fg);
                    if resp.clicked() {
                        self.layout.settings.theme = th.id.clone();
                    }
                }
            });
            ui.add_space(8.0);
            ui.horizontal(|ui| {
                ui.label("Punto");
                let mut s = self.layout.settings.font_size;
                if ui.add(egui::Slider::new(&mut s, 8.0..=32.0).step_by(1.0)).changed() {
                    self.set_font_size(s);
                }
            });
            ui.horizontal(|ui| {
                ui.label("Geri kaydırma");
                let cur = self.layout.settings.scrollback;
                egui::ComboBox::from_id_salt("sb").selected_text(format!("{cur} satır")).show_ui(ui, |ui| {
                    for n in SCROLLBACK_STEPS {
                        if ui.selectable_label(n == cur, format!("{n} satır")).clicked() {
                            self.layout.settings.scrollback = n;
                            for p in self.panes.values() {
                                let mut term = p.term.lock();
                                let cfg = alacritty_terminal::term::Config { scrolling_history: n, ..Default::default() };
                                term.set_options(cfg);
                            }
                        }
                    }
                });
            });
            ui.add_space(6.0);
            ui.label(RichText::new("Kısayollar: Ctrl+Shift+T kategori · Ctrl+Shift+D / E böl · Ctrl+Shift+W kapat · Ctrl+Shift+Enter tam ekran · Alt+Ok panel · Ctrl+Tab kategori · Ctrl+= / − punto · Ctrl+Shift+B kenar çubuğu").size(11.0).color(t.text_muted));
        });
        self.settings_open = open;
    }

    fn panes_ui(&mut self, ui: &mut egui::Ui) {
        let t = self.theme().clone();
        let area = ui.max_rect().shrink(GAP);
        let font = FontId::monospace(self.layout.settings.font_size);
        let cell = termview::cell_size(ui.ctx(), &font);
        self.max_cells = Size { cols: ((area.width() / cell.x) as usize).max(2), lines: ((area.height() / cell.y) as usize).max(1) };
        let tab = self.layout.active;
        let mut leaves = Vec::new();
        let mut dividers = Vec::new();
        match &self.zoomed {
            Some(z) if self.layout.tabs[tab].root.find(z).is_some() => leaves.push((z.clone(), area)),
            _ => layout_rects(&self.layout.tabs[tab].root, area, &mut Vec::new(), &mut leaves, &mut dividers),
        }
        let mut focus_to = None;
        let mut close = None;
        let mut split = None;
        let mut zoom = None;
        let mut dropped = None;
        let (mut dragging, mut drag_end) = (None::<String>, None::<String>);
        for (id, rect) in &leaves {
            let focused = *id == self.focused;
            let leaf = self.layout.tabs[tab].root.find(id).cloned().unwrap_or_default();
            let p = ui.painter();
            p.rect_filled(*rect, CornerRadius::same(8), t.bg);
            p.rect_stroke(*rect, CornerRadius::same(8), Stroke::new(1.0, if focused { t.accent } else { t.border }), egui::StrokeKind::Inside);
            let head = Rect::from_min_size(rect.min, Vec2::new(rect.width(), HEAD_H));
            p.rect_filled(head.shrink(1.0), CornerRadius { nw: 7, ne: 7, sw: 0, se: 0 }, if focused { t.bg_head_focused } else { t.bg_head });
            let (cwd, cmd, exited) = self.panes.get(id).map(|p| { let i = p.info.lock().unwrap(); (i.cwd.clone(), i.last_cmd.clone(), i.exited) }).unwrap_or_default();
            let title = leaf.name.clone().unwrap_or_else(|| folder(cwd.as_deref()));
            let g = p.layout_no_wrap(title, FontId::proportional(12.5), if focused { t.text_bright } else { t.text_secondary });
            let tw = g.size().x;
            p.galley(head.left_center() + Vec2::new(10.0, -g.size().y / 2.0), g, t.text);
            if let Some(c) = cmd {
                let avail = head.width() - tw - 120.0;
                if avail > 40.0 {
                    let c: String = c.chars().take((avail / 6.5) as usize).collect();
                    p.text(head.left_center() + Vec2::new(18.0 + tw, 0.0), egui::Align2::LEFT_CENTER, c, FontId::monospace(11.0), t.text_muted);
                }
            }
            let head_resp = ui.interact(head, ui.scope_id().with(("head", id)), Sense::click_and_drag());
            if head_resp.clicked() || head_resp.drag_started() {
                focus_to = Some(id.clone());
            }
            if head_resp.dragged() {
                ui.ctx().set_cursor_icon(egui::CursorIcon::Grabbing);
                dragging = Some(id.clone());
            }
            if head_resp.drag_stopped() {
                drag_end = Some(id.clone());
            }
            // header buttons (right to left): close, zoom, split down, split right
            let mut x = head.right() - 16.0;
            for (k, tip) in [(0, "Kapat (Ctrl+Shift+W)"), (1, "Tam ekran (Ctrl+Shift+Enter)"), (2, "Aşağı böl (Ctrl+Shift+E)"), (3, "Sağa böl (Ctrl+Shift+D)")] {
                let r = Rect::from_center_size(Pos2::new(x, head.center().y), Vec2::splat(20.0));
                let resp = ui.interact(r, ui.scope_id().with(("hb", id, k)), Sense::click()).on_hover_text(tip);
                let col = if resp.hovered() { if k == 0 { t.danger } else { t.text_bright } } else { t.text_muted };
                if resp.hovered() {
                    ui.painter().rect_filled(r, 4.0, t.bg_hover);
                }
                draw_icon(ui.painter(), r.shrink(5.0), k, col);
                if resp.clicked() {
                    match k {
                        0 => close = Some(id.clone()),
                        1 => zoom = Some(id.clone()),
                        2 => split = Some((id.clone(), Dir::Col)),
                        _ => split = Some((id.clone(), Dir::Row)),
                    }
                }
                x -= 22.0;
            }
            let body = Rect::from_min_max(head.left_bottom() + Vec2::new(6.0, 4.0), rect.right_bottom() - Vec2::new(6.0, 4.0));
            if let Some(pane) = self.panes.get_mut(id) {
                let st = ViewState { focused, theme: &t, font: &font, cell };
                let r = termview::show(ui, body, pane, &st);
                if r.clicked {
                    focus_to = Some(id.clone());
                }
                if let Some(p) = r.dropped {
                    dropped = Some((id.clone(), p));
                }
                if exited {
                    let p = ui.painter();
                    let msg = Rect::from_center_size(body.center_bottom() - Vec2::new(0.0, 24.0), Vec2::new(300.0, 26.0));
                    p.rect_filled(msg, 6.0, t.bg_head_focused);
                    p.text(msg.center(), egui::Align2::CENTER_CENTER, "İşlem sona erdi · Enter: yeniden başlat", FontId::proportional(12.0), t.text);
                }
            } else {
                ui.painter().text(body.center(), egui::Align2::CENTER_CENTER, "Kabuk başlatılamadı (error.log)", FontId::proportional(13.0), t.danger);
            }
        }
        // dividers: drag to resize
        for (path, r, dir, parent) in dividers {
            let id = ui.scope_id().with(("div", tab, path.clone()));
            let resp = ui.interact(r, id, Sense::drag());
            if resp.hovered() || resp.dragged() {
                ui.ctx().set_cursor_icon(if dir == Dir::Row { egui::CursorIcon::ResizeHorizontal } else { egui::CursorIcon::ResizeVertical });
                ui.painter().rect_filled(r.shrink(1.5), 2.0, t.accent_soft);
            }
            if let (true, Some(pos)) = (resp.dragged(), resp.interact_pointer_pos()) {
                let ratio = if dir == Dir::Row { (pos.x - parent.left()) / parent.width() } else { (pos.y - parent.top()) / parent.height() };
                if let Node::Split { ratio: r, .. } = node_at_mut(&mut self.layout.tabs[tab].root, &path) {
                    *r = ratio.clamp(0.08, 0.92);
                }
            }
        }
        // dragging a header over another pane: highlight it; dropping there swaps the two
        let pointer = ui.ctx().input(|i| i.pointer.latest_pos());
        let target = |src: &String| pointer.and_then(|p| leaves.iter().find(|(o, r)| o != src && r.contains(p)).map(|(o, r)| (o.clone(), *r)));
        if let Some((_, r)) = dragging.as_ref().and_then(target) {
            ui.painter().rect(r.shrink(2.0), CornerRadius::same(8), t.accent_soft, Stroke::new(2.0, t.accent), egui::StrokeKind::Inside);
        }
        if let Some((src, (dst, _))) = drag_end.as_ref().and_then(|s| target(s).map(|d| (s.clone(), d))) {
            self.layout.tabs[tab].root.swap(&src, &dst);
            focus_to = Some(src);
        }
        self.leaf_rects = leaves;
        if let Some(id) = focus_to {
            self.set_focus(&id);
        }
        if let Some((id, dir)) = split {
            self.set_focus(&id);
            self.split(dir);
        }
        if let Some(id) = zoom {
            self.set_focus(&id);
            self.zoomed = if self.zoomed.is_some() { None } else { Some(id) };
        }
        if let Some(id) = close {
            self.request_close_pane(&id);
        }
        if let Some((id, path)) = dropped {
            self.set_focus(&id);
            let q = self.quote_path(&path);
            self.paste_into_focused(&q);
        }
    }
}

fn draw_icon(p: &egui::Painter, r: Rect, kind: u8, c: Color32) {
    let s = Stroke::new(1.3, c);
    match kind {
        0 => {
            p.line_segment([r.left_top(), r.right_bottom()], s);
            p.line_segment([r.right_top(), r.left_bottom()], s);
        }
        1 => {
            let k = 3.5;
            for (a, dx, dy) in [(r.left_top(), 1.0, 1.0), (r.right_top(), -1.0, 1.0), (r.left_bottom(), 1.0, -1.0), (r.right_bottom(), -1.0, -1.0)] {
                p.line_segment([a, a + Vec2::new(k * dx, 0.0)], s);
                p.line_segment([a, a + Vec2::new(0.0, k * dy)], s);
            }
        }
        2 => {
            p.rect_stroke(r, 2.0, s, egui::StrokeKind::Inside);
            p.line_segment([r.left_center(), r.right_center()], s);
        }
        _ => {
            p.rect_stroke(r, 2.0, s, egui::StrokeKind::Inside);
            p.line_segment([r.center_top(), r.center_bottom()], s);
        }
    }
}

type Divider = (Vec<bool>, Rect, Dir, Rect);

fn layout_rects(n: &Node, r: Rect, path: &mut Vec<bool>, leaves: &mut Vec<(String, Rect)>, divs: &mut Vec<Divider>) {
    match n {
        Node::Leaf(l) => leaves.push((l.pane.clone(), r)),
        Node::Split { dir, ratio, a, b } => {
            let (ra, rb, d) = if *dir == Dir::Row {
                let x = r.left() + (r.width() - GAP) * ratio;
                (
                    Rect::from_min_max(r.min, Pos2::new(x, r.bottom())),
                    Rect::from_min_max(Pos2::new(x + GAP, r.top()), r.max),
                    Rect::from_min_max(Pos2::new(x, r.top()), Pos2::new(x + GAP, r.bottom())),
                )
            } else {
                let y = r.top() + (r.height() - GAP) * ratio;
                (
                    Rect::from_min_max(r.min, Pos2::new(r.right(), y)),
                    Rect::from_min_max(Pos2::new(r.left(), y + GAP), r.max),
                    Rect::from_min_max(Pos2::new(r.left(), y), Pos2::new(r.right(), y + GAP)),
                )
            };
            divs.push((path.clone(), d, *dir, r));
            path.push(false);
            layout_rects(a, ra, path, leaves, divs);
            path.pop();
            path.push(true);
            layout_rects(b, rb, path, leaves, divs);
            path.pop();
        }
    }
}

fn node_at_mut<'a>(n: &'a mut Node, path: &[bool]) -> &'a mut Node {
    match (path.split_first(), n) {
        (Some((&right, rest)), Node::Split { a, b, .. }) => node_at_mut(if right { b } else { a }, rest),
        (_, n) => n,
    }
}

pub fn log(dir: &std::path::Path, msg: &str) {
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(dir.join("error.log")) {
        let t = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0);
        let _ = writeln!(f, "{t} {msg}");
    }
}

impl eframe::App for App {
    fn raw_input_hook(&mut self, ctx: &egui::Context, raw: &mut egui::RawInput) {
        if let Some(batch) = self.synth.pop_front() {
            raw.events.extend(batch);
            ctx.request_repaint();
        }
    }
    fn logic(&mut self, ctx: &egui::Context, _frame: &mut eframe::Frame) {
        self.run_control(ctx);
        self.poll_panes(ctx);
        self.autosave(ctx);
    }

    fn ui(&mut self, ui: &mut egui::Ui, _frame: &mut eframe::Frame) {
        let ctx = ui.ctx().clone();
        self.apply_theme(&ctx);
        self.handle_input(&ctx);
        let t = self.theme().clone();
        if self.sidebar {
            egui::Panel::left("sidebar")
                .resizable(true)
                .default_size(230.0)
                .size_range(160.0..=420.0)
                .frame(egui::Frame::NONE.fill(t.bg_sidebar).inner_margin(egui::Margin::symmetric(6, 0)))
                .show_separator_line(false)
                .show_inside(ui, |ui| self.sidebar_ui(ui));
        }
        if self.layout.explorer.open {
            let shell_ok = self.panes.get(&self.focused).is_some_and(|p| !p.exited());
            // Fixed width + our own drag handle: egui's resizable panel grows to its maximum with a scroll area inside.
            let r = egui::Panel::left("explorer")
                .resizable(false)
                .exact_size(self.layout.explorer.width.clamp(160.0, 600.0))
                .frame(egui::Frame::NONE.fill(t.bg_sidebar).inner_margin(egui::Margin::symmetric(6, 0)))
                .show_separator_line(false)
                .show_inside(ui, |ui| self.explorer.ui(ui, &t, shell_ok));
            let edge = r.response.rect;
            self.explorer_drawn = edge.width();
            let handle = Rect::from_min_max(Pos2::new(edge.right() - 3.0, edge.top()), Pos2::new(edge.right() + 3.0, edge.bottom()));
            let h = ui.interact(handle, ui.scope_id().with("ex-resize"), Sense::drag());
            if h.hovered() || h.dragged() {
                ui.ctx().set_cursor_icon(egui::CursorIcon::ResizeHorizontal);
                ui.painter().rect_filled(handle.shrink2(Vec2::new(1.5, 0.0)), 1.0, t.accent_soft);
            }
            if let (true, Some(p)) = (h.dragged(), h.interact_pointer_pos()) {
                self.layout.explorer.width = (p.x - edge.left()).round().clamp(160.0, 600.0);
            }
            for a in r.inner {
                match a {
                    explorer::Action::Cd(p) => {
                        let shell = self.tab_of(&self.focused).and_then(|ti| self.layout.tabs[ti].root.find(&self.focused).map(|l| l.shell.clone())).unwrap_or_default();
                        let line = crate::sys::cd_line(&shell, &p.display().to_string());
                        self.type_into_focused(line.as_bytes());
                    }
                    explorer::Action::Split(p) => {
                        let f = self.focused.clone();
                        if let Some(ti) = self.tab_of(&f) {
                            let shell = self.layout.tabs[ti].root.find(&f).map(|l| l.shell.clone());
                            let leaf = self.new_leaf(shell, Some(p.display().to_string()));
                            self.start(&leaf);
                            let id = leaf.pane.clone();
                            self.layout.tabs[ti].root.split(&f, Dir::Row, leaf);
                            self.set_focus(&id);
                        }
                    }
                    explorer::Action::Paste(p) => {
                        let q = self.quote_path(&p);
                        self.paste_into_focused(&q);
                    }
                }
            }
        }
        if self.layout.docker.open {
            let mut dd = std::mem::take(&mut self.layout.docker);
            let r = egui::Panel::right("docker")
                .resizable(false)
                .exact_size(dd.width.clamp(260.0, 900.0))
                .frame(egui::Frame::NONE.fill(t.bg_sidebar).inner_margin(egui::Margin::symmetric(8, 0)))
                .show_separator_line(false)
                .show_inside(ui, |ui| self.docker.ui(ui, &t, &mut dd));
            let edge = r.response.rect;
            let handle = Rect::from_min_max(Pos2::new(edge.left() - 3.0, edge.top()), Pos2::new(edge.left() + 3.0, edge.bottom()));
            let h = ui.interact(handle, ui.scope_id().with("dk-resize"), Sense::drag());
            if h.hovered() || h.dragged() {
                ui.ctx().set_cursor_icon(egui::CursorIcon::ResizeHorizontal);
                ui.painter().rect_filled(handle.shrink2(Vec2::new(1.5, 0.0)), 1.0, t.accent_soft);
            }
            if let (true, Some(p)) = (h.dragged(), h.interact_pointer_pos()) {
                dd.width = (edge.right() - p.x).round().clamp(260.0, 900.0);
            }
            self.layout.docker = dd;
            for a in r.inner {
                match a {
                    dockerpanel::Action::Terminal(cmd, title) => self.command_tab(cmd, title),
                    dockerpanel::Action::AskRemoveContainer(r) => {
                        self.confirm = Some(Confirm { title: "Konteyneri sil".into(), message: format!("\"{r}\" konteyneri kalıcı olarak silinecek. Devam edilsin mi?"), ok: "Sil", then: Then::RemoveContainer(r) })
                    }
                    dockerpanel::Action::AskRemoveImage(r, name) => {
                        self.confirm = Some(Confirm { title: "İmajı sil".into(), message: format!("\"{name}\" imajı silinecek. Devam edilsin mi?"), ok: "Sil", then: Then::RemoveImage(r) })
                    }
                }
            }
        }
        egui::CentralPanel::no_frame().frame(egui::Frame::NONE.fill(t.bg_base)).show_inside(ui, |ui| self.panes_ui(ui));
        if self.settings_open {
            self.settings_ui(&ctx);
        }
        if self.palette.open {
            let items = self.palette_items();
            if let Some(p) = self.palette.ui(&ctx, &t, &items) {
                match p {
                    Pick::Tab(i) if i < self.layout.tabs.len() => {
                        let id = self.layout.tabs[i].root.first().pane.clone();
                        self.set_focus(&id);
                    }
                    Pick::Pane(id) => self.set_focus(&id),
                    Pick::Cmd(c) => self.run(&ctx, c),
                    Pick::Snippet(s) => self.paste_into_focused(&s),
                    Pick::Ai(cli, sid) => self.open_ai_session(&cli, &sid),
                    _ => {}
                }
            }
        }
        self.confirm_ui(&ctx);
    }

    fn on_exit(&mut self, _gl: Option<&eframe::glow::Context>) {
        self.save_now();
    }
}
