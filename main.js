const { app, BrowserWindow, ipcMain, Menu, Notification, screen, shell, clipboard } = require('electron');
const pty = require('@lydell/node-pty');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tree = require('./tree');
const theme = require('./theme');
const themes = require('./themes');
const sessions = require('./sessions');

// Same folder for `npm start` and the packaged exe (whose productName would otherwise make it %APPDATA%\BTerm).
// Kept as "terminal-app" after the rename to BTerm so existing sessions carry over.
// TERMINAL_APP_DATA: separate profile (tests) so it never touches the real session.
app.setPath('userData', process.env.TERMINAL_APP_DATA || path.join(app.getPath('appData'), 'terminal-app'));

// Two instances would spawn the same panes and fight over session.json. The lock is per userData, so set it first.
if (!app.requestSingleInstanceLock()) app.exit(0);

const DIR = app.getPath('userData');
const FILE = path.join(DIR, 'session.json');
const MAX_BUF = 200_000; // chars of output kept per pane (crash reattach + restore after reboot)
const ptys = new Map(); // pane id -> { p, buf }
const closedBufs = new Map(); // pane id -> scrollback of recently closed panes
let win, dirty = false, saveTimer;
let state = load();
state.history ??= {};

// Linux/macOS shutdown and logout send SIGTERM/SIGHUP: quit through the normal path so the session is saved.
for (const sig of ['SIGTERM', 'SIGHUP']) process.on(sig, () => app.quit());
process.on('uncaughtException', e => fs.appendFileSync(path.join(DIR, 'error.log'), `${new Date().toISOString()} ${e.stack}\n`));

function load() {
  for (const f of [FILE, FILE + '.bak']) {
    try { return JSON.parse(fs.readFileSync(f, 'utf8').replace(/^﻿/, '')); } catch {} // BOM: hand-edited in Notepad/PS
  }
  return {};
}

function save() {
  clearTimeout(saveTimer);
  const history = {};
  for (const tab of state.layout?.tabs ?? []) for (const id of tree.ids(tab.root)) {
    const h = ptys.get(id)?.buf ?? state.history[id];
    if (h) history[id] = h;
  }
  state.history = history;
  if (win && !win.isDestroyed()) Object.assign(state, { bounds: win.getNormalBounds(), maximized: win.isMaximized() });
  try {
    // tmp + rename: a crash or power cut mid-write never leaves a half-written session.json
    fs.writeFileSync(FILE + '.tmp', JSON.stringify(state));
    if (fs.existsSync(FILE)) fs.copyFileSync(FILE, FILE + '.bak');
    fs.renameSync(FILE + '.tmp', FILE);
  } catch (e) {
    fs.appendFileSync(path.join(DIR, 'error.log'), `${new Date().toISOString()} save: ${e.stack}\n`);
  }
}
const saveSoon = () => { clearTimeout(saveTimer); saveTimer = setTimeout(save, 500); };

// --- shells ---------------------------------------------------------------
// Each shell reports its cwd with OSC 9;9 (same as Windows Terminal) so we can reopen panes there,
// and the command line with OSC 7701;<base64> right before it runs.
const IS_WIN = process.platform === 'win32';
const findOnPath = exe => (process.env.PATH || '').split(path.delimiter).map(d => d && path.join(d, exe)).find(f => f && fs.existsSync(f));
const onPath = exe => !!findOnPath(exe);
const GIT_BASH = 'C:\\Program Files\\Git\\bin\\bash.exe';

