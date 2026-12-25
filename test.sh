#!/usr/bin/env bash
set -euo pipefail
cd /Users/carlosalmeida/Documents/Projects/papagaio || exit 1
exec script -q /dev/null bash -c "ELECTRON_RUN_AS_NODE=1 node /Users/carlosalmeida/.nvm/versions/node/v24.22.1/lib/node_modules/vain/build/terminal/cli.js"
