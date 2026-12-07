//! Command palette (Ctrl+Shift+P): categories, terminals, commands, AI sessions, snippets — fuzzy search.
//! Prefixes narrow it: `>` commands, `@` terminals, `#` AI sessions, `!` snippets.
use crate::theme::Theme;
use eframe::egui::{self, FontId, Key, Pos2, Rect, Sense, Vec2};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Sec {
    Tab,
    Pane,
    Cmd,
    Ai,
    Snip,
}
const SECTIONS: [(Sec, &str); 5] = [(Sec::Tab, "Kategoriler"), (Sec::Pane, "Terminaller"), (Sec::Cmd, "Komutlar"), (Sec::Ai, "AI oturumları"), (Sec::Snip, "Snippetler")];

pub struct Item<A> {
    pub sec: Sec,
    pub label: String,
    pub sub: String,
    pub key: String,
    pub badge: Option<(String, bool)>, // text, warn?
    pub action: Option<A>,             // None = hint row
}

pub struct Palette {
    pub open: bool,
    query: String,
    active: usize,
    just_opened: bool,
}

/// Subsequence match with bonuses for runs and word starts (same scoring as the Electron palette).
pub fn fuzzy(query: &str, text: &str) -> Option<(f32, Vec<usize>)> {
    if query.is_empty() {
        return Some((0.0, vec![]));
    }
    let fold = |s: &str| s.chars().flat_map(|c| if c == 'I' { vec!['ı'] } else if c == 'İ' { vec!['i'] } else { c.to_lowercase().collect() }).collect::<Vec<char>>();
    let (q, t) = (fold(query), fold(text));
    let orig: Vec<char> = text.chars().collect();
    let (mut qi, mut score, mut prev, mut idx) = (0usize, 0f32, -2isize, Vec::new());
    for ti in 0..t.len() {
        if qi >= q.len() {
            break;
        }
        if t[ti] != q[qi] {
            continue;
        }
        idx.push(ti);
        if ti as isize == prev + 1 {
            score += 12.0;
        }
        if ti == 0 || orig.get(ti - 1).is_some_and(|c| " /\\-_:·.(".contains(*c)) {
            score += 8.0;
        }
        if ti == 0 {
            score += 6.0;
        }
        score += 1.0;
        prev = ti as isize;
        qi += 1;
    }
    if qi < q.len() {
        return None;
    }
    let spread = (idx[idx.len() - 1] - idx[0]) as f32;
    Some((score - spread * 0.25 - t.len() as f32 * 0.05, idx))
}

impl Palette {
    pub fn new() -> Palette {
        Palette { open: false, query: String::new(), active: 0, just_opened: false }
    }

    pub fn toggle(&mut self) {
        self.open = !self.open;
        if self.open {
            self.query.clear();
            self.active = 0;
            self.just_opened = true;
        }
    }

