const fs = require('fs');
const path = require('path');

// Adicionar logging detalhado ao daily-application.ts via injeção no momento de load
const appSrc = path.join(__dirname, 'build/host/daily-application.js');
const appDest = '/tmp/debug-daily-app.js';
let src = fs.readFileSync(appSrc, 'utf8');

// Inserir log antes da linha return {...} final (aprox linha 117)
src = src.replace(
  /return \{/,
  `console.log('[DAILY] openDailyApplication starting for papagaio');
const log = console.log.bind(console, '[DAILY]');`
);

// Inserir log de catalog() e selectRoute
src = src.replace(
  /const { byKey, unavailable } = catalog\(\);/,
  `log('[DAILY] entering openDailyApplication.client run');
const { byKey, unavailable } = catalog();
if (byKey.size) log('[DAILY] candidates:', Array.from(byKey.values()).map(c => ({key: c.model.key, tested: c.model.tested, backend: c.backend})));
else log('[DAILY] NO CANDIDATES in byKey');`
);

// Inserir log do availability check
src = src.replace(
  /const probe = checkAvailability\(signal\);/,
  `log('[DAILY] checkAvailability(signal)');
const probe = checkAvailability(signal);`
);

fs.writeFileSync(appDest, src);

// Ajustar paths de imports para apontar ao debug file
const cliSrc = path.join(__dirname, 'build/terminal/cli.js');
cliSrc = fs.readFileSync(cliSrc, 'utf8');
cliSrc = cliSrc.replace(
  /from "\.\/host\/daily-application\.js"/,
  'from "/tmp/debug-daily-app.js"'
);

const debugCliDest = '/tmp/debug-cli.js';
fs.writeFileSync(debugCliDest, cliSrc);

// Executar com script (simula TTY) e capture output
const { execSync } = require('child_process');

console.log('[DEBUG] Starting Vain TUI via /dev/null (script simulates TTY)');
try {
  // Executa com stdin pipe, env override, timeout curto
  execSync(`zsh -c 'SCRIPT=/tmp/debug-cli.js && script -q </dev/stdin node "$SCRIPT"'`, {
    cwd: '/Users/carlosalmeida/Documents/Projects/papagaio',
    stdio: ['pipe', 'pipe', 'inherit'],
    timeout: 15000,
    input: 'Summarize the README file in one line\n' + // prompt
             '\n'.repeat(2) +                          // enter to confirm
             '\033[5;3~'                              // Ctrl+T (ST char = ST escape sequence)
  });
} catch (e) {
  console.log('[DEBUG] Command finished with exit code:', e.status);
}
