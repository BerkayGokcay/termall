#![windows_subsystem = "windows"] // never a console window (also in debug builds: tests must not pop up anything)

mod aisessions;
mod app;
mod control;
mod docker;
mod dockerpanel;
mod explorer;
mod palette;
mod sys;
mod fonts;
mod pane;
mod session;
mod shells;
mod termview;
mod theme;

use eframe::egui;

fn icon() -> egui::IconData {
    let dec = png::Decoder::new(std::io::Cursor::new(include_bytes!("../assets/icon.png")));
    let mut r = dec.read_info().expect("icon");
    let mut buf = vec![0; r.output_buffer_size().expect("icon size")];
    let info = r.next_frame(&mut buf).expect("icon frame");
    buf.truncate(info.buffer_size());
    egui::IconData { rgba: buf, width: info.width, height: info.height }
}

fn main() -> eframe::Result {
    // TERMALL_HEADLESS=1 (automated tests): off-screen, no taskbar button, never takes focus.
    let headless = std::env::var_os("TERMALL_HEADLESS").is_some();
    let mut vp = egui::ViewportBuilder::default()
        .with_title("TermAll")
        .with_app_id("termall")
        .with_icon(icon())
        .with_inner_size([1200.0, 760.0])
        .with_min_inner_size([480.0, 300.0]);
    if headless {
        vp = vp.with_taskbar(false).with_active(false);
        // Windows: off-screen so it never covers anything. Not on X11: it stops redrawing off-screen windows
        // (tests there run under Xvfb, which is invisible anyway).
        if cfg!(windows) {
            vp = vp.with_position([-20000.0, -20000.0]);
        }
    }
    let options = eframe::NativeOptions {
        viewport: vp,
        persist_window: !headless,
        renderer: eframe::Renderer::Glow,
        ..Default::default()
    };
    let r = eframe::run_native("TermAll", options, Box::new(|cc| Ok(Box::new(app::App::new(cc)))));
    if let Err(e) = &r {
        // e.g. no OpenGL 2 driver (some VMs / remote desktops): leave a reason behind
        let dir = session::data_dir();
        let _ = std::fs::create_dir_all(&dir);
        app::log(&dir, &format!("start: {e}"));
    }
    r
}
