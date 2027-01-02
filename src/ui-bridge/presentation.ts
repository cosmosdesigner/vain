import type { Choice, Conversation, Sheet } from "../terminal/conversation.js";
import { printable } from "../terminal/editor.js";
import { filePreviewTitle, inferSessionName, type Row } from "../terminal/transcript.js";
import { actionNames } from "./actions.js";

// Strip styling/control sequences and common credential literals. Only explicitly
// selected presentation fields cross stdio; never serialize host/journal objects.
function scrub(text: string) {
  return printable(text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)|(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]/g, ""))
    .replace(/-----BEGIN [\w ]*PRIVATE KEY-----[\s\S]*?(?:-----END [\w ]*PRIVATE KEY-----|$)/g, "[redacted]")
    .replace(/\b(?:sk-[\w-]*|gh[pousr]_[\w-]*|github_pat_[\w-]*|eyJ[\w-]+\.[\w-]+\.[\w-]+)(?![\w-])/g, "[redacted]")
    .replace(/\b(Bearer\s+|Authorization["']?\s*[:=]\s*["']?Basic\s+)[\w./+=~-]+/gi, "$1[redacted]")
    .replace(/(\b[\w.-]*(?:[_-]key|api[_-]?key|password|secret|access[_-]?token|refresh[_-]?token|id[_-]?token|[_-]token|credential)\b["']?\s*[:=]\s*|--(?:api[_-]?key|password|secret|token|credential)\s+)(?:"[^"\n]*"|'[^'\n]*'|[^\s,;}]+)/gi,
      "$1[redacted]");
}

function display(text: string, limit: number) {
  // Avoid repeatedly sanitizing unbounded journal/model strings during streaming.
  const clean = scrub(text.slice(0, limit * 2));
  return text.length > limit * 2 || clean.length > limit ? `${clean.slice(0, limit - 1)}…` : clean;
}

export function permissionContent(decision: NonNullable<Conversation["decision"]>) {
  const raw = `${decision.summary}\n\n${decision.detail}`;
  // Never authorize an operation from an incomplete or redacted consent preview.
  if (raw.length + decision.title.length > 65536 || scrub(raw) !== raw || scrub(decision.title) !== decision.title) return;
  return { title: decision.title, text: raw };
}

const kinds = { you: "user", vain: "assistant", tool: "tool", mark: "system" } as const;
const rowBudget = 256 * 1024;
const answerBudget = 200 * 1024;
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function answerText(text: string) {
  const truncated = text.length > answerBudget * 2;
  const clean = scrub(text.slice(-answerBudget * 2)).toWellFormed();
  if (!truncated && jsonBytes(clean) <= answerBudget) return clean;
  const marker = "[Earlier answer text omitted from the bridge view.]\n\n";
  // Keep the live end once a single answer exceeds the wire budget. Measure JSON
  // bytes, including escaped newlines and quotes, and don't split a surrogate pair.
  const tail = (length: number) => clean.slice(clean.length - length).replace(/^[\uDC00-\uDFFF]/u, "");
  let low = 0, high = clean.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (jsonBytes(marker + tail(mid)) <= answerBudget) low = mid;
    else high = mid - 1;
  }
  return marker + tail(low);
}

// Mirror the Ink transcript's rowDetail diff block for code edits: a `@@ line`
// header, U+2212 (−) for removed lines and ASCII + for added lines.
export function diffPreview(value: unknown, tool: string | undefined): string[] {
  if (tool !== "patch" && tool !== "write") return [];
  if (!value || typeof value !== "object") return [];
  const diff = (value as { diff?: unknown }).diff as { before?: unknown; after?: unknown; startLine?: unknown } | undefined;
  if (!diff || typeof diff.before !== "string" || typeof diff.after !== "string") return [];
  if (!diff.before.trim() && !diff.after.trim()) return [];
  const mark = (text: string, marker: string) => text.replace(/\r?\n$/u, "").split(/\r?\n/u).map(line => `${marker} ${line}`);
  return [`@@ line ${typeof diff.startLine === "number" ? diff.startLine : "?"} @@`, ...mark(diff.before, "−"), ...mark(diff.after, "+")];
}

function toolDetail(row: Row) {
  const title = [row.tool, row.operationTarget].filter(Boolean).join(" · ");
  const lines = title ? [display(title, 400)] : [];
  if (row.elapsed !== undefined) lines.push(`${Math.round(row.elapsed)} ms`);
  // Only allowlisted built-in result fields, not raw arguments, file content,
  // journal references, or full tool payloads. Patch/write results additionally
  // expose their diff preview; the final detail is scrubbed and truncated by
  // the display() budget in rowView like every other field.
  if (row.result && row.result.length <= 64 * 1024 && row.tool &&
    ["run", "read", "search", "write", "patch", "mkdir"].includes(row.tool)) {
    try {
      const result = JSON.parse(row.result);
      if (result && typeof result === "object") {
        const excerpt = (label: string, value: unknown) => {
          if (typeof value === "string" && value.trim()) lines.push(`${label}: ${display(value.trim(), 400)}`);
        };
        if (result.ok === false) excerpt("Reason", result.message);
        lines.push(...diffPreview(result, row.tool));
        if (row.tool === "run") {
          if (Number.isSafeInteger(result.exitCode)) lines.push(`Exit code: ${result.exitCode}`);
          excerpt("stdout", result.stdout);
          excerpt("stderr", result.stderr);
        } else if (row.tool === "read" && [result.startLine, result.endLine, result.totalLines].every(Number.isSafeInteger)) {
          lines.push(`Lines ${result.startLine}–${result.endLine} of ${result.totalLines}${result.truncated ? " (partial)" : ""}`);
        } else if (row.tool === "search" && Array.isArray(result.entries)) {
          lines.push(`${result.entries.length} result(s)${result.truncated ? " (partial)" : ""}`);
        } else if (result.verified === true) lines.push("Change verified by the host.");
      }
    } catch { /* Older or invalid payloads retain only the operation summary. */ }
  }
  return lines.join("\n");
}

function rowView(row: Row) {
  const detail = row.filePreview ? filePreviewTitle(row.filePreview) :
    row.kind === "tool" ? toolDetail(row) : undefined;
  const status = row.phase ?? row.completion?.status;
  return {
    id: display(row.id, 256), kind: kinds[row.kind],
    text: row.kind === "vain" ? answerText(row.text) :
      display(row.kind === "tool" ? row.resultLabel ?? row.phase ?? "pending" : row.text, 4096),
    ...(detail && { detail: display(detail, 1800) }), ...(status && { status }),
    ...(row.kind === "tool" && row.tool && { tool: display(row.tool, 64) }),
  };
}

function transcriptWindow(rows: readonly Row[], hasOlder: boolean) {
  const answer = rows.findLastIndex(row => row.kind === "vain");
  const priority = answer < 0 ? undefined : rowView(rows[answer]);
  // Reserve the latest answer before selecting nearby rows. Budget the actual
  // wire representation, keeping room for the rest of the state and its sheet.
  let remaining = rowBudget - 512 - (priority ? jsonBytes(priority) + 1 : 0);
  const visible: { index: number; view: ReturnType<typeof rowView> }[] = [];
  for (let i = rows.length - 1; i >= 0 && visible.length < (priority ? 118 : 119); i--) {
    if (i === answer) continue;
    const view = rowView(rows[i]);
    const size = jsonBytes(view) + 1;
    if (size > remaining) break;
    remaining -= size;
    visible.push({ index: i, view });
  }
  if (priority) {
    const insert = visible.findIndex(item => item.index < answer);
    if (insert < 0) visible.push({ index: answer, view: priority });
    else visible.splice(insert, 0, { index: answer, view: priority });
  }
  const result = visible.reverse().map(item => item.view);
  const omitted = rows.length - result.length;
  if (omitted || hasOlder) result.unshift({ id: "bridge:omitted-history", kind: "system", text:
    `${omitted ? `${omitted} history row(s) omitted from the bridge view. ` : ""}Browse /history for older activity.` });
  return result;
}

// Reserve two of the 120 wire slots for navigation.
const pageSize = 118;
export const sheetPageCount = (sheet: Sheet) => "choices" in sheet ? Math.max(1, Math.ceil(sheet.choices.length / pageSize)) : 1;
export function sheetChoices(sheet: Sheet, page: number, setPage: (page: number) => void): Choice[] {
  if ("choices" in sheet) {
    const count = sheet.choices.length;
    const start = page * pageSize;
    const options = sheet.choices.slice(start, start + pageSize);
    if (page > 0) options.push({ label: "Previous page", choose: () => setPage(page - 1) });
    if (start + pageSize < count) options.push({ label: "Next page", choose: () => setPage(page + 1) });
    else if (sheet.older) {
      const load = sheet.older;
      options.push({ label: "Load older activity", choose: async () => {
        await load();
        // Stay on the same page if it has room; otherwise show the page
        // containing the first newly loaded choice.
        if (sheet.choices.length > count) setPage(Math.floor(count / pageSize));
      } });
    }
    return options;
  }
  return "detail" in sheet && sheet.back ? [{ label: "Back", choose: sheet.back }] : [];
}

export type VisibleSheet = { id: string; source: Sheet; page: number; pageCount: number; options: Choice[] };

export function present(c: Conversation, visible: VisibleSheet | undefined, routeCurrent: boolean) {
  const sheet = visible?.source;
  const pin = c.pinLabel ?? c.pin;
  const routed = routeCurrent && (!pin || c.model === pin || !!c.activeMode);
  const name = inferSessionName(c.transcript.rows);
  return {
    workspace: display(c.workspace, 4096),
    ...(c.session && { session: display(c.session, 256) }),
    ...(name && { sessionName: display(name, 256) }),
    profile: c.client?.kind ?? "local",
    agent: "Vain",
    mode: c.activeMode ?? c.mode ?? "infer",
    model: display((c.activeMode && routed && c.model) || pin || (routed && c.model ? `Auto · ${c.model}` : "Auto"), 512),
    ...(routed && c.provider && { provider: display(c.provider, 128) }),
    permissions: c.permissionTier,
    ...(routed && c.remaining !== undefined && Number.isFinite(c.remaining) && { remaining: c.remaining }),
    state: c.state === "idle" && c.submissionPending ? "working" : c.state,
    feedback: display(c.feedback || c.notice, 4096),
    rows: transcriptWindow(c.transcript.rows, c.before !== undefined),
    ...(visible && sheet && { sheet: {
      id: visible.id, title: display(sheet.title, 480) +
        (visible.pageCount > 1 ? ` · Page ${visible.page + 1}/${visible.pageCount}` : ""),
      ...(("choices" in sheet || visible.options.length > 0) && { choices: visible.options.map(choice => display(choice.label, 320)) }),
      ...("detail" in sheet && { detail: display(sheet.detail(), 16384) }),
      ...("prompt" in sheet && { prompt: true }),
    } }),
    actions: actionNames,
  };
}
