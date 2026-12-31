/**
 * The palette follows the brand book's single-accent rule: Acid Green is the
 * sole brand accent for identity and interaction (Ghost White carries the
 * neutral text, Muted Steel the secondary information). Muted amber and muted
 * red are reserved only for warning and error semantics — kept discreet —
 * while glyphs and weight (bold) remain the primary state signal.
 */
export const theme = {
  accent: "#C6FF00",   // Acid Green — identity, prompt, cursor, links, active selection
  signal: "#C6FF00",   // Acid Green — bullet/divider/live-state accents
  active: "#C6FF00",   // Acid Green — success / completed
  warning: "#D7A63C",  // discreet muted amber — warning/attention states
  danger: "#CE5C5C",   // discreet muted red — error/failure states
  muted: "#71717A",    // Muted Steel — secondary info
  tool: "#F4F4F5",     // Ghost White — tool/operation rows (neutral)
  code: "#C6FF00",    // Acid Green — inline code and fenced blocks
  text: "#F4F4F5",     // Ghost White — wordmark and logo right arm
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

