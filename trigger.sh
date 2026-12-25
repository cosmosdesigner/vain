#!/usr/bin/env bash
cd /Users/carlosalmeida/Documents/Projects/papagaio || exit 1
exec script -q /dev/null bash -c "sleep 3; printf 't' | ELECTRON_RUN_AS_NODE=1 node /Users/carlosalmeida/.nvm/versions/node/v24.22.1/lib/node_modules/vain/build/terminal/cli.js"
