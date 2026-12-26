// Shared by JavaScript path checks and macOS Seatbelt. Use only regex syntax
// supported by both engines, with explicit case folding for Seatbelt.
const sensitiveNames = String.raw`\.env(\.[^/]*)?|\.npmrc|\.netrc|\.ssh|\.aws|\.gnupg|\.config|id_(rsa|ed25519)|[^/]+\.(pem|key|p12|pfx)`;
export const sensitivePathName = new RegExp(`^(${sensitiveNames})$`, "i");
const sandboxNames = String.raw`\.git|\.hg|\.svn|` + sensitiveNames;
export const sandboxSensitivePath = `/(${sandboxNames.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`)})(/|$)`;
export const sandboxSecrets = `/(${sensitiveNames.replace(/[a-z]/g, (letter) => `[${letter}${letter.toUpperCase()}]`)})(/|$)`;
