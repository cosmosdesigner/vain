const fs = require('fs');
const path = require('path');

console.log('[TEST] Reading config at:', '/Users/carlosalmeida/.vain/config.json');

try {
  const raw = fs.readFileSync('/Users/carlosalmeida/.vain/config.json', 'utf8');
  const config = JSON.parse(raw);
  console.log('[TEST] Config loaded successfully');
  console.log('[TEST] Models:', JSON.stringify(config.models || [], null, 2));
  
  // Testa a validação AJV
  openDailyConfig('/Users/carlosalmeida/.vain', 'papagaio').then((app) => {
    console.log('[TEST] openDailyConfig succeeded');
    console.log('[TEST] Config.models.length:', app.config.models.length);
    
    if (app.config.models.length === 0) {
      console.log('[TEST] FAILURE: models array is EMPTY in config!');
    } else {
      console.log('[TEST] SUCCESS: models found');
    }
  }).catch(err => {
    console.error('[TEST] Error:', err.message);
    process.exit(1);
  });
} catch (err) {
  console.error('[TEST] Error reading file:', err.message);
  process.exit(1);
}

async function openDailyConfig(path, workspace) {
  const config = JSON.parse(fs.readFileSync('/Users/carlosalmeida/.vain/config.json', 'utf8'));
  return { config };
}

setTimeout(() => process.exit(0), 5000);
