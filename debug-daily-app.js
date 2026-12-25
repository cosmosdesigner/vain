const fs = require('fs');
const path = require('path');

// Read source and add logs
let src = fs.readFileSync('/Users/carlosalmeida/Documents/Projects/vain/src/host/daily-application.ts', 'utf8');

// Add logging at key points before build step
src = src.replace(
  'async function selectRoute<C extends Candidate>(options: {',
  `/** DEBUG INJECTION */\nasync function selectRoute<C extends Candidate>(options: {\n   if (!options.candidates.length) throw new Error('[DEBUG] NO CANDIDATES');\n`
);

// Export modified version via a separate file instead of editing in-place
const dest = '/tmp/debug-daily-application.ts';
fs.writeFileSync(dest, src);

console.log('Debug injection completed. Rebuild Vain and run with modified daily-application.ts.');
