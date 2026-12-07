//! The window: categories (tabs) in the sidebar, split panes, shortcuts, settings, session save/restore.
use crate::control::{Cmd, Control};
use crate::pane::{Pane, Size};
use crate::session::{self, Dir, Layout, Leaf, Node, Session, Tab};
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
    attention: HashSet<String>,
    leaf_rects: Vec<(String, Rect)>,
    renaming: Option<(usize, String)>,
    settings_open: bool,
    sidebar: bool,
    last_save: Instant,
    last_saved_json: String,
    title: String,
    repaint: Arc<dyn Fn() + Send + Sync>,
    control: Option<Control>,
    seq: u64,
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
            attention: HashSet::new(),
            leaf_rects: Vec::new(),
            renaming: None,
            settings_open: false,
            sidebar: true,
            last_save: Instant::now(),
            last_saved_json: String::new(),
            title: String::new(),
            repaint,
            control,
            seq: 0,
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
        match Pane::spawn(shell, l.cwd.as_deref(), Size { cols: 100, lines: 30 }, self.layout.settings.scrollback, history, self.repaint.clone()) {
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

    fn close_pane(&mut self, id: &str) {
        let Some(t) = self.tab_of(id) else { return };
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
        match key {
            Key::T if cs => self.new_tab(None),
            Key::D if cs => self.split(Dir::Row),
            Key::E if cs => self.split(Dir::Col),
            Key::W if cs => self.close_pane(&self.focused.clone()),
            Key::C if cs => {
                self.copy_selection(ctx);
            }
            Key::V if cs => ctx.send_viewport_cmd(egui::ViewportCommand::RequestPaste),
            Key::Enter if cs => {
                self.zoomed = if self.zoomed.is_some() { None } else { Some(self.focused.clone()) };
            }
            Key::B if cs => self.sidebar = !self.sidebar,
            Key::Tab if m.ctrl => self.cycle_tab(if m.shift { -1 } else { 1 }),
            Key::Comma if m.ctrl && !m.shift => self.settings_open = !self.settings_open,
            Key::Equals | Key::Plus if m.ctrl && !m.shift || key == Key::Plus && m.ctrl => {
                self.set_font_size(self.layout.settings.font_size + 1.0)
            }
            Key::Minus if m.ctrl && !m.shift => self.set_font_size(self.layout.settings.font_size - 1.0),
            Key::Num0 if m.ctrl && !m.shift => self.set_font_size(14.0),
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
        if ctx.egui_wants_keyboard_input() {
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
                egui::Event::Paste(s) => {
                    let br = self.panes.get(&self.focused).is_some_and(|p| p.term.lock().mode().contains(TermMode::BRACKETED_PASTE));
                    self.type_into_focused(&termview::paste_bytes(&s, br));
                }
                _ => {}
            }
        }
    }

    // --- periodic -------------------------------------------------------------
    fn poll_panes(&mut self, ctx: &egui::Context) {
        let window_focused = ctx.input(|i| i.viewport().focused.unwrap_or(true));
        let mut alert = false;
        for (id, p) in &self.panes {
            let done = p.info.lock().unwrap().finished_long.take();
            if done.is_some() && (*id != self.focused || !window_focused) {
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
                    action = Some(if over_close { Box::new(move |a| a.close_tab(i)) } else { Box::new(move |a| a.set_focus(&first)) });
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
                ui.add_space(4.0);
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
            });
            ui.horizontal(|ui| {
                ui.add_space(6.0);
                let shells: Vec<(String, String)> = self.shells.iter().map(|s| (s.id.to_string(), s.label.to_string())).collect();
                let resp = ui.button("+ Yeni kategori").on_hover_text("Ctrl+Shift+T");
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
            });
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
        let tab = self.layout.active;
        let mut leaves = Vec::new();
        let mut dividers = Vec::new();
        match &self.zoomed {
            Some(z) if self.layout.tabs[tab].root.find(z).is_some() => leaves.push((z.clone(), area)),
            _ => layout_rects(&self.layout.tabs[tab].root, area, &mut Vec::new(), &mut leaves, &mut dividers),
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
        let mut focus_to = None;
        let mut close = None;
        let mut split = None;
        let mut zoom = None;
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
            if ui.interact(head, ui.scope_id().with(("head", id)), Sense::click()).clicked() {
                focus_to = Some(id.clone());
            }
            let body = Rect::from_min_max(head.left_bottom() + Vec2::new(6.0, 4.0), rect.right_bottom() - Vec2::new(6.0, 4.0));
            if let Some(pane) = self.panes.get_mut(id) {
                let st = ViewState { focused, theme: &t, font: &font, cell };
                let r = termview::show(ui, body, pane, &st);
                if r.clicked {
                    focus_to = Some(id.clone());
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
            self.close_pane(&id);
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
        egui::CentralPanel::no_frame().frame(egui::Frame::NONE.fill(t.bg_base)).show_inside(ui, |ui| self.panes_ui(ui));
        if self.settings_open {
            self.settings_ui(&ctx);
        }
    }

    fn on_exit(&mut self, _gl: Option<&eframe::glow::Context>) {
        self.save_now();
    }
}
