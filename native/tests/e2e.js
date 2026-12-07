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
    while ((i = buf.indexOf('\n')) >= 0) { const line = buf.slice(0, i); buf = buf.slice(i + 1); waiters.shift()(line.replace(/\\n/g, '\n')); }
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
    await cmd(`focus ${p2}`);
    await cmd('set theme night'); await sleep(300);
    await cmd(`screenshot ${shot}-night.png`).then(r => assert.strictEqual(r, 'ok'));
    await cmd('set theme light'); await cmd('set settings 1'); await sleep(300);
    await cmd(`screenshot ${shot}-light.png`).then(r => assert.strictEqual(r, 'ok'));
    await cmd('set settings 0'); await cmd('set theme night');
    await write(p2, 'echo RESTART-MARK\r');
    await until(async () => (await text(p2)).includes('RESTART-MARK\n'), 10000, 'restart mark');
    await cmd('save');
    console.log('phase1 ok');
    await cmd('quit');
  } else {
    const s = await state();
    step('tabs', s.tabs);
    assert.strictEqual(s.tabs.length, 2);
    assert.strictEqual(s.tabs[0].panes.length, 2);
    const p2 = s.tabs[0].panes[0];
    const t = await text(p2);
    assert.ok(t.includes('RESTART-MARK') && t.includes('önceki oturum'), 'scrollback restored');
    await until(async () => (await state()).panes[p2].cwd?.toLowerCase() === process.env.TESTDIR.toLowerCase(), 20000, 'reopened in its folder');
    console.log('phase2 ok');
    await cmd('quit');
  }
  sock.end();
})().catch(e => { console.error('FAIL', e.message); process.exit(1); });
