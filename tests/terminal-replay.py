"""Replay the installed Vain bin through a POSIX PTY; no terminal/test dependencies."""
import argparse
import codecs
import errno
import fcntl
import json
import math
import os
from pathlib import Path
import pty
import re
import secrets
import select
import shutil
import signal
import struct
import subprocess
import tempfile
import termios
import time
import unicodedata
import urllib.request

ROOT = Path(__file__).resolve().parents[1]
FIXTURE = ROOT / "tests/fixtures"
NODE = shutil.which("node")
ENTER, ESC, DOWN, LEFT, PGUP, PGDN = b"\r", b"\x1b", b"\x1b[B", b"\x1b[D", b"\x1b[5~", b"\x1b[6~"
CTRL_C, CTRL_D, CTRL_R, CTRL_T, CTRL_Y = b"\x03", b"\x04", b"\x12", b"\x14", b"\x19"
CTRL_L, CTRL_P = b"\x0c", b"\x10"
INSTRUCTION = ("Add optional locale to AccountDto and use it in both consumers, preserving displayName fallback. "
               "Add regression coverage. For this fixture the two functions should return locale when present, "
               "otherwise displayName. Preserve USER-NOTE.txt and run npm test.")


def percentile(numbers):
    return round(sorted(numbers)[math.ceil(.95 * len(numbers)) - 1], 2)


class Screen:
    """Small viewport decoder for the CSI/SGR operations emitted by Ink."""
    def __init__(self, columns, rows):
        self.x = self.y = 0
        self.inverse = False
        self.pending = ""
        self.resize(columns, rows)

    def resize(self, columns, rows):
        self.columns, self.rows = columns, rows
        self.x, self.y = min(self.x, columns - 1), min(self.y, rows - 1)
        self.cells = [[(" ", False)] * columns for _ in range(rows)]

    def text(self):
        return "\n".join("".join(c for c, _ in row).rstrip() for row in self.cells)

    def update(self, decoded):
        text = self.pending + decoded
        self.pending = ""
        i = 0
        while i < len(text):
            char = text[i]
            i += 1
            if char == "\x1b":
                if i == len(text):
                    self.pending = char
                    break
                if text[i] != "[":
                    i += 1
                    continue
                match = re.match(r"\[([0-?]*)([ -/]*)([@-~])", text[i:])
                if not match:
                    self.pending = text[i-1:]
                    break
                i += len(match[0])
                raw, _, code = match.groups()
                if raw.startswith("?"):
                    if "1049" in raw and code == "h":
                        self.resize(self.columns, self.rows)
                        self.x = self.y = 0
                    continue
                args = [int(x or 0) for x in raw.split(";")]
                n = args[0] or 1
                if code == "A": self.y -= n
                elif code == "B": self.y += n
                elif code == "C": self.x += n
                elif code == "D": self.x -= n
                elif code == "E": self.y, self.x = self.y + n, 0
                elif code == "F": self.y, self.x = self.y - n, 0
                elif code == "G": self.x = n - 1
                elif code in ("H", "f"): self.y, self.x = n - 1, (args[1] or 1) - 1 if len(args) > 1 else 0
                elif code == "J" and args[0] in (2, 3): self.resize(self.columns, self.rows)
                elif code == "J" and args[0] == 0:
                    self.cells[self.y][self.x:] = [(" ", False)] * (self.columns - self.x)
                    for row in self.cells[self.y+1:]: row[:] = [(" ", False)] * self.columns
                elif code == "K":
                    start, end = (0, self.columns) if args[0] == 2 else ((0, self.x + 1) if args[0] == 1 else (self.x, self.columns))
                    self.cells[self.y][start:end] = [(" ", False)] * (end - start)
                elif code == "m":
                    for attr in args:
                        if attr in (0, 27): self.inverse = False
                        elif attr == 7: self.inverse = True
                self.y = max(0, min(self.rows - 1, self.y))
                self.x = max(0, min(self.columns - 1, self.x))
            elif char == "\r":
                self.x = 0
            elif char == "\n":
                if self.y < self.rows - 1: self.y += 1
                else: self.cells = self.cells[1:] + [[(" ", False)] * self.columns]
            elif char >= " " and char != "\x7f":
                if unicodedata.combining(char) and self.x > 0:
                    c, attr = self.cells[self.y][self.x-1]
                    self.cells[self.y][self.x-1] = (c + char, attr)
                else:
                    self.cells[self.y][self.x] = (char, self.inverse)
                    self.x = min(self.columns - 1, self.x + (2 if unicodedata.east_asian_width(char) in ("W", "F") else 1))


