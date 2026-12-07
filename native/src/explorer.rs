//! File explorer panel: a tree rooted at the focused pane's folder that follows it as you `cd`.
//! Address bar (type/paste a path; Enter = show, Ctrl+Enter = also cd), up / copy / show in file manager / refresh,
//! right-click menu, double-click (folder: cd, file: editor), drag a row into a terminal to paste its path.
use crate::sys;
use crate::theme::Theme;
use eframe::egui::{self, Color32, CornerRadius, FontId, Pos2, Rect, Sense, Stroke, Vec2};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::time::Instant;

#[derive(Clone)]
struct Entry {
    name: String,
    dir: bool,
}

pub enum Action {
    Cd(PathBuf),
    Split(PathBuf),
    Paste(PathBuf),
}

/// Drag payload: a path dropped on a terminal is pasted there.
#[derive(Clone)]
pub struct DraggedPath(pub PathBuf);

pub struct Explorer {
    pub root: PathBuf,
    expanded: HashSet<PathBuf>,
    cache: HashMap<PathBuf, Result<Vec<Entry>, String>>,
    addr: String,
    addr_had_focus: bool,
    flash: Option<(Instant, bool)>, // (when, ok?)
    selected: Option<PathBuf>,
}

/// Folders first, then by name: case-insensitive, numbers compared by value (file2 < file10).
fn natural_cmp(a: &str, b: &str) -> std::cmp::Ordering {
    let (mut x, mut y) = (a.chars().peekable(), b.chars().peekable());
    loop {
        match (x.peek().copied(), y.peek().copied()) {
            (None, None) => return a.cmp(b),
            (None, _) => return std::cmp::Ordering::Less,
            (_, None) => return std::cmp::Ordering::Greater,
            (Some(c), Some(d)) if c.is_ascii_digit() && d.is_ascii_digit() => {
                let n1: String = std::iter::from_fn(|| x.next_if(|c| c.is_ascii_digit())).collect();
                let n2: String = std::iter::from_fn(|| y.next_if(|c| c.is_ascii_digit())).collect();
                let o = n1.trim_start_matches('0').len().cmp(&n2.trim_start_matches('0').len()).then(n1.trim_start_matches('0').cmp(n2.trim_start_matches('0')));
                if o.is_ne() {
                    return o;
                }
            }
            (Some(c), Some(d)) => {
                let o = c.to_lowercase().cmp(d.to_lowercase());
                if o.is_ne() {
                    return o;
                }
                x.next();
                y.next();
            }
        }
    }
}

fn list(dir: &Path) -> Result<Vec<Entry>, String> {
    let rd = std::fs::read_dir(dir).map_err(|e| match e.kind() {
        std::io::ErrorKind::PermissionDenied => "erişim yok".to_string(),
        std::io::ErrorKind::NotFound => "bulunamadı".to_string(),
        _ => e.to_string(),
    })?;
    let mut v: Vec<Entry> = rd
        .flatten()
        .map(|d| {
            // symlinks: follow to decide folder / file
            let dir = d.file_type().map(|t| t.is_dir()).unwrap_or(false) || (d.file_type().is_ok_and(|t| t.is_symlink()) && d.path().is_dir());
            Entry { name: d.file_name().to_string_lossy().into_owned(), dir }
        })
        .collect();
    v.sort_by(|a, b| b.dir.cmp(&a.dir).then_with(|| natural_cmp(&a.name, &b.name)));
    Ok(v)
}

fn parent(p: &Path) -> PathBuf {
    p.parent().map(Path::to_path_buf).unwrap_or_else(|| p.to_path_buf())
}

impl Explorer {
    pub fn new(root: PathBuf) -> Explorer {
        Explorer { addr: root.display().to_string(), root, expanded: HashSet::new(), cache: HashMap::new(), addr_had_focus: false, flash: None, selected: None }
    }

    pub fn follow(&mut self, cwd: &str) {
        let p = PathBuf::from(cwd);
        if p != self.root && p.is_dir() {
            self.root = p;
            self.cache.clear();
        }
    }

    /// Re-read folders (window focus, refresh button, cd).
    pub fn refresh(&mut self) {
        self.cache.clear();
    }

    fn entries(&mut self, dir: &Path) -> Result<Vec<Entry>, String> {
        self.cache.entry(dir.to_path_buf()).or_insert_with(|| list(dir)).clone()
    }