// POSIX shells: same two OSCs from bash (rcfile: DEBUG trap + PROMPT_COMMAND), zsh (ZDOTDIR: preexec/precmd)
// and fish (events). The user's own rc files are loaded first.
const SH_DIR = path.join(DIR, 'shell');
const BASH_RC = `[ -f ~/.bashrc ] && . ~/.bashrc
__tp_b64() { printf %s "$1" | base64 | tr -d '\\n'; }
__tp_prompt() { printf '\\e]9;9;%s\\a' "$PWD"; __tp_ready=1; }
__tp_preexec() {
  [ -n "$__tp_ready" ] && [ "$BASH_COMMAND" != __tp_prompt ] && [ -z "$COMP_LINE" ] || return 0
  __tp_ready=
  printf '\\e]7701;%s\\a' "$(__tp_b64 "$(HISTTIMEFORMAT= history 1 | sed 's/^ *[0-9]* *//')")"
}
trap '__tp_preexec' DEBUG
PROMPT_COMMAND="\${PROMPT_COMMAND:+$PROMPT_COMMAND;}__tp_prompt"
`;
const ZSH_ENV = '[ -f "$HOME/.zshenv" ] && . "$HOME/.zshenv"\n';
const ZSH_RC = `ZDOTDIR="$HOME"
[ -f "$HOME/.zshrc" ] && . "$HOME/.zshrc"
autoload -Uz add-zsh-hook
__tp_precmd() { printf '\\e]9;9;%s\\a' "$PWD" }
__tp_preexec() { printf '\\e]7701;%s\\a' "$(printf %s "$1" | base64 | tr -d '\\n')" }
add-zsh-hook precmd __tp_precmd
add-zsh-hook preexec __tp_preexec
`;
const FISH_INIT = `function __tp_prompt --on-event fish_prompt; printf '\\e]9;9;%s\\a' $PWD; end
function __tp_preexec --on-event fish_preexec; printf '\\e]7701;%s\\a' (printf %s $argv | base64 | tr -d '\\n'); end`;
if (!IS_WIN) {
  fs.mkdirSync(path.join(SH_DIR, 'zsh'), { recursive: true });
  fs.writeFileSync(path.join(SH_DIR, 'bashrc'), BASH_RC);
  fs.writeFileSync(path.join(SH_DIR, 'zsh', '.zshenv'), ZSH_ENV);
  fs.writeFileSync(path.join(SH_DIR, 'zsh', '.zshrc'), ZSH_RC);
}
// Prompt -> OSC 9;9 <cwd> (also means "previous command finished").
// Enter  -> OSC 7701;<base64 command line> just before it runs, so panes can show it and spot AI CLIs.
const PS_INIT = Buffer.from(`
$global:__tp = $function:prompt
function global:prompt { $p = & $global:__tp; "$([char]27)]9;9;\`"$($executionContext.SessionState.Path.CurrentLocation.ProviderPath)\`"$([char]27)\\" + $p }
if (Get-Module PSReadLine) {
  Set-PSReadLineKeyHandler -Key Enter -ScriptBlock {
    $l = $null; $c = $null
    [Microsoft.PowerShell.PSConsoleReadLine]::GetBufferState([ref]$l, [ref]$c)
    if ($l.Trim()) { [Console]::Write("$([char]27)]7701;$([Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($l)))$([char]7)") }
    [Microsoft.PowerShell.PSConsoleReadLine]::AcceptLine()
  }
}`, 'utf16le').toString('base64');
const psArgs = ['-NoLogo', '-NoExit', '-EncodedCommand', PS_INIT];
const SHELLS = IS_WIN ? {
  pwsh: { label: 'PowerShell 7', file: 'pwsh.exe', args: psArgs, ok: onPath('pwsh.exe') },
  powershell: { label: 'Windows PowerShell', file: 'powershell.exe', args: psArgs, ok: true },
  cmd: { label: 'Komut İstemi', file: 'cmd.exe', args: [], env: { PROMPT: '$e]9;9;$P$e\\$P$G' }, ok: true },
  bash: {
    label: 'Git Bash', file: GIT_BASH, args: ['--login', '-i'], ok: fs.existsSync(GIT_BASH),
    env: { PROMPT_COMMAND: 'printf "\\e]9;9;%s\\a" "$(cygpath -w "$PWD")"' },
  },
} : {
  bash: { label: 'Bash', file: findOnPath('bash') || '/bin/bash', args: ['--rcfile', path.join(SH_DIR, 'bashrc'), '-i'], ok: onPath('bash') },
  zsh: { label: 'Zsh', file: findOnPath('zsh'), args: ['-i'], env: { ZDOTDIR: path.join(SH_DIR, 'zsh') }, ok: onPath('zsh') },
  fish: { label: 'Fish', file: findOnPath('fish'), args: ['--init-command', FISH_INIT], ok: onPath('fish') },
  sh: { label: 'sh', file: '/bin/sh', args: ['-i'], ok: fs.existsSync('/bin/sh') }, // no integration, last resort
};
// The user's login shell ($SHELL) comes first on Linux/macOS.
const userShell = IS_WIN ? null : path.basename(process.env.SHELL || '');
const available = Object.keys(SHELLS).filter(k => SHELLS[k].ok).sort((a, b) => (b === userShell) - (a === userShell));

