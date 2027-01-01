[CmdletBinding()]
param(
  [string]$Prefix = (Join-Path $env:LOCALAPPDATA 'Vain\app'),
  [switch]$Offline,
  [switch]$Sdk,
  [switch]$Uninstall
)
$ErrorActionPreference = 'Stop'
$node = (Get-Command node.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$driver = Join-Path $PSScriptRoot 'release-artifacts.mjs'
& $node -e 'if (Number.parseInt(process.versions.node,10) < 24) process.exit(1)'
if ($LASTEXITCODE -ne 0) { throw 'Vain requires Node.js >=24.' }
$Prefix = $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($Prefix)
$marker = Join-Path $Prefix '.vain-install'
$common = @('--prefix', $Prefix, '--ignore-scripts', '--no-audit', '--no-fund')
if ($Offline -or $Uninstall) { $common += '--offline' }
function Assert-ManagedPrefix {
  $dir = Get-Item -LiteralPath $Prefix -Force
  $file = Get-Item -LiteralPath $marker -Force
  if (($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      ($file.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      $file.PSIsContainer -or [IO.File]::ReadAllText($marker).Trim() -ne 'vain:npm') {
    throw 'Not a managed Vain installation.'
  }
}
if ($Uninstall) {
  Assert-ManagedPrefix
  & $node $driver npm uninstall @common 'vain' '@vain/sdk'
  if ($LASTEXITCODE -ne 0) { throw 'Vain uninstall failed.' }
  Write-Output 'Uninstalled Vain; user state was not removed.'
  return
}
$raw = & $node $driver verify $PSScriptRoot
if ($LASTEXITCODE -ne 0) { throw 'Vain release verification failed.' }
$report = $raw | ConvertFrom-Json
$packages = @($report.vain.path)
if ($Sdk) {
  if (-not $report.sdk) { throw 'Missing SDK package tarball.' }
  $packages += $report.sdk.path
}
if (Test-Path -LiteralPath $marker) { Assert-ManagedPrefix }
else {
  $dir = [IO.Directory]::CreateDirectory($Prefix)
  if (($dir.Attributes -band [IO.FileAttributes]::ReparsePoint) -or
      (Get-ChildItem -LiteralPath $Prefix -Force | Select-Object -First 1)) {
    throw 'Choose a new or empty installation prefix.'
  }
  $stream = [IO.File]::Open($marker, 'CreateNew', 'Write', 'None')
  try {
    $bytes = [Text.Encoding]::ASCII.GetBytes("vain:npm`n")
    $stream.Write($bytes, 0, $bytes.Length)
  } finally { $stream.Dispose() }
}
& $node $driver npm install @common @packages
if ($LASTEXITCODE -ne 0) { throw 'Vain install or upgrade failed.' }
Write-Output "Installed or upgraded Vain $($report.vain.version); user state was not changed."
Write-Output "Run: $(Join-Path $Prefix 'node_modules\.bin\vain.cmd') --version"
