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
const iconSvgPath = path.join(buildDir, 'icon.svg');
const logoSvgPath = path.join(buildDir, 'logo.svg');
const logoLightSvgPath = path.join(buildDir, 'logo-light.svg');
const previewDir = process.env.RENDER_PREVIEW_DIR || '';
const renderCandidates = process.env.RENDER_CANDIDATES || '';

async function renderSvgToPng(svgContent, width, height, outPath, { requireOpaqueCenter = true } = {}) {
  const win = new BrowserWindow({
    width,
    height,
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
    win.setContentSize(width, height);

    const html = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline';">
<style>
  html, body {
    margin: 0;
    padding: 0;
    width: ${width}px;
    height: ${height}px;
    background: transparent;
    overflow: hidden;
  }
  svg {
    display: block;
    width: ${width}px;
    height: ${height}px;
  }
</style>
</head>
<body>${svgContent}</body>
</html>`;

    const htmlPath = path.join(tempProfile, `render-${width}x${height}-${path.basename(outPath)}.html`);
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

    const image = await win.webContents.capturePage({ x: 0, y: 0, width, height });
    const imgSize = image.getSize();
    const bitmap = image.toBitmap();
    const cornerAlpha = bitmap[3];
    const centerIdx = (Math.floor(imgSize.height / 2) * imgSize.width + Math.floor(imgSize.width / 2)) * 4;
    const centerAlpha = bitmap[centerIdx + 3];

    if (imgSize.width !== width || imgSize.height !== height) {
      throw new Error(`Expected ${width}x${height}, got ${imgSize.width}x${imgSize.height}`);
    }
    if (cornerAlpha !== 0) {
      throw new Error(`Expected transparent corner (alpha 0), got alpha ${cornerAlpha}`);
    }
    if (requireOpaqueCenter && centerAlpha !== 255) {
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
    if (renderCandidates) {
      const candidatesDir = path.join(buildDir, 'candidates');
      const names =
        renderCandidates === '1' || renderCandidates === 'all'
          ? ['a', 'b', 'c']
          : renderCandidates.split(',').map((s) => s.trim()).filter(Boolean);
      for (const name of names) {
        const svgPath = path.join(candidatesDir, `${name}.svg`);
        if (!fs.existsSync(svgPath)) continue;
        const svg = fs.readFileSync(svgPath, 'utf8');
        await renderSvgToPng(svg, 256, 256, path.join(candidatesDir, `${name}-256.png`));
        await renderSvgToPng(svg, 32, 32, path.join(candidatesDir, `${name}-32.png`));
        await renderSvgToPng(svg, 16, 16, path.join(candidatesDir, `${name}-16.png`));
      }
      return;
    }

    const iconSvg = fs.readFileSync(iconSvgPath, 'utf8');
    await renderSvgToPng(iconSvg, 1024, 1024, path.join(buildDir, 'icon.png'));
    await renderSvgToPng(iconSvg, 256, 256, path.join(buildDir, 'icon-256.png'));

    const logoSvg = fs.readFileSync(logoSvgPath, 'utf8');
    await renderSvgToPng(logoSvg, 936, 224, path.join(buildDir, 'logo.png'), {
      requireOpaqueCenter: false,
    });

    if (previewDir) {
      fs.mkdirSync(previewDir, { recursive: true });
      await renderSvgToPng(iconSvg, 16, 16, path.join(previewDir, 'icon-16.png'));
      await renderSvgToPng(iconSvg, 32, 32, path.join(previewDir, 'icon-32.png'));
      await renderSvgToPng(iconSvg, 256, 256, path.join(previewDir, 'icon-256.png'));
      const logoLightSvg = fs.readFileSync(logoLightSvgPath, 'utf8');
      await renderSvgToPng(logoLightSvg, 936, 224, path.join(previewDir, 'logo-light.png'), {
        requireOpaqueCenter: false,
      });
    }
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
