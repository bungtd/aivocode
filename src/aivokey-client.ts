import { endpointUrl, DEFAULT_MODEL } from "./config.js";
import { clientHeaders } from "./client-identity.js";

export interface AivoModelInfo {
  id: string;
  name: string;
  contextWindow: number;
  maxOutputTokens: number;
  supportsTools: boolean;
  supportsVision: boolean;
  supportsReasoning: boolean;
  supportsPromptCache: boolean;
  supportsJsonMode: boolean;
  supportedEfforts: string[];
  inputMicroPer1M: bigint;
  outputMicroPer1M: bigint;
  cacheReadMicroPer1M: bigint;
  cacheWriteMicroPer1M: bigint | null;
  category: string | null;
}

export interface AllowanceWindowStatus {
  limitMicro: bigint;
  usedMicro: bigint;
  resetAt: string;
}

export interface ModelAllowanceStatus {
  model: string;
  w5h: AllowanceWindowStatus;
  w7d: AllowanceWindowStatus;
  month: AllowanceWindowStatus;
}

export interface TokenPoolEntry {
  model: string;
  remainingTokens: bigint;
}

export interface KeyInspectStatus {
  mode: "plan" | "payg";
  balanceMicro: bigint;
  fallbackEnabled: boolean;
  freeTokens: TokenPoolEntry[];
  purchasedTokens: TokenPoolEntry[];
  plan: {
    name: string;
    allowanceMode: "per_model" | "global_pool";
  } | null;
  models: ModelAllowanceStatus[];
  global: {
    w5h: AllowanceWindowStatus;
    w7d: AllowanceWindowStatus;
    month: AllowanceWindowStatus;
  } | null;
}

export interface TurnUsageMetrics {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
}

/**
 * Convert USD-per-token decimal string (e.g. "0.000001") from `/v1/models`
 * into micro-USD per 1M tokens (`1_000_000n` = $1 / 1M tokens).
 */
export function usdPerTokenToMicroPer1M(usdStr: unknown): bigint {
  if (typeof usdStr !== "string" && typeof usdStr !== "number") return 0n;
  const num = Number(usdStr);
  if (!Number.isFinite(num) || num <= 0) return 0n;
  // 1 token price * 1_000_000 tokens * 1_000_000 micro-USD/USD = * 1e12
  return BigInt(Math.round(num * 1e12));
}

/**
 * Convert USD-per-1M-tokens number/string (e.g. `0.06` from AivoKey `/v1/models`)
 * into micro-USD per 1M tokens (`1_000_000n` = $1 / 1M tokens).
 */
export function usdPer1MToMicroPer1M(usdVal: unknown): bigint {
  if (typeof usdVal !== "string" && typeof usdVal !== "number") return 0n;
  const num = Number(usdVal);
  if (!Number.isFinite(num) || num <= 0) return 0n;
  return BigInt(Math.round(num * 1_000_000));
}

function positiveInt(val: unknown): number | null {
  if (typeof val === "number" && Number.isFinite(val) && val > 0) {
    return Math.trunc(val);
  }
  if (typeof val === "string" && /^\d+$/.test(val.trim())) {
    const n = Number.parseInt(val.trim(), 10);
    return n > 0 ? n : null;
  }
  return null;
}

function safeBigInt(val: unknown): bigint {
  if (typeof val === "bigint") return val;
  if (typeof val === "number" && Number.isFinite(val)) return BigInt(Math.trunc(val));
  if (typeof val === "string" && /^-?\d+$/.test(val.trim())) return BigInt(val.trim());
  return 0n;
}

