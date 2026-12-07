//! Drawing a terminal grid with egui, mouse (selection, wheel, SGR mouse reports) and key → bytes.
use crate::pane::{Pane, Size};
use crate::theme::{indexed, Theme};
use alacritty_terminal::grid::{Dimensions, Scroll};
use alacritty_terminal::index::{Column, Line, Point, Side};
use alacritty_terminal::selection::{Selection, SelectionType};
use alacritty_terminal::term::cell::Flags;
use alacritty_terminal::term::TermMode;
use alacritty_terminal::vte::ansi::{Color, CursorShape, NamedColor};
use eframe::egui::{self, Align2, Color32, FontId, Key, Modifiers, Pos2, Rect, Sense, Stroke, Vec2};

/// Cell size of the terminal font.
pub fn cell_size(ctx: &egui::Context, font: &FontId) -> Vec2 {
    ctx.fonts_mut(|f| Vec2::new(f.glyph_width(font, 'M'), f.row_height(font))).round_to_pixels_hint()
}

trait RoundHint {
    fn round_to_pixels_hint(self) -> Vec2;
}
impl RoundHint for Vec2 {
    fn round_to_pixels_hint(self) -> Vec2 {
        Vec2::new(self.x.max(1.0), self.y.ceil().max(1.0))
    }
}

pub fn grid_size(rect: Rect, cell: Vec2) -> Size {
    Size { cols: ((rect.width() / cell.x).floor() as usize).max(2), lines: ((rect.height() / cell.y).floor() as usize).max(1) }
}

fn rgb(c: alacritty_terminal::vte::ansi::Rgb) -> Color32 {
    Color32::from_rgb(c.r, c.g, c.b)
}

fn dim(c: Color32) -> Color32 {
    Color32::from_rgb((c.r() as f32 * 0.66) as u8, (c.g() as f32 * 0.66) as u8, (c.b() as f32 * 0.66) as u8)
}

fn resolve(c: Color, colors: &alacritty_terminal::term::color::Colors, theme: &Theme, fg_default: bool) -> Color32 {
    match c {
        Color::Spec(s) => rgb(s),
        Color::Indexed(i) => colors[i as usize].map(rgb).unwrap_or_else(|| indexed(theme, i)),
        Color::Named(n) => {
            if let Some(o) = colors[n] {
                return rgb(o);
            }
            let i = n as usize;
            match n {
                _ if i < 16 => theme.ansi[i],
                NamedColor::Foreground | NamedColor::BrightForeground => theme.fg,
                NamedColor::DimForeground => dim(theme.fg),
                NamedColor::Background => theme.bg,
                NamedColor::Cursor => theme.cursor,
                _ => {
                    // DimBlack.. DimWhite follow the named colors
                    let d = i.wrapping_sub(NamedColor::DimBlack as usize);
                    if d < 8 { dim(theme.ansi[d]) } else if fg_default { theme.fg } else { theme.bg }
                }
            }
        }
    }
}

pub struct ViewState<'a> {
    pub focused: bool,
    pub theme: &'a Theme,
    pub font: &'a FontId,
    pub cell: Vec2,
}

/// What happened with the mouse in this pane this frame.
#[derive(Default)]
pub struct ViewResponse {
    pub clicked: bool,
    pub dropped: Option<std::path::PathBuf>,
}

