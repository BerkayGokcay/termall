//! System fonts: a good monospace for terminals (Cascadia / Consolas / DejaVu…) and the UI font, with egui's bundled
//! fonts kept as fallbacks (box drawing, symbols, emoji).
use eframe::egui::{self, FontData, FontDefinitions, FontFamily};
use std::sync::Arc;

#[cfg(windows)]
const MONO: &[&str] = &[r"C:\Windows\Fonts\CascadiaMono.ttf", r"C:\Windows\Fonts\consola.ttf"];
#[cfg(not(windows))]
const MONO: &[&str] = &[
    "/usr/share/fonts/truetype/dejavu/DejaVuSansMono.ttf",
    "/usr/share/fonts/TTF/DejaVuSansMono.ttf",
    "/usr/share/fonts/truetype/noto/NotoSansMono-Regular.ttf",
    "/usr/share/fonts/truetype/liberation/LiberationMono-Regular.ttf",
];
#[cfg(windows)]
const UI: &[&str] = &[r"C:\Windows\Fonts\segoeui.ttf"];
#[cfg(not(windows))]
const UI: &[&str] = &["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/usr/share/fonts/TTF/DejaVuSans.ttf"];
/// Fallback for symbols missing from the mono font (arrows, box drawing, braille spinners used by CLIs).
#[cfg(windows)]
const SYMBOLS: &[&str] = &[r"C:\Windows\Fonts\seguisym.ttf"];
#[cfg(not(windows))]
const SYMBOLS: &[&str] = &["/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf"];

fn first(paths: &[&str]) -> Option<Vec<u8>> {
    paths.iter().find_map(|p| std::fs::read(p).ok())
}

pub fn install(ctx: &egui::Context) {
    let mut fonts = FontDefinitions::default();
    let mut add = |name: &str, family: FontFamily, data: Option<Vec<u8>>, front: bool| {
        if let Some(d) = data {
            fonts.font_data.insert(name.into(), Arc::new(FontData::from_owned(d)));
            let list = fonts.families.entry(family).or_default();
            if front { list.insert(0, name.into()) } else { list.push(name.into()) }
        }
    };
    add("mono", FontFamily::Monospace, first(MONO), true);
    add("ui", FontFamily::Proportional, first(UI), true);
    let sym = first(SYMBOLS);
    add("sym", FontFamily::Monospace, sym.clone(), false);
    add("sym", FontFamily::Proportional, sym, false);
    ctx.set_fonts(fonts);
}
