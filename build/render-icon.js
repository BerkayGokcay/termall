'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow } = require('electron');

// Use an isolated temporary userData directory so we never touch the running app's profile.
const tempProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-app-icon-render-'));
app.setPath('userData', tempProfile);

// Force 1:1 pixel ratio regardless of host OS DPI scaling.
app.commandLine.appendSwitch('force-device-scale-factor', '1');
app.commandLine.appendSwitch('high-dpi-support', '1');
app.disableHardwareAcceleration();

// Keep app alive between renders; we call app.quit() explicitly when done.
app.on('window-all-closed', () => {});

const buildDir = __dirname;
const svgPath = path.join(buildDir, 'icon.svg');

async function renderSvgToPng(svgContent, size, outPath) {
  const win = new BrowserWindow({
    width: size,
    height: size,
    useContentSize: true,
    show: false,
    frame: false,
    transparent: true,
    backgroundColor: '#00000000',
    resizable: false,
    enableLargerThanScreen: true,
    webPreferences: {
      offscreen: true,
      backgroundThrottling: false,
    },
  });

  try {
    win.setContentSize(size, size);

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: ${size}px;
    height: ${size}px;
    background: transparent;
    overflow: hidden;
  }
  svg {
    display: block;
    width: ${size}px;
    height: ${size}px;
  }
</style>
</head>
<body>${svgContent}</body>
</html>`;

    const htmlPath = path.join(tempProfile, `render-${size}.html`);
    fs.writeFileSync(htmlPath, html, 'utf8');

    const painted = new Promise((resolve) => {
      win.webContents.once('paint', () => resolve());
      setTimeout(resolve, 1000);
    });

    await win.loadFile(htmlPath);
    await painted;
    // Wait two animation frames to ensure full rasterization.
    await win.webContents.executeJavaScript(
      'new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))'
    );

    const image = await win.webContents.capturePage({ x: 0, y: 0, width: size, height: size });
    const imgSize = image.getSize();
    const bitmap = image.toBitmap();
    const cornerAlpha = bitmap[3];
    const centerIdx = (Math.floor(imgSize.height / 2) * imgSize.width + Math.floor(imgSize.width / 2)) * 4;
    const centerAlpha = bitmap[centerIdx + 3];

    if (imgSize.width !== size || imgSize.height !== size) {
      throw new Error(`Expected ${size}x${size}, got ${imgSize.width}x${imgSize.height}`);
    }
    if (cornerAlpha !== 0) {
      throw new Error(`Expected transparent corner (alpha 0), got alpha ${cornerAlpha}`);
    }
    if (centerAlpha !== 255) {
      throw new Error(`Expected opaque center (alpha 255), got alpha ${centerAlpha}`);
    }

    fs.writeFileSync(outPath, image.toPNG());
    console.log(
      `${path.basename(outPath)}: ${imgSize.width}x${imgSize.height}, corner(0,0) alpha=${cornerAlpha}, center alpha=${centerAlpha}`
    );
  } finally {
    win.destroy();
  }
}

app.whenReady().then(async () => {
  try {
    const svgContent = fs.readFileSync(svgPath, 'utf8');
    await renderSvgToPng(svgContent, 1024, path.join(buildDir, 'icon.png'));
    await renderSvgToPng(svgContent, 256, path.join(buildDir, 'icon-256.png'));
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    app.quit();
  }
});

app.on('will-quit', () => {
  try {
    fs.rmSync(tempProfile, { recursive: true, force: true });
  } catch {}
});