class Terminal:
    def __init__(self, binary, workspace, state, logs, flags=(), size=(100, 26), wire_log=None, details=True, ci=False):
        self.master, self.slave = pty.openpty()
        flags0 = termios.tcgetattr(self.slave)
        # Do not mistake the kernel's cooked echo for an editable application prompt.
        flags0[3] &= ~termios.ECHO
        termios.tcsetattr(self.slave, termios.TCSANOW, flags0)
        self.screen = Screen(*size)
        self.resize(*size)
        env = {"PATH": os.environ["PATH"], "TERM": "xterm-256color", "LANG": "en_US.UTF-8",
               "HOME": str(logs.parent), "TMPDIR": str(logs.parent), "VAIN_TEST_NETWORK_LOG": str(logs),
               "NODE_OPTIONS": f"--import={FIXTURE / 'observe-network.mjs'}", "FORCE_COLOR": "1"}
        if wire_log: env["VAIN_TEST_WIRE_LOG"] = str(wire_log)
        if ci: env["CI"] = "true"
        self.raw, self.decoder = "", codecs.getincrementaldecoder("utf-8")("replace")
        self.start = time.perf_counter()
        self.alternate = "--scrollback" not in flags
        state_flags = ["--state-dir", str(state)] if state is not None else []
        display_flags = ["--details"] if details else []
        self.proc = subprocess.Popen([str(binary), *state_flags, *display_flags, "--metrics", *flags],
                                     cwd=workspace, env=env, stdin=self.slave, stdout=self.slave, stderr=self.slave)

    def resize(self, columns, rows):
        if (columns, rows) != (self.screen.columns, self.screen.rows):
            # A resize preserves the terminal's existing cells; Ink will repaint.
            previous = self.screen.cells
            self.screen.resize(columns, rows)
            for idx, row in enumerate(previous[:rows]):
                self.screen.cells[idx][:min(columns, len(row))] = row[:columns]
        fcntl.ioctl(self.slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, columns, 0, 0))
        if hasattr(self, "proc"): self.proc.send_signal(signal.SIGWINCH)

    def send(self, keys):
        os.write(self.master, keys.encode() if isinstance(keys, str) else keys)

    def read(self, timeout):
        if not select.select([self.master], [], [], timeout)[0]: return
        try: data = os.read(self.master, 65536)
        except OSError as error:
            if error.errno == errno.EIO: return
            raise
        text = self.decoder.decode(data)
        self.raw += text
        self.screen.update(text)

    def wait(self, pattern, seconds=8, raw=False):
        if isinstance(pattern, str):
            needle = pattern
            pattern = lambda text: needle in text
        end = time.perf_counter() + seconds
        while time.perf_counter() < end:
            if pattern(self.raw if raw else self.screen.text()): return time.perf_counter()
            if self.proc.poll() is not None: break
            self.read(min(.08, max(0, end - time.perf_counter())))
        raise AssertionError(f"PTY timeout: {locals().get('needle', pattern)}\n{self.screen.text()}\nraw tail={self.raw[-1800:]!r}")

    def command(self, text):
        self.send(text)
        self.send(ENTER)

    def ready(self):
        self.wait("\x1b[?2004h", raw=True)

    def close(self):
        try:
            if self.proc.poll() is None:
                self.send(CTRL_C)
                self.wait("VAIN_METRICS ", raw=True)
            self.proc.wait(timeout=5)
            # Drain trailing bytes (including signal-exit's terminal restore).
            for _ in range(3): self.read(.02)
            assert self.proc.returncode == 0, self.raw[-2000:]
            assert ("\x1b[?1049h" in self.raw) == ("\x1b[?1049l" in self.raw) == self.alternate
            assert "\x1b[?2004l" in self.raw, "terminal modes not restored"
            assert termios.tcgetattr(self.slave)[3] & termios.ICANON, "terminal raw mode not restored"
            return json.loads(re.search(r"VAIN_METRICS (\{[^\r\n]*\})", self.raw)[1])
        finally:
            self.dispose()

    def dispose(self):
        if self.proc.poll() is None:
            self.proc.terminate()
            try: self.proc.wait(timeout=2)
            except subprocess.TimeoutExpired: self.proc.kill(); self.proc.wait()
        for fd in (self.master, self.slave):
            try: os.close(fd)
            except OSError: pass


def config(state, port, live=None):
    state.mkdir(mode=0o700)
    models = [dict(key=key, runtime="ollama", model=name, endpoint=f"http://127.0.0.1:{port}",
                   contextTokens=32768 if live else 131072, reserveTokens=4096,
                   evidence="milestone 4 DTO diagnostic" if live else "recorded PTY tool roundtrip",
                   tested=["read", "edit", "run"])
              for key, name in ([("live", live)] if live else [("fixture-auto", "fixture-auto"), ("fixture-pin", "fixture-pin")])]
    trusted = {"models": models}
    if live: trusted["turnBudget"] = {"timeoutMs": 480000, "modelRounds": 20}
    (state / "config.json").write_text(json.dumps(trusted))


def continue_partial(binary, root, port):
    workspace, state = root / "continue-workspace", root / "continue-state"
    workspace.mkdir()
    (workspace / "README.md").write_text("Continuation fixture evidence\n")
    config(state, port)
    path = state / "config.json"
    settings = json.loads(path.read_text())
    settings["models"][0]["tested"] = ["read", "edit"]
    settings["turnBudget"] = {"modelRounds": 2}
    path.write_text(json.dumps(settings))
    t = Terminal(binary, workspace, state, root / "continue-network",
                 ("--profile", "personal", "--model", "fixture-auto"), details=False)
    try:
        t.ready()
        t.send("Edit the partial continuation fixture.\r")
        t.wait("Turn blocked · model round budget")
        t.wait("/recover")
        t.send("/continue\r")
        t.wait("Linked continuation verified.")
        t.close()
    finally:
        t.dispose()
    print(json.dumps({"continue": "partial turn routed with original capabilities"}), flush=True)


def steer(binary, root, port):
    workspace, state = root / "steer-workspace", root / "steer-state"
    workspace.mkdir()
    (workspace / "README.md").write_text("Steering fixture evidence\n")
    config(state, port)
    t = Terminal(binary, workspace, state, root / "steer-network",
                 ("--profile", "personal", "--model", "fixture-auto"), details=False)
    try:
        t.ready()
        t.command("Inspect the steering fixture.")
        t.wait("Round 1")
        t.command("/steer Use the README evidence only.")
        t.command("Inspect the separate follow-up.")
        t.wait("Separate follow-up verified.")
        t.close()
    finally:
        t.dispose()
    print(json.dumps({"steering": "next round, separate follow-up"}), flush=True)


def approval(t, command):
    t.wait("Approve run")
    t.wait(f'Run "{command}')
    t.send(CTRL_Y)


def welcome_view(binary, root):
    workspace, state, log = root / "signal", root / "signal-state", root / "signal-network"
    workspace.mkdir()
    state.mkdir(mode=0o700)
    t = Terminal(binary, workspace, state, log, details=False)
    try:
        t.ready()
        t.wait("vain / signal")
        t.wait("──●──┼── /sessions")
        t.wait("vain doctor --offline")
        t.wait("Start Ollama, then /models to select an installed model.")
        t.wait("Ctrl+J newline")
        t.send("/mo")
        t.wait("╭─ /models ")
        t.send(CTRL_P)
        t.wait("› Actions")
        assert "──●──" not in t.screen.text()
        t.send(ESC)
        t.wait("›  /mo")
        t.resize(32, 14)
        t.wait(lambda screen: "V A I N" in screen and "›  /mo" in screen and "Ctrl+J" not in screen)
        t.resize(100, 26)
        t.wait(lambda screen: "──●──┼── /sessions" in screen and "›  /mo" in screen)
        t.send(b"\x7f" * 3)
        t.wait("Ctrl+J newline")
        assert t.close()["startupRequests"] == 0
    finally:
        t.dispose()
    assert not log.exists()
    print(json.dumps({"welcome_view": "pass"}), flush=True)