pub fn show(ui: &mut egui::Ui, rect: Rect, pane: &mut Pane, st: &ViewState) -> ViewResponse {
    let mut out = ViewResponse::default();
    let size = grid_size(rect, st.cell);
    pane.resize(size);
    let resp = ui.interact(rect, ui.scope_id().with(("term", rect.min.x as i32, rect.min.y as i32)), Sense::click_and_drag());
    if let Some(p) = resp.dnd_release_payload::<crate::explorer::DraggedPath>() {
        out.dropped = Some(p.0.clone());
    }
    let origin = rect.min;
    let cell = st.cell;
    let to_point = |pos: Pos2, offset: usize| -> (Point, Side) {
        let col = ((pos.x - origin.x) / cell.x).max(0.0);
        let row = (((pos.y - origin.y) / cell.y).max(0.0) as usize).min(size.lines - 1);
        let side = if col.fract() < 0.5 { Side::Left } else { Side::Right };
        (Point::new(Line(row as i32 - offset as i32), Column((col as usize).min(size.cols - 1))), side)
    };

    // --- mouse ---
    {
        let mut term = pane.term.lock();
        let mode = *term.mode();
        let offset = term.grid().display_offset();
        let mouse_mode = mode.intersects(TermMode::MOUSE_REPORT_CLICK | TermMode::MOUSE_DRAG | TermMode::MOUSE_MOTION);
        let shift = ui.input(|i| i.modifiers.shift); // Shift: select even when the app wants the mouse
        let mut report: Vec<u8> = Vec::new();
        let sgr = |b: u8, p: Point, press: bool| {
            format!("\x1b[<{};{};{}{}", b, p.column.0 + 1, p.line.0 + 1, if press { 'M' } else { 'm' }).into_bytes()
        };

        if resp.hovered() {
            // raw wheel events (not egui's smoothed delta): in lines, positive = up into the history
            let dy: f32 = ui.input(|i| i.events.iter().map(|e| match e {
                egui::Event::MouseWheel { unit, delta, .. } => match unit {
                    egui::MouseWheelUnit::Line => delta.y,
                    egui::MouseWheelUnit::Point => delta.y / cell.y,
                    egui::MouseWheelUnit::Page => delta.y * size.lines as f32,
                },
                _ => 0.0,
            }).sum());
            pane.scroll_acc += dy;
            let lines = pane.scroll_acc.trunc() as i32;
            pane.scroll_acc -= lines as f32;
            if lines != 0 {
                if mouse_mode && mode.contains(TermMode::SGR_MOUSE) && !shift {
                    if let Some(pos) = resp.hover_pos() {
                        let (p, _) = to_point(pos, 0);
                        for _ in 0..lines.unsigned_abs().min(5) {
                            report.extend(sgr(if lines > 0 { 64 } else { 65 }, p, true));
                        }
                    }
                } else if mode.contains(TermMode::ALT_SCREEN) && mode.contains(TermMode::ALTERNATE_SCROLL) {
                    let k = if lines > 0 { b'A' } else { b'B' };
                    let app = mode.contains(TermMode::APP_CURSOR);
                    for _ in 0..(lines.unsigned_abs() * 3).min(15) {
                        report.extend_from_slice(&[0x1b, if app { b'O' } else { b'[' }, k]);
                    }
                } else {
                    term.scroll_display(Scroll::Delta(lines * 3));
                }
            }
        }

        if resp.is_pointer_button_down_on() || resp.clicked() || resp.drag_stopped() {
            out.clicked |= resp.drag_started() || resp.clicked();
        }
        if let Some(pos) = resp.interact_pointer_pos() {
            if mouse_mode && mode.contains(TermMode::SGR_MOUSE) && !shift {
                let (p, _) = to_point(pos, 0);
                if resp.drag_started() || (resp.clicked() && !resp.dragged()) {
                    report.extend(sgr(0, p, true));
                }
                if resp.dragged() && mode.intersects(TermMode::MOUSE_DRAG | TermMode::MOUSE_MOTION) && !resp.drag_started() {
                    report.extend(sgr(32, p, true));
                }
                if resp.drag_stopped() || resp.clicked() {
                    report.extend(sgr(0, p, false));
                }
            } else {
                let (p, side) = to_point(pos, offset);
                if resp.double_clicked() {
                    term.selection = Some(Selection::new(SelectionType::Semantic, p, side));
                } else if resp.triple_clicked() {
                    term.selection = Some(Selection::new(SelectionType::Lines, p, side));
                } else if resp.drag_started() {
                    term.selection = Some(Selection::new(SelectionType::Simple, p, side));
                } else if resp.dragged() {
                    if let Some(s) = term.selection.as_mut() {
                        s.update(p, side);
                    }
                    // drag above / below the pane scrolls
                    if pos.y < rect.top() {
                        term.scroll_display(Scroll::Delta(1));
                    } else if pos.y > rect.bottom() {
                        term.scroll_display(Scroll::Delta(-1));
                    }
                } else if resp.clicked() {
                    term.selection = None;
                }
            }
        }
        drop(term);
        if !report.is_empty() {
            pane.write(&report);
        }
    }

    // --- paint ---
    let painter = ui.painter_at(rect);
    let theme = st.theme;
    painter.rect_filled(rect, 0.0, theme.bg);
    let term = pane.term.lock();
    let content = term.renderable_content();
    let offset = content.display_offset as i32;
    let colors = content.colors;
    let sel = content.selection;
    let mut runs: Vec<(Pos2, String, Color32, bool)> = Vec::new(); // pos, text, color, underline
    let mut cur: Option<(i32, usize, String, Color32, bool)> = None; // row, col0, text, color, underline
    let flush = |cur: &mut Option<(i32, usize, String, Color32, bool)>, runs: &mut Vec<(Pos2, String, Color32, bool)>| {
        if let Some((row, col, s, c, u)) = cur.take() {
            if !s.trim().is_empty() || u {
                runs.push((origin + Vec2::new(col as f32 * cell.x, row as f32 * cell.y), s, c, u));
            }
        }
    };
    for item in content.display_iter {
        let row = item.point.line.0 + offset;
        let col = item.point.column.0;
        let c = item.cell;
        if c.flags.contains(Flags::WIDE_CHAR_SPACER) || c.flags.contains(Flags::LEADING_WIDE_CHAR_SPACER) {
            continue;
        }
        let mut fg = resolve(c.fg, colors, theme, true);
        let mut bg = resolve(c.bg, colors, theme, false);
        if c.flags.contains(Flags::BOLD) {
            if let Color::Named(n) = c.fg {
                if (n as usize) < 8 {
                    fg = theme.ansi[n as usize + 8];
                }
            }
        }
        if c.flags.contains(Flags::DIM) {
            fg = dim(fg);
        }
        if c.flags.contains(Flags::INVERSE) {
            std::mem::swap(&mut fg, &mut bg);
        }
        if c.flags.contains(Flags::HIDDEN) {
            fg = bg;
        }
        let selected = sel.is_some_and(|s| s.contains(item.point));
        let w = if c.flags.contains(Flags::WIDE_CHAR) { 2.0 } else { 1.0 };
        let cell_rect = Rect::from_min_size(origin + Vec2::new(col as f32 * cell.x, row as f32 * cell.y), Vec2::new(cell.x * w, cell.y));
        if selected {
            painter.rect_filled(cell_rect, 0.0, theme.selection);
        } else if bg != theme.bg {
            painter.rect_filled(cell_rect.expand2(Vec2::new(0.3, 0.0)), 0.0, bg);
        }
        let ch = if c.c == '\0' || c.c == '\t' { ' ' } else { c.c };
        let underline = c.flags.intersects(Flags::ALL_UNDERLINES);
        let wide = w > 1.0 || !ch.is_ascii();
        match &mut cur {
            // extend the run: same row, next column, same style, plain ASCII (keeps columns aligned)
            Some((r, c0, s, color, u)) if *r == row && *c0 + s.chars().count() == col && *color == fg && *u == underline && !wide => {
                s.push(ch)
            }
            _ => {
                flush(&mut cur, &mut runs);
                cur = Some((row, col, ch.to_string(), fg, underline));
                if wide {
                    flush(&mut cur, &mut runs); // non-ASCII: drawn alone at its own column
                }
            }
        }
        if let Some(extra) = c.zerowidth() {
            // combining marks: drawn over the same cell
            for z in extra {
                runs.push((cell_rect.min, z.to_string(), fg, false));
            }
        }
    }
    flush(&mut cur, &mut runs);
    for (pos, s, color, underline) in runs {
        if !s.trim().is_empty() {
            painter.text(pos, Align2::LEFT_TOP, &s, st.font.clone(), color);
        }
        if underline {
            let y = pos.y + cell.y - 1.5;
            painter.line_segment([Pos2::new(pos.x, y), Pos2::new(pos.x + s.chars().count() as f32 * cell.x, y)], Stroke::new(1.0, color));
        }
    }

    // cursor
    let cur = content.cursor;
    let crow = cur.point.line.0 + offset;
    if cur.shape != CursorShape::Hidden && crow >= 0 && (crow as usize) < size.lines {
        let r = Rect::from_min_size(origin + Vec2::new(cur.point.column.0 as f32 * cell.x, crow as f32 * cell.y), cell);
        let color = theme.cursor;
        if !st.focused {
            painter.rect_stroke(r.shrink(0.5), 0.0, Stroke::new(1.0, color), egui::StrokeKind::Inside);
        } else {
            match cur.shape {
                CursorShape::Beam => {
                    painter.rect_filled(Rect::from_min_size(r.min, Vec2::new(2.0, cell.y)), 0.0, color);
                }
                CursorShape::Underline => {
                    painter.rect_filled(Rect::from_min_max(Pos2::new(r.min.x, r.max.y - 2.0), r.max), 0.0, color);
                }
                CursorShape::HollowBlock => {
                    painter.rect_stroke(r.shrink(0.5), 0.0, Stroke::new(1.0, color), egui::StrokeKind::Inside);
                }
                _ => {
                    painter.rect_filled(r, 0.0, color);
                    let ch = term.grid()[cur.point].c;
                    if ch != ' ' && ch != '\0' {
                        painter.text(r.min, Align2::LEFT_TOP, ch, st.font.clone(), theme.bg);
                    }
                }
            }
        }
    }
    // scrolled up: show where we are
    if offset > 0 {
        let total = term.grid().total_lines().saturating_sub(size.lines).max(1);
        let txt = format!("↑ {offset} / {total}");
        let p = rect.right_top() + Vec2::new(-8.0, 6.0);
        let g = painter.layout_no_wrap(txt, FontId::proportional(11.0), theme.text_secondary);
        painter.rect_filled(Rect::from_min_size(p - Vec2::new(g.size().x + 8.0, 0.0), g.size() + Vec2::new(8.0, 2.0)), 4.0, theme.bg_head);
        painter.galley(p - Vec2::new(g.size().x + 4.0, -1.0), g, theme.text_secondary);
    }
    out
}