export function parseModelRow(raw: Record<string, unknown>): AivoModelInfo {
  const id = typeof raw.id === "string" ? raw.id : "";
  const name =
    typeof raw.name === "string" && raw.name.trim()
      ? raw.name.trim()
      : typeof raw.display_name === "string" && raw.display_name.trim()
        ? raw.display_name.trim()
        : typeof raw.displayName === "string" && raw.displayName.trim()
          ? raw.displayName.trim()
          : id;

  const topProvider =
    typeof raw.top_provider === "object" && raw.top_provider !== null
      ? (raw.top_provider as Record<string, unknown>)
      : {};
  const limitObj =
    typeof raw.limit === "object" && raw.limit !== null
      ? (raw.limit as Record<string, unknown>)
      : {};
  const caps =
    typeof raw.capabilities === "object" && raw.capabilities !== null
      ? (raw.capabilities as Record<string, unknown>)
      : {};

  const contextWindow =
    positiveInt(raw.context_window) ??
    positiveInt(raw.contextWindow) ??
    positiveInt(raw.context_length) ??
    positiveInt(topProvider.context_length) ??
    positiveInt(limitObj.context) ??
    128_000;

  const maxOutputTokens =
    positiveInt(raw.max_output_tokens) ??
    positiveInt(raw.maxOutputTokens) ??
    positiveInt(topProvider.max_completion_tokens) ??
    positiveInt(limitObj.output) ??
    positiveInt(raw.max_tokens) ??
    8192;

  const supportedParams = Array.isArray(raw.supported_parameters)
    ? raw.supported_parameters.filter((p): p is string => typeof p === "string")
    : [];

  const arch =
    typeof raw.architecture === "object" && raw.architecture !== null
      ? (raw.architecture as Record<string, unknown>)
      : {};
  const modalitiesObj =
    typeof raw.modalities === "object" && raw.modalities !== null
      ? (raw.modalities as Record<string, unknown>)
      : {};

  const rawModalities =
    Array.isArray(raw.input_modalities)
      ? raw.input_modalities
      : Array.isArray(raw.inputModalities)
        ? raw.inputModalities
        : Array.isArray(arch.input_modalities)
          ? arch.input_modalities
          : Array.isArray(modalitiesObj.input)
            ? modalitiesObj.input
            : ["text"];
  const inputModalities = rawModalities.filter((m): m is string => typeof m === "string");

  const reasoningObj =
    typeof raw.reasoning === "object" && raw.reasoning !== null
      ? (raw.reasoning as Record<string, unknown>)
      : null;

  const supportedEfforts = Array.isArray(reasoningObj?.supported_efforts)
    ? reasoningObj.supported_efforts.filter((e): e is string => typeof e === "string")
    : [];

  const explicitTools =
    typeof raw.supports_tools === "boolean"
      ? raw.supports_tools
      : typeof raw.supportsTools === "boolean"
        ? raw.supportsTools
        : typeof caps.tools === "boolean"
          ? caps.tools
          : typeof raw.tool_call === "boolean"
            ? raw.tool_call
            : null;
  const supportsTools = explicitTools ?? supportedParams.includes("tools");

  const explicitVision =
    typeof raw.supports_vision === "boolean"
      ? raw.supports_vision
      : typeof raw.supportsVision === "boolean"
        ? raw.supportsVision
        : typeof caps.vision === "boolean"
          ? caps.vision
          : typeof raw.attachment === "boolean"
            ? raw.attachment
            : null;
  const supportsVision = explicitVision ?? inputModalities.includes("image");

  const explicitReasoning =
    typeof raw.supports_reasoning === "boolean"
      ? raw.supports_reasoning
      : typeof raw.supportsReasoning === "boolean"
        ? raw.supportsReasoning
        : typeof caps.reasoning === "boolean"
          ? caps.reasoning
          : typeof raw.reasoning === "boolean"
            ? raw.reasoning
            : null;
  const supportsReasoning =
    explicitReasoning ??
    ((reasoningObj !== null && reasoningObj.supported !== false) ||
      supportedParams.includes("reasoning"));

  const pricing =
    typeof raw.pricing === "object" && raw.pricing !== null
      ? (raw.pricing as Record<string, unknown>)
      : {};
  const costObj =
    typeof raw.cost === "object" && raw.cost !== null
      ? (raw.cost as Record<string, unknown>)
      : {};

  const inputMicroPer1M =
    pricing.input_per_1m_usd != null
      ? usdPer1MToMicroPer1M(pricing.input_per_1m_usd)
      : raw.inputCostPer1M != null
        ? usdPer1MToMicroPer1M(raw.inputCostPer1M)
        : costObj.input != null
          ? usdPer1MToMicroPer1M(costObj.input)
          : usdPerTokenToMicroPer1M(pricing.prompt);

  const outputMicroPer1M =
    pricing.output_per_1m_usd != null
      ? usdPer1MToMicroPer1M(pricing.output_per_1m_usd)
      : raw.outputCostPer1M != null
        ? usdPer1MToMicroPer1M(raw.outputCostPer1M)
        : costObj.output != null
          ? usdPer1MToMicroPer1M(costObj.output)
          : usdPerTokenToMicroPer1M(pricing.completion);

  const hasExplicitCacheRead =
    pricing.cached_input_per_1m_usd != null ||
    raw.cachedInputCostPer1M != null ||
    costObj.cache_read != null ||
    pricing.input_cache_read != null;

  const cacheReadMicroPer1M =
    pricing.cached_input_per_1m_usd != null
      ? usdPer1MToMicroPer1M(pricing.cached_input_per_1m_usd)
      : raw.cachedInputCostPer1M != null
        ? usdPer1MToMicroPer1M(raw.cachedInputCostPer1M)
        : costObj.cache_read != null
          ? usdPer1MToMicroPer1M(costObj.cache_read)
          : pricing.input_cache_read != null
            ? usdPerTokenToMicroPer1M(pricing.input_cache_read)
            : inputMicroPer1M;

  const cacheWriteMicroPer1M =
    pricing.cache_write_5m_per_1m_usd != null
      ? usdPer1MToMicroPer1M(pricing.cache_write_5m_per_1m_usd)
      : costObj.cache_write != null
        ? usdPer1MToMicroPer1M(costObj.cache_write)
        : pricing.input_cache_write != null
          ? usdPerTokenToMicroPer1M(pricing.input_cache_write)
          : null;

  const explicitPromptCache =
    typeof raw.prompt_cache === "boolean"
      ? raw.prompt_cache
      : typeof caps.prompt_cache === "boolean"
        ? caps.prompt_cache
        : null;
  const supportsPromptCache =
    explicitPromptCache ??
    (cacheWriteMicroPer1M !== null ||
      (hasExplicitCacheRead && cacheReadMicroPer1M < inputMicroPer1M));

  const supportsJsonMode =
    typeof caps.json_mode === "boolean"
      ? caps.json_mode
      : supportedParams.includes("response_format");

  return {
    id,
    name,
    contextWindow,
    maxOutputTokens,
    supportsTools,
    supportsVision,
    supportsReasoning,
    supportsPromptCache,
    supportsJsonMode,
    supportedEfforts,
    inputMicroPer1M,
    outputMicroPer1M,
    cacheReadMicroPer1M,
    cacheWriteMicroPer1M,
    category: typeof raw.category === "string" ? raw.category : null,
  };
}