def daily_views(binary, root):
    workspace, state, log = root / "activity-workspace", root / "activity-state", root / "activity-network"
    workspace.mkdir()
    state.mkdir(mode=0o700)
    subprocess.run([NODE, str(FIXTURE / "terminal-provider.mjs"), "seed-activity", str(workspace),
                    str(state / "sessions.sqlite")], check=True)
    t = Terminal(binary, workspace, state, log, ("--profile", "personal", "--model", "private-pin"), details=False)

    def files():
        # Ignore SQLite's shared-memory coordination; compare all durable bytes and paths.
        return {p: p.read_bytes() for base in (workspace, state) for p in base.rglob("*")
                if p.is_file() and not p.name.endswith("-shm")}

    try:
        t.ready()
        t.command("/report")
        t.wait("No turn outcomes, pause checkpoints or tool activity recorded.")
        t.send(ESC)
        t.wait("activity-workspace · personal")
        t.send(CTRL_R)
        t.wait("long-pty-session")
        t.send(b"long-pty-session\r")
        t.wait("Turn blocked")
        baseline = files()
        t.command("/status")
        t.wait("Profile: personal · permissions tier 2")
        t.wait("State: idle · queue: 0")
        t.wait("Next mode: infer · model: pin private-pin")
        t.wait("Latest recorded outcome: blocked")
        t.send(ESC)
        t.wait("Turn blocked")
        t.command("/history")
        t.wait("Session activity · partial · newest first")
        t.send("historical answer 370")
        t.wait("No matches.")
        t.send(CTRL_L)
        t.wait("Answer · Historical answer 370")
        t.send(ENTER)
        t.wait("Local activity detail")
        t.wait("Historical answer 370")
        t.send(ESC)
        t.wait("Turn blocked")
        t.send(b"synthetic-private-draft" + CTRL_P + b"sanitized report\r")
        t.wait("Sanitized report")
        t.wait("Scope: loaded transcript only; older records omitted.")
        t.wait("Tools: 0 ok, 1 failed or denied, 1 unknown, 0 pending.")
        t.wait("Counts reflect recorded evidence, not independent verification.")
        for marker in ("synthetic", "historical answer", "recorded request", "long-pty-session", "private-pin",
                       "activity-workspace", "fixture-auto", str(workspace), str(state)):
            assert marker not in t.screen.text().lower(), t.screen.text()
        t.send(ESC)
        t.wait("synthetic-private-draft")
        assert files() == baseline, "opening or browsing views changed workspace or durable state"
        assert t.close()["addonRunnerStarts"] == 0
    finally:
        t.dispose()
    assert not log.exists(), "opening or browsing views attempted a network request"
    print(json.dumps({"daily_views": "pass", "provider_calls": 0}), flush=True)


def fork_view(binary, root):
    workspace, state, log = root / "fork-workspace", root / "fork-state", root / "fork-network"
    workspace.mkdir()
    state.mkdir(mode=0o700)
    sentinel = workspace / "README.md"
    sentinel.write_text("Working files are not part of the fork.\n")
    subprocess.run([NODE, str(FIXTURE / "terminal-provider.mjs"), "seed-fork", str(workspace),
                    str(state / "sessions.sqlite")], check=True)
    t = Terminal(binary, workspace, state, log, ("--profile", "personal"), details=False)

    def open_session(id):
        t.send(CTRL_R)
        t.wait("Sessions · unfinished first")
        t.send(id + "\r")
        t.wait("Session opened.")

    def fork_id():
        return re.search(r"Fork created · ([0-9a-f-]{36})", t.screen.text())[1]

    try:
        t.ready()
        open_session("long-pty-session")
        t.wait("Historical answer 2")
        t.command("/fork seed-0")
        t.wait("The original conversation remains open.")
        first = fork_id()
        assert "Historical answer 2" in t.screen.text()
        t.command("/checkpoints")
        t.wait("Fork checkpoints · loaded turns · Enter to fork")
        t.send(b"recorded request 1")
        t.wait("completed · seed-1")
        t.send(ENTER)
        t.wait(lambda screen: "Fork created · " in screen and first not in screen)
        second = fork_id()
        assert first != second
        open_session(first)
        t.wait("Historical answer 0")
        assert "Historical answer 1" not in t.screen.text()
        open_session(second)
        t.wait("Historical answer 1")
        assert "Historical answer 2" not in t.screen.text()
        open_session("long-pty-session")
        t.wait("Historical answer 2")
        assert list(workspace.iterdir()) == [sentinel]
        assert sentinel.read_text() == "Working files are not part of the fork.\n"
        assert t.close()["addonRunnerStarts"] == 0
    finally:
        t.dispose()
    assert not log.exists(), "forking or selecting a fork attempted a network request"
    print(json.dumps({"fork_view": "pass", "provider_calls": 0}), flush=True)


