const ESC = "\x1b[";

export const c = {
  reset: `${ESC}0m`,
  bold: (s: string) => `${ESC}1m${s}${ESC}22m`,
  dim: (s: string) => `${ESC}2m${s}${ESC}22m`,
  italic: (s: string) => `${ESC}3m${s}${ESC}23m`,
  cyan: (s: string) => `${ESC}38;5;81m${s}${ESC}39m`,
  teal: (s: string) => `${ESC}38;5;43m${s}${ESC}39m`,
  emerald: (s: string) => `${ESC}38;5;48m${s}${ESC}39m`,
  amber: (s: string) => `${ESC}38;5;214m${s}${ESC}39m`,
  rose: (s: string) => `${ESC}38;5;204m${s}${ESC}39m`,
  violet: (s: string) => `${ESC}38;5;141m${s}${ESC}39m`,
  blue: (s: string) => `${ESC}38;5;75m${s}${ESC}39m`,
  slate: (s: string) => `${ESC}38;5;245m${s}${ESC}39m`,
  white: (s: string) => `${ESC}38;5;255m${s}${ESC}39m`,
  bgCyanBadge: (s: string) => `${ESC}48;5;24m${ESC}38;5;255m${ESC}1m ${s} ${ESC}0m`,
  bgAmberBadge: (s: string) => `${ESC}48;5;136m${ESC}38;5;255m${ESC}1m ${s} ${ESC}0m`,
  bgVioletBadge: (s: string) => `${ESC}48;5;55m${ESC}38;5;255m${ESC}1m ${s} ${ESC}0m`,
  bgEmeraldBadge: (s: string) => `${ESC}48;5;29m${ESC}38;5;255m${ESC}1m ${s} ${ESC}0m`,
  bgDarkBadge: (s: string) => `${ESC}48;5;236m${ESC}38;5;252m ${s} ${ESC}0m`,
  diffAddLine: (s: string) => `${ESC}48;5;22m${ESC}38;5;120m${s}${ESC}0m`,
  diffDelLine: (s: string) => `${ESC}48;5;52m${ESC}38;5;210m${s}${ESC}0m`,
};

export function stripAnsi(text: string): string {
  // eslint-disable-next-line no-control-regex
  return text.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "");
}
