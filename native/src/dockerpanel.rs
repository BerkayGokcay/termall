//! Docker panel (right side): containers and images, filters / sorting, stats, actions. docker runs on background
//! threads and only while the panel is open; removals are confirmed by the app's own dialog first.
use crate::docker::{self, Container, Image, Reason, Stat};
use crate::session::DockerDock;
use crate::theme::Theme;
use eframe::egui::{self, Color32, RichText, Sense, Vec2};
use std::collections::{HashMap, HashSet};
use std::sync::mpsc::{channel, Receiver, Sender};
use std::sync::Arc;
use std::time::{Duration, Instant};

pub enum Action {
    Terminal(String, String),
    AskRemoveContainer(String),
    AskRemoveImage(String, String),
}

enum Msg {
    Engine(Result<String, (Reason, String)>),
    Lists(Vec<Container>, Vec<Image>),
    Stats(HashMap<String, Stat>),
    Done(String, Result<(), String>),
}

pub const INTERVALS: [(u64, &str); 5] = [(0, "Kapalı"), (5000, "5 sn"), (10000, "10 sn"), (30000, "30 sn"), (60000, "1 dk")];
const C_FILTERS: [(&str, &str); 4] = [("all", "Tümü"), ("running", "Çalışan"), ("stopped", "Durmuş"), ("paused", "Duraklatılmış")];
const C_SORTS: [(&str, &str); 5] = [("name", "Ada göre (A→Z)"), ("newest", "En yeni"), ("oldest", "En eski"), ("cpu", "CPU (yüksek→düşük)"), ("mem", "Bellek (yüksek→düşük)")];
const I_FILTERS: [(&str, &str); 4] = [("all", "Tümü"), ("inUse", "Kullanımda"), ("unused", "Kullanılmıyor"), ("dangling", "Etiketsiz")];
const I_SORTS: [(&str, &str); 4] = [("newest", "En yeni"), ("oldest", "En eski"), ("size", "Boyut (büyük→küçük)"), ("name", "Ada göre")];

pub struct DockerPanel {
    /// None while checking
    pub engine: Option<Result<String, (Reason, String)>>,
    pub containers: Vec<Container>,
    pub images: Vec<Image>,
    stats: HashMap<String, Stat>,
    pending: usize,
    /// a refresh was asked for while one was running (e.g. an action finished): run it right after
    again: bool,
    last: Option<Instant>,
    done_at: Option<Instant>,
    pub query: String,
    /// collapsed compose groups ("" = containers without a project)
    collapsed: HashSet<String>,
    /// where each container button was drawn last frame ("name:action"), read by the test control port
    pub hits: Vec<(String, egui::Rect)>,
    busy: HashSet<String>,
    errors: HashMap<String, String>,
    tx: Sender<Msg>,
    rx: Receiver<Msg>,
    repaint: Arc<dyn Fn() + Send + Sync>,
}

pub fn state_kind(s: &str) -> &'static str {
    match s {
        "running" => "running",
        "paused" => "paused",
        "exited" | "created" | "dead" => "stopped",
        _ => "other",
    }
}

fn dangling(i: &Image) -> bool {
    i.repository == "<none>" || i.tag == "<none>"
}

impl DockerPanel {
    pub fn new(repaint: Arc<dyn Fn() + Send + Sync>) -> Self {
        let (tx, rx) = channel();
        DockerPanel { engine: None, containers: vec![], images: vec![], stats: HashMap::new(), pending: 0, again: false, last: None, done_at: None, query: String::new(), collapsed: HashSet::new(), hits: vec![], busy: HashSet::new(), errors: HashMap::new(), tx, rx, repaint }
    }

    pub fn loading(&self) -> bool {
        self.pending > 0
    }

    fn spawn(&mut self, f: impl FnOnce(&Sender<Msg>) + Send + 'static) {
        let (tx, wake) = (self.tx.clone(), self.repaint.clone());
        std::thread::spawn(move || {
            f(&tx);
            wake();
        });
    }

    pub fn refresh(&mut self) {
        if self.loading() {
            self.again = true;
            return;
        }
        self.again = false;
        self.pending = 1;
        self.last = Some(Instant::now());
        self.spawn(|tx| {
            let st = docker::status();
            let ok = st.is_ok();
            let _ = tx.send(Msg::Engine(st));
            if ok {
                let _ = tx.send(Msg::Lists(docker::containers(), docker::images()));
                let _ = tx.send(Msg::Stats(docker::stats())); // slow (~2 s): the lists show first
            }
        });
    }

