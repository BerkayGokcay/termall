//! OS integration: system file manager, editor, path resolution. Programs are started directly, never via a shell,
//! and files are never "opened with the default app" (on Windows that runs .bat/.js/.vbs…).
use std::path::{Path, PathBuf};
use std::process::Command;

/// Show a folder in Explorer / the file manager. Folders only.
pub fn show_dir(dir: &Path) -> bool {
    if !dir.is_dir() {
        return false;
    }
    #[cfg(windows)]
    let r = Command::new("explorer.exe").arg(dir).spawn();
    #[cfg(not(windows))]
    let r = Command::new("xdg-open").arg(dir).spawn();
    r.is_ok()
}

/// Show a file selected in its folder (Linux: just opens the folder).
pub fn reveal(path: &Path) -> bool {
    if path.is_dir() {
        return show_dir(path);
    }
    #[cfg(windows)]
    {
        let mut arg = std::ffi::OsString::from("/select,");
        arg.push(path);
        Command::new("explorer.exe").arg(arg).spawn().is_ok()
    }
    #[cfg(not(windows))]
    {
        path.parent().is_some_and(show_dir)
    }
}

fn find_on_path(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|d| d.join(exe)).find(|f| f.is_file())
}

pub fn vscode() -> Option<PathBuf> {
    #[cfg(windows)]
    {
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).map(|d| d.join(r"Programs\Microsoft VS Code\Code.exe"));
        let pf = std::env::var_os("ProgramFiles").map(PathBuf::from).map(|d| d.join(r"Microsoft VS Code\Code.exe"));
        [local, pf].into_iter().flatten().find(|f| f.is_file())
    }
    #[cfg(not(windows))]
    {
        find_on_path("code").or_else(|| find_on_path("codium"))
    }
}

/// Files: open in VS Code if installed, else reveal them. Returns what happened.
pub fn open_file(file: &Path) -> &'static str {
    if !file.is_file() {
        return "missing";
    }
    match vscode() {
        Some(code) if Command::new(&code).arg("-g").arg(file).spawn().is_ok() => "vscode",
        _ => {
            reveal(file);
            "revealed"
        }
    }
}

/// Address bar input → folder to show (a file → its folder), or None if it doesn't exist.
/// Accepts quotes, file:// URLs, ~, %VAR%, $VAR / ${VAR}, and paths relative to `base`.
pub fn resolve(input: &str, base: &Path) -> Option<PathBuf> {
    let mut p = input.trim().to_string();
    for q in ['"', '\''] {
        if p.len() >= 2 && p.starts_with(q) && p.ends_with(q) {
            p = p[1..p.len() - 1].to_string();
        }
    }
    if p.is_empty() {
        return None;
    }
    if let Some(rest) = p.strip_prefix("file://").or_else(|| p.strip_prefix("FILE://")) {
        let rest = percent_decode(rest);
        // file:///C:/x → C:/x ; file:///home/u → /home/u
        p = if rest.len() > 3 && rest.starts_with('/') && rest.as_bytes()[2] == b':' { rest[1..].to_string() } else { rest };
    }
    if p == "~" || p.starts_with("~/") || p.starts_with("~\\") {
        p = format!("{}{}", dirs::home_dir()?.display(), &p[1..]);
    }
    p = expand_vars(&p);
    let path = Path::new(&p);
    let full = if path.is_absolute() { path.to_path_buf() } else { base.join(path) };
    let meta = std::fs::metadata(&full).ok()?;
    let full = full.canonicalize().map(strip_verbatim).unwrap_or(full);
    if meta.is_dir() { Some(full) } else { full.parent().map(Path::to_path_buf) }
}

/// canonicalize() on Windows gives \\?\C:\…; show the normal form.
fn strip_verbatim(p: PathBuf) -> PathBuf {
    let s = p.to_string_lossy();
    match s.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC") => PathBuf::from(rest),
        _ => p,
    }
}

fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            if let Ok(v) = u8::from_str_radix(&s[i + 1..i + 3], 16) {
                out.push(v);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// %VAR% and $VAR / ${VAR}; unknown variables stay as written.
fn expand_vars(s: &str) -> String {
    let mut out = String::new();
    let c: Vec<char> = s.chars().collect();
    let mut i = 0;
    while i < c.len() {
        if c[i] == '%' {
            if let Some(j) = c[i + 1..].iter().position(|&x| x == '%') {
                let name: String = c[i + 1..i + 1 + j].iter().collect();
                if !name.is_empty() && !name.contains(char::is_whitespace) {
                    if let Ok(v) = std::env::var(&name) {
                        out.push_str(&v);
                        i += j + 2;
                        continue;
                    }
                }
            }
        } else if c[i] == '$' {
            let (name, len) = if c.get(i + 1) == Some(&'{') {
                match c[i + 2..].iter().position(|&x| x == '}') {
                    Some(j) => (c[i + 2..i + 2 + j].iter().collect::<String>(), j + 3),
                    None => (String::new(), 0),
                }
            } else {
                let n: String = c[i + 1..].iter().take_while(|x| x.is_alphanumeric() || **x == '_').collect();
                let l = n.chars().count() + 1;
                (n, l)
            };
            if !name.is_empty() {
                if let Ok(v) = std::env::var(&name) {
                    out.push_str(&v);
                    i += len;
                    continue;
                }
            }
        }
        out.push(c[i]);
        i += 1;
    }
    out
}

/// Shell-specific `cd`, quoted so spaces, quotes and $ in paths are safe.
pub fn cd_line(shell: &str, p: &str) -> String {
    match shell {
        "cmd" => format!("cd /d \"{p}\"\r"),
        "powershell" | "pwsh" => format!("Set-Location -LiteralPath '{}'\r", p.replace('\'', "''")),
        "fish" => format!("cd '{}'\r", p.replace('\\', "\\\\").replace('\'', "\\'")),
        _ => format!("cd '{}'\r", p.replace('\'', "'\\''")),
    }
}

/// Folder name for titles.
pub fn folder(cwd: Option<&str>) -> String {
    cwd.map(|c| {
        let t = c.trim_end_matches(['/', '\\']);
        t.rsplit(['/', '\\']).next().filter(|s| !s.is_empty()).unwrap_or(c).to_string()
    })
    .unwrap_or_else(|| "~".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_paths() {
        let tmp = std::env::temp_dir().join(format!("termall-res-{}", std::process::id()));
        let sub = tmp.join("alt klasör");
        std::fs::create_dir_all(&sub).unwrap();
        std::fs::write(tmp.join("not.txt"), "x").unwrap();
        let canon = |p: &Path| strip_verbatim(p.canonicalize().unwrap());
        assert_eq!(resolve(&tmp.display().to_string(), Path::new("/")), Some(canon(&tmp)));
        assert_eq!(resolve(&format!("\"{}\"", tmp.join("not.txt").display()), Path::new("/")), Some(canon(&tmp)), "file → its folder");
        assert_eq!(resolve("alt klasör", &tmp), Some(canon(&sub)), "relative");
        assert_eq!(resolve("~", &tmp), Some(canon(&dirs::home_dir().unwrap())));
        assert_eq!(resolve("", &tmp), None);
        assert_eq!(resolve("böyle/bir/yer/yok", &tmp), None);
        unsafe { std::env::set_var("TERMALL_T_DIR", &tmp) };
        assert_eq!(resolve("%TERMALL_T_DIR%", Path::new("/")), Some(canon(&tmp)));
        assert_eq!(resolve("$TERMALL_T_DIR/alt klasör", Path::new("/")), Some(canon(&sub)));
        assert_eq!(resolve("${TERMALL_T_DIR}", Path::new("/")), Some(canon(&tmp)));
        std::fs::remove_dir_all(&tmp).unwrap();
    }

    #[test]
    fn vars_and_decode() {
        assert_eq!(expand_vars("%NOPE_X%/a"), "%NOPE_X%/a");
        assert_eq!(expand_vars("100%"), "100%");
        assert_eq!(percent_decode("a%20b%C3%A7"), "a bç");
    }

    #[test]
    fn cd_quoting() {
        assert_eq!(cd_line("pwsh", r"C:\it's"), "Set-Location -LiteralPath 'C:\\it''s'\r");
        assert_eq!(cd_line("cmd", r"C:\a b"), "cd /d \"C:\\a b\"\r");
        assert_eq!(cd_line("bash", "/a'b $x"), "cd '/a'\\''b $x'\r");
        assert_eq!(folder(Some(r"C:\Users\x\")), "x");
        assert_eq!(folder(Some("/")), "/");
    }
}