def launches(binary, root, samples):
    state, workspace, log = root / "startup-state", root / "startup", root / "startup-network"
    workspace.mkdir()
    # Reserve but do not listen: no provider is available for either routing mode.
    import socket
    with socket.socket() as offline:
        offline.bind(("127.0.0.1", 0))
        config(state, offline.getsockname()[1])
        results = []
        for i in range(samples + 1):
            t = Terminal(binary, workspace, state, log, ("--profile", "personal") if i == 0 else
                         ("--model", "fixture-pin") if i % 2 == 0 else (), ci=i == 0)
            try:
                if i == 0:
                    sentinel = "Disposable shell history"
                    t.screen.update(sentinel + "\r\n")
                    t.wait("\x1b[?1049h", raw=True, seconds=3)
                    assert sentinel not in t.screen.text()
                t.wait("›")
                t.send("x")
                results.append((t.wait("›  x") - t.start) * 1000)
                # Continue observing after the deferred config read has had time to run.
                dwell = time.perf_counter() + .22
                while time.perf_counter() < dwell: t.read(.02)
                assert t.close()["startupRequests"] == 0
                if i == 0: assert "\x1b[3J" not in t.raw, "startup or exit cleared terminal history"
            finally: t.dispose()
    assert not log.exists(), log.read_text() if log.exists() else ""
    result = {"first_use_ms": round(results[0], 2), "warm_n": samples, "warm_start_ms_p95": percentile(results[1:]),
              "warm_start_ms_min": round(min(results[1:]), 2), "warm_start_ms_max": round(max(results[1:]), 2),
              "offline_start_requests": 0}
    print(json.dumps(result), flush=True)
    return result


def stress(binary, root, port):
    workspace, state, log = root / "stress", root / "stress-state", root / "stress-network"
    workspace.mkdir()
    config(state, port)
    (workspace / "noisy.mjs").write_text(
        'let i = 0;\nsetInterval(() => { console.log(`noisy-${i++} ` + "x".repeat(90)); '
        'if (i % 3 === 0) console.error("FAILED_ASSERTION: valor inválido"); }, 20);\n')
    subprocess.run([NODE, str(FIXTURE / "terminal-provider.mjs"), "seed", str(workspace), str(state / "sessions.sqlite")], check=True)
    t = Terminal(binary, workspace, state, log, ("--profile", "personal"))
    latencies = []
    lost = 0
    try:
        t.ready()
        t.send(CTRL_R)
        t.wait("long-pty-session")
        t.send(DOWN)
        t.wait(lambda screen: any(line.startswith("› Saved") and "long-pty-session" in line for line in screen.splitlines()))
        t.send(ENTER)
        t.wait("Historical answer 419")
        t.command("Inspect streaming and read queued replay")
        t.wait("stream frame 0", raw=True)
        t.command("Read the queued follow-up")
        t.wait("queue:1")
        t.wait("Queued reply verified.")
        t.command("Implement replay marker and run noisy tests")
        approval(t, "node")
        t.wait(lambda screen: "run · running" in screen and "@ stress" in screen)
        # Measure a fixed, accented character sequence interleaved with live noisy output.
        text = "àéíóúçãõ Justiça, ação e revisão."
        seen = ""
        for ch in text:
            start = time.perf_counter()
            t.send(ch)
            seen += ch
            prefix = "›  " + seen
            echoed = t.wait(lambda _: any("".join(c for c, _ in row[:len(prefix)]) == prefix
                                          and row[len(prefix)] == (" ", True) for row in t.screen.cells))
            latencies.append((echoed - start) * 1000)
        screen_draft = next(line for line in t.screen.text().splitlines() if line.startswith("›  "))
        lost = len(text) - len(screen_draft[3:])
        assert screen_draft[3:] == text
        t.send(b"\n")
        t.send("\x1b[200~segunda opção\nfim\x1b[201~")
        t.wait("segunda opção")
        t.wait("fim")
        t.send(LEFT)
        t.send(PGUP)
        t.wait("↑ history")
        mark = next(line for line in t.screen.text().splitlines() if line.startswith(("you   ", "vain  ", "·     ", "tool  "))).strip()
        t.send(CTRL_D)
        t.wait("Tools · loaded transcript")
        t.send(ENTER)
        t.wait("run detail")
        t.wait("FAILED_ASSERTION")
        t.send(ESC)
        t.wait(lambda screen: "run detail" not in screen and mark in screen)
        before_resize = len(t.raw)
        t.resize(76, 24)
        t.wait(lambda raw: "\x1b[?2026l" in raw[before_resize:], raw=True)
        t.wait(mark[:52])
        t.send(CTRL_C)
        t.wait("cancelled · cancelled")
        t.wait(mark[:52])
        t.send("X")
        t.wait("fiXm")
        assert (workspace / "completed.txt").read_text() == "Edição concluída.\n"
        # Returning to the tail and scrolling deep into older pages doesn't alter the draft.
        for _ in range(22):
            t.send(PGUP)
            t.read(.035)
        assert t.wait("fiXm")
        assert any(int(n) < 380 for n in re.findall(r"Historical answer (\d+)", t.screen.text()))
        t.send(CTRL_D)
        t.wait("patch completed.txt")
        t.close()
    finally: t.dispose()
    t = Terminal(binary, workspace, state, log)
    try:
        t.ready()
        t.send(CTRL_R)
        t.wait("long-pty-session")
        t.send(DOWN)
        t.wait(lambda screen: any(line.startswith("› Saved") and "long-pty-session" in line for line in screen.splitlines()))
        t.send(ENTER)
        t.wait("cancelled · cancelled")
        t.command("/changes")
        t.wait("patch completed.txt")
        t.send(ENTER)
        t.wait("+ Edição concluída.")
        stats = t.close()
        assert stats["turnInferenceCalls"] == 0  # Opening the saved session does not repeat anything.
    finally: t.dispose()
    assert lost == 0
    print(json.dumps({"key_echo_n": len(latencies), "key_echo_ms_p95": percentile(latencies),
                      "key_echo_ms_max": round(max(latencies), 2), "lost_characters": lost,
                      "history_seed_turns": 420, "noisy_process": "interrupted", "completed_edit": "survived"}), flush=True)
    return percentile(latencies)


