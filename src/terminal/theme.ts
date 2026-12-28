/**
 * The terminal palette is intentionally small: it remains readable in both
 * dark and light terminals and gives every state a consistent meaning.
 */
export const theme = {
  accent: "magenta",
  signal: "cyan",
  active: "green",
  warning: "yellow",
  danger: "red",
  muted: "gray",
  tool: "blue",
  code: "yellow",
} as const;

export const glyph = {
  prompt: "›",
  selected: "›",
  queued: "•",
  working: "◌",
  success: "✓",
  warning: "!",
  error: "×",
} as const;

