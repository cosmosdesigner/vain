"""Replay draft preservation and recovery against an installed Vain binary."""
import argparse
import json
from pathlib import Path
import runpy
import subprocess
import tempfile
from urllib.request import urlopen


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", type=Path)
    parser.add_argument("--temp-dir", required=True, type=Path)
    args = parser.parse_args()
    helpers = runpy.run_path(str(Path(__file__).with_name("terminal-replay.py")))
    Terminal, config = helpers["Terminal"], helpers["config"]
    enter, esc, interrupt = (helpers[key] for key in ("ENTER", "ESC", "CTRL_C"))
    fixture = helpers["FIXTURE"] / "terminal-provider.mjs"
    with tempfile.TemporaryDirectory(prefix="vain-daily-replay-", dir=args.temp_dir) as temporary:
        root = Path(temporary).resolve()
        workspace, state = root / "workspace", root / "state"
        workspace.mkdir()
        (workspace / "activity-check.mjs").write_text('setTimeout(() => console.log("fixture check"), 500);\n')
        server = subprocess.Popen([helpers["NODE"], str(fixture)], stdout=subprocess.PIPE, text=True)
        try:
            port = int(server.stdout.readline())
            config(state, port)
            terminal = Terminal(args.binary.resolve(), workspace, state, root / "network",
                                ("--profile", "personal"), details=False)
            try:
                terminal.ready()
                terminal.command("Inspect streaming draft preservation")
                terminal.wait("stream frame")
                before = "Read streaming draft\nacentuação e lente"
                terminal.send(f"\x1b[200~{before}\x1b[201~")
                terminal.resize(39, 11)
                terminal.wait("acentuação e lente")
                terminal.send(interrupt)
                terminal.resize(75, 20)
                terminal.wait("Turn cancelled")
                terminal.send(helpers["CTRL_P"])
                terminal.wait("Actions")
                terminal.send("recover")
                terminal.wait("› Inspect recovery options")
                terminal.send(enter)
                terminal.wait("Recovery")
                terminal.send(esc)
                terminal.wait(lambda screen: "Recovery" not in screen and "acentuação e lente" in screen)
                terminal.send(enter)
                terminal.wait("Streaming draft received.")

                terminal.resize(75, 20)
                terminal.command("Run the slow presentation fixture")
                terminal.wait("Approve run")
                after = "Read approval draft\ncoração em português"
                terminal.send(f"\x1b[200~{after}\x1b[201~")
                terminal.resize(36, 10)
                terminal.wait("coração em português")
                terminal.send(helpers["CTRL_Y"])
                terminal.wait("Command finished.")
                terminal.wait("coração em português")
                terminal.send(enter)
                terminal.wait("Approval draft received.")

                terminal.resize(75, 20)
                terminal.command("/diff")
                terminal.wait("activity-note.txt")
                terminal.wait("+ checked")
                terminal.send(enter)
                terminal.wait("Changes · loaded transcript")
                terminal.send(esc)
                # Wait for the standalone Escape before sending Ctrl+C. A PTY
                # can otherwise deliver them as one escape-prefixed key.
                terminal.wait(lambda screen: "Changes · loaded transcript" not in screen
                              and "Approval draft received." in screen)
                terminal.close()
            finally:
                terminal.dispose()
            with urlopen(f"http://127.0.0.1:{port}/observations", timeout=2) as response:
                observations = json.load(response)
            observed = [record["last"] for record in observations if record.get("last") in (before, after)]
            assert observed == [before, after], observed
        finally:
            server.terminate()
            server.wait(timeout=5)
    print(json.dumps({"daily_recovery": "pass", "submitted_drafts": 2}))


if __name__ == "__main__":
    main()
