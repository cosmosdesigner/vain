import { spawn } from 'node:child_process';

const cliPath = '/Users/carlosalmeida/.nvm/versions/node/v24.22.1/lib/node_modules/vain/build/terminal/cli.js';
const dirPath = '/Users/carlosalmeida/Documents/Projects/papagaio';

console.log(`[${new Date().toISOString()}] Testing config read only (no TUI)`)

const child = spawn('sh', ['-c', `cd ${dirPath} && node -e "const { openDailyApplication } = require('${cliPath.replace('/build/', '')}/host/daily-application.js'); void (async () => { const cfg = await openDailyApplication('.', '.', 'work'); console.log('[CONFIG] byKey.size after open:', cfg.client ? cfg.client._app.catalog().byKey.size : 'no client'); })()" 2>&1`], { cwd: dirPath, shell: false });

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
}, 30000);
