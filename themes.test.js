'use strict';

const assert = require('node:assert/strict');
const themes = require('./themes.js');

const EXPECTED_THEMES = ['night', 'mono', 'minimal', 'ocean', 'warm', 'light'];

const REQUIRED_UI_KEYS = [
  'bg-base',
  'bg-sidebar',
  'bg-pane',
  'bg-head',
  'bg-head-focused',
  'bg-hover',
  'bg-tab-active',
  'border',
  'border-subtle',
  'border-hover',
  'accent',
  'accent-soft',
  'accent-ring',
  'text-bright',
  'text-primary',
  'text-secondary',
  'text-muted',
  'danger',
  'danger-soft',
  'branch',
  'attention',
];

const REQUIRED_XTERM_KEYS = [
  'background',
  'foreground',
  'cursor',
  'cursorAccent',
  'selectionBackground',
  'black',
  'red',
  'green',
  'yellow',
  'blue',
  'magenta',
  'cyan',
  'white',
  'brightBlack',
  'brightRed',
  'brightGreen',
  'brightYellow',
  'brightBlue',
  'brightMagenta',
  'brightCyan',
  'brightWhite',
];

const REQUIRED_WINDOW_KEYS = ['background', 'titleBar', 'symbol'];

function hexToRgb(hex) {
  assert.match(hex, /^#[0-9a-fA-F]{6}$/, `Expected #rrggbb color, got ${hex}`);
  return [
    parseInt(hex.slice(1, 3), 16),
    parseInt(hex.slice(3, 5), 16),
    parseInt(hex.slice(5, 7), 16),
  ];
}

function relativeLuminance(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(hexA, hexB) {
  const l1 = relativeLuminance(hexA);
  const l2 = relativeLuminance(hexB);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

for (const id of EXPECTED_THEMES) {
  const t = themes[id];
  assert.ok(t, `Missing theme "${id}"`);
  assert.equal(typeof t.name, 'string', `${id}.name must be a string`);
  assert.ok(t.name.length > 0, `${id}.name must be non-empty`);

  for (const k of REQUIRED_UI_KEYS) {
    assert.equal(typeof t.ui?.[k], 'string', `${id}.ui["${k}"] missing`);
  }
  for (const k of REQUIRED_XTERM_KEYS) {
    assert.equal(typeof t.xterm?.[k], 'string', `${id}.xterm["${k}"] missing`);
  }
  for (const k of REQUIRED_WINDOW_KEYS) {
    assert.equal(typeof t.window?.[k], 'string', `${id}.window["${k}"] missing`);
  }

  const rPrimary = contrastRatio(t.ui['text-primary'], t.ui['bg-pane']);
  const rMuted = contrastRatio(t.ui['text-muted'], t.ui['bg-pane']);
  const rXterm = contrastRatio(t.xterm.foreground, t.xterm.background);

  assert.ok(
    rPrimary >= 7,
    `${id}: text-primary (${t.ui['text-primary']}) on bg-pane (${t.ui['bg-pane']}) contrast ${rPrimary.toFixed(2)} < 7`
  );
  assert.ok(
    rMuted >= 4.5,
    `${id}: text-muted (${t.ui['text-muted']}) on bg-pane (${t.ui['bg-pane']}) contrast ${rMuted.toFixed(2)} < 4.5`
  );
  assert.ok(
    rXterm >= 7,
    `${id}: xterm foreground (${t.xterm.foreground}) on background (${t.xterm.background}) contrast ${rXterm.toFixed(2)} < 7`
  );
}

// Also verify monochrome theme uses pure grayscale hex colors everywhere.
for (const [k, v] of Object.entries(themes.mono.ui)) {
  if (v.startsWith('#')) {
    const [r, g, b] = hexToRgb(v);
    assert.ok(r === g && g === b, `mono.ui["${k}"] is not pure grayscale: ${v}`);
  }
}
for (const [k, v] of Object.entries(themes.mono.xterm)) {
  if (v.startsWith('#')) {
    const [r, g, b] = hexToRgb(v);
    assert.ok(r === g && g === b, `mono.xterm["${k}"] is not pure grayscale: ${v}`);
  }
}

console.log('ok');