def dto(binary, root, port, live=None, modes=("auto", "pin"), wire_summary=False):
    state = root / (f"live-state-{modes[0]}" if live else "dto-state")
    config(state, port, live)
    for mode in modes:
        workspace = root / f"{'live' if live else 'fixture'}-{mode}"
        workspace.mkdir()
        subprocess.run([NODE, str(FIXTURE / "dto-baseline/reset.mjs"), str(workspace)], check=True,
                       env={**os.environ, "TMPDIR": str(root)}, stdout=subprocess.DEVNULL)
        image = lambda: {p.relative_to(workspace).as_posix(): p.read_bytes() for p in workspace.rglob("*") if p.is_file()}
        before = image()
        flags = ("--profile", "personal", "--model", "live" if live else "fixture-pin") if mode == "pin" else ("--profile", "personal")
        log = root / f"{workspace.name}-network"
        wire_log = root / f"{workspace.name}-wire" if wire_summary else None
        t = Terminal(binary, workspace, state, log, flags, wire_log=wire_log)
        expected = ["src/account.ts", "src/notification.ts", "src/profile.test.ts", "src/profile.ts"]
        started = time.perf_counter()
        def diff():
            after = image()
            return sorted(k for k in before.keys() | after.keys() if before.get(k) != after.get(k))
        try:
            t.ready()
            if not live:
                t.command("/context")
                t.wait("No model request estimate recorded")
                assert not log.exists()
                t.send(ESC)
                t.wait(lambda screen: "Model context" not in screen)
            started = time.perf_counter()
            t.command(INSTRUCTION)
            route_seen = None
            t.wait("Pinned; tested" if mode == "pin" else "Auto · first eligible local model")
            # Only approve this fixture's intended test, never any other command.
            deadline = time.perf_counter() + (485 if live else 15)
            approval_count = 0
            while True:
                t.wait(lambda screen: "Approve run" in screen or re.search(
                    r"(?m)^(?:completed|blocked|failed|cancelled) · ", screen), max(.1, deadline - time.perf_counter()))
                screen = t.screen.text()
                if route_seen is None: route_seen = time.perf_counter()
                if "Approve run" not in screen:
                    assert "completed · final_answer" in screen and approval_count, screen
                    break
                assert re.search(r'Run "npm test"', screen), screen
                t.send(CTRL_Y)
                approval_count += 1
                t.wait(lambda current: "Approve run" not in current, max(.1, deadline - time.perf_counter()))
            t.send(CTRL_D)
            t.wait("Tools · loaded transcript")
            t.wait("exit 0")
            verified_ms = (time.perf_counter() - started) * 1000
            if not live:
                t.send(ESC)
                t.wait(lambda screen: "Tools · loaded transcript" not in screen)
                t.command("/summary")
                t.wait("Turn summary")
                t.wait(re.compile(r"Model .*tools .*approval ").search)
                t.wait(re.compile(r"Rounds \d+/\d+ · calls \d+/\d+").search)
                t.send(ESC)
                t.wait(lambda screen: "Turn summary" not in screen)
                network = log.read_bytes()
                t.command("/context")
                t.wait("Estimated input:")
                t.wait("response reserve: 4096")
                t.wait("system and user instructions:")
                t.wait("History, results and framing:")
                t.wait("Compaction checkpoint covers 0 results")
                t.wait("Provider-reported usage: 123 input / 9 output tokens")
                assert log.read_bytes() == network
            result = t.close()
        except AssertionError:
            observed = diff()
            print(json.dumps({"dto": "live" if live else "wire fixture", "mode": mode, "pass": False,
                              "elapsed_ms": round((time.perf_counter()-started)*1000, 2),
                              "manual_corrections": 0, "observed_changed_paths": observed,
                              "unintended_paths": sorted(set(observed) - set(expected))}), flush=True)
            raise
        finally:
            t.dispose()
            if wire_log and wire_log.exists():
                print(json.dumps({"mode": mode, "wire_summary": [
                    json.loads(line) for line in wire_log.read_text().splitlines()]}), flush=True)
        changed = diff()
        unintended = sorted(set(changed) - set(expected))
        assert changed == expected, {"changed": changed, "unintended_paths": unintended}
        check = """import assert from 'node:assert/strict';
import { profileLabel } from './src/profile.ts';
import { notificationRecipient } from './src/notification.ts';
for (const f of [profileLabel, notificationRecipient]) {
  assert.equal(f({ id: '1', displayName: 'Ada' }), 'Ada');
  assert.equal(f({ id: '1', displayName: 'Ada', locale: 'pt-PT' }), 'pt-PT');
}"""
        subprocess.run([NODE, "--input-type=module", "--eval", check], cwd=workspace, check=True)
        assert result["routingInferenceCalls"] == result["startupRequests"] == 0
        calls = log.read_text().splitlines()
        assert calls.count("GET") == 1 and calls.count("POST") == result["turnInferenceCalls"]
        print(json.dumps({"dto": "live" if live else "wire fixture", "mode": mode, "npm_test": "exit 0", "changed": len(changed),
                          "first_approval_or_completion_ms": round((route_seen - started) * 1000, 2),
                          "verified_ms": round(verified_ms, 2), "manual_corrections": 0, "unintended_paths": unintended,
                          "user_note": "unchanged", "network": calls, **result}), flush=True)


def native_scrollback(binary, root, port):
    workspace, state, log = root / "scrollback", root / "scrollback-state", root / "scrollback-network"
    workspace.mkdir()
    (workspace / "README.md").write_text("# Disposable fixture\n")
    config(state, port)
    path = state / "config.json"
    trusted = json.loads(path.read_text())
    # Enough rows for the model picker to shrink visibly after the resize.
    trusted["models"].extend(dict(trusted["models"][0], key=f"extra-{i}", model=f"extra-{i}") for i in range(8))
    path.write_text(json.dumps(trusted))
    t = Terminal(binary, workspace, state, log, ("--profile", "personal", "--scrollback"),
                 size=(42, 18), details=False)
    try:
        t.ready()
        t.command("Read the scrollback fixture")
        t.wait("Final answer boundary.", raw=True)
        t.command("/models")
        t.wait("Models · applies", raw=True)
        before_resize = len(t.raw)
        t.resize(42, 10)
        t.wait(lambda raw: "Models · applies" in raw[before_resize:], raw=True)
        assert "\x1b[3J" not in t.raw, "resize cleared terminal scrollback"
        t.send(ESC)
        t.wait(lambda screen: "Models ·" not in screen)
        t.command("Read a follow-up in scrollback")
        t.wait("Queued reply verified.", raw=True)
        t.close()
        assert "\x1b[3J" not in t.raw, "resize cleared terminal scrollback"
        for line in ["Answer heading", "• Formatted item", "  code sample", "Final answer boundary.",
                     *[f"Response line {i}\r\n" for i in range(1, 23)]]:
            assert t.raw.count(line) == 1, line
        assert "completed · final_answer" not in t.raw
        assert "read README.md" not in t.raw
    finally: t.dispose()
    print(json.dumps({"native_scrollback": "pass", "columns": 42, "rows": 18}), flush=True)


