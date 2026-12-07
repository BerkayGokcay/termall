#!/bin/bash
# Linux packages of the native TermAll: .deb (dpkg-deb) and AppImage (appimagetool).
# Named termall-native so it installs next to the Electron TermAll (/usr/bin/termall).
# Usage: packaging/linux.sh <version> <binary> <outdir>
set -euo pipefail
ver="$1"; bin="$2"; out="$3"
here="$(cd "$(dirname "$0")" && pwd)"
icon="$here/../assets/icon.png"
mkdir -p "$out"
work="$(mktemp -d)"
desktop() {
  cat <<EOF
[Desktop Entry]
Name=TermAll Native
Comment=Hafif terminal çoklayıcı
Exec=$1
Icon=termall-native
Terminal=false
Type=Application
Categories=System;TerminalEmulator;
StartupWMClass=termall
EOF
}

# .deb
d="$work/deb"
install -Dm755 "$bin" "$d/usr/bin/termall-native"
install -Dm644 "$icon" "$d/usr/share/icons/hicolor/256x256/apps/termall-native.png"
desktop termall-native > "$work/termall-native.desktop"
install -Dm644 "$work/termall-native.desktop" "$d/usr/share/applications/termall-native.desktop"
mkdir -p "$d/DEBIAN"
cat > "$d/DEBIAN/control" <<EOF
Package: termall-native
Version: $ver
Architecture: amd64
Maintainer: TermAll
Depends: libc6, libgl1, libegl1, libxkbcommon0, libxkbcommon-x11-0, libwayland-client0
Section: utils
Priority: optional
Description: TermAll (native) - lightweight terminal multiplexer
 Split panes, categories, file explorer, AI session resume, Docker panel.
EOF
dpkg-deb --build --root-owner-group "$d" "$out/termall-native_${ver}_amd64.deb"

# AppImage
a="$work/TermAll.AppDir"
install -Dm755 "$bin" "$a/usr/bin/termall-native"
cp "$icon" "$a/termall-native.png"
desktop termall-native > "$a/termall-native.desktop"
printf '#!/bin/sh\nexec "$(dirname "$(readlink -f "$0")")/usr/bin/termall-native" "$@"\n' > "$a/AppRun"
chmod +x "$a/AppRun"
tool="$work/appimagetool"
curl -fsSL -o "$tool" https://github.com/AppImage/appimagetool/releases/download/1.9.0/appimagetool-x86_64.AppImage
chmod +x "$tool"
ARCH=x86_64 "$tool" --appimage-extract-and-run "$a" "$out/TermAll-Native-${ver}-x86_64.AppImage"
rm -rf "$work"
ls -la "$out"
