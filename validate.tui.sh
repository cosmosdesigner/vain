#!/usr/bin/env zsh
set -euo pipefail
cd /Users/carlosalmeida/Documents/Projects/papagaio || exit 1

# Wrapper que simula TTY via script, executa o comando e devolve stdout+stderr
script -q <&0 /usr/bin/zsh -c "ELECTRON_RUN_AS_NODE=1 node /Users/carlosalmeida/.nvm/versions/node/v24.22.1/lib/node_modules/vain/build/terminal/cli.js"
