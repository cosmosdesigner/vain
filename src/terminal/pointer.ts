// Ink separates CSI sequences and removes the leading ESC before useInput.
export function pointerReport(input: string) {
  const match = /^\[<(\d{1,3});(\d{1,5});(\d{1,5})([Mm])$/u.exec(input);
  if (!match) return undefined;
  const [, button, x, y, state] = match;
  return { button: Number(button) & ~28, x: Number(x), y: Number(y), released: state === "m" };
}

export const enablePointer = "\x1b[?1002h\x1b[?1006h";
export const disablePointer = "\x1b[?1006l\x1b[?1002l";
