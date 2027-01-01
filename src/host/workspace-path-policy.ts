// Shared by JavaScript path checks and macOS Seatbelt. Use only regex syntax
// supported by both engines, with explicit case folding for Seatbelt.
const sensitiveNames = String.raw`\.env(\.[^/]*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.gnupg|\.config|id_(rsa|ed25519)|[^/]+\.(pem|key|p12|pfx)`;
export const sensitivePathName = new RegExp(`^(${sensitiveNames})$`, "i");
const sandboxNames = String.raw`\.git|\.hg|\.svn|` + sensitiveNames;
export const sandboxSensitivePath = `/(${sandboxNames.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`)})(/|$)`;
export const sandboxSecrets = `/(${sensitiveNames.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`)})(/|$)`;

const ignored = new Set([".git", ".hg", ".svn", ".vain", "node_modules"]);
export const stageName = /^\.vain-patch-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
export const excludedWorkspaceName = (name: string) =>
  ignored.has(name.toLowerCase()) || stageName.test(name) || sensitivePathName.test(name);

// Reject NTFS streams, DOS devices and names normalized by Win32 before I/O.
export const unsafeWindowsComponent = (name: string) => /[<>:"|?*]|[. ]$/u.test(name) ||
  /^(?:con|prn|aux|nul|conin\$|conout\$|(?:com|lpt)[1-9¹²³]) *(?:\.|$)/iu.test(name);
