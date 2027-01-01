import { Box, Static, Text, useApp, useInput, usePaste, useStdout, useWindowSize, type Key } from "ink";
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { basename } from "node:path";
import { answerLines, filePreviewLines, wrapProse, type AnswerLine } from "./answer.js";
import { edit, emptyDraft, maxDraft, printable, PromptHistory, wrap, type Draft } from "./editor.js";
import { redactDisclosure } from "../core/questions.js";
import { disablePointer, enablePointer, pointerReport } from "./pointer.js";
import type { Choice, Conversation, Sheet } from "./conversation.js";
import { diagnosticLines, rowTitle, workLabel, workLines, type Row } from "./transcript.js";
import { operationLine } from "./activity.js";
import { glyph, theme } from "./theme.js";
import { actions, matchesChoice, statusLine } from "./actions.js";

function MarkdownLine({ line: { text, style, spans } }: { line: AnswerLine }) {
  return <Text bold={style === "heading"} dimColor={style === "quote"} color={style === "code" ? theme.code : undefined}>
    {spans ? spans.map(({ text, mark }, i) => <Text key={i} bold={mark === "bold"} italic={mark === "italic"}
      strikethrough={mark === "strike"} underline={mark === "link"}
      color={mark === "code" ? theme.code : mark === "link" ? theme.accent : undefined}>{text}</Text>) : text || " "}
  </Text>;
}

const help = `# Conversation
 - /help — show commands and shortcuts.
 - Ctrl+P or /actions — find an action by name or shortcut.
- Enter — send or queue a message.
- Ctrl+J / Alt+Enter — add a line. Bracketed paste keeps line breaks.
- Arrows, Home, End, Delete — edit your draft.
- Up on the first input line / Down on the last — recall prompts and restore the draft.
- Tab — complete a unique slash command; use /actions to browse.
- @path or @"with spaces" — reference a locally validated workspace file.
- PgUp / PgDn — browse. End — jump to the latest message while browsing.
- Wheel or drag — scroll when the terminal supports pointer events.
- /go — restart a paused queue. /drop — remove its oldest message.
- Esc — close a panel or interrupt. Ctrl+C — interrupt or exit when idle.
- /quit — exit Vain.

# Models and sessions
 - /models or Ctrl+T — choose a model.
 - /chatgpt — edit ChatGPT settings for the active profile.
 - /permissions — choose tier 2 (ask), 1 (trust a remote model), or 0 (YOLO).
 - /permit — allow commands to run without an approval prompt, per profile.
- /pin KEY — pin a model. /auto — select automatically.
- /sessions or Ctrl+R — open a saved conversation.
 - /resume — continue an unfinished turn.
 - /continue — start a new turn from a partial result.
 - /recover — inspect the reason and choose a recovery action.
  - /mode — choose Ask, Plan, Code, Review or infer the mode for new submissions.

# Experimental orchestration
 - /orchestrate OBJECTIVE — start a separate, read-only workspace session.
 - /orchestrate — inspect plan, active task, agents, evidence, consumption and result.
 - Ctrl+C — cancel. /resume — continue a resumable execution in the selected session.

# Approvals
- Ctrl+O — show approval details.
 - Ctrl+Y — approve the displayed scope or request a retry.
- Ctrl+N — deny or skip a retry.

# Tools and diagnostics
 - /status — see profile, permissions, route, queue and next step.
 - /history — search activity in this session. Type to filter, Enter to inspect; Ctrl+L loads older records when offered.
 - /report — open sanitized evidence counts for the loaded transcript, without writing or sending a report.
 - /checkpoints — choose a completed turn to fork. /fork [TURN-ID] — use that turn or the latest completed turn.
 - Forks copy conversation history, not files or grants. Open the copy with /sessions.
 - /steer MESSAGE — guide the active turn at its next model round.
 - Live operations: Tab, arrows, Enter to inspect; click or tap when supported.
 - /details — toggle technical history. Tab focuses it; arrows select a row; Enter opens it.
 - /tools or Ctrl+D — inspect tool results. /changes — inspect edits.
  - /summary — inspect the latest turn's recorded changes and command results.
  - /diff — open the latest recorded edit; Enter returns to the changes list.
  - /verify — open the first failed required check, if recorded.
  - /scripts [CWD] — discover package scripts without running them.
  - /context — show estimated context and reported usage for the latest recorded request.
 - /show PATH — show a local text file here. /show --from LINE PATH — continue.
- /addons — manage add-ons.
- /addon ID.COMMAND — invoke an enabled command.
- /skill — list, activate or deactivate reusable skills (.md in ~/.vain/skills or .vain/skills).
- /profile — optionally bind the workspace to a personal or work profile.
- /config — show configuration diagnostics.

# First run
 - In your project, run vain doctor --offline to check prerequisites without provider calls.
 - An unbound workspace starts local; no account or profile setup is required.
 - Start Ollama with a model already installed, then use /models or Ctrl+T to select it.
 - Choose /mode ask and start with a small question. Local trial models have unverified tool support.
 - No model listed? Check that Ollama is running and has a model installed, then reopen /models.`;