    pub fn ui(&mut self, ui: &mut egui::Ui, t: &Theme, focused_shell_cd: bool) -> Vec<Action> {
        let mut out = Vec::new();
        // --- header: address bar + buttons ---
        ui.add_space(6.0);
        let addr_id = ui.make_persistent_id("ex-addr");
        let has_focus = ui.memory(|m| m.has_focus(addr_id));
        if !has_focus {
            self.addr = self.root.display().to_string(); // don't overwrite what's being typed
        }
        let flash = self.flash.filter(|(w, _)| w.elapsed().as_millis() < 900).map(|f| f.1);
        ui.horizontal(|ui| {
            // 4 buttons (22 px + spacing) and the frame margins: anything wider makes the panel grow every frame
            let sp = ui.spacing().item_spacing.x;
            let w = (ui.available_width() - 4.0 * (22.0 + sp) - 2.0 * 4.0 - 2.0 - sp).max(40.0);
            let stroke = match flash {
                Some(true) => Stroke::new(1.0, t.branch),
                Some(false) => Stroke::new(1.0, t.danger),
                None => Stroke::new(1.0, t.border),
            };
            let r = egui::Frame::NONE.stroke(stroke).corner_radius(5).fill(t.bg_pane).inner_margin(egui::Margin::symmetric(4, 2)).show(ui, |ui| {
                ui.add(egui::TextEdit::singleline(&mut self.addr).id(addr_id).frame(egui::Frame::NONE).desired_width(w).font(FontId::monospace(11.5)))
            }).inner;
            let r = r.on_hover_text(format!("{}\nYol yaz / yapıştır · Enter: git · Ctrl+Enter: terminal de oraya geçsin · Esc: geri", self.root.display()));
            if has_focus && !self.addr_had_focus {
                // select all on focus, like the Electron version
                if let Some(mut st) = egui::TextEdit::load_state(ui.ctx(), addr_id) {
                    st.cursor.set_char_range(Some(egui::text::CCursorRange::two(egui::text::CCursor::new(0), egui::text::CCursor::new(self.addr.chars().count()))));
                    st.store(ui.ctx(), addr_id);
                }
            }
            self.addr_had_focus = has_focus;
            if r.lost_focus() {
                let (enter, ctrl, esc) = ui.input(|i| (i.key_pressed(egui::Key::Enter), i.modifiers.ctrl, i.key_pressed(egui::Key::Escape)));
                if enter && !esc {
                    match sys::resolve(&self.addr, &self.root) {
                        Some(dir) => {
                            self.root = dir.clone();
                            self.cache.clear();
                            self.flash = Some((Instant::now(), true));
                            if ctrl && focused_shell_cd {
                                out.push(Action::Cd(dir));
                            }
                        }
                        None => {
                            self.flash = Some((Instant::now(), false));
                            r.request_focus(); // keep the bad text to fix it
                        }
                    }
                }
            }
            let mut btn = |ui: &mut egui::Ui, kind: u8, tip: &str| {
                let (rect, resp) = ui.allocate_exact_size(Vec2::splat(22.0), Sense::click());
                if resp.hovered() {
                    ui.painter().rect_filled(rect, 4.0, t.bg_hover);
                }
                icon(ui.painter(), rect.shrink(6.0), kind, if resp.hovered() { t.text_bright } else { t.text_muted });
                resp.on_hover_text(tip).clicked()
            };
            if btn(ui, 0, "Üst klasör") {
                self.root = parent(&self.root);
                self.cache.clear();
            }
            if btn(ui, 1, "Yolu kopyala") {
                ui.ctx().copy_text(self.root.display().to_string());
                self.flash = Some((Instant::now(), true));
            }
            if btn(ui, 2, if cfg!(windows) { "Windows Gezgini'nde aç" } else { "Dosya yöneticisinde aç" }) {
                let ok = sys::show_dir(&self.root);
                self.flash = Some((Instant::now(), ok));
            }
            if btn(ui, 3, "Yenile") {
                self.cache.clear();
            }
        });
        if flash.is_some() {
            ui.ctx().request_repaint_after(std::time::Duration::from_millis(300));
        }
        ui.add_space(4.0);
        // --- tree ---
        let mut rows: Vec<(PathBuf, String, bool, usize, Option<String>)> = Vec::new(); // path, name, dir, depth, error/empty
        let root = self.root.clone();
        self.collect(&root, 0, &mut rows);
        egui::ScrollArea::vertical().auto_shrink([false, false]).show(ui, |ui| {
            for (path, name, dir, depth, note) in rows {
                let h = 22.0;
                let (r, resp) = ui.allocate_exact_size(Vec2::new(ui.available_width(), h), Sense::click_and_drag());
                let x0 = r.left() + 6.0 + depth as f32 * 14.0;
                if let Some(n) = note {
                    ui.painter().text(Pos2::new(x0 + 18.0, r.center().y), egui::Align2::LEFT_CENTER, n, FontId::proportional(11.5), t.text_muted);
                    continue;
                }
                let sel = self.selected.as_ref() == Some(&path);
                let p = ui.painter();
                if sel || resp.hovered() {
                    p.rect_filled(r, CornerRadius::same(4), if sel { t.accent_soft } else { t.bg_hover });
                }
                let open = dir && self.expanded.contains(&path);
                if dir {
                    chevron(p, Pos2::new(x0 + 5.0, r.center().y), open, t.text_muted);
                }
                file_icon(p, Rect::from_center_size(Pos2::new(x0 + 20.0, r.center().y), Vec2::new(12.0, 11.0)), dir, if dir { t.accent } else { t.text_secondary });
                p.text(Pos2::new(x0 + 31.0, r.center().y), egui::Align2::LEFT_CENTER, &name, FontId::proportional(12.5), if sel { t.text_bright } else { t.text });
                resp.dnd_set_drag_payload(DraggedPath(path.clone()));
                if resp.clicked() {
                    self.selected = Some(path.clone());
                    if dir {
                        if open { self.expanded.remove(&path) } else { self.expanded.insert(path.clone()) };
                    }
                }
                if resp.double_clicked() {
                    if dir {
                        self.root = path.clone();
                        self.cache.clear();
                        out.push(Action::Cd(path.clone()));
                    } else {
                        sys::open_file(&path);
                    }
                }
                let resp = resp.on_hover_text(path.display().to_string());
                resp.context_menu(|ui| {
                    self.selected = Some(path.clone());
                    if dir {
                        if ui.button("Burada terminal aç (sağa böl)").clicked() {
                            out.push(Action::Split(path.clone()));
                            ui.close();
                        }
                        if ui.button("Bu klasöre geç (cd)").clicked() {
                            out.push(Action::Cd(path.clone()));
                            ui.close();
                        }
                    } else if ui.button(if sys::vscode().is_some() { "VS Code'da aç" } else { "Klasöründe göster" }).clicked() {
                        sys::open_file(&path);
                        ui.close();
                    }
                    if ui.button("Yolu terminale yapıştır").clicked() {
                        out.push(Action::Paste(path.clone()));
                        ui.close();
                    }
                    ui.separator();
                    if ui.button(if cfg!(windows) { "Windows Gezgini'nde göster" } else { "Dosya yöneticisinde göster" }).clicked() {
                        sys::reveal(&path);
                        ui.close();
                    }
                    if ui.button("Yolu kopyala").clicked() {
                        ui.ctx().copy_text(path.display().to_string());
                        ui.close();
                    }
                });
            }
        });
        out
    }