    /// Draws the palette; returns the picked action.
    pub fn ui<A: Clone>(&mut self, ctx: &egui::Context, t: &Theme, items: &[Item<A>]) -> Option<A> {
        if !self.open {
            return None;
        }
        let query = self.query.clone();
        let (prefix_sec, q) = match query.chars().next() {
            Some('>') => (Some(Sec::Cmd), query[1..].trim()),
            Some('@') => (Some(Sec::Pane), query[1..].trim()),
            Some('#') => (Some(Sec::Ai), query[1..].trim()),
            Some('!') => (Some(Sec::Snip), query[1..].trim()),
            _ => (None, query.trim()),
        };
        // filter + rank; with no query keep the section order
        let mut shown: Vec<(usize, f32, Vec<usize>)> = items
            .iter()
            .enumerate()
            .filter(|(_, it)| prefix_sec.is_none_or(|s| s == it.sec))
            .filter_map(|(i, it)| fuzzy(q, &format!("{} {}", it.label, it.sub)).map(|(s, idx)| (i, s, idx)))
            .collect();
        if !q.is_empty() {
            shown.sort_by(|a, b| b.1.total_cmp(&a.1));
        } else {
            shown.sort_by_key(|(i, _, _)| SECTIONS.iter().position(|s| s.0 == items[*i].sec));
        }
        let n = shown.len();
        let (down, up, enter, esc, pgdn, pgup) = ctx.input(|i| {
            (i.key_pressed(Key::ArrowDown), i.key_pressed(Key::ArrowUp), i.key_pressed(Key::Enter), i.key_pressed(Key::Escape), i.key_pressed(Key::PageDown), i.key_pressed(Key::PageUp))
        });
        if n > 0 {
            if down {
                self.active = (self.active + 1) % n;
            }
            if up {
                self.active = (self.active + n - 1) % n;
            }
            if pgdn {
                self.active = (self.active + 8).min(n - 1);
            }
            if pgup {
                self.active = self.active.saturating_sub(8);
            }
        }
        self.active = self.active.min(n.saturating_sub(1));
        let mut picked = None;
        if esc {
            self.open = false;
            return None;
        }
        if enter && n > 0 {
            picked = items[shown[self.active].0].action.clone();
            if picked.is_some() {
                self.open = false;
                return picked;
            }
        }
        let screen = ctx.content_rect();
        // dim backdrop; click outside closes
        let backdrop = egui::Area::new(egui::Id::new("pal-back")).order(egui::Order::Foreground).fixed_pos(Pos2::ZERO).show(ctx, |ui| {
            let r = ui.allocate_rect(screen, Sense::click());
            ui.painter().rect_filled(screen, 0.0, egui::Color32::from_black_alpha(110));
            r.clicked()
        });
        if backdrop.inner {
            self.open = false;
            return None;
        }
        let w = 600f32.min(screen.width() - 40.0);
        egui::Area::new(egui::Id::new("palette")).order(egui::Order::Tooltip).fixed_pos(Pos2::new(screen.center().x - w / 2.0, screen.top() + 70.0)).show(ctx, |ui| {
            egui::Frame::NONE.fill(t.bg_sidebar).stroke(egui::Stroke::new(1.0, t.border)).corner_radius(10).inner_margin(8).shadow(egui::Shadow { offset: [0, 12], blur: 40, spread: 0, color: egui::Color32::from_black_alpha(120) }).show(ui, |ui| {
                ui.set_width(w);
                let te = ui.add(egui::TextEdit::singleline(&mut self.query).hint_text("Ara… (> komutlar, @ terminaller, # AI, ! snippet)").desired_width(f32::INFINITY).font(FontId::proportional(15.0)).frame(egui::Frame::NONE.inner_margin(6)));
                if self.just_opened {
                    te.request_focus();
                    self.just_opened = false;
                }
                if te.changed() {
                    self.active = 0;
                }
                if !te.has_focus() && self.open {
                    te.request_focus();
                }
                ui.separator();
                egui::ScrollArea::vertical().max_height(420.0).auto_shrink([false, true]).show(ui, |ui| {
                    if n == 0 {
                        ui.label(egui::RichText::new("Sonuç yok").color(t.text_muted));
                    }
                    let mut last_sec = None;
                    for (k, (i, _, idx)) in shown.iter().enumerate() {
                        let it = &items[*i];
                        if q.is_empty() && last_sec != Some(it.sec) {
                            let title = SECTIONS.iter().find(|s| s.0 == it.sec).map(|s| s.1).unwrap_or("");
                            ui.add_space(4.0);
                            ui.label(egui::RichText::new(title).size(11.0).color(t.text_muted));
                            last_sec = Some(it.sec);
                        }
                        let (r, resp) = ui.allocate_exact_size(Vec2::new(ui.available_width(), if it.sub.is_empty() { 26.0 } else { 38.0 }), Sense::click());
                        let active = k == self.active;
                        if active {
                            ui.painter().rect_filled(r, 6.0, t.accent_soft);
                            resp.scroll_to_me(None);
                        } else if resp.hovered() {
                            ui.painter().rect_filled(r, 6.0, t.bg_hover);
                        }
                        // label with matched chars highlighted
                        let mut job = egui::text::LayoutJob::default();
                        let llen = it.label.chars().count();
                        for (ci, ch) in it.label.chars().enumerate() {
                            let hit = idx.contains(&ci);
                            job.append(&ch.to_string(), 0.0, egui::TextFormat {
                                font_id: FontId::proportional(13.5),
                                color: if it.action.is_none() { t.text_muted } else if hit { t.accent } else { t.text_bright },
                                ..Default::default()
                            });
                        }
                        let _ = llen;
                        let g = ui.painter().layout_job(job);
                        let top = if it.sub.is_empty() { r.center().y - g.size().y / 2.0 } else { r.top() + 4.0 };
                        ui.painter().galley(Pos2::new(r.left() + 10.0, top), g, t.text);
                        if !it.sub.is_empty() {
                            let sub: String = it.sub.chars().take(90).collect();
                            ui.painter().text(Pos2::new(r.left() + 10.0, r.bottom() - 5.0), egui::Align2::LEFT_BOTTOM, sub, FontId::proportional(11.5), t.text_muted);
                        }
                        let mut x = r.right() - 10.0;
                        if !it.key.is_empty() {
                            let g = ui.painter().layout_no_wrap(it.key.clone(), FontId::monospace(11.0), t.text_muted);
                            x -= g.size().x;
                            ui.painter().galley(Pos2::new(x, r.center().y - g.size().y / 2.0), g, t.text_muted);
                            x -= 8.0;
                        }
                        if let Some((b, warn)) = &it.badge {
                            let col = if *warn { t.attention } else { t.text_secondary };
                            let g = ui.painter().layout_no_wrap(b.clone(), FontId::proportional(11.0), col);
                            let br = Rect::from_min_size(Pos2::new(x - g.size().x - 10.0, r.center().y - 9.0), Vec2::new(g.size().x + 10.0, 18.0));
                            ui.painter().rect_stroke(br, 9.0, egui::Stroke::new(1.0, col), egui::StrokeKind::Inside);
                            ui.painter().galley(br.min + Vec2::new(5.0, (18.0 - g.size().y) / 2.0), g, col);
                        }
                        if resp.clicked() && it.action.is_some() {
                            picked = it.action.clone();
                        }
                        if resp.hovered() && ui.input(|i| i.pointer.delta() != Vec2::ZERO) {
                            self.active = k;
                        }
                    }
                });
            });
        });
        if picked.is_some() {
            self.open = false;
        }
        picked
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fuzzy_scores() {
        assert!(fuzzy("spl", "Sağa böl").is_none());
        let a = fuzzy("böl", "Sağa böl").unwrap();
        let b = fuzzy("böl", "Bir şey önemli değil").unwrap_or((-99.0, vec![]));
        assert!(a.0 > b.0, "contiguous word match ranks higher");
        assert_eq!(fuzzy("ab", "xaxb").unwrap().1, vec![1, 3]);
        assert!(fuzzy("İ", "isim").is_some(), "Turkish İ → i");
        assert_eq!(fuzzy("", "x").unwrap().0, 0.0);
    }
}