export const DEFAULT_AIVOKEY_CATALOG: AivoModelInfo[] = [
  {
    id: "deepseek-v4.1-flash",
    name: "DeepSeek V4.1 Flash",
    contextWindow: 1_000_000,
    maxOutputTokens: 384_000,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
    inputMicroPer1M: 60_000n,
    outputMicroPer1M: 240_000n,
    cacheReadMicroPer1M: 1_200n,
    cacheWriteMicroPer1M: null,
    category: "flagship",
  },
  {
    id: "deepseek-v4-flash",
    name: "DeepSeek V4 Flash",
    contextWindow: 1_000_000,
    maxOutputTokens: 393_216,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["minimal", "low", "medium", "high", "xhigh", "max"],
    inputMicroPer1M: 52_500n,
    outputMicroPer1M: 210_000n,
    cacheReadMicroPer1M: 1_050n,
    cacheWriteMicroPer1M: null,
    category: "flagship",
  },
  {
    id: "glm-5.3-flash",
    name: "GLM 5.3 Flash",
    contextWindow: 1_048_576,
    maxOutputTokens: 943_718,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["low", "medium", "high", "max"],
    inputMicroPer1M: 52_500n,
    outputMicroPer1M: 175_000n,
    cacheReadMicroPer1M: 10_500n,
    cacheWriteMicroPer1M: null,
    category: "coding",
  },
  {
    id: "glm-5.3",
    name: "GLM 5.3",
    contextWindow: 1_024_000,
    maxOutputTokens: 943_718,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["low", "medium", "high", "max"],
    inputMicroPer1M: 78_540n,
    outputMicroPer1M: 245_455n,
    cacheReadMicroPer1M: 14_735n,
    cacheWriteMicroPer1M: null,
    category: "coding",
  },
  {
    id: "glm-5.4",
    name: "GLM 5.4",
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["low", "medium", "high", "max"],
    inputMicroPer1M: 280_000n,
    outputMicroPer1M: 880_000n,
    cacheReadMicroPer1M: 52_000n,
    cacheWriteMicroPer1M: null,
    category: "coding",
  },
  {
    id: "claude-opus-5.5",
    name: "Claude Opus 5.5",
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["low", "medium", "high", "max"],
    inputMicroPer1M: 2_800_000n,
    outputMicroPer1M: 14_000_000n,
    cacheReadMicroPer1M: 140_000n,
    cacheWriteMicroPer1M: null,
    category: "flagship",
  },
  {
    id: "claude-sonnet-5.5",
    name: "Claude Sonnet 5.5",
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["low", "medium", "high", "max"],
    inputMicroPer1M: 1_200_000n,
    outputMicroPer1M: 6_000_000n,
    cacheReadMicroPer1M: 60_000n,
    cacheWriteMicroPer1M: null,
    category: "flagship",
  },
  {
    id: "claude-fable-5.2",
    name: "Claude Fable 5.2",
    contextWindow: 1_000_000,
    maxOutputTokens: 128_000,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["low", "medium", "high", "max"],
    inputMicroPer1M: 5_600_000n,
    outputMicroPer1M: 28_000_000n,
    cacheReadMicroPer1M: 140_000n,
    cacheWriteMicroPer1M: null,
    category: "flagship",
  },
  {
    id: "gpt-6.1-sol",
    name: "GPT 6.1 Sol",
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    inputMicroPer1M: 700_000n,
    outputMicroPer1M: 3_500_000n,
    cacheReadMicroPer1M: 35_000n,
    cacheWriteMicroPer1M: null,
    category: "flagship",
  },
  {
    id: "gpt-6-luna",
    name: "GPT 6 Luna",
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    inputMicroPer1M: 30_000n,
    outputMicroPer1M: 150_000n,
    cacheReadMicroPer1M: 3_000n,
    cacheWriteMicroPer1M: null,
    category: "coding",
  },
  {
    id: "gemini-4-carbon",
    name: "Gemini 4 Carbon",
    contextWindow: 1_048_576,
    maxOutputTokens: 32_768,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["low", "medium", "high", "max"],
    inputMicroPer1M: 2_560_000n,
    outputMicroPer1M: 12_800_000n,
    cacheReadMicroPer1M: 128_000n,
    cacheWriteMicroPer1M: null,
    category: "flagship",
  },
  {
    id: "gemini-4-hydrogen",
    name: "Gemini 4 Hydrogen",
    contextWindow: 1_048_576,
    maxOutputTokens: 65_536,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["low", "medium", "high", "max"],
    inputMicroPer1M: 300_000n,
    outputMicroPer1M: 1_500_000n,
    cacheReadMicroPer1M: 15_000n,
    cacheWriteMicroPer1M: null,
    category: "coding",
  },
  {
    id: "qwen4-max",
    name: "Qwen4 Max",
    contextWindow: 1_000_000,
    maxOutputTokens: 262_144,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    inputMicroPer1M: 1_500_000n,
    outputMicroPer1M: 4_500_000n,
    cacheReadMicroPer1M: 75_000n,
    cacheWriteMicroPer1M: null,
    category: "flagship",
  },
  {
    id: "qwen3.8-flash",
    name: "Qwen 3.8 Flash",
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["low", "medium", "high", "xhigh", "max"],
    inputMicroPer1M: 150_000n,
    outputMicroPer1M: 470_000n,
    cacheReadMicroPer1M: 16_000n,
    cacheWriteMicroPer1M: null,
    category: "coding",
  },
  {
    id: "mimo-v2.6-flash",
    name: "MiMo V2.6 Flash",
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
    supportsTools: true,
    supportsVision: true,
    supportsReasoning: true,
    supportsPromptCache: true,
    supportsJsonMode: true,
    supportedEfforts: ["low", "medium", "high"],
    inputMicroPer1M: 140_000n,
    outputMicroPer1M: 280_000n,
    cacheReadMicroPer1M: 2_800n,
    cacheWriteMicroPer1M: null,
    category: "coding",
  },
];