    fn collect(&mut self, dir: &Path, depth: usize, rows: &mut Vec<(PathBuf, String, bool, usize, Option<String>)>) {
        if rows.len() > 5000 {
            return; // shortcut: huge expanded trees are cut at 5000 rows, virtualize if that ever matters
        }
        match self.entries(dir) {
            Err(e) => rows.push((dir.to_path_buf(), String::new(), false, depth, Some(format!("erişilemiyor ({e})")))),
            Ok(v) if v.is_empty() => rows.push((dir.to_path_buf(), String::new(), false, depth, Some("boş".into()))),
            Ok(v) => {
                for e in v {
                    let p = dir.join(&e.name);
                    let open = e.dir && self.expanded.contains(&p);
                    rows.push((p.clone(), e.name, e.dir, depth, None));
                    if open {
                        self.collect(&p, depth + 1, rows);
                    }
                }
            }
        }
    }
}

fn chevron(p: &egui::Painter, c: Pos2, open: bool, col: Color32) {
    let s = Stroke::new(1.3, col);
    if open {
        p.line_segment([c + Vec2::new(-3.5, -1.5), c + Vec2::new(0.0, 2.0)], s);
        p.line_segment([c + Vec2::new(0.0, 2.0), c + Vec2::new(3.5, -1.5)], s);
    } else {
        p.line_segment([c + Vec2::new(-1.5, -3.5), c + Vec2::new(2.0, 0.0)], s);
        p.line_segment([c + Vec2::new(2.0, 0.0), c + Vec2::new(-1.5, 3.5)], s);
    }
}