function spawnShell(shell, cwd, cols, rows) {
  const s = SHELLS[shell]?.ok ? SHELLS[shell] : SHELLS[available[0]];
  if (!cwd || !fs.existsSync(cwd)) cwd = os.homedir();
  const env = { ...process.env, ...s.env };
  // Started from a launcher/systemd without a UTF-8 locale, shells mangle non-ASCII input (ç → ?). xterm.js is UTF-8.
  if (!IS_WIN && !/utf-?8/i.test(env.LC_ALL || env.LC_CTYPE || env.LANG || '')) env.LC_CTYPE = 'C.UTF-8';
  return pty.spawn(s.file, s.args, { name: 'xterm-256color', cwd, cols, rows, env });
}

const send = (...args) => win && !win.isDestroyed() && win.webContents.send(...args);

// --- IPC ------------------------------------------------------------------
ipcMain.handle('state:get', () => ({
  layout: state.layout,
  home: os.homedir(),
  defaultShell: available[0],
  shells: Object.fromEntries(available.map(id => [id, SHELLS[id].label])),
}));
ipcMain.on('state:set', (_e, layout) => { state.layout = layout; saveSoon(); });

// Spawns the pane's shell, or reattaches if it is still running (renderer reloaded after a crash).
ipcMain.handle('pty:spawn', (_e, { id, shell, cwd, cols, rows }) => {
  let t = ptys.get(id);
  if (t) {
    try { t.p.resize(cols, rows); } catch {}
    return { buf: t.buf };
  }
  let p;
  try { p = spawnShell(shell, cwd, cols, rows); } catch (e) { return { error: String(e.message || e) }; }
  const old = state.history[id] ?? closedBufs.get(id);
  closedBufs.delete(id);
  t = { p, buf: old ? old + '\r\n\x1b[0m\x1b[90m── önceki oturum ──\x1b[0m\r\n' : '', out: '', timer: null };
  ptys.set(id, t);
  // ConPTY delivers output in many small chunks; one IPC message per chunk made a flood (e.g. a big build log)
  // cost ~2.5 CPU cores. Coalescing for a few ms sends far fewer, larger messages; typing echo stays instant.
  const flush = () => { clearTimeout(t.timer); t.timer = null; if (t.out) { send('pty:data', id, t.out); t.out = ''; } };
  p.onData(d => {
    t.buf += d;
    if (t.buf.length > 2 * MAX_BUF) t.buf = t.buf.slice(-MAX_BUF);
    dirty = true;
    t.out += d;
    t.timer ??= setTimeout(flush, 4);
  });
  p.onExit(({ exitCode }) => {
    flush(); // the last output (an error message?) must arrive before the exit notice
    if (ptys.get(id) !== t) return; // killed on purpose
    ptys.delete(id);
    state.history[id] = t.buf;
    send('pty:exit', id, exitCode);
  });
  return { buf: t.buf, fresh: true };
});
ipcMain.on('pty:write', (_e, id, d) => ptys.get(id)?.p.write(d));
ipcMain.on('pty:resize', (_e, id, cols, rows) => { try { ptys.get(id)?.p.resize(cols, rows); } catch {} });
ipcMain.on('pty:kill', (_e, id) => {
  const t = ptys.get(id);
  ptys.delete(id);
  // Keep the scrollback of the last few closed panes in memory for Ctrl+Shift+Z.
  const buf = t?.buf ?? state.history[id];
  if (buf) closedBufs.set(id, buf);
  if (closedBufs.size > 10) closedBufs.delete(closedBufs.keys().next().value);
  delete state.history[id];
  try { t?.p.kill(); } catch {}
});

// --- AI CLI sessions (claude / gemini / codex / agy) -------------------------
ipcMain.handle('ai:session', (_e, cli, cwd, since) => sessions.latest(cli, cwd, since));
ipcMain.handle('ai:resume', (_e, cli, id) => sessions.resumeCommand(cli, id));
ipcMain.handle('ai:list', (_e, cwd) => (sessions.list ? sessions.list(cwd) : []));

// Theme change: native title bar (min/max/close area) + window background follow it.
const HEX = /^#[0-9a-f]{6}$/i;
ipcMain.on('window:colors', (_e, w) => {
  if (!win || win.isDestroyed() || ![w?.background, w?.titleBar, w?.symbol].every(c => HEX.test(c))) return;
  win.setBackgroundColor(w.background);
  if (process.platform !== 'darwin') win.setTitleBarOverlay({ color: w.titleBar, symbolColor: w.symbol });
});