function createTimeoutSignal(timeoutMs: number): {
  signal: AbortSignal;
  clear: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  (timer as unknown as { unref?: () => void }).unref?.();
  return {
    signal: controller.signal,
    clear: () => clearTimeout(timer),
  };
}

export async function fetchModels(
  baseUrl: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs: number = 15_000,
  apiKey?: string,
): Promise<AivoModelInfo[]> {
  const timeout = createTimeoutSignal(timeoutMs);
  try {
    const headers: Record<string, string> = {
      ...clientHeaders(),
      accept: "application/json",
    };
    if (apiKey && apiKey.trim().length > 0) {
      headers.authorization = `Bearer ${apiKey.trim()}`;
    }
    const res = await fetchFn(endpointUrl(baseUrl, "models"), {
      method: "GET",
      redirect: "error",
      headers,
      signal: timeout.signal,
    });
    if (!res.ok) {
      throw new Error(`GET /v1/models failed with HTTP ${res.status}`);
    }
    const body = (await res.json()) as { data?: unknown[] };
    if (!Array.isArray(body.data)) return [];
    return body.data
      .filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null)
      .map(parseModelRow)
      .filter((m) => m.id.length > 0);
  } catch (err) {
    if (timeout.signal.aborted) {
      throw new Error(`GET /v1/models timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    timeout.clear();
  }
}

function parseWindow(raw: unknown): AllowanceWindowStatus {
  const o = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
  return {
    limitMicro: safeBigInt(o.limit),
    usedMicro: safeBigInt(o.used),
    resetAt: typeof o.reset_at === "string" ? o.reset_at : "",
  };
}

export async function inspectKey(
  baseUrl: string,
  apiKey: string,
  fetchFn: typeof fetch = fetch,
  timeoutMs: number = 15_000,
): Promise<KeyInspectStatus> {
  const timeout = createTimeoutSignal(timeoutMs);
  let res: Response;
  try {
    res = await fetchFn(endpointUrl(baseUrl, "key"), {
      method: "GET",
      redirect: "error",
      headers: {
        ...clientHeaders(),
        authorization: `Bearer ${apiKey}`,
        accept: "application/json",
      },
      signal: timeout.signal,
    });
    if (!res.ok) {
      void res.body?.cancel().catch(() => {});
      throw new Error(`GET /v1/key failed (HTTP ${res.status})`);
    }
  } catch (err) {
    timeout.clear();
    if (timeout.signal.aborted) {
      throw new Error(`GET /v1/key timed out after ${timeoutMs}ms`);
    }
    throw err;
  }
  let raw: Record<string, unknown>;
  try {
    raw = (await res.json()) as Record<string, unknown>;
  } catch (err) {
    if (timeout.signal.aborted) {
      throw new Error(`GET /v1/key timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    timeout.clear();
  }
  if (!raw || (raw.mode !== "plan" && raw.mode !== "payg")) {
    throw new Error("GET /v1/key returned an invalid account response");
  }
  const mode = raw.mode;
  const balanceMicro = safeBigInt(raw.balance_micro);
  const fallbackEnabled = raw.fallback_enabled === true;

  const freeTokens: TokenPoolEntry[] = Array.isArray(raw.free_tokens)
    ? raw.free_tokens
        .filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null)
        .map((x) => ({
          model: typeof x.model === "string" ? x.model : "",
          remainingTokens: safeBigInt(x.remaining),
        }))
        .filter((x) => x.model.length > 0 && x.remainingTokens > 0n)
    : [];

  const purchasedTokens: TokenPoolEntry[] = Array.isArray(raw.purchased_tokens)
    ? raw.purchased_tokens
        .filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null)
        .map((x) => ({
          model: typeof x.model === "string" ? x.model : "",
          remainingTokens: safeBigInt(x.remaining),
        }))
        .filter((x) => x.model.length > 0 && x.remainingTokens > 0n)
    : [];

  const planObj =
    typeof raw.plan === "object" && raw.plan !== null
      ? (raw.plan as Record<string, unknown>)
      : null;

  const plan = planObj
    ? {
        name: typeof planObj.name === "string" ? planObj.name : "Plan",
        allowanceMode: (planObj.allowance_mode === "global_pool" ? "global_pool" : "per_model") as
          | "per_model"
          | "global_pool",
      }
    : null;

  const models: ModelAllowanceStatus[] = Array.isArray(raw.models)
    ? raw.models
        .filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null)
        .map((x) => {
          const allowance =
            typeof x.allowance === "object" && x.allowance !== null
              ? (x.allowance as Record<string, unknown>)
              : {};
          return {
            model: typeof x.model === "string" ? x.model : "",
            w5h: parseWindow(allowance["5h"]),
            w7d: parseWindow(allowance["7d"]),
            month: parseWindow(allowance.month),
          };
        })
        .filter((x) => x.model.length > 0)
    : [];

  const globalObj =
    typeof raw.global === "object" && raw.global !== null
      ? (raw.global as Record<string, unknown>)
      : null;

  const global = globalObj
    ? {
        w5h: {
          limitMicro: safeBigInt(globalObj.limit_5h),
          usedMicro: safeBigInt(globalObj.used),
          resetAt: typeof globalObj.reset_at === "string" ? globalObj.reset_at : "",
        },
        w7d: {
          limitMicro: safeBigInt(globalObj.limit_7d),
          usedMicro: safeBigInt(globalObj.used_7d),
          resetAt: typeof globalObj.reset_at_7d === "string" ? globalObj.reset_at_7d : "",
        },
        month: {
          limitMicro: safeBigInt(globalObj.limit_month),
          usedMicro: safeBigInt(globalObj.used_month),
          resetAt: typeof globalObj.reset_at_month === "string" ? globalObj.reset_at_month : "",
        },
      }
    : null;

  return {
    mode,
    balanceMicro,
    fallbackEnabled,
    freeTokens,
    purchasedTokens,
    plan,
    models,
    global,
  };
}

