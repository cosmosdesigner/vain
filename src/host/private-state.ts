import { execFileSync } from "node:child_process";
import { closeSync, lstatSync, openSync, type Stats } from "node:fs";
import { lstat, open } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { hostPlatform, windowsRunner, windowsRunnerAvailable } from "./native-platform.js";

// Windows POSIX mode bits do not describe an ACL. Only the owner, SYSTEM and
// Administrators may be granted access. Never repair an existing ACL in place.
const script = `
$ErrorActionPreference = 'Stop'
$path = $env:VAIN_PRIVATE_PATH
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$trusted = @($user.Value, 'S-1-5-18', 'S-1-5-32-544')
function Assert-PrivateAcl($target) {
  $item = Get-Item -LiteralPath $target -Force
  if ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) { exit 1 }
  $acl = Get-Acl -LiteralPath $target
  if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $user.Value) { exit 1 }
  $rules = @($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if (-not $rules.Count) { exit 1 }
  foreach ($rule in $rules) {
    if ($rule.AccessControlType -eq 'Allow' -and $trusted -notcontains $rule.IdentityReference.Value) { exit 1 }
  }
}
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
if ($env:VAIN_PRIVATE_ACTION -eq 'file') {
  Assert-PrivateAcl ([IO.Path]::GetDirectoryName($path))
  $name = [IO.Path]::GetFileName($path)
  if (-not $name -or $name.EndsWith('.') -or $name.EndsWith(' ') -or $name.Contains(':')) { exit 1 }
  $security = [Security.AccessControl.FileSecurity]::new()
  $security.SetAccessRuleProtection($true, $false)
  $security.SetOwner($user)
  foreach ($id in $trusted) {
    $sid = [Security.Principal.SecurityIdentifier]::new($id)
    $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'Allow'))
  }
  try {
    $file = [IO.FileStream]::new($path, 'CreateNew', [Security.AccessControl.FileSystemRights]::Write, 'Read',
      4096, 'None', $security)
    $file.Dispose()
  } catch {
    # PowerShell can wrap the underlying IOException in a method invocation error.
    $cause = $_.Exception
    while ($null -ne $cause.InnerException) { $cause = $cause.InnerException }
    if ($cause -is [IO.IOException] -and ((80,183) -contains ($cause.HResult -band 0xffff))) { exit 3 }
    exit 1
  }
}
Assert-PrivateAcl $path
`;

function windowsPrivate(path: string, action: "check" | "create" | "file") {
  const root = process.env.SystemRoot;
  if (!root || !isAbsolute(root)) return false;
  try {
    if (windowsRunnerAvailable()) {
      execFileSync(windowsRunner, [action === "check" ? "--state-check" : action === "file" ? "--state-file" : "--stage-parent", resolve(path)],
        { env: { SystemRoot: root }, cwd: root, windowsHide: true, timeout: 5000, stdio: "ignore" });
      return true;
    }
    execFileSync(join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe"), [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
    ], { env: { SystemRoot: root, VAIN_PRIVATE_PATH: path, VAIN_PRIVATE_ACTION: action,
      PSModulePath: join(root, "System32", "WindowsPowerShell", "v1.0", "Modules") },
      cwd: root, windowsHide: true, timeout: 5000, stdio: "ignore" });
    return true;
  } catch (error) {
    if (action === "file" && (error as { status?: number }).status === 3) {
      throw Object.assign(new Error("Private file already exists"), { code: "EEXIST" });
    }
    return false;
  }
}

function createWindowsPrivateFile(path: string) {
  if (!windowsPrivate(resolve(path), "file")) throw new Error("Could not create a private owner-controlled Windows file");
}

export function createPrivateFileSync(path: string) {
  if (hostPlatform === "win32") createWindowsPrivateFile(path);
  else closeSync(openSync(path, "wx", 0o600));
}

export async function openNewPrivateFile(path: string) {
  if (hostPlatform !== "win32") return open(path, "wx", 0o600);
  // The helper creates the file and sets its owner atomically. Contents go
  // through the file handle, never through an argument or environment value.
  createWindowsPrivateFile(path);
  const file = await open(path, "r+");
  try {
    const opened = await file.stat({ bigint: true });
    const named = await lstat(path, { bigint: true });
    if (!opened.isFile() || !named.isFile() || opened.nlink !== 1n || named.nlink !== 1n ||
        opened.dev !== named.dev || opened.ino !== named.ino || !windowsPrivate(path, "check")) {
      throw new Error("Could not verify the new private Windows file");
    }
    return file;
  } catch (error) {
    await file.close();
    throw error;
  }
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