def file_preview(binary, root):
    workspace, state, log = root / "show", root / "show-state", root / "show-network"
    workspace.mkdir()
    (workspace / "note card.md").write_text("# Literal heading\n**raw markup**\n```\n" + "middle\n" * 197 + "last line\n")
    (workspace / "fragment.html").write_text("<p>literal & local</p>\n")
    t = Terminal(binary, workspace, state, log, size=(42, 18))
    try:
        t.ready()
        t.command('Mostra-me o ficheiro "note card.md".')
        t.wait("Local file · note card.md")
        t.wait("# Literal heading")
        t.wait("**raw markup**")
        t.wait("```")
        assert "last line" not in t.screen.text()
        t.send(b"\x1b[F")  # End: see the continuation hint at the end of the preview.
        t.wait('More: Show "note card.md" from line 201')
        t.command('Mostra "note card.md" a partir da linha 201')
        t.wait("last line")
        metrics = t.close()
        assert metrics["turnInferenceCalls"] == metrics["startupRequests"] == 0
    finally: t.dispose()
    t = Terminal(binary, workspace, state, log, ("--scrollback",), size=(42, 18), details=False)
    try:
        t.ready()
        t.command("/show fragment.html")
        t.wait("<p>literal & local</p>", raw=True)
        metrics = t.close()
        assert metrics["turnInferenceCalls"] == metrics["startupRequests"] == 0
        assert t.raw.count("<p>literal & local</p>") == 1
    finally: t.dispose()
    assert not log.exists()
    assert not list(state.iterdir()), "preview must not create persistent session or config data"
    print(json.dumps({"local_file_preview": "pass", "normal_and_scrollback": True, "provider_calls": 0}), flush=True)


