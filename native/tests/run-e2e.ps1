# Windows e2e: off-screen window, isolated data dir, a fake "claude" first on PATH (never a real AI CLI),
# fake AI session store. Usage: tests\run-e2e.ps1 [-Exe path] [-Out dir]
param([string]$Exe = "$PSScriptRoot\..\target\debug\termall.exe", [string]$Out = "$env:TEMP\termall-e2e")
$ErrorActionPreference = 'Stop'
Remove-Item -Recurse -Force $Out -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Force "$Out\fakebin" | Out-Null
# waits ~60 s and ignores its arguments
Set-Content -Encoding ascii "$Out\fakebin\claude.cmd" "@echo off`r`nping -n 61 127.0.0.1 >nul"
$env:TERMALL_FAKE_AI_BIN = "$Out\fakebin"
$env:PATH = "$Out\fakebin;$env:PATH"
$env:TERMALL_DATA = "$Out\data"; $env:TERMALL_AI_HOME = "$Out\aihome"
$env:TERMALL_HEADLESS = '1'; $env:TERMALL_CONTROL_PORT = '9444'
$env:TESTDIR = (Resolve-Path "$PSScriptRoot\..").Path
$code = 0
foreach ($ph in 'phase1', 'phase2') {
  $p = Start-Process $Exe -PassThru -WindowStyle Hidden
  node "$PSScriptRoot\e2e.js" $ph "$Out\shot"
  if ($LASTEXITCODE) { $code = 1 }
  if (-not $p.WaitForExit(10000)) { Stop-Process -Id $p.Id -Force }
  # the fake claude may still be sleeping in a closed pane: only ours (by path) is stopped
  Get-CimInstance Win32_Process -Filter "Name='cmd.exe'" | ? { $_.CommandLine -match [regex]::Escape("$Out\fakebin") } | % { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
  if ($code) { Get-Content "$env:TERMALL_DATA\error.log" -ErrorAction SilentlyContinue; break }
}
exit $code
