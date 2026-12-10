/**
 * Pure FIFO follow-up prompt queue for the full-screen TUI.
 *
 * Lets users type and submit follow-up instructions while the agent is busy
 * instead of blocking `Enter`. Prompts drain automatically after each normal
 * turn completion, and the next queued item is restored into the composer when
 * the user interrupts (`Esc`) so typed instructions are never lost.
 */

export const DEFAULT_MAX_QUEUED_PROMPTS = 20;

const IMMEDIATE_ONLY_COMMANDS = new Set(["/exit", "/quit", "/clear", "/new", "/login"]);

/** Returns true when a command must not be queued behind an active turn. */
export function isImmediateOnlyCommand(input: string): boolean {
  const first = input.trim().split(/\s+/)[0]?.toLowerCase() ?? "";
  return IMMEDIATE_ONLY_COMMANDS.has(first);
}

export class PromptQueue {
  private readonly items: string[] = [];
  readonly maxItems: number;

  constructor(maxItems: number = DEFAULT_MAX_QUEUED_PROMPTS) {
    this.maxItems = Math.max(1, maxItems);
  }

  get size(): number {
    return this.items.length;
  }

  isEmpty(): boolean {
    return this.items.length === 0;
  }

  /** Appends a trimmed prompt to the queue. Returns false if empty or full. */
  enqueue(raw: string): boolean {
    const trimmed = raw.trim();
    if (!trimmed) return false;
    if (this.items.length >= this.maxItems) return false;
    this.items.push(trimmed);
    return true;
  }

  /** Removes and returns the oldest queued prompt, or null when empty. */
  shift(): string | null {
    return this.items.shift() ?? null;
  }

  /** Returns the oldest queued prompt without removing it. */
  peek(): string | null {
    return this.items[0] ?? null;
  }

  /** Returns a shallow copy of all queued prompts in FIFO order. */
  list(): string[] {
    return [...this.items];
  }

  /** Clears all queued prompts and returns how many were removed. */
  clear(): number {
    const count = this.items.length;
    this.items.length = 0;
    return count;
  }

  /** Short one-line preview of the next queued prompt for the composer header. */
  preview(maxChars = 36): string | null {
    const head = this.items[0];
    if (!head) return null;
    const oneLine = head.replace(/\s+/g, " ").trim();
    if (oneLine.length <= maxChars) return oneLine;
    return oneLine.slice(0, Math.max(1, maxChars - 1)) + "…";
  }
}