def answer_view(binary, root, port):
    workspace, state, log = root / "answer-view", root / "answer-state", root / "answer-network"
    workspace.mkdir()
    (workspace / "README.md").write_text("# Disposable fixture\n")
    (workspace / "activity-check.mjs").write_text('console.log("live-verification"); setTimeout(() => {}, 2400);\n')
    config(state, port)
    path = state / "config.json"
    trusted = json.loads(path.read_text())
    trusted["models"][0]["key"] = "display-alias"
    path.write_text(json.dumps(trusted))
    activity = r"^Round \d+ · [0-9.]+s waiting"
    t = Terminal(binary, workspace, state, log, ("--profile", "personal"), size=(42, 18), details=False)

    def sheet_offset(screen):
        position = re.search(r"\bscroll (\d+)/\d+\b", screen)
        return int(position[1]) if position else 0

    def next_detail_page():
        previous = sheet_offset(t.screen.text())
        assert previous > 0, t.screen.text()
        t.send(PGDN)
        t.wait(lambda screen: sheet_offset(screen) > previous)

    def find_in_detail(*markers, max_pages=8):
        missing = set(markers)
        for page in range(max_pages + 1):
            screen = t.screen.text()
            missing = {marker for marker in missing if marker not in screen}
            if not missing:
                return
            if page < max_pages:
                next_detail_page()
        assert not missing, f"Missing from detail: {sorted(missing)}\n{t.screen.text()}"

    try:
        t.ready()
        t.send("draft")
        t.send(CTRL_P)
        t.wait("› Actions")
        t.send("model")
        t.wait("Choose a model")
        t.send(ESC)
        t.wait(lambda screen: "› Actions" not in screen and "›  draft" in screen)
        t.send(b"\x7f" * 5)
        t.wait(lambda screen: "›  draft" not in screen)
        t.send(CTRL_P + b"keys commands\r")
        t.wait("Keys and commands")
        t.send(ESC)
        t.wait(lambda screen: "Keys and commands" not in screen)
        t.command("/help")
        t.wait("Keys and commands")
        t.wait("• Enter — send or queue a message.")
        assert "# Conversation" not in t.screen.text()
        next_detail_page()
        find_in_detail("Models and sessions")
        find_in_detail("Tools and diagnostics")
        t.send(ESC)
        t.wait(lambda screen: "Keys and commands" not in screen)
        t.command("Read the presentation fixture")
        t.wait("Final answer boundary.")
        t.wait("1 operation this turn")
        t.wait("Turn completed · final answer")
        t.wait("0 changed · no command exit recorded")
        t.wait("\x1b[?1002h\x1b[?1006h", raw=True)
        first = int(re.fullmatch(r"Response line (\d+)", t.screen.text().splitlines()[1]).group(1))
        t.send(b"\x1b[<64;2;1M\x1b[<64;2;5M")  # Header ignored; wheel up inside answer.
        t.wait(lambda screen: screen.splitlines()[1] == f"Response line {first - 3}")
        t.send(b"\x1b[<0;2;4M\x1b[<32;2;8M\x1b[<0;2;8m")  # Drag down reveals earlier lines.
        t.wait(lambda screen: screen.splitlines()[1] == f"Response line {first - 7}")
        t.send(b"\x1b[<0;2;8M\x1b[<32;2;4M\x1b[<0;2;4m\x1b[<65;2;5M")
        t.wait("Final answer boundary.")
        t.wait("answer-view · personal")
        t.wait("›")
        t.send(PGUP + PGUP)
        t.wait("Answer heading")
        t.wait("• Formatted item")
        t.wait("  code sample")
        assert any(line.startswith(" ") and line.strip() == "Read the presentation fixture" and len(line) == 41
                   for line in t.screen.text().splitlines())
        t.send(PGDN + PGDN)
        t.wait("Final answer boundary.")
        for technical in ("# Answer heading", "```", "read README.md", "tested read", "final_answer",
                          "Auto ·"):
            assert technical not in t.raw, technical
        t.command("/details")
        t.wait("read README.md · ok")
        t.wait("completed · final_answer")
        t.command("/details")
        t.wait("Final answer boundary.")
        t.command("Read the empty presentation fixture")
        t.wait(lambda screen: re.search(activity, screen, re.MULTILINE) is not None)
        assert "Waiting for display-alias" not in t.screen.text()
        t.command("Read a queued presentation request")
        t.wait("The model did not return a final answer.")
        t.wait("Queue paused. Use /go to continue.")
        t.wait("queue:1 paused")
        assert not re.search(activity, t.screen.text(), re.MULTILINE)
        assert "empty_response" not in t.screen.text()
        t.command("/drop")
        t.command("/go")
        t.wait(lambda screen: "Queue paused" not in screen)
        t.command("Run the presentation fixture")
        t.wait("Approve run")
        t.wait("? run · awaiting approval · node")
        t.send(CTRL_P)
        t.read(.15)
        assert "› Approve run" in t.screen.text()
        assert "› Actions" not in t.screen.text()
        assert "? run · awaiting approval · node" in t.screen.text()
        t.send(ESC)
        t.wait(lambda screen: "› Approve run" not in screen)
        t.command("/fork")
        t.wait(re.compile(r"Resolve the pending operation\s+before\s+forking").search)
        t.send(b"\x0e")  # Deny rather than executing the command.
        t.wait("Approval declined.")
        t.wait("Turn blocked · unresolved tool failures")
        t.wait("Last tool failure")
        t.wait("× run · denied · node --version")
        t.wait(re.compile(r"Review the last operation in\s+/summary\s+before deciding what to retry").search)
        failed_row = next(i for i, line in enumerate(t.screen.text().splitlines(), 1) if "× run · denied · node --version" in line)
        t.send(f"\x1b[<0;2;{failed_row}M\x1b[<0;2;{failed_row}m")
        t.wait("run detail")
        t.send(ESC)
        t.wait(lambda screen: "run detail" not in screen)
        assert not re.search(activity, t.screen.text(), re.MULTILINE)
        t.command("/summary")
        t.wait("Turn summary")
        t.wait("blocked · unresolved_tool_failures")
        t.wait("Blocked or interrupted")
        find_in_detail("Commands:", "node --version · denied", "No command exit recorded", max_pages=4)
        t.send(ESC)
        t.wait(lambda screen: "Turn summary" not in screen)
        t.command("Run the slow presentation fixture")
        t.wait("Approve run")
        t.wait('Run "node')
        t.wait("✓ write · +1 −0 · activity-note.txt")
        t.wait("? run · awaiting approval · node")
        assert "run · running" not in t.screen.text()
        t.send(CTRL_Y)
        t.wait(lambda screen: re.search(r"◌ run · running [0-9.]+ s · node", screen) is not None)
        t.send(b"\t")
        t.wait(lambda _: any("run · running" in "".join(c for c, _ in row) and row[0][1] for row in t.screen.cells))
        t.send(ENTER)
        t.wait("run detail")
        t.wait("live-verification")
        t.send(ESC)
        t.wait(lambda screen: "run detail" not in screen)
        # Tab and composer input can arrive in the same terminal read.
        t.send(b"\t/pin fixture-pin\r")
        t.wait(lambda screen: "Pinned fixture-pin for the next turn." in screen
               and "run · running" in screen)
        t.wait("✓ run · exit 0")
        t.wait("Command finished.")
        t.wait(lambda screen: re.search(activity, screen, re.MULTILINE) is None)
        t.wait("2 operations this turn")
        assert (workspace / "activity-note.txt").read_text() == "checked\n"
        assert "Operations · Tab" not in t.screen.text()
        t.close()
        assert t.raw.rindex("\x1b[?1006l\x1b[?1002l") > t.raw.rindex("\x1b[?1002h\x1b[?1006h")
        assert "[<64;" not in t.raw  # Reports never become draft text.
    finally: t.dispose()
    print(json.dumps({"answer_view": "pass", "columns": 42, "rows": 18}), flush=True)


def work_read(binary, root, port, live=None):
    workspace, state, log = root / "work-read", root / ".vain", root / "work-read-network"
    workspace.mkdir()
    config(state, port, live)
    path = state / "config.json"
    trusted = json.loads(path.read_text())
    trusted["profiles"] = {"work": {"approveWrites": True, "commands": "disabled"}}
    local = trusted["models"][0]
    local["tested"] = ["read"]
    trusted["models"] = [local, dict(key="cloud", runtime="openai", model="cloud-fixture",
                                    contextTokens=32768, reserveTokens=4096,
                                    evidence="cloud-denial fixture", tested=["read"])]
    path.write_text(json.dumps(trusted))
    marker = "vain-read-" + secrets.token_hex(6)
    readme = f"# Fixture\n\nREADME marker: {marker}\n"
    (workspace / "README.md").write_text(readme)
    t = Terminal(binary, workspace, None, log, ("--profile", "work"))
    try:
        t.ready()
        t.wait("work-read · work")
        t.send(CTRL_T)
        t.wait(f"{local['key']} ({local['model']}) · tested read")
        t.wait("profile disallows cloud")
        t.send(ESC)
        t.wait(lambda screen: "Models ·" not in screen)
        instruction = "Summarize the README file in one line"
        t.command(instruction + ". Reply in chat only." if live else instruction)
        t.wait(lambda screen: any(text in screen for text in
                                  ("No eligible model", "Approve write", "completed · final_answer")),
               seconds=100 if live else 8)
        assert "completed · final_answer" in t.screen.text(), t.screen.text()
        t.wait("read README.md · ok", raw=True)
        # The deterministic fixture echoes the read result; a live summary need not quote it.
        if not live: t.wait(marker, raw=True)
        result = t.close()
        assert result["startupRequests"] == result["routingInferenceCalls"] == 0
        assert result["turnInferenceCalls"] >= 2
        # /models and routing each probe once; the observer records denied external attempts too.
        calls = log.read_text().splitlines()
        assert calls == ["GET", "GET"] + ["POST"] * result["turnInferenceCalls"], calls
        assert (workspace / "README.md").read_text() == readme
    finally: t.dispose()
    print(json.dumps({"work_read": live or "fixture", "cloud": "denied", "result": "pass"}), flush=True)