export function isModelUsableByKey(modelId: string, keyStatus: KeyInspectStatus | null): boolean {
  if (!keyStatus) return true;
  const hasFree = keyStatus.freeTokens.some((f) => f.model === modelId && f.remainingTokens > 0n);
  if (hasFree) return true;
  const hasPurchased = keyStatus.purchasedTokens.some(
    (p) => p.model === modelId && p.remainingTokens > 0n,
  );
  if (hasPurchased) return true;

  if (keyStatus.mode === "plan") {
    if (keyStatus.plan?.allowanceMode === "per_model") {
      const m = keyStatus.models.find((x) => x.model === modelId);
      if (m) {
        const w5hOk = m.w5h.limitMicro === 0n || m.w5h.usedMicro < m.w5h.limitMicro;
        const w7dOk = m.w7d.limitMicro === 0n || m.w7d.usedMicro < m.w7d.limitMicro;
        const monthOk = m.month.limitMicro === 0n || m.month.usedMicro < m.month.limitMicro;
        if (w5hOk && w7dOk && monthOk) return true;
      }
      return keyStatus.fallbackEnabled && keyStatus.balanceMicro > 0n;
    }
    // global_pool plan: if models array lists allowed models, require membership before checking global pool
    const allowedInGlobalPlan =
      keyStatus.models.length === 0 || keyStatus.models.some((x) => x.model === modelId);
    if (allowedInGlobalPlan && keyStatus.global) {
      const g = keyStatus.global;
      const w5hOk = g.w5h.limitMicro === 0n || g.w5h.usedMicro < g.w5h.limitMicro;
      const w7dOk = g.w7d.limitMicro === 0n || g.w7d.usedMicro < g.w7d.limitMicro;
      const monthOk = g.month.limitMicro === 0n || g.month.usedMicro < g.month.limitMicro;
      if (w5hOk && w7dOk && monthOk) return true;
    }
    return keyStatus.fallbackEnabled && keyStatus.balanceMicro > 0n;
  }

  // PAYG mode
  return keyStatus.balanceMicro > 0n;
}

