param(
  [string]$OutputDirectory = (Join-Path $PSScriptRoot '..\build\native\windows'),
  [switch]$WithTests
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') { throw 'Windows SDK and an MSVC Developer PowerShell are required.' }
$compiler = (Get-Command cl.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$out = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($OutputDirectory)
[IO.Directory]::CreateDirectory($out) | Out-Null
$source = Join-Path $PSScriptRoot '..\native\windows\runner.cpp'
# From an MSVC Developer PowerShell for the target architecture:
#   pwsh -File scripts/build-windows-helper.ps1
# Use a current Windows 10/11 SDK (LPAC, Job list process attribute and ConPTY).
& $compiler /nologo /std:c++20 /EHsc /O2 /MT /W4 /D_WIN32_WINNT=0x0A00 `
  "/Fo$(Join-Path $out 'runner.obj')" "/Fe$(Join-Path $out 'vain-runner.exe')" `
  $source /link userenv.lib ole32.lib advapi32.lib shell32.lib uuid.lib
if ($LASTEXITCODE -ne 0) { throw "Windows helper compilation failed ($LASTEXITCODE)." }
if ($WithTests) {
  $testSource = Join-Path $PSScriptRoot '..\tests\fixtures\conpty-smoke.cpp'
  & $compiler /nologo /std:c++17 /EHsc /O2 /MT /W4 /D_WIN32_WINNT=0x0A00 `
    "/Fo$(Join-Path $out 'conpty-smoke.obj')" "/Fe$(Join-Path $out 'conpty-smoke.exe')" $testSource
  if ($LASTEXITCODE -ne 0) { throw "ConPTY fixture compilation failed ($LASTEXITCODE)." }
}
