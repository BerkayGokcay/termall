#!/bin/bash
# Linux e2e under Xvfb: isolated data dir, a fake "claude" first on PATH (never a real AI CLI), fake AI session store.
# Usage: tests/run-e2e.sh [exe] [outdir]
set -e
here="$(cd "$(dirname "$0")" && pwd)"
exe="${1:-$here/../target/release/termall}"
out="${2:-/tmp/termall-e2e}"
rm -rf "$out" && mkdir -p "$out/fakebin"
printf '#!/bin/sh\nsleep 60\n' > "$out/fakebin/claude" && chmod +x "$out/fakebin/claude"
export TERMALL_FAKE_AI_BIN="$out/fakebin" PATH="$out/fakebin:$PATH"
export TERMALL_DATA="$out/data" TERMALL_AI_HOME="$out/aihome" TERMALL_HEADLESS=1 TERMALL_CONTROL_PORT=9444
export TESTDIR="$(cd "$here/.." && pwd)" SHELL=/bin/bash
for ph in phase1 phase2; do
  xvfb-run -a -s "-screen 0 1400x900x24" "$exe" >>"$out/app.log" 2>&1 &
  node "$here/e2e.js" $ph "$out/shot" || { tail -30 "$out/app.log"; cat "$TERMALL_DATA/error.log" 2>/dev/null; exit 1; }
  wait
done
pkill -f "$out/fakebin/claude" || true
