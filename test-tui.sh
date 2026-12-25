#!/usr/bin/env bash
set -euo pipefail

cd "$1" || exit 1

SCRIPT_DIR="$(dirname "$(realpath "$0")")"
CLI="$SCRIPT_DIR/build/terminal/cli.js"
NODE_HOME="$SCRIPT_DIR/../.."

# Use script to simulate TTY, exec the CLI with environment override
exec script -q /dev/null bash -c "cd '$1' && ELECTRON_RUN_AS_NODE=1 node '$CLI'"
