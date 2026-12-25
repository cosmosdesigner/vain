import { spawn } from 'node:child_process';

const cliPath = '/Users/carlosalmeida/.nvm/versions/node/v24.22.1/lib/node_modules/vain/build/terminal/cli.js';
const dirPath = '/Users/carlosalmeida/Documents/Projects/papagaio';

console.log(`[${new Date().toISOString()}] Starting Vain TUI`);

// Simula terminal com inputs: prompt, sleep 3 (TUI startup), Ctrl+T (ST char), sleep 2
const inputs = `Summarize the README file in one line\n\n\n${String.fromCharCode(29)}${String.fromCharCode(29)}\n\n`; // \033[5;3~ is ST

const child = spawn('zsh', ['-c', `printf "${inputs.replace(/\$/g, '$$')}" | script -q </dev/stdin node ${cliPath}`], { cwd: dirPath, shell: true });

let output = '';
child.stdout.on('data', (data) => {
  output += data;
});

child.stderr.on('data', (data) => {
  process.stderr.write(`[ERR] ${data}\n`);
});

// Timeout after 40 seconds
setTimeout(() => {
  child.kill();
}, 40000);
