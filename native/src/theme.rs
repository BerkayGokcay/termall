//! The six themes of the Electron version (assets/themes.json is exported from themes.js).
use eframe::egui::Color32;
use serde::Deserialize;
use std::collections::HashMap;

#[derive(Deserialize)]
struct Raw {
    id: String,
    name: String,
    ui: HashMap<String, String>,
    term: HashMap<String, String>,
}

#[derive(Clone)]
pub struct Theme {
    pub id: String,
    pub name: String,
    pub bg_base: Color32,
    pub bg_sidebar: Color32,
    pub bg_pane: Color32,
    pub bg_head: Color32,
    pub bg_head_focused: Color32,
    pub bg_hover: Color32,
    pub border: Color32,
    pub accent: Color32,
    pub accent_soft: Color32,
    pub text_bright: Color32,
    pub text: Color32,
    pub text_secondary: Color32,
    pub text_muted: Color32,
    pub danger: Color32,
    pub branch: Color32,
    pub attention: Color32,
    pub fg: Color32,
    pub bg: Color32,
    pub cursor: Color32,
    pub selection: Color32,
    /// ANSI 0–15
    pub ansi: [Color32; 16],
}

/// "#rrggbb", "#rgb" or "rgba(r, g, b, a)".
pub fn parse_color(s: &str) -> Option<Color32> {
    let s = s.trim();
    if let Some(h) = s.strip_prefix('#') {
        let h = if h.len() == 3 { h.chars().flat_map(|c| [c, c]).collect() } else { h.to_string() };
        let v = u32::from_str_radix(h.get(..6)?, 16).ok()?;
        return Some(Color32::from_rgb((v >> 16) as u8, (v >> 8) as u8, v as u8));
    }
    let inner = s.strip_prefix("rgba(").or_else(|| s.strip_prefix("rgb("))?.strip_suffix(')')?;
    let p: Vec<f32> = inner.split(',').filter_map(|x| x.trim().parse().ok()).collect();
    let a = p.get(3).copied().unwrap_or(1.0);
    Some(Color32::from_rgba_unmultiplied(*p.first()? as u8, *p.get(1)? as u8, *p.get(2)? as u8, (a * 255.0) as u8))
}

pub fn all() -> Vec<Theme> {
    let raw: Vec<Raw> = serde_json::from_str(include_str!("../assets/themes.json")).expect("themes.json");
    raw.into_iter()
        .map(|r| {
            let u = |k: &str| r.ui.get(k).and_then(|c| parse_color(c)).unwrap_or(Color32::GRAY);
            let t = |k: &str| r.term.get(k).and_then(|c| parse_color(c)).unwrap_or(Color32::GRAY);
            let names = [
                "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white", "brightBlack", "brightRed", "brightGreen",
                "brightYellow", "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
            ];
            Theme {
                id: r.id,
                name: r.name,
                bg_base: u("bg-base"),
                bg_sidebar: u("bg-sidebar"),
                bg_pane: u("bg-pane"),
                bg_head: u("bg-head"),
                bg_head_focused: u("bg-head-focused"),
                bg_hover: u("bg-hover"),
                border: u("border"),
                accent: u("accent"),
                accent_soft: u("accent-soft"),
                text_bright: u("text-bright"),
                text: u("text-primary"),
                text_secondary: u("text-secondary"),
                text_muted: u("text-muted"),
                danger: u("danger"),
                branch: u("branch"),
                attention: u("attention"),
                fg: t("foreground"),
                bg: t("background"),
                cursor: t("cursor"),
                selection: t("selectionBackground"),
                ansi: names.map(t),
            }
        })
        .collect()
}

/// xterm 256-color palette entry (16–255; 0–15 come from the theme).
pub fn indexed(theme: &Theme, i: u8) -> Color32 {
    match i {
        0..=15 => theme.ansi[i as usize],
        16..=231 => {
            let i = i - 16;
            let c = |v: u8| if v == 0 { 0 } else { 55 + v * 40 };
            Color32::from_rgb(c(i / 36), c((i / 6) % 6), c(i % 6))
        }
        _ => {
            let g = 8 + (i - 232) * 10;
            Color32::from_rgb(g, g, g)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn colors_and_themes() {
        assert_eq!(parse_color("#5b9cf6"), Some(Color32::from_rgb(0x5b, 0x9c, 0xf6)));
        assert_eq!(parse_color("#fff"), Some(Color32::WHITE));
        assert_eq!(parse_color("rgba(91, 156, 246, 0.30)").unwrap().a(), 76);
        assert!(parse_color("nope").is_none());
        let t = all();
        assert_eq!(t.iter().map(|t| t.id.as_str()).collect::<Vec<_>>(), ["night", "mono", "minimal", "ocean", "warm", "light"]);
        assert_eq!(indexed(&t[0], 196), Color32::from_rgb(255, 0, 0));
        assert_eq!(indexed(&t[0], 232), Color32::from_rgb(8, 8, 8));
    }
}