fn file_icon(p: &egui::Painter, r: Rect, dir: bool, col: Color32) {
    let s = Stroke::new(1.2, col);
    if dir {
        p.rect_stroke(Rect::from_min_max(r.min + Vec2::new(0.0, 2.0), r.max), 1.5, s, egui::StrokeKind::Inside);
        p.line_segment([r.min + Vec2::new(0.5, 2.0), r.min + Vec2::new(4.5, 0.0)], s);
        p.line_segment([r.min + Vec2::new(4.5, 0.0), r.min + Vec2::new(6.0, 2.0)], s);
    } else {
        let r = r.shrink2(Vec2::new(1.5, 0.0));
        p.rect_stroke(r, 1.5, s, egui::StrokeKind::Inside);
        p.line_segment([r.min + Vec2::new(2.5, 4.0), Pos2::new(r.max.x - 2.5, r.min.y + 4.0)], s);
        p.line_segment([r.min + Vec2::new(2.5, 7.0), Pos2::new(r.max.x - 2.5, r.min.y + 7.0)], s);
    }
}

fn icon(p: &egui::Painter, r: Rect, kind: u8, col: Color32) {
    let s = Stroke::new(1.3, col);
    let c = r.center();
    match kind {
        0 => {
            // up arrow
            p.line_segment([Pos2::new(c.x, r.bottom()), Pos2::new(c.x, r.top())], s);
            p.line_segment([Pos2::new(c.x, r.top()), Pos2::new(r.left(), c.y - 1.0)], s);
            p.line_segment([Pos2::new(c.x, r.top()), Pos2::new(r.right(), c.y - 1.0)], s);
        }
        1 => {
            // copy: two squares
            p.rect_stroke(Rect::from_min_max(r.min + Vec2::new(3.0, 3.0), r.max), 1.5, s, egui::StrokeKind::Inside);
            p.rect_stroke(Rect::from_min_max(r.min, r.max - Vec2::new(3.0, 3.0)), 1.5, s, egui::StrokeKind::Inside);
        }
        2 => {
            // external: box + arrow
            p.rect_stroke(Rect::from_min_max(r.min + Vec2::new(0.0, 2.0), r.max - Vec2::new(2.0, 0.0)), 1.5, s, egui::StrokeKind::Inside);
            p.line_segment([c, r.right_top()], s);
            p.line_segment([r.right_top(), r.right_top() + Vec2::new(-4.0, 0.0)], s);
            p.line_segment([r.right_top(), r.right_top() + Vec2::new(0.0, 4.0)], s);
        }
        _ => {
            // refresh: open circle + tip
            p.add(egui::Shape::Path(egui::epaint::PathShape::line(
                (0..=18).map(|i| { let a = 0.6 + i as f32 * 0.29; c + Vec2::angled(a) * (r.width() / 2.0) }).collect(), s)));
            let tip = c + Vec2::angled(0.6) * (r.width() / 2.0);
            p.line_segment([tip, tip + Vec2::new(0.0, -3.5)], s);
            p.line_segment([tip, tip + Vec2::new(3.5, 0.0)], s);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn natural_order() {
        let mut v = vec!["file10", "File2", "a", "B", "file1"];
        v.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(v, ["a", "B", "file1", "File2", "file10"]);
    }
    #[test]
    fn lists_dirs_first() {
        let tmp = std::env::temp_dir().join(format!("termall-ex-{}", std::process::id()));
        std::fs::create_dir_all(tmp.join("zdir")).unwrap();
        std::fs::write(tmp.join("afile"), "").unwrap();
        let names: Vec<_> = list(&tmp).unwrap().into_iter().map(|e| (e.name, e.dir)).collect();
        assert_eq!(names, [("zdir".to_string(), true), ("afile".to_string(), false)]);
        assert!(list(&tmp.join("nope")).is_err());
        std::fs::remove_dir_all(&tmp).unwrap();
    }
}
