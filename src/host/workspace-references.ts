import { ToolError } from "../core/tool-error.js";

/** Bare @path or @"path with spaces", at the start of a whitespace-delimited token. */
export function workspaceReferences(text: string) {
  const paths = new Set<string>();
  const objective = text.replace(/(^|\s)@(?=["']|\S)(?:"([^"\r\n]+)"(?=\s|$)|([^\s"']+)(?=\s|$)|(\S*))/gu,
    (_token, space: string, quoted: string | undefined, unquoted: string | undefined) => {
      const path = quoted ?? unquoted;
      if (!path || path.length > 1024) throw new ToolError("invalid_reference", 'Use @path or @"path with spaces".');
      paths.add(path);
      if (paths.size > 16) throw new ToolError("invalid_reference", "Use at most 16 workspace references.");
      return space;
    });
  return { paths: [...paths], objective };
}
