import { execFileSync } from "node:child_process";
import { lstatSync, type Stats } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { hostPlatform, windowsRunner, windowsRunnerAvailable } from "./native-platform.js";

// Windows POSIX mode bits do not describe an ACL. Only the owner, SYSTEM and
// Administrators may be granted access. Never repair an existing ACL in place.
const script = `
$ErrorActionPreference = 'Stop'
$path = $env:VAIN_PRIVATE_PATH
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')
for ($parent = [IO.Directory]::GetParent($path); $null -ne $parent; $parent = $parent.Parent) {
  if (-not $parent.Exists -or ($parent.Attributes -band [IO.FileAttributes]::ReparsePoint)) { exit 1 }
}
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
    if (windowsRunnerAvailable()) {
      execFileSync(windowsRunner, [action === "check" ? "--state-check" : "--stage-parent", resolve(path)],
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
  const failure = () => new Error("Vain state requires a private owner-only Windows ACL");
  const target = resolve(path);
  const missing: string[] = [];
  try {
    let cursor = target;
    for (;;) {
      const info = lstatSync(cursor, { throwIfNoEntry: false });
      if (info) {
        if (!info.isDirectory() || info.isSymbolicLink()) throw failure();
        if (cursor === target && !windowsPrivate(target, "check")) throw failure();
        break;
      }
      missing.push(cursor);
      const parent = dirname(cursor);
      if (parent === cursor) throw failure();
      cursor = parent;
    }
    for (const directory of missing.reverse()) {
      if (windowsPrivate(directory, "create")) continue;
      // Another initializer may have won the race. Accept only a checked
      // private directory; never replace or edit an existing ACL.
      const info = lstatSync(directory, { throwIfNoEntry: false });
      if (!info?.isDirectory() || info.isSymbolicLink() || !windowsPrivate(directory, "check")) throw failure();
    }
  } catch { throw failure(); }
}

export function ownerControlled(path: string, info: Stats, mask: number) {
  return hostPlatform === "win32" ? windowsPrivate(path, "check")
    : info.uid === process.getuid?.() && !(info.mode & mask);
}

export function privateSessionFile(path: string, info: Stats) {
  return hostPlatform === "win32" ? windowsPrivate(path, "check") : !(info.mode & 0o077);
}
