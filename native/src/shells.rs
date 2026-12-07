//! Shells and their integration scripts. Every shell reports its cwd with OSC 9;9 (same as Windows Terminal) on each
//! prompt, and the command line as OSC 7701;<base64> right before it runs — identical to the Electron version.
use base64::Engine;
use std::path::{Path, PathBuf};

pub struct Shell {
    pub id: &'static str,
    pub label: &'static str,
    pub program: PathBuf,
    pub args: Vec<String>,
    pub env: Vec<(String, String)>,
}

fn find_on_path(exe: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).map(|d| d.join(exe)).find(|f| f.is_file())
}

#[cfg(windows)]
const PS_INIT: &str = r#"
$global:__tp = $function:prompt
function global:prompt { $p = & $global:__tp; "$([char]27)]9;9;`"$($executionContext.SessionState.Path.CurrentLocation.ProviderPath)`"$([char]27)\" + $p }
if (Get-Module PSReadLine) {
  Set-PSReadLineKeyHandler -Key Enter -ScriptBlock {
    $l = $null; $c = $null
    [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$l, [ref]$c)
    if ($l.Trim()) { [Console]::Write("$([char]27)]7701;$([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($l)))$([char]7)") }
    [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
  }
}"#;

#[cfg(windows)]
pub fn available(_data_dir: &Path) -> Vec<Shell> {
    let utf16: Vec<u8> = PS_INIT.encode_utf16().flat_map(|u| u.to_le_bytes()).collect();
    let ps_args = vec![
        "-NoLogo".into(),
        "-NoExit".into(),
        "-EncodedCommand".into(),
        base64::engine::general_purpose::STANDARD.encode(utf16),
    ];
    let mut v = Vec::new();
    if let Some(p) = find_on_path("pwsh.exe") {
        v.push(Shell { id: "pwsh", label: "PowerShell 7", program: p, args: ps_args.clone(), env: vec![] });
    }
    v.push(Shell { id: "powershell", label: "Windows PowerShell", program: "powershell.exe".into(), args: ps_args, env: vec![] });
    v.push(Shell {
        id: "cmd",
        label: "Komut İstemi",
        program: "cmd.exe".into(),
        args: vec![],
        env: vec![("PROMPT".into(), "$e]9;9;$P$e\\$P$G".into())],
    });
    let git_bash = PathBuf::from(r"C:\Program Files\Git\bin\bash.exe");
    if git_bash.is_file() {
        v.push(Shell {
            id: "bash",
            label: "Git Bash",
            program: git_bash,
            args: vec!["--login".into(), "-i".into()],
            env: vec![("PROMPT_COMMAND".into(), r#"printf "\e]9;9;%s\a" "$(cygpath -w "$PWD")""#.into())],
        });
    }
    v
}

#[cfg(not(windows))]
const BASH_RC: &str = r#"[ -f ~/.bashrc ] && . ~/.bashrc
__tp_b64() { printf %s "$1" | base64 | tr -d '\n'; }
__tp_prompt() { printf '\e]9;9;%s\a' "$PWD"; __tp_ready=1; }
__tp_preexec() {
  [ -n "$__tp_ready" ] && [ "$BASH_COMMAND" != __tp_prompt ] && [ -z "$COMP_LINE" ] || return 0
  __tp_ready=
  printf '\e]7701;%s\a' "$(__tp_b64 "$(HISTTIMEFORMAT= history 1 | sed 's/^ *[0-9]* *//')")"
}
trap '__tp_preexec' DEBUG
PROMPT_COMMAND="${PROMPT_COMMAND:+$PROMPT_COMMAND;}__tp_prompt"
"#;
#[cfg(not(windows))]
const ZSH_ENV: &str = "[ -f \"$HOME/.zshenv\" ] && . \"$HOME/.zshenv\"\n";
#[cfg(not(windows))]
const ZSH_RC: &str = r#"ZDOTDIR="$HOME"
[ -f "$HOME/.zshrc" ] && . "$HOME/.zshrc"
autoload -Uz add-zsh-hook
__tp_precmd() { printf '\e]9;9;%s\a' "$PWD" }
__tp_preexec() { printf '\e]7701;%s\a' "$(printf %s "$1" | base64 | tr -d '\n')" }
add-zsh-hook precmd __tp_precmd
add-zsh-hook preexec __tp_preexec
"#;
#[cfg(not(windows))]
const FISH_INIT: &str = r#"function __tp_prompt --on-event fish_prompt; printf '\e]9;9;%s\a' $PWD; end
function __tp_preexec --on-event fish_preexec; printf '\e]7701;%s\a' (printf %s $argv | base64 | tr -d '\n'); end"#;

#[cfg(not(windows))]
pub fn available(data_dir: &Path) -> Vec<Shell> {
    let sh_dir = data_dir.join("shell");
    let zdot = sh_dir.join("zsh");
    let _ = std::fs::create_dir_all(&zdot);
    let _ = std::fs::write(sh_dir.join("bashrc"), BASH_RC);
    let _ = std::fs::write(zdot.join(".zshenv"), ZSH_ENV);
    let _ = std::fs::write(zdot.join(".zshrc"), ZSH_RC);
    let mut v = Vec::new();
    if let Some(p) = find_on_path("bash") {
        let rc = sh_dir.join("bashrc").to_string_lossy().into_owned();
        v.push(Shell { id: "bash", label: "Bash", program: p, args: vec!["--rcfile".into(), rc, "-i".into()], env: vec![] });
    }
    if let Some(p) = find_on_path("zsh") {
        let z = zdot.to_string_lossy().into_owned();
        v.push(Shell { id: "zsh", label: "Zsh", program: p, args: vec!["-i".into()], env: vec![("ZDOTDIR".into(), z)] });
    }
    if let Some(p) = find_on_path("fish") {
        v.push(Shell { id: "fish", label: "Fish", program: p, args: vec!["--init-command".into(), FISH_INIT.into()], env: vec![] });
    }
    if Path::new("/bin/sh").exists() {
        v.push(Shell { id: "sh", label: "sh", program: "/bin/sh".into(), args: vec!["-i".into()], env: vec![] });
    }
    // The user's login shell first.
    let user = std::env::var("SHELL").ok().and_then(|s| Path::new(&s).file_name().map(|f| f.to_string_lossy().into_owned()));
    if let Some(u) = user {
        v.sort_by_key(|s| s.id != u);
    }
    v
}
