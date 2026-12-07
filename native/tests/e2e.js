// E2E for the native TermAll over its test control port (TERMALL_CONTROL_PORT). node tests/e2e.js phase1|phase2 <shotPrefix>
const net = require('node:net');
const assert = require('node:assert');
const sleep = ms => new Promise(r => setTimeout(r, ms));
const phase = process.argv[2], shot = process.argv[3];
const port = +(process.env.TERMALL_CONTROL_PORT || 9444);

let sock, buf = '', waiters = [];
const connect = () => new Promise((res, rej) => {
  sock = net.connect(port, '127.0.0.1', res);
  sock.on('error', rej);
  sock.on('data', d => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); waiters.shift()(line.replace(/\\([\\n])/g, (_, c) => (c === 'n' ? '\n' : '\\'))); } // one reply per line: \ and newline escaped
  });
});
const cmd = c => new Promise(r => { waiters.push(r); sock.write(c + '\n'); });
const state = async () => JSON.parse(await cmd('state'));
const write = (id, s) => cmd(`write ${id} ${Buffer.from(s).toString('base64')}`);
const text = id => cmd(`text ${id}`);
async function until(fn, ms = 15000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) { const v = await fn(); if (v) return v; if (Date.now() > end) throw new Error('timeout: ' + what); await sleep(250); }
}
const step = (n, v) => console.log(`  ${n}:`, typeof v === 'string' ? v : JSON.stringify(v));

