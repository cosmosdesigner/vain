import { spawn } from 'node:child_process';

const cliPath = '/Users/carlosalmeida/.nvm/versions/node/v24.22.1/lib/node_modules/vain/build/terminal/cli.js';
const dirPath = '/Users/carlosalmeida/Documents/Projects/papagaio';

console.log(`[${new Date().toISOString()}] Starting Vain TUI with direct exec`);

// Simula terminal: printf prompt, sleep 3 (TUI startup), Ctrl+T ST char, depois leitura
const inputs = `Summarize the README file in one line\n\n\n${String.fromCharCode(29)}${String.fromCharCode(29)}\n\n`; // \033[5;3~ is ST

const child = spawn('sh', ['-c', `printf "${inputs.replace(/\$/g, '$$')}" | script -q </dev/stdin node ${cliPath}`], { cwd: dirPath, shell: false });

let output = '';
child.stdout.on('data', (data) => {
  output += data;
  process.stdout.write(data);
});

child.stderr.on('data', (data) => {
  const errLine = `[ERR] ${data}`;
  console.error(errLine);
  output += errLine + '\n';
});

setTimeout(() => {
  child.kill();
}, 45000);
