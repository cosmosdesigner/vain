#!/usr/bin/env zsh
cd /Users/carlosalmeida/Documents/Projects/papagaio || exit 1

# Pipeia o prompt, aguarda 3s para a TUI iniciar, envia Ctrl+T (ST char), espera 2s e depois fecha
{ printf 'Summarize the README file in one line\n'; sleep 3; printf '\033[5;3~'; sleep 2; } | script -q </dev/stdin node /Users/carlosalmeida/.nvm/versions/node/v24.22.1/lib/node_modules/vain/build/terminal/cli.js