/// Bytes for a key press, xterm style. None = not a terminal key (let the app handle it).
pub fn key_bytes(key: Key, m: Modifiers, app_cursor: bool) -> Option<Vec<u8>> {
    let modn = 1 + m.shift as u8 + 2 * m.alt as u8 + 4 * m.ctrl as u8;
    let csi = |s: &str| Some(format!("\x1b[{s}").into_bytes());
    let cursor_key = |c: char| {
        if modn > 1 {
            csi(&format!("1;{modn}{c}"))
        } else if app_cursor {
            Some(format!("\x1bO{c}").into_bytes())
        } else {
            csi(&c.to_string())
        }
    };
    let tilde = |n: u8| if modn > 1 { csi(&format!("{n};{modn}~")) } else { csi(&format!("{n}~")) };
    let esc = |b: &[u8]| if m.alt { [&[0x1b], b].concat() } else { b.to_vec() };
    let ss3 = |c: char| if modn > 1 { csi(&format!("1;{modn}{c}")) } else { Some(format!("\x1bO{c}").into_bytes()) };
    Some(match key {
        Key::ArrowUp => return cursor_key('A'),
        Key::ArrowDown => return cursor_key('B'),
        Key::ArrowRight => return cursor_key('C'),
        Key::ArrowLeft => return cursor_key('D'),
        Key::Home => return cursor_key('H'),
        Key::End => return cursor_key('F'),
        Key::Insert => return tilde(2),
        Key::Delete => return tilde(3),
        Key::PageUp => return tilde(5),
        Key::PageDown => return tilde(6),
        Key::F1 => return ss3('P'),
        Key::F2 => return ss3('Q'),
        Key::F3 => return ss3('R'),
        Key::F4 => return ss3('S'),
        Key::F5 => return tilde(15),
        Key::F6 => return tilde(17),
        Key::F7 => return tilde(18),
        Key::F8 => return tilde(19),
        Key::F9 => return tilde(20),
        Key::F10 => return tilde(21),
        Key::F11 => return tilde(23),
        Key::F12 => return tilde(24),
        Key::Enter => esc(b"\r"),
        Key::Tab if m.shift => b"\x1b[Z".to_vec(),
        Key::Tab => esc(b"\t"),
        Key::Backspace if m.ctrl => esc(&[0x08]),
        Key::Backspace => esc(&[0x7f]),
        Key::Escape => vec![0x1b],
        Key::Space if m.ctrl => esc(&[0]),
        Key::OpenBracket if m.ctrl => vec![0x1b],
        Key::Backslash if m.ctrl => esc(&[0x1c]),
        Key::CloseBracket if m.ctrl => esc(&[0x1d]),
        _ if m.ctrl && !m.shift => {
            // Ctrl+letter → control code (AltGr on Windows is Ctrl+Alt and produces text instead: not here)
            let name = key.name();
            let c = name.chars().next().filter(|c| name.len() == 1 && c.is_ascii_alphabetic())?;
            if m.alt && cfg!(windows) {
                return None;
            }
            esc(&[(c.to_ascii_uppercase() as u8) - b'@'])
        }
        _ if m.alt && !m.ctrl => {
            // Alt+letter / digit → ESC prefix (meta)
            let name = key.name();
            let c = name.chars().next().filter(|c| name.len() == 1 && c.is_ascii_alphanumeric())?;
            let c = if m.shift { c.to_ascii_uppercase() } else { c.to_ascii_lowercase() };
            vec![0x1b, c as u8]
        }
        _ => return None,
    })
}