(async () => {
  // Safety: the AI steps type "claude"; it must resolve to the runner's fake, never to a real AI CLI.
  const fakeBin = process.env.TERMALL_FAKE_AI_BIN;
  if (!fakeBin || !(process.env.PATH || '').toLowerCase().startsWith(fakeBin.toLowerCase())) {
    console.error('FAIL refusing to run: TERMALL_FAKE_AI_BIN must be first on PATH (a fake claude), see the runner');
    process.exit(1);
  }
  for (let i = 0; ; i++) { try { await connect(); break; } catch { if (i > 60) throw new Error('no control port'); await sleep(500); } }
  if (phase === 'phase1') {
    let s = await state();
    assert.strictEqual(s.tabs.length, 1);
    const a = s.focused;
    await until(async () => (await state()).panes[a].cwd, 20000, 'first prompt (cwd)');
    await write('focused', 'cd ' + process.env.TESTDIR + '\r');
    await until(async () => (await state()).panes[a].cwd?.toLowerCase() === process.env.TESTDIR.toLowerCase(), 10000, 'cd reported');
    await write('focused', 'echo hello-rs-çğüş\r');
    await until(async () => (await text(a)).includes('hello-rs-çğüş\n') || (await text(a)).split('\n').filter(l => l.trim() === 'hello-rs-çğüş').length, 10000, 'echo output');
    s = await state();
    step('pane', s.panes[a]);
    assert.strictEqual(s.panes[a].lastCmd, 'echo hello-rs-çğüş');
    assert.ok(s.panes[a].cols > 40 && s.panes[a].lines > 10, 'sized to the pane');

    await cmd('key D ctrl+shift'); await sleep(600);
    await cmd('key E ctrl+shift'); await sleep(600);
    s = await until(async () => { const x = await state(); return x.tabs[0].panes.every(id => x.rects[id]) && x; }, 5000, 'panes drawn');
    assert.strictEqual(s.tabs[0].panes.length, 3, 'two splits');
    const [p1, p2, p3] = s.tabs[0].panes;
    assert.strictEqual(s.focused, p3);
    assert.strictEqual(s.panes[p2].cwd?.toLowerCase(), process.env.TESTDIR.toLowerCase(), 'split opens in the same folder');
    const r = s.rects;
    assert.ok(r[p1][0] < r[p2][0] && r[p2][1] < r[p3][1], 'left | (top / bottom)');
    step('rects', r);
    await cmd('key ArrowLeft alt'); await sleep(200);
    assert.strictEqual((await state()).focused, p1, 'Alt+Left focuses the left pane');
    await cmd('key Enter ctrl+shift'); await sleep(300);
    assert.strictEqual((await state()).zoomed, p1, 'zoom');
    await cmd('key Enter ctrl+shift'); await sleep(300);
    assert.strictEqual((await state()).zoomed, null);
    // mouse: the header buttons (right to left: close, zoom, ...) take clicks; dragging a header onto another pane swaps them
    const hb = (id, k) => `${r[id][0] + r[id][2] - 16 - 22 * k} ${r[id][1] + 13}`;
    await cmd(`click ${hb(p2, 1)}`); await sleep(400);
    assert.strictEqual((await state()).zoomed, p2, 'zoom button');
    await cmd(`click ${hb(p2, 1)}`); await sleep(400);
    assert.strictEqual((await state()).zoomed, null, 'zoom button again');
    await cmd(`drag ${r[p1][0] + 40} ${r[p1][1] + 13} ${r[p3][0] + r[p3][2] / 2} ${r[p3][1] + r[p3][3] / 2}`); await sleep(600);
    assert.deepStrictEqual((await state()).tabs[0].panes, [p3, p2, p1], 'header drag swaps panes');
    await cmd(`drag ${r[p1][0] + 40} ${r[p1][1] + 13} ${r[p3][0] + r[p3][2] / 2} ${r[p3][1] + r[p3][3] / 2}`); await sleep(600);
    assert.deepStrictEqual((await state()).tabs[0].panes, [p1, p2, p3], 'and back');
    await cmd(`focus ${p1}`);

    // long command in a pane you aren't looking at -> attention
    await until(async () => (await state()).panes[p3].cwd, 20000, 'p3 prompt');
    const sleepCmd = process.platform === 'win32' ? 'Start-Sleep 16' : 'sleep 16';
    await write(p3, sleepCmd + '\r');
    await sleep(500);
    await cmd(`focus ${p1}`);
    await until(async () => (await state()).attention.includes(p3), 30000, 'attention after long command');
    step('attention', (await state()).attention);

    await cmd('key W ctrl+shift'); await sleep(400); // closes p1
    s = await state();
    assert.deepStrictEqual(s.tabs[0].panes, [p2, p3]);
    await cmd('key T ctrl+shift'); await sleep(800);
    assert.strictEqual((await state()).tabs.length, 2, 'new category');
    // explorer: open, shows the focused folder, screenshot
    await cmd(`focus ${p2}`);
    await cmd('key B ctrl+shift'); await sleep(500);
    s = await state();
    assert.strictEqual(s.explorer.open, true);
    assert.strictEqual(s.explorer.root.toLowerCase(), process.env.TESTDIR.toLowerCase(), 'explorer follows the focused folder');
    await sleep(1000);
    const w = (await state()).explorer.width;
    assert.ok(w >= 240 && w <= 280, 'explorer keeps its width: ' + w);
    await cmd(`screenshot ${shot}-explorer.png`);

    // palette opens / closes
    await cmd('key P ctrl+shift'); await sleep(300);
    assert.strictEqual((await state()).palette, true);
    await cmd(`screenshot ${shot}-palette.png`);
    await cmd('key P ctrl+shift'); await sleep(200);
    assert.strictEqual((await state()).palette, false);
    // Docker panel: Ctrl+Shift+K; only reads (version / ps / images / stats), never touches a container
    await cmd('key K ctrl+shift'); await sleep(300);
    assert.strictEqual((await state()).docker.open, true);
    await until(async () => { const d = (await state()).docker; return d.engine !== 'checking' && !d.loading; }, 30000, 'docker panel loaded');
    { const { hits, ...d } = (await state()).docker; step('docker', d); } // hits holds container names: not logged
    if (process.env.TERMALL_E2E_DOCKER) {
      const d = (await state()).docker;
      assert.ok(d.engine === 'ok' && d.containers >= 1 && d.images >= 1, 'our test container is listed');
    }
    await cmd(`screenshot ${shot}-docker.png`).then(r => assert.strictEqual(r, 'ok'));
    await cmd('key K ctrl+shift'); await sleep(200);
    assert.strictEqual((await state()).docker.open, false);

    // an AI CLI running (a fake "claude" that just waits): closing asks first, in-app
    // a fake "claude" that only waits, FIRST on PATH (made by the runner: TERMALL_FAKE_AI_BIN) — never the real CLI.
    // Checked inside the pane's own shell first (its PATH is what counts); the marker is built so the echoed command can't match.
    await write(p2, (process.platform === 'win32'
      ? `if ((Get-Command claude).Source -like '*fakebin*') { 'FAKE' + '-AI-OK' }`
      : `case "$(command -v claude)" in *fakebin*) echo FAKE''-AI-OK;; esac`) + '\r');
    await until(async () => (await text(p2)).includes('FAKE-AI-OK'), 10000, 'pane resolves claude to the fake (refusing to run the real CLI)')
      .catch(e => { console.error('FAIL claude in the pane is not the fake: stopping before running it'); process.exit(1); });
    await write(p2, 'claude' + String.fromCharCode(13));
    await until(async () => (await state()).ai[p2] === 'claude', 10000, 'AI detected');
    // its session file appears in the (fake) Claude store -> the pane learns the session id
    if (process.env.TERMALL_AI_HOME) {
      const path = require('node:path'), fs = require('node:fs');
      const enc = path.resolve(process.env.TESTDIR).replace(/[^a-zA-Z0-9-]/g, '-');
      const dir = path.join(process.env.TERMALL_AI_HOME, '.claude', 'projects', enc);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'e2e-session-1.jsonl'), JSON.stringify({ type: 'user', message: { content: 'e2e oturumu' } }) + String.fromCharCode(10));
      await until(async () => (await state()).leafAi[p2]?.id === 'e2e-session-1', 15000, 'AI session id found');
      step('leafAi', (await state()).leafAi[p2]);
    }
    const closed0 = (await state()).closed;
    await cmd('key W ctrl+shift'); await sleep(300);
    assert.strictEqual((await state()).confirm, 'claude çalışıyor');
    await cmd(`screenshot ${shot}-confirm.png`);
    await cmd('set confirm no'); await sleep(200);
    assert.ok((await state()).tabs[0].panes.includes(p2), 'declined -> stays');
    await cmd('key W ctrl+shift'); await sleep(300);
    await cmd('set confirm yes'); await sleep(400);
    s = await state();
    assert.ok(!s.tabs[0].panes.includes(p2), 'confirmed -> closed');
    assert.strictEqual(s.closed, closed0 + 1);
    // Ctrl+Shift+Z brings it back in its folder, with its output
    await cmd('key Z ctrl+shift'); await sleep(800);
    s = await state();
    assert.strictEqual(s.closed, closed0);
    const back = s.focused;
    assert.ok(s.tabs[0].panes.includes(back) && back !== p2);
    assert.ok((await text(back)).includes('hello') || (await text(back)).includes('claude'), 'output restored');
    if (process.env.TERMALL_AI_HOME) {
      await until(async () => (await state()).panes[back].lastCmd === 'claude --resume e2e-session-1', 15000, 'reopened AI pane resumes its session').catch(async e => {
        console.log('--- reopened pane:\n' + (await text(back)).split('\n').slice(-8).join('\n'));
        console.log('--- state:', JSON.stringify({ leafAi: (await state()).leafAi[back], pane: (await state()).panes[back], initCmd: (await state()).initCmd }));
        throw e;
      });
    }
    await cmd(`focus ${p3}`);
    await cmd('key W ctrl+shift'); await sleep(300); // p3: plain shell, no question
    assert.strictEqual((await state()).confirm, null);
    const p2b = back;
    await cmd('key B ctrl+shift'); await sleep(200);
    await cmd(`focus ${p2b}`);
    await cmd('set theme night'); await sleep(300);
    await cmd(`screenshot ${shot}-night.png`).then(r => assert.strictEqual(r, 'ok'));
    await cmd('set theme light'); await cmd('set settings 1'); await sleep(300);
    await cmd(`screenshot ${shot}-light.png`).then(r => assert.strictEqual(r, 'ok'));
    await cmd('set settings 0'); await cmd('set theme night');
    await until(async () => (await state()).panes[p2b].cwd, 15000, 'reopened prompt');
    // p2b runs the resumed (fake) claude: still running at quit, so it must come back by itself after the restart
    await until(async () => (await state()).ai[p2b] === 'claude', 10000, 'AI running at quit');
    await cmd('save');
    console.log('phase1 ok');
    await cmd('quit');
  } else {
    const s = await state();
    step('tabs', s.tabs);
    assert.strictEqual(s.tabs.length, 2);
    assert.strictEqual(s.tabs[0].panes.length, 1);
    const p2 = s.tabs[0].panes[0];
    const t = await text(p2);
    if (!t.includes('önceki oturum') || !t.split('\n').join('').includes('claude --resume')) console.log('--- pane', p2, JSON.stringify(t.split('\n').filter(l => l.trim()).slice(-12)));
    assert.ok(t.split('\n').join('').includes('claude --resume e2e-session-1') && t.includes('önceki oturum'), 'scrollback restored');
    await until(async () => /^claude --(resume|continue)/.test((await state()).panes[p2].lastCmd || ''), 20000, 'AI resumed after restart');
    step('resumed with', (await state()).panes[p2].lastCmd);
    await until(async () => (await state()).panes[p2].cwd?.toLowerCase() === process.env.TESTDIR.toLowerCase(), 20000, 'reopened in its folder');
    console.log('phase2 ok');
    await cmd('quit');
  }
  sock.end();
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
