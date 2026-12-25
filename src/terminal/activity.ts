const thinkingPhrases = ["is thinking…", "is overthinking…", "is finding the words…", "is connecting the dots…"] as const;

export function thinkingActivity() {
  return thinkingPhrases[Math.floor(Math.random() * thinkingPhrases.length)];
}

export function toolActivity(tool: string) {
  switch (tool) {
    case "patch": return "is editing a file…";
    case "read": return "is reading a file…";
    case "search": return "is looking through the workspace…";
    case "run": return "is running a command…";
  }
}