/// Bracketed paste when the app asked for it; newlines as CR like a real terminal.
pub fn paste_bytes(text: &str, bracketed: bool) -> Vec<u8> {
    let t = text.replace("\r\n", "\r").replace('\n', "\r");
    if bracketed {
        let t = t.replace("\x1b[201~", "");
        format!("\x1b[200~{t}\x1b[201~").into_bytes()
    } else {
        t.into_bytes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const NONE: Modifiers = Modifiers::NONE;
    #[test]
    fn keys() {
        assert_eq!(key_bytes(Key::ArrowUp, NONE, false).unwrap(), b"\x1b[A");
        assert_eq!(key_bytes(Key::ArrowUp, NONE, true).unwrap(), b"\x1bOA");
        assert_eq!(key_bytes(Key::ArrowLeft, Modifiers::CTRL, false).unwrap(), b"\x1b[1;5D");
        assert_eq!(key_bytes(Key::C, Modifiers::CTRL, false).unwrap(), [3]);
        assert_eq!(key_bytes(Key::Enter, NONE, false).unwrap(), b"\r");
        assert_eq!(key_bytes(Key::Backspace, NONE, false).unwrap(), [0x7f]);
        assert_eq!(key_bytes(Key::Tab, Modifiers::SHIFT, false).unwrap(), b"\x1b[Z");
        assert_eq!(key_bytes(Key::Delete, NONE, false).unwrap(), b"\x1b[3~");
        assert_eq!(key_bytes(Key::F5, NONE, false).unwrap(), b"\x1b[15~");
        assert_eq!(key_bytes(Key::B, Modifiers::ALT, false).unwrap(), b"\x1bb");
        assert!(key_bytes(Key::A, NONE, false).is_none(), "plain letters come as text events");
    }
    #[test]
    fn paste() {
        assert_eq!(paste_bytes("a\r\nb\n", false), b"a\rb\r");
        assert_eq!(paste_bytes("x\x1b[201~y", true), b"\x1b[200~xy\x1b[201~");
    }
}
