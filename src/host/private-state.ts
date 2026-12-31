import { execFileSync } from "node:child_process";
import type { Stats } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { hostPlatform, windowsRunner, windowsRunnerAvailable } from "./native-platform.js";

// Windows POSIX mode bits do not describe an ACL. Only the owner, SYSTEM and
// Administrators may be granted access. Never repair an existing ACL in place.
const script = `
$ErrorActionPreference = 'Stop'
$path = $env:VAIN_PRIVATE_PATH
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')
if ($env:VAIN_PRIVATE_ACTION -eq 'create' -and -not [IO.Directory]::Exists($path)) {
  $security = New-Object Security.AccessControl.DirectorySecurity
  $security.SetAccessRuleProtection($true, $false)
  $security.SetOwner($user)
  foreach ($id in $trusted) {
    $sid = [Security.Principal.SecurityIdentifier]::new($id)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $security.AddAccessRule($rule)
  }
  [IO.DirectoryInfo]::new($path).Create($security)
}
$item = Get-Item -LiteralPath $path -Force
if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
$acl = Get-Acl -LiteralPath $path
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $user.Value) { exit 1 }
$rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
if (-not $rules.Count) { exit 1 }
foreach ($rule in $rules) {
  if ($rule.AccessControlType -eq 'Allow' -and $trusted -notcontains $rule.IdentityReference.Value) { exit 1 }
}
`;

function windowsPrivate(path: string, action: "check" | "create") {
  const root = process.env.SystemRoot;
  if (!root || !isAbsolute(root)) return false;
  try {
    if (action === "check" && windowsRunnerAvailable()) {
      execFileSync(windowsRunner, ["--state-check", resolve(path)],
        { env: { SystemRoot: root }, cwd: root, windowsHide: true, timeout: 5000, stdio: "ignore" });
      return true;
    }
    execFileSync(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
    ], { env: { SystemRoot: root, VAIN_PRIVATE_PATH: path, VAIN_PRIVATE_ACTION: action,
      PSModulePath: join(root, "System32", "WindowsPowerShell", "v1.0", "Modules") },
      cwd: root, windowsHide: true, timeout: 5000, stdio: "ignore" });
    return true;
  } catch { return false; }
}

export function createWindowsPrivateDirectory(path: string) {
  if (!windowsPrivate(path, "create")) throw new Error("Vain state requires a private owner-only Windows ACL");
}

export function ownerControlled(path: string, info: Stats, mask: number) {
  return hostPlatform === "win32" ? windowsPrivate(path, "check")
    : info.uid === process.getuid?.() && !(info.mode & mask);
}

export function privateSessionFile(path: string, info: Stats) {
  return hostPlatform === "win32" ? windowsPrivate(path, "check") : !(info.mode & 0o077);
}