export interface RecommendedCodingModels {
  primaryModel: string;
  fastModel: string;
  eligibleModels: AivoModelInfo[];
}

/**
 * Filters `/v1/models` to the models actually usable by the authenticated user's account:
 * - For `payg` accounts (or `plan` accounts with `fallbackEnabled: true` and positive balance),
 *   all active catalog models are available.
 * - For `plan` accounts without balance fallback, ONLY models included in the user's plan
 *   (or models where the user holds free faucet tokens / purchased token packs) are returned.
 */
export function filterEligibleModelsForAccount(
  catalog: AivoModelInfo[],
  keyStatus: KeyInspectStatus | null,
  opts: { toolsOnly?: boolean } = {},
): AivoModelInfo[] {
  const base = opts.toolsOnly ? catalog.filter((m) => m.supportsTools) : catalog;
  if (!keyStatus) return base;
  if (keyStatus.mode === "payg") return base;
  if (keyStatus.fallbackEnabled && keyStatus.balanceMicro > 0n) return base;

  const eligible = base.filter((m) => isModelUsableByKey(m.id, keyStatus));
  return eligible.length > 0 ? eligible : base;
}

/**
 * Cross-references `/v1/models` and `/v1/key` to pick the best primary coding model
 * and fast subagent/explorer model without ever triggering `403 model_not_in_plan`.
 */