// A pane wants attention while the window is in the background: flash the taskbar + Windows toast.
ipcMain.on('attention', (_e, paneId, title, body) => {
  if (!win || win.isDestroyed() || win.isFocused() || HEADLESS) return;
  win.flashFrame(true);
  if (!Notification.isSupported()) return;
  const n = new Notification({ title: String(title), body: String(body) });
  n.on('click', () => { win.show(); win.focus(); send('cmd', 'focusPane', paneId); });
  n.show();
});

// OSC 9;4 progress from any pane, aggregated by the renderer -> Windows taskbar button.
const PROGRESS_MODES = ['none', 'normal', 'indeterminate', 'error', 'paused'];
ipcMain.on('progress', (_e, value, mode) => {
  if (win && !win.isDestroyed() && PROGRESS_MODES.includes(mode)) win.setProgressBar(Number(value) || 0, { mode });
});

// Git branch of a folder by reading .git/HEAD (no git process): walks up to the repo root, follows
// `gitdir:` files (worktrees, submodules). Returns branch name, short sha when detached, or null.
ipcMain.handle('git:branch', async (_e, cwd) => {
  try {
    for (let dir = cwd; dir; ) {
      const dotgit = path.join(dir, '.git');
      const st = await fs.promises.stat(dotgit).catch(() => null);
      if (st) {
        let gitdir = dotgit;
        if (st.isFile()) gitdir = path.resolve(dir, (await fs.promises.readFile(dotgit, 'utf8')).replace(/^gitdir:\s*/, '').trim());
        const head = (await fs.promises.readFile(path.join(gitdir, 'HEAD'), 'utf8')).trim();
        return head.startsWith('ref: ') ? head.replace(/^ref: refs\/heads\//, '') : head.slice(0, 7);
      }
      const up = path.dirname(dir);
      dir = up === dir ? null : up;
    }
  } catch {}
  return null;
});

// --- file explorer ----------------------------------------------------------
const byName = (a, b) => b.dir - a.dir || a.name.localeCompare(b.name, 'tr', { numeric: true, sensitivity: 'base' });
ipcMain.handle('fs:list', async (_e, dir) => {
  try {
    const ents = await fs.promises.readdir(dir, { withFileTypes: true });
    const items = await Promise.all(ents.map(async d => {
      let isDir = d.isDirectory();
      if (d.isSymbolicLink()) try { isDir = (await fs.promises.stat(path.join(dir, d.name))).isDirectory(); } catch {}
      return { name: d.name, dir: isDir };
    }));
    return items.sort(byName);
  } catch (e) {
    return { error: e.code || String(e.message) };
  }
});
ipcMain.handle('fs:open', (_e, p) => shell.openPath(p));
// Explorer address bar: typed/pasted text -> folder to show (a file -> its folder), or null if it doesn't exist.
// Accepts quotes, file:// URLs, ~, %VAR% and $VAR, and paths relative to the folder being shown.
ipcMain.handle('fs:resolve', async (_e, input, base) => {
  let p = String(input ?? '').trim().replace(/^(["'])(.*)\1$/, '$2');
  if (!p) return null;
  if (/^file:\/\//i.test(p)) try { p = require('url').fileURLToPath(p); } catch { return null; }
  p = p.replace(/^~(?=$|[\\/])/, os.homedir())
    .replace(/%([^%\s]+)%/g, (m, v) => process.env[v] ?? m)
    .replace(/\$\{(\w+)\}|\$(\w+)/g, (m, a, b) => process.env[a || b] ?? m);
  p = path.resolve(base || os.homedir(), p);
  try { return (await fs.promises.stat(p)).isDirectory() ? p : path.dirname(p); } catch { return null; }
});
// "Show in the system file manager" for a folder. Folders only: openPath on a file would run it (.bat/.js...).
ipcMain.handle('fs:showDir', async (_e, dir) => {
  try { if (!(await fs.promises.stat(dir)).isDirectory()) return false; } catch { return false; }
  return (await shell.openPath(dir)) === '';
});
// Links clicked in terminal output: only web URLs, never file:/ms-*: handlers a malicious output could aim at.
ipcMain.handle('open:url', (_e, url) => /^https?:\/\//i.test(url) && shell.openExternal(url));

// file.js:42 clicked in terminal output: open in VS Code at that line if installed, else just reveal it.
// Never shell.openPath: Windows' default action for .js/.vbs/.bat/... is to run them.
const VSCODE = IS_WIN
  ? [
    path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Microsoft VS Code', 'Code.exe'),
    path.join(process.env.ProgramFiles || '', 'Microsoft VS Code', 'Code.exe'),
  ].find(f => fs.existsSync(f))
  : findOnPath('code') || findOnPath('codium'); // on Linux these are plain executables: spawned without a shell
ipcMain.handle('open:file', (_e, file, line, col) => {
  let st;
  try { st = fs.statSync(file); } catch { return false; }
  if (!st.isFile()) return false;
  if (!VSCODE) { shell.showItemInFolder(file); return 'revealed'; }
  const pos = [file, line, col].filter(v => v !== undefined && v !== null && v !== '').join(':');
  require('child_process').spawn(VSCODE, ['-g', pos], { detached: true, stdio: 'ignore' }).unref();
  return 'vscode';
});

// Snippets for the command palette: %APPDATA%\terminal-app\snippets.json = [{ "name": "...", "text": "..." }]
ipcMain.handle('snippets', () => {
  try {
    const list = JSON.parse(fs.readFileSync(path.join(DIR, 'snippets.json'), 'utf8').replace(/^﻿/, ''));
    return Array.isArray(list) ? list.filter(s => s && typeof s.name === 'string' && typeof s.text === 'string') : [];
  } catch { return []; }
});
// Resolves with an action the renderer handles (split / cd / paste), or null.
ipcMain.handle('fs:menu', (_e, { path: p, dir }) => new Promise(resolve => {
  const pick = v => () => resolve(v);
  Menu.buildFromTemplate([
    ...(dir
      ? [{ label: 'Burada terminal aç (sağa böl)', click: pick('split') }, { label: 'Bu klasöre geç (cd)', click: pick('cd') }]
      : [{ label: 'Varsayılan uygulamayla aç', click: () => shell.openPath(p) }]),
    { label: 'Yolu terminale yapıştır', click: pick('paste') },
    { type: 'separator' },
    { label: "Windows Gezgini'nde göster", click: () => shell.showItemInFolder(p) },
    { label: 'Yolu kopyala', click: () => clipboard.writeText(p) },
  ]).popup({ window: win, callback: () => setTimeout(() => resolve(null), 50) }); // close may fire before click
}));

// Unpackaged: launch electron.exe with this folder; packaged: the exe itself.
const loginOpts = () => (app.isPackaged ? {} : { path: process.execPath, args: [app.getAppPath()] });
// Start at login. Electron does this on Windows/macOS; on Linux it's an XDG autostart .desktop entry.
// AppImage: execPath is inside a temporary mount, the file to launch is $APPIMAGE.
const AUTOSTART = path.join(os.homedir(), '.config', 'autostart', 'terminal-app.desktop');
const getAutostart = () => (process.platform === 'linux' ? fs.existsSync(AUTOSTART) : app.getLoginItemSettings(loginOpts()).openAtLogin);
function setAutostart(on) {
  if (process.platform !== 'linux') return app.setLoginItemSettings({ ...loginOpts(), openAtLogin: on });
  if (!on) return fs.rmSync(AUTOSTART, { force: true });
  const q = s => `"${s.replace(/(["`$\\])/g, '\\$1')}"`;
  const exec = process.env.APPIMAGE ? q(process.env.APPIMAGE) : [process.execPath, ...(app.isPackaged ? [] : [app.getAppPath()])].map(q).join(' ');
  fs.mkdirSync(path.dirname(AUTOSTART), { recursive: true });
  fs.writeFileSync(AUTOSTART, `[Desktop Entry]\nType=Application\nName=BTerm\nExec=${exec}\nX-GNOME-Autostart-enabled=true\n`);
}

ipcMain.on('menu', () => {
  const cmd = (...a) => () => send('cmd', ...a);
  const key = accelerator => ({ accelerator, registerAccelerator: false });
  Menu.buildFromTemplate([
    ...available.map(id => ({ label: 'Yeni sekme: ' + SHELLS[id].label, click: cmd('newTab', id) })),
    { type: 'separator' },
    { label: 'Sağa böl', ...key('Ctrl+Shift+D'), click: cmd('split', 'row') },
    { label: 'Aşağı böl', ...key('Ctrl+Shift+E'), click: cmd('split', 'col') },
    { label: 'Paneli kapat', ...key('Ctrl+Shift+W'), click: cmd('close') },
    { type: 'separator' },
    {
      label: IS_WIN ? 'Windows açılışında başlat' : 'Oturum açılışında başlat', type: 'checkbox',
      checked: getAutostart(),
      click: i => setAutostart(i.checked),
    },
    { label: 'Görünüm…', accelerator: 'Ctrl+,', click: () => send('cmd', 'settings') },
    { label: 'Geliştirici araçları', click: () => win.webContents.toggleDevTools() },
  ]).popup({ window: win });
});

// --- window ---------------------------------------------------------------
// TERMINAL_APP_HEADLESS=1 (automated tests): the window renders normally but off-screen, without a taskbar button,
// focus stealing or desktop notifications, so test runs never catch the keystrokes of someone working at the PC.
const HEADLESS = !!process.env.TERMINAL_APP_HEADLESS;
// Off-screen counts as "occluded" on Windows and Chromium stops producing frames (no rAF / ResizeObserver).
if (HEADLESS) app.commandLine.appendSwitch('disable-features', 'CalculateNativeWinOcclusion');
function createWindow() {
  const b = HEADLESS ? { x: -20000, y: -20000, width: 1100, height: 700 } : state.bounds; // (-32000 would mean "minimized")
  // Skip saved bounds if that monitor is gone, otherwise the window opens off-screen.
  const onScreen = HEADLESS || b && screen.getAllDisplays().some(({ workArea: w }) =>
    b.x < w.x + w.width && b.x + b.width > w.x && b.y < w.y + w.height && b.y + b.height > w.y);
  const wc = themes[state.layout?.settings?.theme]?.window || theme.window; // saved theme: no color flash at start
  win = new BrowserWindow({
    ...(onScreen ? b : { width: 1100, height: 700 }),
    ...(HEADLESS && { show: false, skipTaskbar: true }),
    // Window/taskbar icon: the packaged exe has it built in, but `npm start` runs electron.exe (Electron's icon)
    // and Linux window managers take it from here.
    icon: path.join(__dirname, 'build', 'icon.png'),
    backgroundColor: wc.background,
    title: 'BTerm',
    // Tab bar is the title bar; Windows draws min/max/close over its right end.
    titleBarStyle: 'hidden',
    titleBarOverlay: { color: wc.titleBar, symbolColor: wc.symbol, height: 36 },
    // backgroundThrottling off: when the window is hidden/covered Chromium would clamp timers (down to once a
    // minute after 5 min), delaying xterm's output processing and the "AI finished" notifications.
    webPreferences: { preload: path.join(__dirname, 'preload.js'), backgroundThrottling: false },
  });
  if (HEADLESS) win.showInactive();
  else if (state.maximized) win.maximize();
  win.loadFile('index.html');
  // Renderer crash: reload it; shells keep running in this process and get reattached.
  win.webContents.on('render-process-gone', (_e, d) => {
    fs.appendFileSync(path.join(DIR, 'error.log'), `${new Date().toISOString()} renderer gone: ${d.reason}\n`);
    if (d.reason !== 'clean-exit') win.reload();
  });
  win.on('session-end', save); // Windows shutdown / sign-out
  win.on('focus', () => win.flashFrame(false));
  win.on('close', save);
}

app.on('second-instance', () => {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.focus();
});

app.whenReady().then(() => {
  Menu.setApplicationMenu(null); // default menu binds Ctrl+W / Ctrl+R, which shells need
  // Windows groups taskbar buttons and toasts by this ID (matches build.appId) and takes the taskbar icon from a
  // Start menu shortcut with the same ID. Electron creates one for toasts ("Electron.lnk" when run from source), so
  // source/test runs get their own ID or the installed BTerm would show Electron's icon.
  if (IS_WIN) app.setAppUserModelId(app.isPackaged ? 'local.terminal-app' : 'local.terminal-app.dev');
  createWindow();
  setInterval(() => { if (dirty) { dirty = false; save(); } }, 30_000);
});

app.on('window-all-closed', () => {
  for (const t of ptys.values()) try { t.p.kill(); } catch {}
  app.quit();
});
