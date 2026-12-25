#!/usr/bin/env bash
cd /Users/carlosalmeida/Documents/Projects/papagaio || exit 1

# Script: printf prompt -> sleep 3 (TUI startup) -> Ctrl+T ST char -> sleep 2 -> exec script -q </dev/stdin node CLI
printf 'Summarize the README file in one line\n' | { sleep 3; printf '\033[5;3~'; sleep 2; } | zsh -c "script -q </dev/stdin node /Users/carlosalmeida/.nvm/versions/node/v24.22.1/lib/node_modules/vain/build/terminal/cli.js"