type Position = { top?: string; selected?: string };
type SheetView = { sheet?: Sheet; index: number; offset: number; filter: string };
const resetView = (previous: SheetView, sheet?: Sheet): SheetView => ({
  sheet, index: 0, offset: 0,
  filter: previous.sheet?.title.startsWith("Models") && sheet?.title.startsWith("Models") ? previous.filter : "",
});
type PrintedAnswer = Pick<Row, "id" | "text" | "filePreview">;
const cut = (text: string, width: number) => wrap(printable(text).slice(0, width * 4 + 16), width)[0]?.before ?? "";
const safe = (text: string) => printable(text);
const humanReason = (reason: string) => ({
  tool_call_budget: "tool-call limit reached",
  model_round_budget: "model-round limit reached",
  stagnant_inspection: "no progress from repeated reads",
}[reason] ?? reason.replaceAll("_", " "));
const filterChoices = (choices: Choice[], filter: string) => !filter.trim() ? choices :
  choices.filter(({ label, search }) => matchesChoice(search ? `${label} ${search}` : label, filter));
const commands = [...actions.map(([cmd]) => cmd), "/actions", "/auto", "/pin", "/show", "/addon", "/quit"];

// V-Cursor brand mark: two parallel strokes forming a "V" — the left arm in
// Acid Green, the right in Ghost White — with an Acid Green underscore cursor
// bar beneath it. Every row is 13 cells wide so the arms and the cursor bar
// keep one fixed axis when the mark is centered.
const vCursor: [string, string][] = [
  ["██", "        ██ "],
  ["██", "        ██ "],
  ["███", "      ███ "],
  ["███", "      ███ "],
  [" ███", "    ███  "],
  ["  ███", "  ███   "],
  ["   ███", "███    "],
  ["  ▄▄▄▄▄▄▄▄   ", ""],
];
const branches = [
  ["╭──", "/models", "Ctrl+T"],
  ["┼──", "/sessions", "Ctrl+R"],
  ["╰──", "/actions", "Ctrl+P"],
] as const;

const WelcomePanel = memo(function WelcomePanel({ width, height }: { width: number; height: number }) {
  const wide = width >= 72 && height >= 7;
  const logo = width >= 34 && height >= (wide ? 7 : 11);
  return <Box width={width} height={height} flexDirection="column" alignItems="center" justifyContent="center">
    <Box flexDirection={wide ? "row" : "column"} alignItems="center">
      {wide && logo ? <Box flexDirection="column" alignItems="center">
        <Box flexDirection="column">
          {vCursor.map(([arm, stroke], i) => <Text key={i}>
            <Text color={theme.accent}>{arm}</Text>{stroke && <Text color={theme.text}>{stroke}</Text>}
          </Text>)}
        </Box>
        <Text bold color={theme.text}>V A I N</Text>
        <Text color={theme.muted}>Your terminal. Amplified.</Text>
      </Box>
        : <Text bold color={theme.accent}>V A I N</Text>}
      {height >= 6 && width >= 26 && <Box flexDirection="column" marginTop={wide ? 0 : 1}>
        {branches.map(([edge, command, shortcut], i) =>
          <Text key={command}>
            <Text color={theme.signal}>{wide ? i === 1 ? " ──●──" : "      " : ""}{edge} </Text>
            <Text bold>{command.padEnd(12)}</Text><Text color={theme.muted}>{shortcut}</Text>
          </Text>)}
      </Box>}
    </Box>
    {height >= 13 && width >= 40 &&
      <Box marginTop={1} flexDirection="column" alignItems="center">
        <Text color={theme.muted}>{cut("First run? Check: vain doctor --offline", width)}</Text>
        <Text color={theme.muted}>{cut("Start Ollama, then /models to select an installed model.", width)}</Text>
        <Text color={theme.muted}>{cut("/status  current state    /addons  extensions    /help  first steps", width)}</Text>
      </Box>}
  </Box>;
});

const History = memo(function History({ rows, position, width, count }: {
  rows: Row[]; version: number; position: Position; width: number; count: number;
}) {
  const start = position.top ? Math.max(0, rows.findIndex(({ id }) => id === position.top)) : Math.max(0, rows.length - count);
  return <Box flexDirection="column">{rows.slice(start, start + count).map((row, i) => {
    const tag = row.kind === "you" ? "you" : row.kind === "vain" ? "vain" : row.kind === "tool" ? "tool" : "·";
    const title = rowTitle(row);
    const available = Math.max(1, width - 7);
    // Keep transcript rows to two lines. Full content is selectable in a detail sheet.
    const end = row.kind === "vain" && start + i === rows.length - 1 ? title.slice(-available * 4) : title.slice(0, available * 4);
    const lines = wrap(safe(end), available);
    return <Box key={row.id} flexDirection="column">
       <Text inverse={position.selected === row.id}><Text color={row.kind === "tool" ? theme.tool : theme.accent}>{tag.padEnd(6)}</Text>{lines[0]?.before}</Text>
      <Text dimColor>{"      "}{lines[1]?.before}{lines.length > 2 || end !== title ? "…" : ""}</Text>
    </Box>;
  })}</Box>;
});

