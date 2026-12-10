/**
 * Session cost and turn budget guardrails.
 *
 * Uses exact BigInt micro-USD arithmetic (1 USD = 1_000_000n micro-USD) to match
 * `aivokey-client.ts` and prevent floating-point drift when summing subagents.
 */
import { formatMicroUsd } from "./aivokey-client.js";

export interface BudgetConfig {
  /** Optional cumulative session cost cap in USD (e.g. 0.50 = $0.50). */
  maxSessionCostUsd?: number;
  /** Optional maximum steps/turns per prompt run (1..200). */
  maxTurns?: number;
  /** Fraction (0.1..0.99, default 0.8) at which a one-time warning is emitted. */
  warnAtRatio?: number;
}

export type BudgetExceedReason = "cost" | "turns";

export interface BudgetExceededInfo {
  reason: BudgetExceedReason;
  spentMicro: bigint;
  limitMicro: bigint | null;
  steps: number;
  maxTurns: number | null;
  summary: string;
}

export type BudgetCheckResult =
  | { status: "ok" }
  | { status: "warn"; reason: BudgetExceedReason; pct: number; message: string }
  | { status: "exceeded"; info: BudgetExceededInfo };

export class BudgetExceededError extends Error {
  readonly code = "budget_exceeded";
  readonly info: BudgetExceededInfo;

  constructor(info: BudgetExceededInfo) {
    super(info.summary);
    this.name = "BudgetExceededError";
    this.info = info;
  }
}

/** Converts a positive finite USD amount to BigInt micro-USD (minimum 1n if > 0). */
export function usdToMicroUsd(usd: number): bigint {
  if (!Number.isFinite(usd) || usd <= 0) return 0n;
  const micro = Math.round(usd * 1_000_000);
  return BigInt(Math.max(1, micro));
}

/** Converts BigInt micro-USD to a JS number in USD for display/serialization. */
export function microUsdToUsd(micro: bigint): number {
  return Number(micro) / 1_000_000;
}

