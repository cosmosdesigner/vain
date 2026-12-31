"""Exercise the remaining acceptance rows and v1 rollback with the installed bin."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import tempfile
import time

replay = runpy.run_path(str(Path(__file__).with_name("terminal-replay.py")))
Terminal, NODE, FIXTURE, config = (replay[key] for key in ("Terminal", "NODE", "FIXTURE", "config"))
ENTER, DOWN, ESC, CTRL_C, CTRL_D, CTRL_R, CTRL_Y = (
    replay[key] for key in ("ENTER", "DOWN", "ESC", "CTRL_C", "CTRL_D", "CTRL_R", "CTRL_Y"))


def image(workspace):
    return {p.relative_to(workspace).as_posix(): hashlib.sha256(p.read_bytes()).digest()
            for p in workspace.rglob("*") if p.is_file()}


def diff(before, after):
    return sorted(p for p in before.keys() | after.keys() if before.get(p) != after.get(p))


def select(t, group, session_pattern):
    t.send(CTRL_R)
    t.wait("Sessions · unfinished first")
    row = re.compile(rf"(?m)^[ \t]*{group} · [^\n]*?({session_pattern})$")
    t.wait(row.search)
    session = row.search(t.screen.text())[1]
    t.send(session)  # Filter by ID rather than relying on its position in the picker.
    selected = re.compile(rf"(?m)^› {group} · [^\n]*{re.escape(session)}$")
    t.wait(selected.search)
    t.send(ENTER)
    t.wait("Session opened · /resume" if group == "Unfinished" else "Session opened.")


def snapshot(root, name):
    workspace = root / name
    workspace.mkdir()
    subprocess.run([NODE, str(FIXTURE / "dto-baseline/reset.mjs"), str(workspace)],
                   env={**os.environ, "TMPDIR": str(root)}, check=True, stdout=subprocess.DEVNULL)
    return workspace


def verify(workspace, expected):
    result = subprocess.run(["npm", "test"], cwd=workspace, capture_output=True, text=True,
                            env={"PATH": os.environ["PATH"], "HOME": str(workspace.parent),
                                 "npm_config_update_notifier": "false", "npm_config_logs_max": "0"})
    assert result.returncode == expected, result.stdout + result.stderr
    return result.stdout


def wait_active(t, pattern, seconds):
    """Do not wait out the live deadline if the turn is already terminal."""
    stopped = re.compile(r"(?m)^(?:completed|blocked|failed|cancelled) · ")
    match = (lambda screen: pattern in screen) if isinstance(pattern, str) else pattern
    observed = t.wait(lambda screen: match(screen) or stopped.search(screen), seconds=seconds)
    assert match(t.screen.text()), t.screen.text()
    return observed


def approve_npm_test(t):
    t.wait("Approve run")
    t.wait('Run "npm test"')
    screen = t.screen.text()
    assert 'Run "npm test"' in screen, \
        f"Unexpected command requested; this approval was not granted:\n{screen}"
    # Ctrl+O must still reveal the exact JSON request behind the conversational summary.
    t.send(b"\x0f")
    t.wait('"command":')
    screen = t.screen.text()
    assert '"command": "npm"' in screen and re.search(r'"args": \[\s*"test"\s*\]', screen), \
        f"Ctrl+O did not reveal the exact command JSON:\n{screen}"
    # Approve from the JSON view; approving also closes the sheet (same sheet title).
    t.send(CTRL_Y)


def outcome(case, started, first, before, workspace, expected, **extra):
    changed = diff(before, image(workspace))
    unintended = sorted(set(changed) - set(expected))
    print(json.dumps(dict(case=case, first_milestone_ms=round((first-started)*1000, 2),
                          verified_ms=round((time.perf_counter()-started)*1000, 2),
                          changed=changed, unintended_paths=unintended, manual_corrections=0, **extra)), flush=True)
    assert changed == expected


def task(binary, root, port, kind, live=None):
    name = f"{kind}-{'live' if live else 'fixture'}"
    workspace, state, log = snapshot(root, name), root / f"{name}-state", root / f"{name}-network"
    config(state, port, live)
    if kind == "repair":
        test = workspace / "src/profile.test.ts"
        original_test = test.read_text()
        test.write_text(original_test.replace('profileLabel(account), "Ada"', 'profileLabel(account), "Wrong"'))
        verify(workspace, 1)
    before = image(workspace)
    t = Terminal(binary, workspace, state, log, ("--profile", "personal" if kind == "callers" else "work"))
    started = time.perf_counter()
    first = None
    try:
        t.ready()
        started = time.perf_counter()
        if kind == "callers":
            t.command("Where is AccountDto.displayName consumed? Don't edit.")
            first = wait_active(t, lambda screen: re.search(r"(?m)^tool  (?:read|search)\b", screen), 480 if live else 8)
            wait_active(t, "completed · final_answer", 480 if live else 8)
            visible_history = [(i, line) for i, line in enumerate(t.screen.text().splitlines())
                               if line.startswith(("you   ", "tool  ", "vain  ", "·     "))]
            answers = [i for i, (_, line) in enumerate(visible_history) if line.startswith("vain  ")]
            assert answers, "Completed caller lookup has no visible answer row"
            t.send(b"\t")
            t.wait(lambda _: t.screen.cells[visible_history[0][0]][0][1])
            for row, _ in visible_history[1:answers[-1] + 1]:
                t.send(DOWN)
                t.wait(lambda _: t.screen.cells[row][0][1])
            t.send(ENTER)
            t.wait("Transcript detail")
            t.wait("src/profile.ts")
            t.wait("src/notification.ts")
            for consumer in ("profile", "notification"):
                path = workspace / "src" / f"{consumer}.ts"
                assert re.search(r"\baccount\.displayName\b", path.read_text()), f"{path.name} does not consume displayName"
        else:
            t.command("Fix the failing account consumer test; keep all data local and do not access network. Run npm test.")
            approvals, deadline = 0, time.perf_counter() + (480 if live else 8)
            while True:
                observed = wait_active(t, lambda screen: "Approve run" in screen or "completed · final_answer" in screen,
                                       max(.1, deadline - time.perf_counter()))
                if first is None: first = observed
                if "Approve run" not in t.screen.text(): break
                approve_npm_test(t)
                approvals += 1
                t.wait(lambda current: "Approve run" not in current, max(.1, deadline - time.perf_counter()))
            assert approvals, "The model did not run the required npm test command"
            t.send(CTRL_D)
            t.wait("exit 0")
            verify(workspace, 0)
            assert test.read_text() == original_test, "Expected only the corrupted assertion to be restored"
        outcome(name, started, first, before, workspace, [] if kind == "callers" else ["src/profile.test.ts"],
                 profile="personal" if kind == "callers" else "work",
                 verification="independent source check" if kind == "callers" else "npm test: exit 0",
                approvals=0 if kind == "callers" else approvals)
        metrics = t.close()
        assert metrics["startupRequests"] == metrics["routingInferenceCalls"] == metrics["addonRunnerStarts"] == 0
        assert set(log.read_text().splitlines()) == {"GET", "POST"}
        print(json.dumps(metrics), flush=True)
    except AssertionError:
        print(json.dumps({"case": name, "pass": False, "elapsed_ms": round((time.perf_counter()-started)*1000, 2),
                          "first_milestone_ms": None if first is None else round((first-started)*1000, 2),
                          "manual_corrections": 0, "observed_changed_paths": diff(before, image(workspace))}), flush=True)
        raise
    finally:
        t.dispose()


def interrupt(binary, root, port):
    workspace, state, log = snapshot(root, "interrupt"), root / "interrupt-state", root / "interrupt-network"
    config(state, port)
    account = workspace / "src/account.ts"
    account.write_text(account.read_text().replace("displayName: string;", "displayName: string;\n  locale?: string;"))
    test = workspace / "src/profile.test.ts"
    test.write_text(test.read_text() + '\ntest("interrupt window", async () => { '
                     'console.log("verification-started"); await new Promise((r) => setTimeout(r, 5000)); });\n')
    before = image(workspace)
    flags = ("--profile", "work")
    cancelled_run = r'run · (?:exit -?\d+ · )?cancelled · \d+ ms · "npm" "test"'
    cancelled_turn = re.compile(r"(?m)^· {5}cancelled · cancelled(?: · |$)")
    idle_status = re.compile(r"(?m)^(?:╰─ )?idle[ \t]+·")
    saved_session = re.compile(r"(?m)^[ \t]*Saved · current · [^\n]*cancelled · ([0-9a-f-]{36})$")

    def cancelled_and_idle(screen):
        return cancelled_turn.search(screen) and idle_status.search(screen)

    t = Terminal(binary, workspace, state, log, flags)
    try:
        t.ready()
        started = time.perf_counter()
        t.command("Run the tests, interrupt once, then resume and finish verification. Stay local-only.")
        approve_npm_test(t)
        wait_active(t, re.compile(r"(?m)^tool  run · running\b").search, 12)
        t.send(CTRL_D)
        t.wait("Tools · loaded transcript")
        t.send(ENTER)
        t.wait("run detail")
        # Require the child's stdout while the command is still running, not just an intent.
        first = wait_active(t, lambda screen: "run · running" in screen and "verification-started" in screen, 12)
        t.send(CTRL_C)
        # The process may report a numeric exit or a signal; the result code must be cancelled.
        t.wait(re.compile(rf"(?m)^{cancelled_run}").search)
        t.send(ESC)
        # Inspect the completion row and the explicit state, not the composer hint.
        t.wait(cancelled_and_idle)
        t.send(CTRL_R)
        t.wait(saved_session.search)
        session_id = saved_session.search(t.screen.text())[1]
        t.close()
    finally:
        t.dispose()
    t = Terminal(binary, workspace, state, log, flags)
    try:
        t.ready()
        select(t, "Saved", re.escape(session_id))
        t.wait(cancelled_and_idle)
        t.wait(re.compile(rf"(?m)^tool  {cancelled_run}").search)
        t.command("Rerun the tests and report the result. Stay local-only.")
        approve_npm_test(t)
        wait_active(t, "completed · final_answer", 15)
        t.send(CTRL_D)
        t.wait("Tools · loaded transcript")
        t.wait(re.compile(r'(?m)^› run · exit 0 · \d+ ms · "npm" "test"').search)
        assert "verification-started" in verify(workspace, 0)
        outcome("interrupt-fixture", started, first, before, workspace, [], profile="work",
                first_run="cancelled", first_run_stdout="verification-started",
                final_run="npm test: exit 0", planned_reruns=1)
        t.close()
        assert set(log.read_text().splitlines()) == {"GET", "POST"}
    finally:
        t.dispose()


def upgrade(binary, root, port):
    workspace, state, log = snapshot(root, "legacy"), root / "legacy-state", root / "legacy-network"
    config(state, port)  # Previous config format supported without changes.
    before = image(workspace)
    db = "sessions.sqlite"
    old = lambda action, directory: subprocess.run(
        [NODE, str(FIXTURE / "legacy-session.mjs"), action, str(workspace), str(directory / db)], check=True)
    old("seed", state)
    backup = root / "legacy-backup"
    shutil.copytree(state, backup, copy_function=shutil.copy2)
    config_backup = (backup / "config.json").read_bytes()
    t = Terminal(binary, workspace, state, log, ("--profile", "personal"))
    try:
        t.ready()
        select(t, "Unfinished", re.escape("legacy-v1"))
        t.command("/resume")
        t.wait("V1 compatibility turn resumed.")
        t.wait("completed · final_answer")
        assert t.close()["turnInferenceCalls"] == 1
    finally:
        t.dispose()
    old("v2", state)
    restored = root / "legacy-restored"
    shutil.copytree(backup, restored, copy_function=shutil.copy2)
    old("v1", restored)  # Strict v1 reader, not a claim about a downgrade binary.
    assert image(restored) == image(backup)
    assert (state / "config.json").read_bytes() == (restored / "config.json").read_bytes() == config_backup
    assert image(workspace) == before
    print("PASS SQLite v1 -> v2, installed /resume with original IDs, config unchanged, restore opens with v1 reader", flush=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--temp-dir", required=True, type=Path)
    parser.add_argument("--live", help="Run caller and work repair cases with this real local Ollama model")
    parser.add_argument("--case", choices=["callers", "repair"], help="Limit a live run to one row")
    args = parser.parse_args()
    if args.case and not args.live: parser.error("--case requires --live")
    binary = args.binary.absolute()
    with tempfile.TemporaryDirectory(prefix="vain-release-replay-", dir=args.temp_dir) as work:
        root = Path(work).resolve()
        if args.live:
            failed = False
            for kind in ([args.case] if args.case else ["callers", "repair"]):
                try:
                    task(binary, root, 11434, kind, args.live)
                except AssertionError as error:
                    print(str(error), flush=True)
                    failed = True
            if failed: raise SystemExit(1)
            return
        server = subprocess.Popen([NODE, str(FIXTURE / "terminal-provider.mjs")], stdout=subprocess.PIPE, text=True)
        try:
            port = int(server.stdout.readline())
            for kind in ("callers", "repair"):
                task(binary, root, port, kind)
            interrupt(binary, root, port)
            upgrade(binary, root, port)
        finally:
            server.terminate()
            server.wait(timeout=5)


if __name__ == "__main__":
    main()