export function Interface({ conversation: c, initialDetails = false, scrollback = false }: {
  conversation: Conversation; initialDetails?: boolean; scrollback?: boolean;
}) {
  const version = useSyncExternalStore(c.subscribe, c.snapshot);
  const { columns, rows: terminalHeight } = useWindowSize();
  // Ink terminates frames with a newline; reserve that row to avoid scrolling
  // the top of the alternate screen off the terminal.
  const height = Math.max(1, terminalHeight - 1);
  const { exit } = useApp();
  const { stdout } = useStdout();
  const [draft, setDraft] = useState<Draft>(emptyDraft);
  const promptHistory = useRef(new PromptHistory());
  const draftProfile = c.client?.kind ?? c.requestedProfile ?? "local";
  useEffect(() => { promptHistory.current = new PromptHistory(); }, [draftProfile]);
  const [position, setPosition] = useState<Position>({});
  const [operationFocus, setOperationFocus] = useState<string>();
  const operationFocusRef = useRef<string | undefined>(undefined);
  const focusOperation = (id: string | undefined) => {
    operationFocusRef.current = id;
    setOperationFocus(id);
  };
  const [details, setDetails] = useState(initialDetails);
  const priorTranscript = useRef(c.transcript);
  const shownPreview = useRef<string | undefined>(undefined);
  const [view, setView] = useState<SheetView>({ index: 0, offset: 0, filter: "" });
  const inputView = useRef(view);
  const shutdown = useRef(false);
  const run = (action: () => void | Promise<void>) => {
    try { void Promise.resolve(action()).catch((error: unknown) => c.report(error)); }
    catch (error) { c.report(error); }
  };
  const quit = () => {
    if (shutdown.current) return;
    shutdown.current = true;
    void c.shutdown().then(() => exit(), (error: unknown) => exit(error instanceof Error ? error : new Error("Shutdown failed")));
  };
  useEffect(() => {
    // Mount raw input and paint the composer before loading config/application modules.
    const timer = setTimeout(() => { void c.open(); }, 120);
    return () => clearTimeout(timer);
  }, [c]);
  useEffect(() => {
    process.on("SIGTERM", quit);
    process.on("SIGINT", quit);
    process.on("SIGHUP", quit);
    return () => { process.off("SIGTERM", quit); process.off("SIGINT", quit); process.off("SIGHUP", quit); };
  }, [c, exit]);
  if (priorTranscript.current !== c.transcript) {
    priorTranscript.current = c.transcript;
    setPosition({});
    focusOperation(undefined);
  }
  const latest = c.transcript.rows.at(-1);
  if (latest?.filePreview && latest.id !== shownPreview.current) {
    shownPreview.current = latest.id;
    setDetails(false);
    setPosition({ top: `${latest.id}:0` });
  }
  if (view.sheet !== c.sheet) {
    inputView.current = resetView(inputView.current, c.sheet);
    setView(inputView.current);
  }

  const width = Math.max(8, columns - 1);
  const showWelcome = !c.transcript.rows.length && !c.sheet && !details && !scrollback && c.state === "idle";
  const divider = !scrollback && !details && !c.sheet && height >= 20 && width >= 36;
  const contentHeight = height - Number(divider);
  const composed = useMemo(() => wrap(draft.text, Math.max(2, width - 3), draft.cursor), [draft, width]);
  const caretLine = composed.findIndex((line) => line.caret !== "");
  const composerHeight = Math.min(4, Math.max(1, contentHeight - 7));
  const firstComposer = Math.max(0, caretLine - composerHeight + 1);
  const composer = composed.slice(firstComposer, firstComposer + composerHeight);
  const recentOperations = details || (c.state === "idle" && !c.showFailedOperation) ? []
    : c.transcript.operations(c.operationTurn, 4, c.state === "idle");
  const activity = c.state === "interrupting" ? "Interrupting…" : c.timing ? c.activity : "";
  const feedbackLines = details || c.sheet ? [] : [c.paused && c.queued.length ? "Queue paused. Use /go to continue." : "",
    activity ? cut(activity, width) : "", c.feedback]
    .filter(Boolean).flatMap((text) => safe(text).split("\n").flatMap((line) => wrapProse(line, width)))
    .slice(0, Math.min(3, Math.max(1, contentHeight - composer.length - 4)));
  const operationCapacity = c.sheet && contentHeight < 12 ? 0 :
    Math.max(0, contentHeight - composer.length - feedbackLines.length - 5 - Number(Boolean(c.decision)));
  const operations = operationCapacity ? recentOperations.slice(-operationCapacity) : [];
  const operationHeight = operations.length ? operations.length + 1 : 0;
  const summary = c.state === "idle" ? c.transcript.latestTurn() : undefined;
  const summaryCounts = summary && [
    `${summary.files.length} changed`, summary.exits ? `${summary.exits} command exit${summary.exits === 1 ? "" : "s"} recorded` : "no command exit recorded",
    summary.failures ? `${summary.failures} tool failure${summary.failures === 1 ? "" : "s"}` : "",
  ].filter(Boolean).join(" · ");
  const cardSpace = contentHeight - composer.length - feedbackLines.length - operationHeight - 5;
  const showRecovery = summary && summary.status !== "completed";
  const cardDetails = summary ? [
    ...(showRecovery ? ["/recover · /verify · /summary"] : []),
  ].slice(0, Math.max(0, cardSpace - 2)) : [];
  const cardHeight = summary && !c.sheet && !details && cardSpace >= 2 ? 2 + cardDetails.length : 0;
  const focusedOperation = operations.findIndex(({ id }) => id === operationFocus);
  useEffect(() => {
    if (focusedOperation === -1 && operationFocus && operationFocusRef.current === operationFocus) focusOperation(undefined);
  }, [focusedOperation, operationFocus]);
  const ticking = (!details && c.timing) || operations.some(({ phase, runningSince }) => phase === "running" && runningSince !== undefined);
  const [, tick] = useState(0);
  useEffect(() => {
    if (!ticking) return;
    const timer = setInterval(() => tick((value) => value + 1), 250);
    return () => clearInterval(timer);
  }, [ticking]);
  const statusVisible = scrollback || height >= 6;
  const headerVisible = scrollback || height >= 3;
  const approvalVisible = Boolean(c.decision) && (scrollback || height >= 2);
  const bodyHeight = Math.max(0, contentHeight - composer.length - Number(headerVisible) - Number(statusVisible) - Number(approvalVisible) -
    (details && !c.sheet ? 2 : feedbackLines.length + operationHeight + cardHeight));
  const historyCount = Math.max(1, Math.floor(bodyHeight / 2));
  const rows = c.transcript.rows;
  const partialAnswer = c.before === undefined ? undefined : c.transcript.leadingDeltaId;
  const [printed, setPrinted] = useState<PrintedAnswer[]>([]);
  const printedIds = useRef(new Set<string>());
  useEffect(() => {
    if (!scrollback || c.state !== "idle") return;
    const batch: PrintedAnswer[] = [];
    for (const { id, kind, text, filePreview } of rows) {
      if (kind !== "vain" || (!filePreview && !text.trim()) || id === partialAnswer || printedIds.current.has(id)) continue;
      printedIds.current.add(id);
      batch.push({ id, text, filePreview });
    }
    if (batch.length) setPrinted((previous) => [...previous, ...batch]);
  }, [scrollback, c.state, rows, partialAnswer, version]);
  const tail = Math.max(0, rows.length - historyCount);
  const top = position.top ? Math.max(0, rows.findIndex(({ id }) => id === position.top)) : tail;
  const answers = useMemo(() => {
    if (details || scrollback) return [];
    return rows.filter(({ kind }) => kind === "you" || kind === "vain").flatMap(({ id, text, historical, kind, filePreview }, index) => {
      // The missing prefix may contain an opening code fence; show the fragment verbatim.
      const prompt = kind === "you";
      const formatted = filePreview ? filePreviewLines(filePreview, text, width) : prompt || id === partialAnswer
        ? wrap(safe(text), prompt ? Math.max(1, width - 8) : width)
          .map(({ before }) => ({ text: before, style: "prose" as const }))
        : answerLines(text, width);
      // Older pages can add lines at the start of a saved answer.
      const lines = formatted.map((line, i) => ({ ...line, prompt, key: `${id}:${historical ? i - formatted.length : i}` }));
      if (index > 0) lines.unshift({ key: `${id}:separator`, text: "", style: "prose", prompt: false });
      return lines;
    });
  }, [details, partialAnswer, rows, scrollback, width, version]);
  const answerTail = Math.max(0, answers.length - bodyHeight);
  const answerAnchor = answers.findIndex(({ key }) => key === position.top);
  const answerTop = answerAnchor < 0 ? answerTail : Math.min(answerTail, answerAnchor);
  const sheet = c.sheet;
  const isolated = sheet && "detail" in sheet && sheet.isolated;
  const pointerActive = !details && !scrollback && !sheet &&
    (operations.length > 0 || !c.decision && (answerTail > 0 || c.before !== undefined));
  const dragY = useRef<number | undefined>(undefined);
  const loadingHistory = useRef(false);
  useEffect(() => {
    if (!pointerActive) return;
    stdout.write(enablePointer);
    return () => {
      dragY.current = undefined;
      stdout.write(disablePointer);
    };
  }, [pointerActive, stdout]);
  const prompt = sheet && "prompt" in sheet ? sheet.prompt : undefined;
  const promptInput = useRef<{ sheet?: Sheet; value: string }>({ value: "" });
  if (promptInput.current.sheet !== sheet) promptInput.current = { sheet, value: "" };
  const choices = sheet && "choices" in sheet ? filterChoices(sheet.choices, view.filter) : undefined;
  const detail = useMemo(() => sheet && "detail" in sheet
    ? sheet.markdown ? answerLines(sheet.detail(), width)
      : wrap(safe(sheet.detail()), width).map(({ before }) => ({ text: before, style: "prose" as const }))
    : [], [sheet, version, width]);
  const sheetHeight = isolated ? height : bodyHeight;
  const selectHeight = Math.max(1, sheetHeight - (sheetHeight >= 3 ? 2 : Number(sheetHeight === 2)));
  const choiceIndex = Math.max(0, Math.min(view.index, (choices?.length ?? 0) - 1));
  const choiceTop = Math.max(0, choiceIndex - selectHeight + 1);
  const maxDetail = Math.max(0, detail.length - selectHeight);
  const detailTop = Math.min(view.offset, maxDetail);

  const moveAnswers = (lines: number) => {
    setPosition((previous) => {
      const anchor = answers.findIndex(({ key }) => key === previous.top);
      const from = anchor < 0 ? answerTail : Math.min(answerTail, anchor);
      const offset = Math.max(0, Math.min(answerTail, from + lines));
      return { top: offset === answerTail && lines > 0 ? undefined : answers[offset]?.key };
    });
    if (answerTop + lines <= 0 && lines < 0 && c.before !== undefined && !loadingHistory.current) {
      loadingHistory.current = true;
      run(async () => {
        try { await c.older(); } finally { loadingHistory.current = false; }
      });
    }
  };
  const page = (direction: -1 | 1) => {
    if (!details) { if (!scrollback) moveAnswers(direction * bodyHeight); return; }
    if (!rows.length) return;
    const offset = Math.max(0, Math.min(tail, top + direction * historyCount));
    setPosition({ top: offset >= tail && direction === 1 ? undefined : rows[offset]?.id,
      selected: position.selected ? rows[offset]?.id : undefined });
    if (offset === 0 && direction < 0 && c.before !== undefined) run(() => c.older());
  };
  const command = (text: string) => {
    const [name, arg, ...extra] = text.trim().split(/\s+/);
      if (extra.length && name !== "/show" && name !== "/steer" && name !== "/scripts" && name !== "/orchestrate") throw new Error("Too many slash-command arguments. See /help.");
    switch (name) {
      case "/help": return c.showDetail("Keys and commands", () => help, true);
      case "/actions": return openActions();
      case "/status":
      case "/history":
      case "/report":
        if (arg) throw new Error(`Use ${name} without arguments.`);
        return name === "/status" ? c.showStatus() : name === "/history" ? c.showHistory() : c.showSanitizedReport();
      case "/checkpoints":
        if (arg) throw new Error("Use /checkpoints without arguments.");
        return c.checkpoints();
      case "/fork": return c.fork(arg);
      case "/context": return c.showDetail("Model context", () => c.transcript.contextReport());
      case "/mode": return c.modes(arg);
      case "/summary": {
        const latest = c.transcript.latestTurn();
        const paused = c.transcript.pausedWork();
        return c.showDetail("Turn summary", () => latest ? [
           `${latest.status} · ${humanReason(latest.reason)}`,
           ...(latest.work ? workLines(latest.work) : ["Verification was not recorded in this journal."]),
           ...(latest.diagnostics ? diagnosticLines(latest.diagnostics, latest) : []),
          latest.partial ? "Partial history · load older messages for the full turn." : "",
          "", "Changed files:", ...latest.files.map((path) => `  ${path}`),
          ...(latest.files.length ? [] : ["  None recorded"]),
          "", "Commands:", ...latest.commands.map((item) => `  ${item}`),
          ...(latest.exits ? [] : ["  No command exit recorded"]),
          "", `Tool failures recorded: ${latest.failures}`,
         ].join("\n") : paused ? [...workLines(paused), "Changed paths:", ...paused.files.map(safe)].join("\n")
           : "No finished turn in the loaded transcript.");
      }
      case "/details": setDetails((value) => !value); setPosition({}); return;
       case "/models": return c.models();
       case "/chatgpt": return c.chatGPT();
       case "/permissions": return c.permissions(arg);
      case "/permit": return c.permit();
      case "/skill": return c.skills(arg?.trim() || undefined);
      case "/auto": return c.setPin();
      case "/pin": if (arg && /^[\w-]{1,48}$/.test(arg)) return c.setPin(arg); throw new Error("Use /pin KEY.");
      case "/sessions": return c.sessions();
       case "/resume": return c.resume();
       case "/orchestrate": return c.orchestrate(text.trim().slice(name.length).trim() || undefined);
      case "/recover": return c.recovery();
       case "/continue": return c.continuePartial();
       case "/steer": return c.steer(text.trim().slice(name.length));
      case "/tools": return c.tools(false);
      case "/changes": return c.tools(true);
      case "/diff": return c.latestDiff();
      case "/verify": return c.verification();
      case "/scripts": return c.scripts(text.trim().slice(name.length).trim() || ".");
      case "/show": return c.showFile(text.trim().slice(name.length).trim()).then(() => {});
      case "/addons": return c.addons();
      case "/addon": if (arg) return c.addons(arg); throw new Error("Use /addon ID.COMMAND.");
      case "/go": return c.go();
      case "/drop": return c.drop();
      case "/config": return c.showDetail("Configuration", () =>
        `${c.config?.file ?? "Config did not load"}\nWorkspace: ${c.workspace}\nProfile: ${c.client?.kind ?? "loading"}\nTurn mode: ${c.mode ?? "infer"}\n${c.notice}\nUse /models to find local or configured models; startup does not contact providers.`);
      case "/profile": if (!arg) return c.profiles(); if (arg === "personal" || arg === "work") return c.bind(arg); throw new Error("Use /profile, /profile personal or /profile work.");
      case "/quit": return quit();
      default: throw new Error("Unknown Vain command. See /help.");
    }
  };
  const openActions = () => {
    if (c.decision) return;
    c.dismiss();
    c.sheet = {
      title: "Actions",
      choices: actions.map(([name, label, shortcut]) => ({
        label: `${label}  ·  ${name}${shortcut ? `  ·  ${shortcut}` : ""}`,
        choose: () => { c.dismiss(); return command(name); },
      })),
    };
    c.changed();
  };
  // Keep draft edits local to React. Functional updates preserve batched key/paste events.
  const draftRef = useRef(draft);
  const replaceDraft = (next: Draft) => {
    draftRef.current = next;
    setDraft(next);
  };
  const changeDraft = (action: Parameters<typeof edit>[1], text?: string) => {
    const current = draftRef.current;
    if (action === "insert" && text && current.text.length + printable(text).length > maxDraft) {
      c.report(new Error(`Draft limit: ${maxDraft} characters. Input was not inserted.`));
      return;
    }
    if (action === "up" || action === "down") {
      const next = edit(current, action);
      return replaceDraft(next === current ? promptHistory.current.move(current, action === "up" ? -1 : 1) : next);
    }
    replaceDraft(edit(current, action, text));
  };
  const clearDraft = () => { promptHistory.current.reset(); replaceDraft(emptyDraft); };
  const editPrompt = (text: string, backspace = false) => {
    if (promptInput.current.sheet !== c.sheet) promptInput.current = { sheet: c.sheet, value: "" };
    const old = promptInput.current.value;
    const value = backspace ? Array.from(old).slice(0, -1).join("") : (old + printable(text).replace(/[\r\n]/g, "")).slice(0, 4096);
    promptInput.current.value = value;
    setView((v) => ({ ...v, filter: value }));
  };
  const chooseInput = (update: (previous: SheetView) => SheetView) => {
    const previous = inputView.current.sheet === c.sheet ? inputView.current : resetView(inputView.current, c.sheet);
    inputView.current = update(previous);
    setView(inputView.current);
  };
  usePaste((text) => {
    if (c.sheet && "choices" in c.sheet) {
      chooseInput((previous) => ({ ...previous, index: 0, filter: (previous.filter + safe(text).replace(/\s+/g, " ")).slice(0, 100) }));
    } else if (c.sheet && "prompt" in c.sheet) editPrompt(text);
    else if (!c.sheet || !("isolated" in c.sheet && c.sheet.isolated)) changeDraft("insert", text);
  });
  const receive = (input: string, key: Key) => {
    if (shutdown.current || key.eventType === "release") return;
    // Ink may deliver Tab, text and Enter together before React paints the focus update.
    const operationIndex = operations.findIndex(({ id }) => id === operationFocusRef.current);
    const pointer = pointerReport(input);
    if (pointer) {
      if (!pointerActive || pointer.released) { dragY.current = undefined; return; }
      const operation = pointer.x > 0 && pointer.x <= width ? operations[pointer.y - bodyHeight - 3] : undefined;
      if (operation && pointer.button === 0) { dragY.current = undefined; return run(() => c.expand(operation)); }
      if (c.decision) return;
      const inside = pointer.x > 0 && pointer.x <= width && pointer.y >= 2 && pointer.y <= bodyHeight + 1;
      if (!inside) { dragY.current = undefined; return; }
      if (pointer.button === 64 || pointer.button === 65) moveAnswers(pointer.button === 64 ? -3 : 3);
      else if (pointer.button === 0) dragY.current = pointer.y;
      else if (pointer.button === 32 && dragY.current !== undefined) {
        const offset = dragY.current - pointer.y;
        dragY.current = pointer.y;
        if (offset) moveAnswers(offset);
      } else dragY.current = undefined;
      return;
    }
    // Ink groups ordinary bytes within a read (including CR and control keys).
    // Bracketed paste takes the separate usePaste path and is never submitted.
    if (input.length > 1 && /[\x01-\x1a]/.test(input) && !key.ctrl && !key.meta) {
      for (const part of input.split(/([\x01-\x1a])/).filter(Boolean)) {
        const code = part.length === 1 ? part.charCodeAt(0) : 0;
        if (part === "\r") receive("", { ...key, return: true, shift: false });
        else if (part === "\t") receive("", { ...key, tab: true });
        else if (part === "\n") receive(part, key);
        else if (code > 0 && code <= 26) receive(String.fromCharCode(96 + code), { ...key, ctrl: true });
        else receive(part, key);
      }
      return;
    }
    if (key.ctrl) {
      switch (input.toLowerCase()) {
        case "c": if (!c.interrupt()) quit(); return;
        case "p": if (c.sheet?.title === "Actions") c.dismiss(); else openActions(); return;
        case "t": return run(() => c.models());
        case "r": return run(() => c.sessions());
        case "d": return c.tools(false);
        case "l": {
          const older = c.sheet && "choices" in c.sheet ? c.sheet.older : undefined;
          if (older && !c.decision) return run(older);
          break;
        }
        case "o": return c.inspectDecision();
        case "y": if (c.decision) c.decision.yes(); return;
        case "n": if (c.decision) c.decision.no(); return;
        case "j": if (!c.sheet || ("detail" in c.sheet && !c.sheet.isolated)) changeDraft("insert", "\n"); return;
      }
    }
    if (key.escape) {
      if (c.sheet) c.dismiss();
      else if (position.selected) setPosition(({ top }) => ({ top }));
      else if (operationIndex >= 0) focusOperation(undefined);
      else c.interrupt();
      return;
    }
    if (c.sheet && "choices" in c.sheet) {
      const current = inputView.current.sheet === c.sheet ? inputView.current : resetView(inputView.current, c.sheet);
      const filtered = filterChoices(c.sheet.choices, current.filter);
      const index = Math.max(0, Math.min(current.index, filtered.length - 1));
      if (key.return) return run(() => filtered[index]?.choose());
      if (key.upArrow || key.downArrow || key.pageUp || key.pageDown) {
        const offset = key.pageUp ? -selectHeight : key.pageDown ? selectHeight : key.upArrow ? -1 : 1;
        chooseInput((v) => ({ ...v, index: Math.max(0, Math.min(index + offset, filtered.length - 1)) }));
      } else if (key.backspace) chooseInput((v) => ({ ...v, index: 0, filter: Array.from(v.filter).slice(0, -1).join("") }));
      else if (input && !key.ctrl && !key.meta) chooseInput((v) => ({ ...v, index: 0, filter: (v.filter + safe(input)).slice(0, 100) }));
      return;
    }
    if (c.sheet && "prompt" in c.sheet) {
      const submit = c.sheet.prompt;
      if (key.return) return run(() => submit(promptInput.current.sheet === c.sheet ? promptInput.current.value : ""));
      if (key.backspace) return editPrompt("", true);
      if (input && !key.ctrl && !key.meta) editPrompt(input);
      return;
    }
    if (c.sheet && "detail" in c.sheet && c.sheet.back && key.return) return c.sheet.back();
    if (c.sheet && "detail" in c.sheet && (key.pageUp || key.pageDown || key.upArrow || key.downArrow)) {
      const by = key.pageUp ? -selectHeight : key.pageDown ? selectHeight : key.upArrow ? -1 : 1;
      chooseInput((v) => ({ ...v, offset: Math.max(0, Math.min(maxDetail, Math.min(v.offset, maxDetail) + by)) }));
      return;
    }
    if (c.sheet && "isolated" in c.sheet && c.sheet.isolated) return;
    if (key.pageUp || key.pageDown) return page(key.pageUp ? -1 : 1);
    if (!details && key.end && position.top && !sheet) { setPosition({}); return; }
    if (key.tab && !sheet) {
      const current = draftRef.current;
      const matched = /^\/[a-z]*$/.test(current.text) && current.cursor === current.text.length &&
        commands.filter(item => item.startsWith(current.text));
      if (matched && matched.length === 1 && matched[0] !== current.text) {
        return replaceDraft({ text: matched[0], cursor: matched[0].length });
      }
      if (details) setPosition(position.selected ? { top: position.top } : { top: rows[top]?.id, selected: rows[top]?.id });
      else focusOperation(operationIndex >= 0 ? undefined : operations.at(-1)?.id);
      return;
    }
    if (operationIndex >= 0 && !sheet) {
      if (key.return) return run(() => c.expand(operations[operationIndex]));
      if (key.upArrow || key.downArrow) {
        const next = Math.max(0, Math.min(operations.length - 1, operationIndex + (key.upArrow ? -1 : 1)));
        focusOperation(operations[next]?.id);
        return;
      }
      if (input || key.backspace || key.delete) focusOperation(undefined);
    }
    if (position.selected && !sheet) {
      const index = rows.findIndex((row) => row.id === position.selected);
      if (key.return && rows[index]) return run(() => c.expand(rows[index]));
      if (key.end) { setPosition({}); return; }
      if (key.upArrow || key.downArrow) {
        const next = Math.max(0, Math.min(rows.length - 1, index + (key.upArrow ? -1 : 1)));
        const first = next < top ? next : next >= top + historyCount ? next - historyCount + 1 : top;
        setPosition({ selected: rows[next]?.id, top: rows[first]?.id });
        if (next === 0 && key.upArrow && c.before !== undefined) run(() => c.older());
      }
      return;
    }
    if (key.return && !key.shift && !key.meta) {
      const value = draftRef.current.text;
      if (value.startsWith("/") && !value.includes("\n")) {
        clearDraft();
        run(() => command(value));
      } else if (c.send(value)) {
        if (!redactDisclosure(value)) promptHistory.current.remember(value);
        clearDraft();
      }
      return;
    }
    if (key.return || input === "\n") { changeDraft("insert", "\n"); return; }
    for (const [pressed, action] of [
      [key.leftArrow, "left"], [key.rightArrow, "right"], [key.home, "home"], [key.end, "end"],
      [key.upArrow, "up"], [key.downArrow, "down"], [key.backspace, "backspace"], [key.delete, "delete"],
    ] as const) if (pressed) { changeDraft(action); return; }
    if (input && !key.ctrl && !key.meta) changeDraft("insert", input);
  };
  useInput(receive);
  const now = performance.now();

   const mode = [c.activeMode ?? c.mode ?? "infer", c.pin ? `pin:${c.pinLabel ?? c.pin}` : "Auto"].join(" · ");
   const route = [c.model, c.provider].filter(Boolean).join(" ");
   const routeStatus = `${mode}${route ? `  ·  ${route}` : ""}${details && c.remaining !== undefined ? `  ·  ~${c.remaining} context at route` : ""}`;
   const approval = c.decision?.title === "Previous command outcome unknown" ? "Ctrl+Y request retry · Ctrl+N skip"
     : c.decision?.trustRoute ? "Ctrl+Y trust model in this conversation · Ctrl+N deny" : "Ctrl+Y allow once · Ctrl+N deny";
   const hint = divider && !c.decision && /^\/[a-z]*$/.test(draft.text)
     ? commands.filter(cmd => cmd.startsWith(draft.text)).join("  ")
     : "";
   const label = hint.length > width - 6 ? `${hint.slice(0, width - 8).trimEnd()} …` :
      hint || (c.decision ? "Approval required" : c.orchestrating ? "/orchestrate · Ctrl+C cancel" :
        c.state !== "idle" ? "Enter to queue · /steer to guide" :
       width >= 54 ? "Enter send  ·  Ctrl+J newline" : "Enter send");
    const header = `vain${c.permissionTier === 0 ? " · YOLO" : c.permissionTier === 1 ? " · tier 1" : ""} / ${basename(c.workspace)} · ${c.client?.kind ?? c.requestedProfile ?? "local"}`;
    const detailLines = detail.slice(detailTop, detailTop + selectHeight).map((line, i) => <MarkdownLine key={i} line={line} />);
    return <Box flexDirection="column" height={scrollback ? undefined : height} width={width}>
      {scrollback && <Static items={printed}>{({ id, text, filePreview }) =>
       <Box key={id} flexDirection="column" width={width}>
         {(filePreview ? filePreviewLines(filePreview, text, width) : answerLines(text, width))
           .map((line, i) => <MarkdownLine key={i} line={line} />)}
        <Text>{" "}</Text>
       </Box>}
     </Static>}
     {isolated ? <Box flexDirection="column" overflow="hidden">
       {(height >= 2 || scrollback) && <Text bold color={theme.accent}>{cut(`${glyph.selected} ${sheet.title}`, width)}</Text>}
       {(height >= 3 || scrollback) && <Text color={theme.muted}>{cut(`Esc back  ·  scroll ${detailTop + 1}/${Math.max(1, detail.length)}`, width)}</Text>}
       {detailLines}
     </Box> : <>
     {headerVisible && <Text bold color={theme.accent}><Text color={theme.signal}>●─ </Text>{cut(header, width - 3)}</Text>}
    {(scrollback ? sheet || details : bodyHeight > 0) && <Box flexDirection="column" height={scrollback ? undefined : bodyHeight} overflow="hidden">
      {showWelcome ? <WelcomePanel width={width} height={bodyHeight} /> : sheet ? <>
         {(scrollback || bodyHeight >= 2) && <Text bold color={theme.accent}>{cut(`${glyph.selected} ${sheet.title}`, width)}</Text>}
         {choices ? <>
           {(scrollback || bodyHeight >= 3) && <Text color={theme.muted}>{cut(`${"older" in sheet && sheet.older ? "Ctrl+L older · " : ""}${view.filter ? "⌕ " + view.filter : "⌕ type to filter"}  ·  Esc back`, width)}</Text>}
           {choices.slice(choiceTop, choiceTop + selectHeight).map(({ label }, i) =>
             <Text key={choiceTop + i} bold={choiceTop + i === choiceIndex}
               color={choiceTop + i === choiceIndex ? theme.signal : undefined}
               inverse={choiceTop + i === choiceIndex}>{cut(`${choiceTop + i === choiceIndex ? glyph.selected : " "} ${label}`, width)}</Text>)}
           {!choices.length && <Text color={theme.muted}>No matches.</Text>}
         </> : prompt ? <>
           {(scrollback || bodyHeight >= 3) && <Text color={theme.muted}>Enter submit  ·  Esc back</Text>}
           <Text><Text color={theme.accent}>{glyph.prompt} </Text>{cut(promptInput.current.value.slice(-Math.max(1, width - 3)), width - 2)}</Text>
         </> : <>
           {(scrollback || bodyHeight >= 3) && <Text color={theme.muted}>{cut(`${"back" in sheet && sheet.back ? "Enter back" : "Esc back"}  ·  scroll ${detailTop + 1}/${Math.max(1, detail.length)}`, width)}</Text>}
           {detailLines}
       </>}
       </> : details ? (rows.length
        ? <History rows={rows} version={version} position={position} width={width} count={historyCount} />
         : <Text color={theme.muted}>No messages yet  ·  /help for keys</Text>)
        : answers.slice(answerTop, answerTop + bodyHeight).map(({ key, text, prompt, ...line }) => prompt
           ? <Box key={key} justifyContent="flex-end"><Text color={theme.accent}>{glyph.prompt} {text || " "}</Text></Box>
           : <MarkdownLine key={key} line={{ text, ...line }} />)}
      </Box>}
      {operations.length > 0 && <>
        <Text color={theme.muted}>{cut(`${c.state === "idle" ? "Last tool failure" : "Operations"}${sheet ? "" : " · Tab, Enter inspect"}`, width)}</Text>
        {operations.map((row, i) => <Text key={row.id} inverse={focusedOperation === i && !sheet}
          color={row.phase === "failed" ? theme.danger : row.phase === "approval" || row.phase === "unknown" ? theme.warning : theme.tool}>
          {cut(operationLine(row, now), width)}
        </Text>)}
       </>}
       {cardHeight > 0 && summary && <>
         <Text bold color={summary.status === "completed" ? theme.active : theme.warning}>
             {cut(`Turn ${summary.status}${summary.partial ? " (history incomplete)" : ""} · ${humanReason(summary.reason)}${summary.work ? ` · ${workLabel(summary.work)}` : ""}`, width)}
         </Text>
          <Text color={theme.muted}>{cut(showRecovery
            ? cardSpace >= 3 ? summaryCounts ?? "" : `/summary · ${summaryCounts}`
            : `${summaryCounts}  ·  /summary`, width)}</Text>
         {cardDetails.map((line) => <Text key={line} color={theme.muted}>{cut(line, width)}</Text>)}
       </>}
        {details ? height >= 5 && !sheet && <Text color={theme.muted}>{cut(`${position.top ? "↑ history  ·  " : ""}${c.notice}`, width)}</Text>
       : feedbackLines.map((line, i) => <Text key={i} color={theme.muted}>{line || " "}</Text>)}
      {approvalVisible && c.decision && <Text bold color={theme.warning}>{cut(`${glyph.warning} ${approval}  ·  Ctrl+O details  ·  ${c.decision.title}`, width)}</Text>}
     {divider && <Text color={theme.muted}>╭─ <Text color={hint ? theme.signal : undefined}>{label}</Text> {"─".repeat(width - label.length - 4)}</Text>}
     {composer.map((line, index) => <Text key={firstComposer + index}><Text bold color={theme.accent}>{index === 0 ? `${glyph.prompt}  ` : "│  "}</Text>
        {line.before}<Text inverse={!choices && !prompt && !position.selected && focusedOperation < 0}>{line.caret}</Text>{line.after}</Text>)}
      {statusVisible && <Text color={c.paused && c.queued.length ? theme.warning : theme.muted}>
        {divider && <Text color={c.state === "idle" ? theme.signal : theme.warning}>╰─ </Text>}
        {cut(statusLine(c.state, c.queued.length, c.paused, routeStatus), width - (divider ? 3 : 0))}
       </Text>}
     </>}
   </Box>;
}
