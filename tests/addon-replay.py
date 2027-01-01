"""Replay the add-on palette through the real Vain bin without a provider."""
import argparse
import json
from pathlib import Path
import runpy
import subprocess
import tempfile

replay = runpy.run_path(str(Path(__file__).with_name("terminal-replay.py")))
Terminal, ROOT, NODE = (replay[key] for key in ("Terminal", "ROOT", "NODE"))
ENTER, ESC = (replay[key] for key in ("ENTER", "ESC"))


def pick(terminal, label, title):
    terminal.send(label)
    terminal.wait(f"⌕ {label}")
    terminal.send(ENTER)
    terminal.wait(title)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("binary", nargs="?", type=Path, default=ROOT / "build/terminal/cli.js")
    parser.add_argument("--temp-dir", type=Path)
    parser.add_argument("--profile", default="personal", choices=["personal", "work"])
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="vain-addon-pty-", dir=args.temp_dir) as directory:
        root = Path(directory)
        workspace, state = root / "workspace", root / "state"
        (workspace / "notes").mkdir(parents=True)
        (workspace / "notes/file.txt").write_text("one\ntwo\nthree\n")
        archive, update, log = root / "line count.vain-addon", root / "line count v2.vain-addon", root / "network"
        builder = ROOT / "tests/fixtures/line-count/build.mjs"
        subprocess.run([NODE, str(builder), str(archive)],
                       check=True, stdout=subprocess.DEVNULL)
        subprocess.run([NODE, "--input-type=module", "-e",
                        'const { build } = await import(process.argv[1]); '
                        'await build(process.argv[2], { version: "2.0.0", capabilities: '
                        '[{ type: "read", pathPattern: "notes" }, { type: "read", pathPattern: "extra" }] });',
                        builder.as_uri(), str(update)], check=True)
        binary = args.binary.absolute()
        fresh = Terminal(binary, workspace, state, log, ("--profile", args.profile))
        try:
            fresh.ready()
            fresh.command("/addons")
            fresh.wait("0 instalados")
            assert fresh.close()["addonRunnerStarts"] == 0
        finally:
            fresh.dispose()
        terminal = Terminal(binary, workspace, state, log)

        def reopen():
            terminal.send(ESC)
            terminal.wait(lambda screen: "⌕ " not in screen and "Esc back" not in screen)
            terminal.command("/addons")
            terminal.wait("1 instalados")
            pick(terminal, "line-count", "line-count @ 1.0.0 · ativado")

        try:
            terminal.ready()
            terminal.command("/addons")
            terminal.wait("0 instalados")
            pick(terminal, "Instalar um ficheiro", "Install bundle or archive path")
            terminal.command(str(archive))
            terminal.wait("rever novas permissões de leitura")
            pick(terminal, "Ver manifesto", "Manifest and requested grants")
            terminal.send(ENTER)
            terminal.wait("rever novas permissões de leitura")
            pick(terminal, "Instalar sem dar", "line-count @ 1.0.0 · install")
            reopen()
            pick(terminal, "Permitir leitura: notes", "Retirar leitura: notes")
            pick(terminal, "Executar count_lines", "introduz argumentos JSON")
            terminal.command(json.dumps({"path": "notes/file.txt"}))
            terminal.wait('"lines": 3')
            reopen()
            pick(terminal, "Atualizar · escolher ficheiro", "Update bundle or archive path")
            terminal.command(str(update))
            terminal.wait("update line-count @ 2.0.0 · rever novas permissões de leitura")
            pick(terminal, "Instalar sem dar", "line-count @ 2.0.0 · update")
            terminal.wait("2.0.0")
            terminal.send(ESC)
            terminal.wait(lambda screen: "Esc back" not in screen)
            terminal.command("/addons")
            terminal.wait("1 instalados")
            pick(terminal, "line-count", "line-count @ 2.0.0 · ativado")
            terminal.wait("Permitir leitura: extra")
            terminal.wait("Retirar leitura: notes")
            pick(terminal, "Repor versão", "rollback line-count @ 1.0.0")
            pick(terminal, "Instalar", "line-count @ 1.0.0 · rollback")
            reopen()
            pick(terminal, "Retirar leitura: notes", "Permitir leitura: notes")
            pick(terminal, "Executar count_lines", "introduz argumentos JSON")
            terminal.command(json.dumps({"path": "notes/file.txt"}))
            terminal.wait("No profile grant")
            terminal.command("/addons")
            terminal.wait("1 instalados")
            pick(terminal, "line-count", "line-count @ 1.0.0 · ativado")
            pick(terminal, "Desativar", "line-count @ 1.0.0 · desativado")
            assert "Executar count_lines" not in terminal.screen.text()
            pick(terminal, "Ativar", "line-count @ 1.0.0 · ativado")
            pick(terminal, "Remove", "Remove line-count and its grants?")
            pick(terminal, "Remover pacote", "0 instalados")
            metrics = terminal.close()
            assert metrics["addonRunnerStarts"] == 2, metrics
            assert metrics["turnInferenceCalls"] == metrics["startupRequests"] == 0, metrics
            assert not log.exists() or not log.read_text().strip()
        finally:
            terminal.dispose()
    print("PASS add-on palette: fresh, inspect, install, grant, invoke, update with grant review, rollback, revoke, deny, disable, enable, remove")


if __name__ == "__main__":
    main()