    fn act(&mut self, key: String, f: impl FnOnce() -> Result<(), String> + Send + 'static) {
        if !self.busy.insert(key.clone()) {
            return;
        }
        self.errors.remove(&key);
        self.spawn(move |tx| {
            let _ = tx.send(Msg::Done(key, f()));
        });
    }

    pub fn remove_container(&mut self, r: String) {
        self.act(format!("c:{r}"), move || docker::container_action("remove", &r));
    }

    pub fn remove_image(&mut self, r: String) {
        self.act(format!("i:{r}"), move || docker::remove_image(&r));
    }

    fn poll(&mut self) {
        let mut done = false;
        for m in self.rx.try_iter().collect::<Vec<_>>() {
            match m {
                Msg::Engine(e) => {
                    if e.is_err() {
                        self.pending = 0;
                        self.done_at = Some(Instant::now());
                        self.containers.clear();
                        self.images.clear();
                    }
                    self.engine = Some(e);
                }
                Msg::Lists(c, i) => {
                    self.containers = c;
                    self.images = i;
                }
                Msg::Stats(s) => {
                    self.stats = s;
                    self.pending = 0;
                    self.done_at = Some(Instant::now());
                }
                Msg::Done(k, r) => {
                    self.busy.remove(&k);
                    if let Err(e) = r {
                        self.errors.insert(k, e);
                    }
                    done = true;
                }
            }
        }
        if done || (self.again && !self.loading()) {
            self.refresh();
        }
    }

    fn stat(&self, c: &Container) -> Option<&Stat> {
        self.stats.get(&c.name).or_else(|| self.stats.get(&c.id)).or_else(|| self.stats.get(&c.id[..c.id.len().min(12)]))
    }

    pub fn ui(&mut self, ui: &mut egui::Ui, t: &Theme, dd: &mut DockerDock) -> Vec<Action> {
        self.poll();
        self.hits.clear();
        if self.engine.is_none() && !self.loading() {
            self.refresh();
        }
        // auto refresh, only while the panel is drawn (= open)
        if dd.interval > 0 {
            let every = Duration::from_millis(dd.interval);
            match self.last {
                Some(l) if l.elapsed() < every => ui.ctx().request_repaint_after(every - l.elapsed()),
                _ => self.refresh(),
            }
        }
        let mut out = Vec::new();
        ui.add_space(8.0);
        ui.horizontal(|ui| {
            ui.label(RichText::new("Docker").strong().size(15.0).color(t.text_bright));
            let (dot, txt) = match &self.engine {
                None => (t.text_muted, "Kontrol ediliyor...".to_string()),
                Some(Ok(v)) => (Color32::from_rgb(0x3f, 0xb9, 0x50), format!("Engine {v}")),
                Some(Err((Reason::Missing, _))) => (t.danger, "Docker bulunamadı".into()),
                Some(Err((Reason::Daemon, _))) => (t.danger, "Engine çalışmıyor".into()),
                Some(Err(_)) => (t.danger, "Hata".into()),
            };
            let (r, _) = ui.allocate_exact_size(Vec2::splat(8.0), Sense::hover());
            ui.painter().circle_filled(r.center(), 4.0, dot);
            ui.label(RichText::new(txt).size(12.0).color(t.text_secondary));
        });
        ui.horizontal(|ui| {
            let label = if self.loading() { "Yenileniyor…" } else { "Yenile" };
            if ui.add_enabled(!self.loading(), egui::Button::new(label)).clicked() {
                self.refresh();
            }
            let ago = self.done_at.map_or("—".to_string(), |d| match d.elapsed().as_secs() {
                s if s < 5 => "az önce".into(),
                s if s < 60 => format!("{s} sn önce"),
                s => format!("{} dk önce", s / 60),
            });
            ui.ctx().request_repaint_after(Duration::from_secs(5)); // keeps the "… önce" text current
            ui.label(RichText::new(format!("Son yenileme: {ago}")).size(11.0).color(t.text_muted));
        });
        ui.horizontal_wrapped(|ui| {
            ui.label(RichText::new("Otomatik yenileme").size(11.0).color(t.text_muted));
            for (ms, l) in INTERVALS {
                if ui.selectable_label(dd.interval == ms, RichText::new(l).size(11.0)).clicked() {
                    dd.interval = ms;
                }
            }
        });
        if dd.interval > 0 {
            let freq = if dd.interval == 60000 { "1 dakikada bir".to_string() } else { format!("her {} saniyede", dd.interval / 1000) };
            ui.label(RichText::new(format!("⚠ Otomatik yenileme açık: {freq} docker sorgulanıyor — CPU ve pil kullanımı artar. Kapatmak için 'Kapalı'yı seç.")).size(11.0).color(t.attention));
        }
        if let Some(Err((reason, msg))) = &self.engine {
            ui.add_space(12.0);
            let head = match reason {
                Reason::Missing => "docker komutu bulunamadı. Docker kurulu ve PATH'te olmalı.",
                Reason::Daemon => "Docker Engine'e bağlanılamadı. Docker Desktop'ı (ya da docker servisini) başlatıp Yenile'ye bas.",
                Reason::Error => "Docker bir hata döndürdü.",
            };
            ui.label(RichText::new(head).color(t.text));
            ui.label(RichText::new(msg.lines().next().unwrap_or("")).size(11.0).color(t.text_muted));
            return out;
        }
        ui.add_space(4.0);
        ui.horizontal(|ui| {
            let (nc, ni) = (self.containers.len(), self.images.len());
            if ui.selectable_label(dd.tab != "images", format!("Konteynerler ({nc})")).clicked() {
                dd.tab = "containers".into();
            }
            if ui.selectable_label(dd.tab == "images", format!("İmajlar ({ni})")).clicked() {
                dd.tab = "images".into();
            }
        });
        ui.horizontal(|ui| {
            ui.add(egui::TextEdit::singleline(&mut self.query).hint_text("Filtrele…").desired_width(ui.available_width() - 30.0));
            if !self.query.is_empty() && ui.small_button("✕").on_hover_text("Filtreyi temizle").clicked() {
                self.query.clear();
            }
        });
        let q = self.query.trim().to_lowercase();
        if dd.tab == "images" {
            self.images_ui(ui, t, dd, &q, &mut out);
        } else {
            self.containers_ui(ui, t, dd, &q, &mut out);
        }
        out
    }

