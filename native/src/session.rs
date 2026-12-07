//! Layout tree + session file. Same JSON shape as the Electron version, so its session can be imported as is.
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::path::{Path, PathBuf};

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Dir {
    Row, // side by side
    Col, // stacked
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(untagged)]
pub enum Node {
    Split { dir: Dir, ratio: f32, a: Box<Node>, b: Box<Node> },
    Leaf(Leaf),
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct Leaf {
    pub pane: String,
    #[serde(default)]
    pub shell: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_cmd: Option<String>,
    /// AI CLI in this pane (same shape as the Electron version): resumed after a restart while running.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ai: Option<Ai>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default, PartialEq)]
pub struct Ai {
    pub cli: String,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub running: bool,
    /// ms since epoch when it started (session files older than this are not its own)
    #[serde(default)]
    pub since: f64,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Tab {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub name: Option<String>,
    pub root: Node,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct Layout {
    #[serde(default)]
    pub active: usize,
    #[serde(default)]
    pub tabs: Vec<Tab>,
    #[serde(default)]
    pub settings: Settings,
    #[serde(default)]
    pub explorer: ExplorerState,
    /// Docker panel on the right (Electron: layout.dockerDock {open, width}; the view settings ride along)
    #[serde(default, rename = "dockerDock")]
    pub docker: DockerDock,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct DockerDock {
    pub open: bool,
    pub width: f32,
    /// auto refresh in ms, 0 = off
    pub interval: u64,
    pub tab: String,
    pub c_filter: String,
    pub c_sort: String,
    pub i_filter: String,
    pub i_sort: String,
}
impl Default for DockerDock {
    fn default() -> Self {
        DockerDock { open: false, width: 400.0, interval: 0, tab: "containers".into(), c_filter: "all".into(), c_sort: "name".into(), i_filter: "all".into(), i_sort: "newest".into() }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(default)]
pub struct ExplorerState {
    pub open: bool,
    pub width: f32,
}
impl Default for ExplorerState {
    fn default() -> Self {
        ExplorerState { open: false, width: 260.0 }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub theme: String,
    pub font_size: f32,
    pub scrollback: usize,
}
impl Default for Settings {
    fn default() -> Self {
        Settings { theme: "night".into(), font_size: 14.0, scrollback: 10_000 }
    }
}

#[derive(Serialize, Deserialize, Default)]
pub struct Session {
    #[serde(default)]
    pub layout: Layout,
    /// Raw terminal output per pane id, replayed on start.
    #[serde(default)]
    pub history: HashMap<String, String>,
}

impl Node {
    pub fn ids(&self) -> Vec<String> {
        let mut v = Vec::new();
        self.walk(&mut |l| v.push(l.pane.clone()));
        v
    }
    pub fn walk(&self, f: &mut dyn FnMut(&Leaf)) {
        match self {
            Node::Leaf(l) => f(l),
            Node::Split { a, b, .. } => {
                a.walk(f);
                b.walk(f);
            }
        }
    }
    pub fn walk_mut(&mut self, f: &mut dyn FnMut(&mut Leaf)) {
        match self {
            Node::Leaf(l) => f(l),
            Node::Split { a, b, .. } => {
                a.walk_mut(f);
                b.walk_mut(f);
            }
        }
    }
    pub fn find(&self, id: &str) -> Option<&Leaf> {
        match self {
            Node::Leaf(l) => (l.pane == id).then_some(l),
            Node::Split { a, b, .. } => a.find(id).or_else(|| b.find(id)),
        }
    }
    pub fn find_mut(&mut self, id: &str) -> Option<&mut Leaf> {
        match self {
            Node::Leaf(l) => (l.pane == id).then_some(l),
            Node::Split { a, b, .. } => match a.find_mut(id) {
                Some(l) => Some(l),
                None => b.find_mut(id),
            },
        }
    }
    /// Swap the places of two leaves (with their names and state).
    pub fn swap(&mut self, x: &str, y: &str) -> bool {
        let (Some(lx), Some(ly)) = (self.find(x).cloned(), self.find(y).cloned()) else { return false };
        self.walk_mut(&mut |l| {
            if l.pane == x {
                *l = ly.clone();
            } else if l.pane == y {
                *l = lx.clone();
            }
        });
        true
    }
    pub fn first(&self) -> &Leaf {
        match self {
            Node::Leaf(l) => l,
            Node::Split { a, .. } => a.first(),
        }
    }
    /// Replace the leaf `id` with a split of it and `new` (new goes right / below).
    pub fn split(&mut self, id: &str, dir: Dir, new: Leaf) -> bool {
        match self {
            Node::Leaf(l) if l.pane == id => {
                let old = std::mem::take(l);
                *self = Node::Split { dir, ratio: 0.5, a: Box::new(Node::Leaf(old)), b: Box::new(Node::Leaf(new)) };
                true
            }
            Node::Leaf(_) => false,
            Node::Split { a, b, .. } => a.split(id, dir, new.clone()) || b.split(id, dir, new),
        }
    }
    /// Remove leaf `id`; its sibling takes the parent's place. None = the tree is now empty.
    pub fn remove(self, id: &str) -> Option<Node> {
        match self {
            Node::Leaf(l) => (l.pane != id).then_some(Node::Leaf(l)),
            Node::Split { dir, ratio, a, b } => match (a.remove(id), b.remove(id)) {
                (Some(a), Some(b)) => Some(Node::Split { dir, ratio, a: Box::new(a), b: Box::new(b) }),
                (Some(x), None) | (None, Some(x)) => Some(x),
                (None, None) => None,
            },
        }
    }
}

pub fn data_dir() -> PathBuf {
    if let Some(d) = std::env::var_os("TERMALL_DATA") {
        return d.into();
    }
    dirs::config_dir().unwrap_or_else(|| ".".into()).join("termall")
}

fn read(path: &Path) -> Option<Session> {
    let s = std::fs::read_to_string(path).ok()?;
    serde_json::from_str(s.trim_start_matches('\u{feff}')).ok()
}

/// Our session, else the backup, else the Electron version's session (import, read only), else empty.
pub fn load(dir: &Path) -> Session {
    let f = dir.join("session.json");
    if let Some(s) = read(&f).or_else(|| read(&f.with_extension("json.bak"))) {
        return s;
    }
    if std::env::var_os("TERMALL_DATA").is_none() {
        if let Some(old) = dirs::config_dir().map(|c| c.join("terminal-app").join("session.json")) {
            if let Some(mut s) = read(&old) {
                s.layout.settings = Settings::default(); // settings shapes differ; keep only layout + history
                return s;
            }
        }
    }
    Session::default()
}

/// tmp + rename: a crash mid-write never leaves a half-written session.json.
pub fn save(dir: &Path, s: &Session) -> std::io::Result<()> {
    std::fs::create_dir_all(dir)?;
    let f = dir.join("session.json");
    let tmp = f.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_vec(s)?)?;
    if f.exists() {
        let _ = std::fs::copy(&f, f.with_extension("json.bak"));
    }
    std::fs::rename(tmp, f)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_electron_session_shape() {
        let json = r#"{"layout":{"active":0,"tabs":[{"name":"proj","root":{"dir":"row","ratio":0.34,
            "a":{"pane":"b","shell":"bash","cwd":"/app","lastCmd":"ls","ai":{"cli":"claude"}},
            "b":{"pane":"z","shell":"zsh","cwd":"/tmp"}}}],"settings":{"theme":"mono","fontSize":15,"cursorBlink":true}},
            "history":{"b":"hello"},"bounds":{"x":1}}"#;
        let s: Session = serde_json::from_str(json).unwrap();
        assert_eq!(s.layout.tabs[0].root.ids(), vec!["b", "z"]);
        assert_eq!(s.layout.tabs[0].root.find("b").unwrap().last_cmd.as_deref(), Some("ls"));
        assert_eq!(s.layout.settings.theme, "mono");
        assert_eq!(s.layout.settings.font_size, 15.0);
        assert_eq!(s.history["b"], "hello");
    }

    #[test]
    fn swap_leaves() {
        let leaf = |id: &str, cwd: &str| Leaf { pane: id.into(), cwd: Some(cwd.into()), ..Default::default() };
        let mut n = Node::Leaf(leaf("a", "/a"));
        n.split("a", Dir::Row, leaf("b", "/b"));
        n.split("b", Dir::Col, leaf("c", "/c"));
        assert!(n.swap("a", "c"));
        assert_eq!(n.ids(), vec!["c", "b", "a"]);
        assert_eq!(n.find("a").unwrap().cwd.as_deref(), Some("/a"), "the leaf moves with its state");
        assert!(!n.swap("a", "missing"));
        assert_eq!(n.ids(), vec!["c", "b", "a"]);
    }

    #[test]
    fn split_and_remove() {
        let leaf = |id: &str| Leaf { pane: id.into(), ..Default::default() };
        let mut n = Node::Leaf(leaf("a"));
        assert!(n.split("a", Dir::Row, leaf("b")));
        assert!(n.split("b", Dir::Col, leaf("c")));
        assert_eq!(n.ids(), vec!["a", "b", "c"]);
        let n = n.remove("b").unwrap();
        assert_eq!(n.ids(), vec!["a", "c"]);
        let n = n.remove("a").unwrap();
        assert!(matches!(n, Node::Leaf(ref l) if l.pane == "c"));
        assert!(n.remove("c").is_none());
    }

    #[test]
    fn save_load_roundtrip() {
        let dir = std::env::temp_dir().join(format!("termall-test-{}", std::process::id()));
        let mut s = Session::default();
        s.layout.tabs.push(Tab { name: None, root: Node::Leaf(Leaf { pane: "x".into(), shell: "cmd".into(), ..Default::default() }) });
        s.history.insert("x".into(), "out".into());
        save(&dir, &s).unwrap();
        save(&dir, &s).unwrap(); // second save makes the .bak
        let l = load(&dir);
        assert_eq!(l.layout.tabs[0].root.ids(), vec!["x"]);
        assert!(dir.join("session.json.bak").exists());
        std::fs::remove_dir_all(dir).unwrap();
    }
}