def recover(binary, root, port, unknown=False):
    name = "resume-unknown" if unknown else "resume"
    workspace, state, log = root / name, root / f"{name}-state", root / f"{name}-network"
    workspace.mkdir()
    config(state, port)
    (workspace / "resume.mjs").write_text(
        'import { appendFileSync } from "node:fs"; appendFileSync("effect.txt", "once\\n");' +
        ('setTimeout(() => {}, 1600);' if unknown else ''))
    t = Terminal(binary, workspace, state, log, ("--profile", "personal"))
    try:
        t.ready()
        t.command("Run the unknown recovery fixture" if unknown else "Run unfinished recovery fixture")
        t.wait("Approve run")
        assert not (workspace / "effect.txt").exists()
        if unknown:
            t.send(CTRL_Y)
            t.wait(lambda _: (workspace / "effect.txt").exists())
        # Kill only this disposable client, before approval or before the command reports a result.
        t.proc.kill()
        t.proc.wait(timeout=5)
    finally: t.dispose()
    t = Terminal(binary, workspace, state, log, ("--model", "fixture-pin"), details=False)
    try:
        t.ready()
        t.send(CTRL_R)
        t.wait("unfinished")
        t.send(DOWN)
        t.wait(lambda screen: re.search(r"› Unfinished · .*?[0-9a-f-]{36}", screen) is not None)
        t.send(ENTER)
        t.wait("Session opened · /resume")
        t.command("/resume")
        if unknown:
            t.wait("Previous command outcome unknown")
            t.wait("? run · outcome unknown · node resume.mjs")
            assert "run · running" not in t.screen.text()
            t.send(ESC)
            t.wait(lambda screen: "› Previous command outcome unknown" not in screen and "? run · outcome unknown" in screen)
            t.send(b"\x0e")  # Skip. Never replay the command with an unknown outcome.
            t.wait("No command was replayed.")
            t.wait("Last tool failure")
        else:
            t.wait("Approve run")
            t.wait("? run · awaiting approval · node resume.mjs")
            t.send(ESC)
            t.wait(lambda screen: "› Approve run" not in screen and "? run · awaiting approval" in screen)
            t.send(CTRL_Y)
            t.wait("Original turn recovered.")
            t.wait("1 operation this turn")
        result = t.close()
        assert result["turnInferenceCalls"] == 1
        assert (workspace / "effect.txt").read_text() == "once\n"
    finally: t.dispose()
    print(json.dumps({"resumed": "original backend under different pin",
                      "operation": "outcome unknown" if unknown else "awaiting approval", "command_effects": 1}), flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--temp-dir", required=True, type=Path)
    parser.add_argument("--launches", default=30, type=int)
    parser.add_argument("--live", help="Run both DTO routes against an existing local Ollama model")
    parser.add_argument("--live-only", action="store_true")
    parser.add_argument("--live-mode", choices=["auto", "pin"], help="Limit live DTO acceptance to one route")
    parser.add_argument("--wire-summary", action="store_true", help="Count local model frame types; never print their contents")
    parser.add_argument("--work-read-only", action="store_true", help="Replay only the work README turn (fixture or --live model)")
    args = parser.parse_args()
    if (args.live_mode or args.live_only or args.wire_summary) and not args.live: parser.error("Live options require --live")
    binary = args.binary.resolve()
    with tempfile.TemporaryDirectory(prefix="vain-pty-", dir=args.temp_dir) as temporary:
        root = Path(temporary).resolve()
        if args.work_read_only and args.live:
            work_read(binary, root, 11434, args.live)
            return
        if not args.live_only:
            if not args.work_read_only:
                startup = launches(binary, root, args.launches)
                welcome_view(binary, root)
                daily_views(binary, root)
                fork_view(binary, root)
            server = subprocess.Popen([NODE, str(FIXTURE / "terminal-provider.mjs")], stdout=subprocess.PIPE, text=True)
            try:
                port = int(server.stdout.readline())
                work_read(binary, root, port)
                if args.work_read_only: return
                file_preview(binary, root)
                answer_view(binary, root, port)
                native_scrollback(binary, root, port)
                echo = stress(binary, root, port)
                dto(binary, root, port)
                recover(binary, root, port)
                recover(binary, root, port, unknown=True)
                continue_partial(binary, root, port)
                steer(binary, root, port)
                with urllib.request.urlopen(f"http://127.0.0.1:{port}/observations", timeout=2) as response:
                    observed = json.load(response)
                for key in ("fixture-auto", "fixture-pin"):
                    assert len([r for r in observed if r.get("model") == key and r["last"] == INSTRUCTION]) == 4
                assert len([r for r in observed if r.get("last") == "Read the queued follow-up"]) == 1
                steering = ["Inspect the steering fixture.", "User guidance for this turn:\nUse the README evidence only.",
                            "Inspect the separate follow-up."]
                assert [r["last"] for r in observed if r.get("last") in steering] == steering
                assert [r["model"] for r in observed if r.get("last") == "Run unfinished recovery fixture"] == ["fixture-auto"] * 2
                assert startup["warm_start_ms_p95"] <= 300, startup
                assert echo < 50, echo
            finally:
                server.terminate()
                server.wait(timeout=5)
        if args.live:
            failed = False
            for mode in ((args.live_mode,) if args.live_mode else ("auto", "pin")):
                try:
                    dto(binary, root, 11434, args.live, (mode,), args.wire_summary)
                except AssertionError as error:
                    print(str(error), flush=True)
                    failed = True
            if failed: raise SystemExit(1)


if __name__ == "__main__":
    main()
