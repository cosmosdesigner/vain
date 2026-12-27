"""Use the existing PTY with an isolated installed CLI, no provider."""
from pathlib import Path
import runpy
import sys

Terminal = runpy.run_path(str(Path(__file__).with_name("terminal-replay.py")))["Terminal"]
binary, project, root = map(Path, sys.argv[1:])
term = Terminal(binary, project, root / "pty-state", root / "network.log",
                flags=("--profile", "work"), size=(120, 35), details=False)
try:
    term.ready()
    term.command("Quem és e como mudo de modelo?")
    term.wait("Sou o Vain")
    term.wait("/pin CHAVE")
    term.command("/pin fixture")
    term.wait("Pinned fixture")
    term.command("E agora?")
    term.wait("Próximo turno: fixture")
    term.command("Porque escolheste o anterior?")
    term.wait("Sem observação disponível")
    term.command("Como vejo as chamadas de ferramentas?")
    term.wait("painel de operações")
    term.wait("Tab, setas e Enter")
    term.command("O que significa context_budget?")
    term.wait("Não é uma falha de rede")
    term.command("O que bloqueia a sandbox?")
    term.wait("bloqueia a rede dos comandos")
    assert "/invented" not in term.screen.text()
finally:
    metrics = term.close()
assert metrics["turnInferenceCalls"] == metrics["discoveryRequests"] == 0
# The independent observer must also be silent: no request may bypass the routing counters.
network_log = root / "network.log"
observed = network_log.read_text() if network_log.exists() else ""
assert not observed.strip(), "the independent observer recorded a request outside the routing counters"