export function recommendCodingModels(
  catalog: AivoModelInfo[],
  keyStatus: KeyInspectStatus | null,
  preferredPrimary?: string,
): RecommendedCodingModels {
  const toolCapable = catalog.filter((m) => m.supportsTools);
  const usable = toolCapable.filter((m) => isModelUsableByKey(m.id, keyStatus));
  const pool = usable.length > 0 ? usable : toolCapable;

  if (pool.length === 0) {
    return {
      primaryModel: preferredPrimary || DEFAULT_MODEL,
      fastModel: preferredPrimary || DEFAULT_MODEL,
      eligibleModels: [],
    };
  }

  const scorePrimary = (m: AivoModelInfo): number => {
    let score = 0;
    if (m.category === "flagship" || m.category === "coding") score += 40;
    if (m.supportsReasoning) score += 25;
    if (m.supportsPromptCache) score += 15;
    if (m.contextWindow >= 200_000) score += 15;
    if (keyStatus?.models.some((pm) => pm.model === m.id)) score += 30;
    if (keyStatus?.purchasedTokens.some((pt) => pt.model === m.id && pt.remainingTokens > 0n)) {
      score += 25;
    }
    if (keyStatus?.freeTokens.some((ft) => ft.model === m.id && ft.remainingTokens > 0n)) {
      score += 20;
    }
    return score;
  };

  const sortedPrimary = [...pool].sort((a, b) => scorePrimary(b) - scorePrimary(a));
  const preferredMatch = preferredPrimary
    ? pool.find((m) => m.id === preferredPrimary)
    : undefined;
  const primary = preferredMatch ?? sortedPrimary[0]!;

  // Fast model for explore subagents: prefer models with free tokens or lowest output cost
  const sortedFast = [...pool].sort((a, b) => {
    const aFree = keyStatus?.freeTokens.some((f) => f.model === a.id && f.remainingTokens > 0n) ? 1 : 0;
    const bFree = keyStatus?.freeTokens.some((f) => f.model === b.id && f.remainingTokens > 0n) ? 1 : 0;
    if (aFree !== bFree) return bFree - aFree;
    if (a.outputMicroPer1M !== b.outputMicroPer1M) {
      return a.outputMicroPer1M < b.outputMicroPer1M ? -1 : 1;
    }
    return 0;
  });

  const fast = sortedFast[0] ?? primary;

  return {
    primaryModel: primary.id,
    fastModel: fast.id,
    eligibleModels: pool,
  };
}

