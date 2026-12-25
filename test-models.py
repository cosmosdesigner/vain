#!/usr/bin/env python3
import subprocess, time

cd_path = subprocess.run(["bash", "-c", "cd /Users/carlosalmeida/Documents/Projects/papagaio && pwd"], capture_output=True, text=True).stdout.strip()

proc = subprocess.Popen(
    ["ELECTRON_RUN_AS_NODE=1", "node", "/Users/carlosalmeida/.nvm/versions/node/v24.22.1/lib/node_modules/vain/build/terminal/cli.js"],
    cwd=cd_path, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, bufsize=1
)
time.sleep(3)

# Send Ctrl+T (byte 0x14 = ST character) then wait for models screen
ctrl_t = "\x14"  # Ctrl+T
output, _ = proc.communicate(ctrl_t, timeout=10)
print(output)