    fn filters(ui: &mut egui::Ui, cur: &mut String, opts: &[(&str, &str)], count: impl Fn(&str) -> usize, sorts: &[(&str, &str)], sort: &mut String, id: &str) {
        ui.horizontal_wrapped(|ui| {
            for (v, l) in opts {
                if ui.selectable_label(cur == v, RichText::new(format!("{l} {}", count(v))).size(11.0)).clicked() {
                    *cur = v.to_string();
                }
            }
        });
        let sel = sorts.iter().find(|s| s.0 == sort).map_or(sorts[0].1, |s| s.1);
        egui::ComboBox::from_id_salt(id).selected_text(RichText::new(sel).size(11.0)).show_ui(ui, |ui| {
            for (v, l) in sorts {
                if ui.selectable_label(sort == v, *l).clicked() {
                    *sort = v.to_string();
                }
            }
        });
    }

    fn containers_ui(&mut self, ui: &mut egui::Ui, t: &Theme, dd: &mut DockerDock, q: &str, out: &mut Vec<Action>) {
        let counts: HashMap<&str, usize> = self.containers.iter().fold(HashMap::new(), |mut m, c| {
            *m.entry(state_kind(&c.state)).or_default() += 1;
            m
        });
        let total = self.containers.len();
        Self::filters(ui, &mut dd.c_filter, &C_FILTERS, |v| if v == "all" { total } else { counts.get(v).copied().unwrap_or(0) }, &C_SORTS, &mut dd.c_sort, "dk-csort");
        let running: Vec<&Stat> = self.containers.iter().filter(|c| c.state == "running").filter_map(|c| self.stat(c)).collect();
        if !running.is_empty() {
            let (cpu, mem) = running.iter().fold((0.0, 0), |a, s| (a.0 + s.cpu, a.1 + s.mem_used));
            ui.label(RichText::new(format!("Toplam: CPU {cpu:.1}% · Bellek {}", docker::fmt_bytes(mem))).size(11.0).color(t.text_muted));
        }
        let mut list: Vec<Container> = self
            .containers
            .iter()
            .filter(|c| dd.c_filter == "all" || state_kind(&c.state) == dd.c_filter)
            .filter(|c| q.is_empty() || [&c.name, &c.image, &c.status, &c.ports, c.project.as_ref().unwrap_or(&String::new())].iter().any(|s| s.to_lowercase().contains(q)))
            .cloned()
            .collect();
        let key = |c: &Container, s: &str| -> f64 {
            match s {
                "newest" | "oldest" => docker::parse_date(&c.created).unwrap_or(f64::NAN),
                "cpu" => self.stat(c).map_or(f64::NAN, |x| x.cpu),
                _ => self.stat(c).map_or(f64::NAN, |x| x.mem_used as f64),
            }
        };
        let sort = dd.c_sort.clone();
        list.sort_by(|a, b| {
            // compose projects grouped together (then sorted within), unknown values last
            let g = a.project.is_none().cmp(&b.project.is_none()).then_with(|| a.project.cmp(&b.project));
            g.then_with(|| match sort.as_str() {
                "name" => a.name.to_lowercase().cmp(&b.name.to_lowercase()),
                s => {
                    let (x, y) = (key(a, s), key(b, s));
                    match (x.is_nan(), y.is_nan()) {
                        (true, true) => std::cmp::Ordering::Equal,
                        (true, false) => std::cmp::Ordering::Greater,
                        (false, true) => std::cmp::Ordering::Less,
                        _ if s == "oldest" => x.total_cmp(&y),
                        _ => y.total_cmp(&x),
                    }
                }
            })
        });
        egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
            if list.is_empty() {
                ui.label(RichText::new(if total == 0 { "Konteyner yok." } else { "Eşleşen konteyner yok." }).color(t.text_muted));
            }
            let mut group: Option<Option<&str>> = None;
            for c in &list {
                let g = c.project.as_deref().unwrap_or("");
                if group != Some(c.project.as_deref()) {
                    group = Some(c.project.as_deref());
                    let open = !self.collapsed.contains(g);
                    let n = list.iter().filter(|x| x.project == c.project).count();
                    let up = list.iter().filter(|x| x.project == c.project && x.state == "running").count();
                    let name = if g.is_empty() { "Tekil konteynerler" } else { g };
                    ui.add_space(6.0);
                    let txt = RichText::new(format!("{} {name}  ({up}/{n} çalışıyor)", if open { "▾" } else { "▸" })).size(11.5).strong().color(t.text_secondary);
                    let resp = ui.add(egui::Button::new(txt).frame(false)).on_hover_text(if open { "Grubu kapat" } else { "Grubu aç" });
                    self.hits.push((format!("group:{g}"), resp.rect));
                    if resp.clicked() && !self.collapsed.remove(g) {
                        self.collapsed.insert(g.to_string());
                    }
                }
                if !self.collapsed.contains(g) {
                    self.container_row(ui, t, c, out);
                }
            }
        });
    }

    fn container_row(&mut self, ui: &mut egui::Ui, t: &Theme, c: &Container, out: &mut Vec<Action>) {
        let r = if c.name.is_empty() { c.id.clone() } else { c.name.clone() };
        let key = format!("c:{r}");
        let busy = self.busy.contains(&key);
        let mut hits = Vec::new();
        egui::Frame::NONE.fill(t.bg_pane).corner_radius(6).inner_margin(6).show(ui, |ui| {
            ui.set_width(ui.available_width());
            ui.horizontal(|ui| {
                let color = match state_kind(&c.state) {
                    "running" => Color32::from_rgb(0x3f, 0xb9, 0x50),
                    "paused" => t.attention,
                    _ => t.text_muted,
                };
                let (d, _) = ui.allocate_exact_size(Vec2::splat(8.0), Sense::hover());
                ui.painter().circle_filled(d.center(), 4.0, color);
                ui.label(RichText::new(&c.name).strong().color(t.text_bright)).on_hover_text(&c.id);
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    ui.add_enabled_ui(!busy, |ui| {
                        let mut hit = |name: &str, resp: egui::Response| {
                            hits.push((format!("{r}:{name}"), resp.rect));
                            resp.clicked()
                        };
                        if hit("remove", ui.small_button("✕").on_hover_text("Sil")) {
                            out.push(Action::AskRemoveContainer(r.clone()));
                        }
                        let running = c.state == "running";
                        if running && hit("shell", ui.small_button(">_").on_hover_text("Terminal")) {
                            if let Some(cmd) = docker::terminal_command("shell", &r) {
                                out.push(Action::Terminal(cmd, r.clone()));
                            }
                        }
                        if hit("logs", ui.small_button("≡").on_hover_text("Loglar")) {
                            if let Some(cmd) = docker::terminal_command("logs", &r) {
                                out.push(Action::Terminal(cmd, format!("logs: {r}")));
                            }
                        }
                        let mut todo = None;
                        if running {
                            if hit("restart", ui.small_button("↻").on_hover_text("Yeniden başlat")) {
                                todo = Some("restart");
                            }
                            if hit("stop", ui.small_button("■").on_hover_text("Durdur")) {
                                todo = Some("stop");
                            }
                        } else if c.state == "paused" {
                            if hit("unpause", ui.small_button("▶").on_hover_text("Devam ettir")) {
                                todo = Some("unpause");
                            }
                        } else if hit("start", ui.small_button("▶").on_hover_text("Başlat")) {
                            todo = Some("start");
                        }
                        if let Some(a) = todo {
                            let r = r.clone();
                            self.act(key.clone(), move || docker::container_action(a, &r));
                        }
                        if busy {
                            ui.spinner();
                        }
                    });
                });
            });
            ui.label(RichText::new(format!("{} · {}", c.image, c.status)).size(11.0).color(t.text_secondary));
            if !c.ports.is_empty() {
                ui.label(RichText::new(&c.ports).size(11.0).color(t.text_muted));
            }
            if let Some(s) = self.stat(c).filter(|_| c.state == "running") {
                ui.label(RichText::new(format!("CPU {:.1}% · Bellek {}{}", s.cpu, docker::fmt_bytes(s.mem_used), if s.mem_limit > 0 { format!(" / {}", docker::fmt_bytes(s.mem_limit)) } else { String::new() })).size(11.0).color(t.text_muted));
            }
            if let Some(e) = self.errors.get(&key) {
                ui.label(RichText::new(e).size(11.0).color(t.danger));
            }
        });
        self.hits.extend(hits);
        ui.add_space(4.0);
    }

    fn images_ui(&mut self, ui: &mut egui::Ui, t: &Theme, dd: &mut DockerDock, q: &str, out: &mut Vec<Action>) {
        let imgs = &self.images;
        let count = |v: &str| imgs.iter().filter(|i| image_filter(i, v)).count();
        Self::filters(ui, &mut dd.i_filter, &I_FILTERS, count, &I_SORTS, &mut dd.i_sort, "dk-isort");
        let mut list: Vec<Image> = imgs.iter().filter(|i| image_filter(i, &dd.i_filter)).filter(|i| q.is_empty() || format!("{}:{} {}", i.repository, i.tag, i.id).to_lowercase().contains(q)).cloned().collect();
        let date = |i: &Image| docker::parse_date(&i.created_at).unwrap_or(f64::NAN);
        match dd.i_sort.as_str() {
            "size" => list.sort_by(|a, b| b.size_bytes.cmp(&a.size_bytes)),
            "name" => list.sort_by_key(|i| (dangling(i), i.repository.to_lowercase(), i.tag.to_lowercase())),
            s => list.sort_by(|a, b| {
                let (x, y) = (date(a), date(b));
                match (x.is_nan(), y.is_nan()) {
                    (true, true) => std::cmp::Ordering::Equal,
                    (true, false) => std::cmp::Ordering::Greater,
                    (false, true) => std::cmp::Ordering::Less,
                    _ if s == "oldest" => x.total_cmp(&y),
                    _ => y.total_cmp(&x),
                }
            }),
        }
        egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
            if list.is_empty() {
                ui.label(RichText::new(if self.images.is_empty() { "İmaj yok." } else { "Eşleşen imaj yok." }).color(t.text_muted));
            }
            for i in &list {
                let tagged = !dangling(i);
                let name = if tagged { format!("{}:{}", i.repository, i.tag) } else { i.id.trim_start_matches("sha256:").chars().take(12).collect() };
                let r = if tagged { name.clone() } else { i.id.clone() };
                let key = format!("i:{r}");
                let busy = self.busy.contains(&key);
                egui::Frame::NONE.fill(t.bg_pane).corner_radius(6).inner_margin(6).show(ui, |ui| {
                    ui.set_width(ui.available_width());
                    ui.horizontal(|ui| {
                        ui.label(RichText::new(&name).strong().color(if tagged { t.text_bright } else { t.text_muted }));
                        if i.in_use {
                            ui.label(RichText::new("kullanımda").size(10.0).color(t.accent));
                        }
                        ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                            if ui.add_enabled(!busy, egui::Button::new("✕").small()).on_hover_text("Sil").clicked() {
                                out.push(Action::AskRemoveImage(r.clone(), name.clone()));
                            }
                            if busy {
                                ui.spinner();
                            }
                        });
                    });
                    ui.label(RichText::new(format!("{} · {}", i.size, i.created)).size(11.0).color(t.text_secondary));
                    if let Some(e) = self.errors.get(&key) {
                        ui.label(RichText::new(e).size(11.0).color(t.danger));
                    }
                });
                ui.add_space(4.0);
            }
        });
    }
}

fn image_filter(i: &Image, f: &str) -> bool {
    match f {
        "inUse" => i.in_use,
        "unused" => !i.in_use,
        "dangling" => dangling(i),
        _ => true,
    }
}