function safeNonNegTokenBigInt(val: number): bigint {
  if (!Number.isFinite(val) || val <= 0) return 0n;
  return BigInt(Math.trunc(val));
}

export function calculateTurnCostMicro(
  model: AivoModelInfo | undefined,
  usage: TurnUsageMetrics,
): { costMicro: bigint; cacheSavedMicro: bigint } {
  if (!model) return { costMicro: 0n, cacheSavedMicro: 0n };
  const inTok = safeNonNegTokenBigInt(usage.inputTokens);
  const outTok = safeNonNegTokenBigInt(usage.outputTokens);
  const cacheReadTok = safeNonNegTokenBigInt(usage.cacheReadTokens);
  const cacheWriteTok = safeNonNegTokenBigInt(usage.cacheWriteTokens);

  const writePrice = model.cacheWriteMicroPer1M ?? model.inputMicroPer1M;
  const totalMicroTimes1M =
    inTok * model.inputMicroPer1M +
    outTok * model.outputMicroPer1M +
    cacheReadTok * model.cacheReadMicroPer1M +
    cacheWriteTok * writePrice;

  const costMicro = (totalMicroTimes1M + 500_000n) / 1_000_000n;

  const fullReadDiff =
    model.inputMicroPer1M > model.cacheReadMicroPer1M
      ? model.inputMicroPer1M - model.cacheReadMicroPer1M
      : 0n;
  const cacheSavedMicro = (cacheReadTok * fullReadDiff + 500_000n) / 1_000_000n;

  return { costMicro, cacheSavedMicro };
}

export function formatMicroUsd(micro: bigint): string {
  const negative = micro < 0n;
  const abs = negative ? -micro : micro;
  const usd = Number(abs) / 1_000_000;
  const prefix = negative ? "-$" : "$";
  if (abs === 0n) return "$0.00";
  if (abs < 100_000n) {
    return `${prefix}${usd.toFixed(4)}`;
  }
  return `${prefix}${usd.toFixed(2)}`;
}

export function formatKeyStatusSummary(status: KeyInspectStatus): string {
  const parts: string[] = [];
  if (status.mode === "plan" && status.plan) {
    parts.push(`Plan: ${status.plan.name} (${status.plan.allowanceMode})`);
  } else {
    parts.push("Mode: PAYG");
  }
  parts.push(`Balance: ${formatMicroUsd(status.balanceMicro)}`);
  if (status.mode === "plan") {
    parts.push(`Fallback: ${status.fallbackEnabled ? "ON" : "OFF"}`);
  }
  if (status.freeTokens.length > 0) {
    const freeList = status.freeTokens
      .map((f) => `${f.model} (${Number(f.remainingTokens).toLocaleString("en-US")} tok)`)
      .join(", ");
    parts.push(`Free Faucet: ${freeList}`);
  }
  if (status.purchasedTokens.length > 0) {
    const packList = status.purchasedTokens
      .map((p) => `${p.model} (${Number(p.remainingTokens).toLocaleString("en-US")} tok)`)
      .join(", ");
    parts.push(`Token Packs: ${packList}`);
  }
  return parts.join(" · ");
}