/** Parses and validates a raw budget config object. */
export function parseBudgetConfig(raw: unknown): BudgetConfig | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const out: BudgetConfig = {};
  if (typeof obj.maxSessionCostUsd === "number" && Number.isFinite(obj.maxSessionCostUsd) && obj.maxSessionCostUsd > 0) {
    out.maxSessionCostUsd = obj.maxSessionCostUsd;
  }
  if (
    typeof obj.maxTurns === "number" &&
    Number.isInteger(obj.maxTurns) &&
    obj.maxTurns >= 1 &&
    obj.maxTurns <= 200
  ) {
    out.maxTurns = obj.maxTurns;
  }
  if (
    typeof obj.warnAtRatio === "number" &&
    Number.isFinite(obj.warnAtRatio) &&
    obj.warnAtRatio > 0 &&
    obj.warnAtRatio < 1
  ) {
    out.warnAtRatio = obj.warnAtRatio;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * Merges global, workspace, and CLI budget configs while guaranteeing that
 * workspace config can NEVER loosen (increase) a global budget limit.
 */
export function mergeBudgetConfigs(
  globalBudget?: BudgetConfig,
  workspaceBudget?: BudgetConfig,
  cliBudget?: BudgetConfig,
  options: { workspaceTrusted?: boolean } = {},
): BudgetConfig | undefined {
  const effectiveWorkspace = options.workspaceTrusted ? workspaceBudget : undefined;

  const pickStrictMin = (a?: number, b?: number): number | undefined => {
    if (a !== undefined && b !== undefined) return Math.min(a, b);
    return a ?? b;
  };

  // Even when untrusted, a workspace may tighten (never loosen) a global cap,
  // or impose a tighter cap if we ignore untrusted altogether — keeping untrusted
  // workspace budgets ignored matches Workspace Trust Gate expectations cleanly.
  const maxSessionCostUsd =
    cliBudget?.maxSessionCostUsd ??
    pickStrictMin(globalBudget?.maxSessionCostUsd, effectiveWorkspace?.maxSessionCostUsd);

  const maxTurns =
    cliBudget?.maxTurns ??
    pickStrictMin(globalBudget?.maxTurns, effectiveWorkspace?.maxTurns);

  const warnAtRatio =
    cliBudget?.warnAtRatio ??
    effectiveWorkspace?.warnAtRatio ??
    globalBudget?.warnAtRatio;

  const out: BudgetConfig = {};
  if (maxSessionCostUsd !== undefined) out.maxSessionCostUsd = maxSessionCostUsd;
  if (maxTurns !== undefined) out.maxTurns = maxTurns;
  if (warnAtRatio !== undefined) out.warnAtRatio = warnAtRatio;
  return Object.keys(out).length > 0 ? out : undefined;
}

export class BudgetTracker {
  private maxCostMicro: bigint | null;
  private maxTurns: number | null;
  readonly warnAtRatio: number;
  private warnedCost = false;
  private warnedTurns = false;

  constructor(config?: BudgetConfig) {
    this.maxCostMicro =
      config?.maxSessionCostUsd && config.maxSessionCostUsd > 0
        ? usdToMicroUsd(config.maxSessionCostUsd)
        : null;
    this.maxTurns =
      config?.maxTurns && Number.isInteger(config.maxTurns) && config.maxTurns >= 1
        ? config.maxTurns
        : null;
    this.warnAtRatio =
      config?.warnAtRatio && config.warnAtRatio > 0 && config.warnAtRatio < 1
        ? config.warnAtRatio
        : 0.8;
  }

  get limitCostMicro(): bigint | null {
    return this.maxCostMicro;
  }

  get limitTurns(): number | null {
    return this.maxTurns;
  }

  /** Sets or clears the session cost cap dynamically (e.g. via `/budget`). */
  setCostCapUsd(usd: number | null): void {
    this.maxCostMicro = usd !== null && usd > 0 ? usdToMicroUsd(usd) : null;
    this.warnedCost = false;
  }

  /** Sets or clears the per-prompt turn cap dynamically. */
  setMaxTurns(turns: number | null): void {
    this.maxTurns =
      turns !== null && Number.isInteger(turns) && turns >= 1 ? Math.min(200, turns) : null;
    this.warnedTurns = false;
  }

  /** Extends the active cap after user interactive confirmation. */
  extend(reason: BudgetExceedReason, currentSpentMicro: bigint, currentSteps: number): void {
    if (reason === "cost" && this.maxCostMicro !== null) {
      const base = currentSpentMicro > this.maxCostMicro ? currentSpentMicro : this.maxCostMicro;
      const delta = (base * 50n) / 100n;
      this.maxCostMicro = base + (delta > 0n ? delta : 10_000n);
      this.warnedCost = false;
    } else if (reason === "turns" && this.maxTurns !== null) {
      const base = Math.max(currentSteps, this.maxTurns);
      this.maxTurns = base + 10;
      this.warnedTurns = false;
    }
  }

  /** Removes both limits for the remainder of the session. */
  clearLimits(): void {
    this.maxCostMicro = null;
    this.maxTurns = null;
    this.warnedCost = false;
    this.warnedTurns = false;
  }

  /**
   * Evaluates current cumulative session cost and prompt step count against
   * configured limits. Warnings fire at most once per cap level.
   */
  check(sessionCostMicro: bigint, completedSteps: number): BudgetCheckResult {
    if (this.maxCostMicro !== null && sessionCostMicro >= this.maxCostMicro) {
      return {
        status: "exceeded",
        info: {
          reason: "cost",
          spentMicro: sessionCostMicro,
          limitMicro: this.maxCostMicro,
          steps: completedSteps,
          maxTurns: this.maxTurns,
          summary: `Session cost budget reached: ${formatMicroUsd(sessionCostMicro)} / ${formatMicroUsd(this.maxCostMicro)}.`,
        },
      };
    }

    if (this.maxTurns !== null && completedSteps >= this.maxTurns) {
      return {
        status: "exceeded",
        info: {
          reason: "turns",
          spentMicro: sessionCostMicro,
          limitMicro: this.maxCostMicro,
          steps: completedSteps,
          maxTurns: this.maxTurns,
          summary: `Turn budget reached: ${completedSteps} / ${this.maxTurns} steps.`,
        },
      };
    }

    if (this.maxCostMicro !== null && this.maxCostMicro > 0n && !this.warnedCost) {
      const ratio = Number(sessionCostMicro) / Number(this.maxCostMicro);
      if (ratio >= this.warnAtRatio) {
        this.warnedCost = true;
        const pct = Math.min(99, Math.round(ratio * 100));
        return {
          status: "warn",
          reason: "cost",
          pct,
          message: `Budget warning: ${formatMicroUsd(sessionCostMicro)} / ${formatMicroUsd(this.maxCostMicro)} (${pct}%)`,
        };
      }
    }

    if (this.maxTurns !== null && this.maxTurns > 0 && !this.warnedTurns) {
      const ratio = completedSteps / this.maxTurns;
      if (ratio >= this.warnAtRatio) {
        this.warnedTurns = true;
        const pct = Math.min(99, Math.round(ratio * 100));
        return {
          status: "warn",
          reason: "turns",
          pct,
          message: `Turn budget warning: ${completedSteps} / ${this.maxTurns} steps (${pct}%)`,
        };
      }
    }

    return { status: "ok" };
  }
}
