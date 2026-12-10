import { existsSync, readFileSync } from "node:fs";
import { lookup } from "node:dns/promises";
import { join } from "node:path";
import { homedir } from "node:os";
import { writeSpillFile } from "./shared/spill-store.js";

export interface WebSearchSource {
  title: string;
  url: string;
  snippet?: string;
  publishedAt?: string;
}

export interface WebSearchResult {
  provider: string;
  sources: WebSearchSource[];
}

export type WebSearchProviderKind =
  | "exa-mcp"
  | "parallel-mcp"
  | "exa"
  | "tavily"
  | "firecrawl"
  | "brave"
  | "duckduckgo";

export const EXA_MCP_BASE_URL = "https://mcp.exa.ai/mcp";
export const PARALLEL_MCP_URL = "https://search.parallel.ai/mcp";

/**
 * Parses a JSON-RPC 2.0 or SSE (`data: {...}`) MCP response body and returns the first `result.content[].text`.
 */
export function parseMcpTextResponse(body: string): string | undefined {
  const tryParseJson = (raw: string): string | undefined => {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) return undefined;
    try {
      const parsed = JSON.parse(trimmed) as {
        result?: { content?: Array<{ type?: string; text?: string }> };
      };
      const item = parsed.result?.content?.find((c) => typeof c.text === "string" && c.text.trim());
      return item?.text;
    } catch {
      return undefined;
    }
  };

  const direct = tryParseJson(body);
  if (direct) return direct;

  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith("data:")) continue;
    const payload = line.slice(5).trim();
    const extracted = tryParseJson(payload);
    if (extracted) return extracted;
  }
  return undefined;
}

/**
 * Parses Exa MCP `web_search_exa` / `get_code_context_exa` formatted text blocks into `WebSearchSource[]`.
 */
export function parseExaMcpSearchText(text: string, maxResults: number): WebSearchSource[] {
  const sources: WebSearchSource[] = [];
  const blocks = text.split(/\n(?=Title:\s)/g);

  for (const block of blocks) {
    if (sources.length >= maxResults) break;
    const titleMatch = block.match(/^Title:\s*(.+)$/m);
    const urlMatch = block.match(/^URL:\s*(https?:\/\/[^\s]+)$/m);
    if (!urlMatch?.[1]) continue;

    const pubMatch = block.match(/^Published:\s*(.+)$/m);
    const publishedRaw = pubMatch?.[1]?.trim();
    const publishedAt =
      publishedRaw && publishedRaw !== "N/A" ? publishedRaw : undefined;

    const highlightsIdx = block.search(/^(?:Code\/)?Highlights:\s*$/m);
    let snippet: string | undefined;
    if (highlightsIdx !== -1) {
      snippet = block
        .slice(highlightsIdx)
        .replace(/^(?:Code\/)?Highlights:\s*\r?\n?/m, "")
        .replace(/\n---\s*$/g, "")
        .trim()
        .slice(0, 800);
    } else {
      snippet = block.trim().slice(0, 600);
    }

    const titleRaw = titleMatch?.[1]?.trim();
    sources.push({
      title: titleRaw && titleRaw !== "N/A" ? titleRaw : urlMatch[1],
      url: urlMatch[1].trim(),
      ...(snippet ? { snippet } : {}),
      ...(publishedAt ? { publishedAt } : {}),
    });
  }

  return sources;
}

/**
 * Parses Parallel MCP (`https://search.parallel.ai/mcp`) JSON text into `WebSearchSource[]`.
 */
export function parseParallelMcpSearchText(text: string, maxResults: number): WebSearchSource[] {
  const parsed = JSON.parse(text) as {
    results?: Array<{
      url?: string;
      title?: string;
      publish_date?: string | null;
      excerpts?: string[];
    }>;
  };
  if (!Array.isArray(parsed.results)) {
    throw new Error("Invalid Parallel MCP response payload");
  }
  return parsed.results
    .filter((r) => typeof r.url === "string" && r.url.trim().length > 0)
    .slice(0, maxResults)
    .map((r) => ({
      title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : String(r.url),
      url: String(r.url).trim(),
      ...(Array.isArray(r.excerpts) && r.excerpts.length > 0
        ? { snippet: r.excerpts.join("\n").replace(/\s+/g, " ").trim().slice(0, 800) }
        : {}),
      ...(typeof r.publish_date === "string" && r.publish_date
        ? { publishedAt: r.publish_date }
        : {}),
    }));
}

interface ProviderHealth {
  cooldownUntil: number;
  failures: number;
}

const DEFAULT_COOLDOWN_MS = 60_000;
const AUTH_COOLDOWN_MS = 600_000;
const USER_AGENT =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) AivoCode/1.0";

function decodeHtmlEntities(text: string): string {
  return text
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, " ");
}

function loadDshCredentialFallbacks(): Record<string, string> {
  const out: Record<string, string> = {};
  const credPath = join(homedir(), ".dsh", ".credentials.yaml");
  if (!existsSync(credPath)) return out;
  try {
    const raw = readFileSync(credPath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const m = line.match(/^\s+(EXA_API_KEY|TAVILY_API_KEY|FIRECRAWL_API_KEY|BRAVE_API_KEY):\s*(.+)$/);
      if (m && m[1] && m[2]) {
        out[m[1]] = m[2].trim().replace(/^["']|["']$/g, "");
      }
    }
  } catch {
    /* ignore */
  }
  return out;
}

export interface ClientWebSearchRouterOptions {
  env?: Record<string, string | undefined>;
  preferredProvider?: WebSearchProviderKind | "auto" | "random";
  loadLocalDshCredentials?: boolean;
  fetchFn?: typeof fetch;
}

/**
 * Client-side Multi-Provider WebSearch Router (learned from OpenCode V2 & DSH web-search-router).
 * Never uses AivoKey server-side websearch; executes searches directly from the client
 * with automatic cooldown tracking and zero-key DuckDuckGo fallback.
 */
export class ClientWebSearchRouter {
  private env: Record<string, string | undefined>;
  private preferred: WebSearchProviderKind | "auto" | "random";
  private fetchFn: typeof fetch;
  private health = new Map<string, ProviderHealth>();

  constructor(opts: ClientWebSearchRouterOptions = {}) {
    const dshFallbacks =
      opts.loadLocalDshCredentials !== false ? loadDshCredentialFallbacks() : {};
    this.env = { ...dshFallbacks, ...(opts.env ?? process.env) };
    this.preferred = opts.preferredProvider ?? "auto";
    this.fetchFn = opts.fetchFn ?? fetch;
  }

  private isCoolingDown(id: string): boolean {
    const st = this.health.get(id);
    return st !== undefined && st.cooldownUntil > Date.now();
  }

  private markCooldown(id: string, status: number, retryAfterHeader: string | null): void {
    const parsedRetry = retryAfterHeader ? Number(retryAfterHeader) : NaN;
    let durationMs = DEFAULT_COOLDOWN_MS;
    if (Number.isFinite(parsedRetry) && parsedRetry > 0) {
      durationMs = Math.ceil(parsedRetry * 1000);
    } else if (status === 401 || status === 403) {
      durationMs = AUTH_COOLDOWN_MS;
    }
    const prev = this.health.get(id) ?? { cooldownUntil: 0, failures: 0 };
    this.health.set(id, {
      failures: prev.failures + 1,
      cooldownUntil: Date.now() + durationMs,
    });
  }

  private markSuccess(id: string): void {
    this.health.set(id, { failures: 0, cooldownUntil: 0 });
  }

  private resolveCandidates(searchType?: "auto" | "fast" | "deep" | "code"): WebSearchProviderKind[] {
    if (searchType === "code") {
      return ["exa-mcp", "parallel-mcp", "duckduckgo"];
    }

    const configured: WebSearchProviderKind[] = [];
    // If user explicitly configured REST API keys, include those first
    if (this.env.EXA_API_KEY?.trim()) configured.push("exa");
    if (this.env.TAVILY_API_KEY?.trim()) configured.push("tavily");
    if (this.env.FIRECRAWL_API_KEY?.trim()) configured.push("firecrawl");
    if (this.env.BRAVE_API_KEY?.trim()) configured.push("brave");

    // Always include OpenCode-style Keyless MCP providers (work with ZERO API keys!)
    configured.push("exa-mcp", "parallel-mcp");

    if (this.preferred === "random" && configured.length > 1) {
      configured.sort(() => Math.random() - 0.5);
    } else if (
      this.preferred !== "auto" &&
      this.preferred !== "random" &&
      configured.includes(this.preferred)
    ) {
      const idx = configured.indexOf(this.preferred);
      configured.splice(idx, 1);
      configured.unshift(this.preferred);
    }

    // Always append zero-key DuckDuckGo HTML fallback last
    configured.push("duckduckgo");

    const healthy = configured.filter((p) => !this.isCoolingDown(p));
    const cooling = configured.filter((p) => this.isCoolingDown(p));
    return [...healthy, ...cooling];
  }

  private markFailure(id: string): void {
    const prev = this.health.get(id) ?? { cooldownUntil: 0, failures: 0 };
    const now = Date.now();
    if (prev.cooldownUntil > now) return;
    this.health.set(id, {
      failures: prev.failures + 1,
      cooldownUntil: now + DEFAULT_COOLDOWN_MS,
    });
  }

  async search(input: {
    query: string;
    maxResults?: number;
    type?: "auto" | "fast" | "deep" | "code";
    livecrawl?: "fallback" | "preferred";
    signal?: AbortSignal;
  }): Promise<WebSearchResult> {
    const query = input.query.trim();
    const maxResults = Math.min(20, Math.max(1, input.maxResults ?? 8));
    const searchType = input.type ?? "auto";
    const livecrawl = input.livecrawl ?? "fallback";
    const candidates = this.resolveCandidates(searchType);
    const errors: string[] = [];

    for (const provider of candidates) {
      if (input.signal?.aborted) {
        throw new Error("Web search cancelled by user.");
      }
      if (
        this.isCoolingDown(provider) &&
        provider !== "duckduckgo" &&
        !(searchType === "code" && provider === "exa-mcp")
      ) {
        continue;
      }
      try {
        const sources = await this.executeProvider(
          provider,
          query,
          maxResults,
          searchType,
          livecrawl,
          input.signal,
        );
        if (sources.length === 0 && provider !== "duckduckgo") {
          errors.push(`${provider}: provider returned 0 results`);
          continue;
        }
        this.markSuccess(provider);
        return { provider, sources };
      } catch (err) {
        const aborted =
          input.signal?.aborted ||
          (err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError"));
        if (!aborted) this.markFailure(provider);
        errors.push(`${provider}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    throw new Error(`All web search providers failed (${errors.join("; ")})`);
  }

  private async executeProvider(
    provider: WebSearchProviderKind,
    query: string,
    maxResults: number,
    searchType: "auto" | "fast" | "deep" | "code" = "auto",
    livecrawl: "fallback" | "preferred" = "fallback",
    signal?: AbortSignal,
  ): Promise<WebSearchSource[]> {
    // 1. OpenCode-style Keyless Exa MCP (`https://mcp.exa.ai/mcp` — works WITHOUT any API key!)
    if (provider === "exa-mcp") {
      const exaKey = this.env.EXA_API_KEY?.trim();
      const queryParams = new URLSearchParams();
      if (searchType === "code") {
        queryParams.set("tools", "web_search_exa,get_code_context_exa,web_fetch_exa");
      }
      if (exaKey) {
        queryParams.set("exaApiKey", exaKey);
      }
      const qs = queryParams.toString();
      const mcpUrl = qs ? `${EXA_MCP_BASE_URL}?${qs}` : EXA_MCP_BASE_URL;

      const toolName = searchType === "code" ? "get_code_context_exa" : "web_search_exa";
      const toolArgs =
        searchType === "code"
          ? { query, numResults: maxResults }
          : {
              query,
              type: searchType,
              numResults: maxResults,
              livecrawl,
              contextMaxCharacters: 10_000,
            };

      const res = await this.fetchFn(mcpUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "user-agent": USER_AGENT,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: toolName,
            arguments: toolArgs,
          },
        }),
        signal,
      });

      if (!res.ok) {
        this.markCooldown("exa-mcp", res.status, res.headers.get("retry-after"));
        throw new Error(`Exa MCP HTTP ${res.status}`);
      }

      const rawBody = await res.text();
      const mcpText = parseMcpTextResponse(rawBody);
      if (!mcpText) {
        throw new Error("Exa MCP returned non-MCP response");
      }
      const sources = parseExaMcpSearchText(mcpText, maxResults);
      if (sources.length === 0) {
        throw new Error("Exa MCP returned 0 parseable sources");
      }
      return sources;
    }

    // 2. OpenCode-style Keyless Parallel MCP (`https://search.parallel.ai/mcp` — works WITHOUT any API key!)
    if (provider === "parallel-mcp") {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "user-agent": USER_AGENT,
      };
      if (this.env.PARALLEL_API_KEY?.trim()) {
        headers.authorization = `Bearer ${this.env.PARALLEL_API_KEY.trim()}`;
      }

      const res = await this.fetchFn(PARALLEL_MCP_URL, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "web_search",
            arguments: {
              objective: query,
              search_queries: [query],
            },
          },
        }),
        signal,
      });

      if (!res.ok) {
        this.markCooldown("parallel-mcp", res.status, res.headers.get("retry-after"));
        throw new Error(`Parallel MCP HTTP ${res.status}`);
      }

      const rawBody = await res.text();
      const mcpText = parseMcpTextResponse(rawBody);
      if (!mcpText) {
        throw new Error("Parallel MCP returned non-MCP response");
      }
      const sources = parseParallelMcpSearchText(mcpText, maxResults);
      if (sources.length === 0) {
        throw new Error("Parallel MCP returned 0 parseable sources");
      }
      return sources;
    }
    if (provider === "exa") {
      const apiKey = this.env.EXA_API_KEY!.trim();
      const res = await this.fetchFn("https://api.exa.ai/search", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": apiKey,
          "user-agent": USER_AGENT,
        },
        body: JSON.stringify({
          query,
          type: "auto",
          numResults: maxResults,
          contents: { text: { maxCharacters: 600 } },
        }),
        signal,
      });
      if (!res.ok) {
        this.markCooldown("exa", res.status, res.headers.get("retry-after"));
        throw new Error(`Exa HTTP ${res.status}`);
      }
      const data = (await res.json()) as { results?: Array<Record<string, unknown>> };
      return (data.results ?? [])
        .filter((r) => typeof r.url === "string")
        .map((r) => ({
          title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : String(r.url),
          url: String(r.url),
          snippet:
            typeof r.text === "string"
              ? r.text.replace(/\s+/g, " ").trim().slice(0, 600)
              : typeof r.summary === "string"
                ? r.summary.replace(/\s+/g, " ").trim().slice(0, 600)
                : undefined,
          publishedAt: typeof r.publishedDate === "string" ? r.publishedDate : undefined,
        }));
    }

    if (provider === "tavily") {
      const apiKey = this.env.TAVILY_API_KEY!.trim();
      const res = await this.fetchFn("https://api.tavily.com/search", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
          "user-agent": USER_AGENT,
        },
        body: JSON.stringify({
          query,
          max_results: maxResults,
          search_depth: "basic",
          include_answer: false,
        }),
        signal,
      });
      if (!res.ok) {
        this.markCooldown("tavily", res.status, res.headers.get("retry-after"));
        throw new Error(`Tavily HTTP ${res.status}`);
      }
      const data = (await res.json()) as { results?: Array<Record<string, unknown>> };
      return (data.results ?? [])
        .filter((r) => typeof r.url === "string")
        .map((r) => ({
          title: typeof r.title === "string" && r.title.trim() ? r.title.trim() : String(r.url),
          url: String(r.url),
          snippet:
            typeof r.content === "string"
              ? r.content.replace(/\s+/g, " ").trim().slice(0, 600)
              : undefined,
        }));
    }

    if (provider === "firecrawl") {
      const apiKey = this.env.FIRECRAWL_API_KEY!.trim();
      const res = await this.fetchFn("https://api.firecrawl.dev/v1/search", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${apiKey}`,
          "user-agent": USER_AGENT,
        },
        body: JSON.stringify({ query, limit: maxResults }),
        signal,
      });
      if (!res.ok) {
        this.markCooldown("firecrawl", res.status, res.headers.get("retry-after"));
        throw new Error(`Firecrawl HTTP ${res.status}`);
      }
      const data = (await res.json()) as { data?: Array<Record<string, unknown>> };
      return (data.data ?? [])
        .filter((r) => typeof r.url === "string")
        .map((r) => ({
          title: typeof r.title === "string" ? r.title : String(r.url),
          url: String(r.url),
          snippet:
            typeof r.description === "string"
              ? r.description.slice(0, 600)
              : typeof r.markdown === "string"
                ? r.markdown.slice(0, 600)
                : undefined,
        }));
    }

    if (provider === "brave") {
      const apiKey = this.env.BRAVE_API_KEY!.trim();
      const url = `https://api.search.brave.com/res/v1/web/search?q=${encodeURIComponent(query)}&count=${maxResults}`;
      const res = await this.fetchFn(url, {
        headers: {
          accept: "application/json",
          "x-subscription-token": apiKey,
          "user-agent": USER_AGENT,
        },
        signal,
      });
      if (!res.ok) {
        this.markCooldown("brave", res.status, res.headers.get("retry-after"));
        throw new Error(`Brave HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        web?: { results?: Array<Record<string, unknown>> };
      };
      return (data.web?.results ?? [])
        .filter((r) => typeof r.url === "string")
        .map((r) => ({
          title: typeof r.title === "string" ? r.title : String(r.url),
          url: String(r.url),
          snippet: typeof r.description === "string" ? r.description.slice(0, 600) : undefined,
        }));
    }

    // Zero-key DuckDuckGo HTML search fallback
    const ddgUrl = `https://html.duckduckgo.com/html/?q=${encodeURIComponent(query)}`;
    const res = await this.fetchFn(ddgUrl, {
      headers: {
        "user-agent": USER_AGENT,
        accept: "text/html",
      },
      signal,
    });
    if (!res.ok) {
      throw new Error(`DuckDuckGo HTTP ${res.status}`);
    }
    const html = await res.text();
    const sources: WebSearchSource[] = [];
    const resultBlocks = html.split(/<div[^>]*class="[^"]*\bresult\b[^"]*"[^>]*>/i).slice(1);
    const anchorRx = /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i;
    const snippetRx = /<(?:a|div)[^>]*class="[^"]*result__snippet[^"]*"[^>]*>([\s\S]*?)<\/(?:a|div)>/i;

    const pushAnchorMatch = (hrefRaw: string, titleHtml: string, snippetHtml?: string) => {
      let rawUrl = decodeHtmlEntities(hrefRaw).trim();
      const uddgMatch = rawUrl.match(/[?&]uddg=([^&]+)/);
      if (uddgMatch?.[1]) {
        try {
          rawUrl = decodeURIComponent(uddgMatch[1]);
        } catch {
          /* keep rawUrl */
        }
      }
      if (!/^https?:\/\//i.test(rawUrl)) return;
      const title = decodeHtmlEntities(titleHtml.replace(/<[^>]+>/g, "").trim());
      const snippet = snippetHtml
        ? decodeHtmlEntities(snippetHtml.replace(/<[^>]+>/g, "").trim())
        : "";
      sources.push({
        title: title || rawUrl,
        url: rawUrl,
        ...(snippet ? { snippet } : {}),
      });
    };

    if (resultBlocks.length > 0) {
      for (const block of resultBlocks) {
        if (sources.length >= maxResults) break;
        const aMatch = anchorRx.exec(block);
        if (!aMatch) continue;
        const sMatch = snippetRx.exec(block);
        pushAnchorMatch(aMatch[1] ?? "", aMatch[2] ?? "", sMatch?.[1]);
      }
    } else {
      const globalAnchorRx =
        /<a[^>]*class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
      let aMatch: RegExpExecArray | null;
      while ((aMatch = globalAnchorRx.exec(html)) !== null && sources.length < maxResults) {
        pushAnchorMatch(aMatch[1] ?? "", aMatch[2] ?? "");
      }
    }

    return sources;
  }
}

/**
 * Converts HTML into clean, readable Markdown (OpenCode V2 webfetch style).
 * Stashes `<pre>` and `<code>` blocks in opaque placeholders before tag stripping
 * so generics like `<string, number>` inside code blocks are never deleted.
 */
export function htmlToMarkdown(html: string): string {
  const stash: string[] = [];
  const hold = (rendered: string): string => {
    const token = `\uE000AIVO_CODE_${stash.length}\uE001`;
    stash.push(rendered);
    return token;
  };

  let cleaned = html
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, "")
    .replace(/<svg[\s\S]*?<\/svg>/gi, "")
    .replace(/<(nav|footer|header|aside)\b[\s\S]*?<\/\1>/gi, "");

  cleaned = cleaned.replace(
    /<pre[^>]*>\s*(?:<code[^>]*>)?([\s\S]*?)(?:<\/code>)?\s*<\/pre>/gi,
    (_, code) =>
      hold(`\n\`\`\`\n${decodeHtmlEntities(String(code).replace(/<[^>]+>/g, "").trim())}\n\`\`\`\n`),
  );

  cleaned = cleaned.replace(
    /<code[^>]*>([\s\S]*?)<\/code>/gi,
    (_, code) => hold(`\`${decodeHtmlEntities(String(code).replace(/<[^>]+>/g, "").trim())}\``),
  );

  cleaned = cleaned.replace(
    /<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi,
    (_, level, inner) =>
      `\n${"#".repeat(Number(level))} ${String(inner).replace(/<[^>]+>/g, "").trim()}\n`,
  );

  cleaned = cleaned.replace(
    /<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi,
    (_, href, inner) => {
      const text = String(inner).replace(/<[^>]+>/g, "").trim();
      if (!text) return "";
      return `[${text}](${href})`;
    },
  );

  cleaned = cleaned.replace(
    /<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi,
    (_, _tag, inner) => `**${String(inner).replace(/<[^>]+>/g, "").trim()}**`,
  );

  cleaned = cleaned.replace(
    /<li[^>]*>([\s\S]*?)<\/li>/gi,
    (_, inner) => `\n- ${String(inner).replace(/<[^>]+>/g, "").trim()}`,
  );

  cleaned = cleaned
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/p>/gi, "\n\n")
    .replace(/<\/div>/gi, "\n")
    .replace(/<[^>]+>/g, "");

  cleaned = decodeHtmlEntities(cleaned);

  const restored = cleaned.replace(/\uE000AIVO_CODE_(\d+)\uE001/g, (_m, idx: string) => {
    return stash[Number(idx)] ?? "";
  });

  const lines = restored.split("\n");
  let inFence = false;
  const out: string[] = [];
  for (const line of lines) {
    if (line.trim().startsWith("```")) {
      inFence = !inFence;
      out.push(line.trimEnd());
      continue;
    }
    out.push(inFence ? line.trimEnd() : line.replace(/[ \t]+/g, " ").trimEnd());
  }

  return out
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const PRIVATE_IPV4_RE =
  /^(?:0\.|10\.|127\.|169\.254\.|192\.168\.|172\.(?:1[6-9]|2\d|3[0-1])\.|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/;

function hexPairToIpv4(hiHex: string, loHex: string): string | null {
  const hi = Number.parseInt(hiHex, 16);
  const lo = Number.parseInt(loHex, 16);
  if (!Number.isFinite(hi) || !Number.isFinite(lo) || hi < 0 || hi > 0xffff || lo < 0 || lo > 0xffff) {
    return null;
  }
  return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
}

/**
 * Blocks SSRF targets (localhost, loopback, private/CGNAT/link-local IPv4 & IPv6,
 * IPv4-mapped IPv6 in both dotted and hex WHATWG forms, and cloud metadata hosts).
 */
export function isPrivateOrLocalHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) return true;
  if (host === "metadata.google.internal" || host === "metadata") return true;

  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) {
    return PRIVATE_IPV4_RE.test(host);
  }

  if (host.includes(":")) {
    const zoneStripped = host.split("%")[0] ?? host;
    if (
      zoneStripped === "::1" ||
      zoneStripped === "::" ||
      zoneStripped === "0:0:0:0:0:0:0:1" ||
      zoneStripped === "0:0:0:0:0:0:0:0"
    ) {
      return true;
    }
    const dottedMapped = /^::(?:ffff:(?:0:)?)?(\d{1,3}(?:\.\d{1,3}){3})$/.exec(zoneStripped);
    if (dottedMapped) return PRIVATE_IPV4_RE.test(dottedMapped[1]!);

    const hexMapped = /^::(?:ffff:(?:0:)?)?([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(zoneStripped);
    if (hexMapped) {
      const ipv4 = hexPairToIpv4(hexMapped[1]!, hexMapped[2]!);
      if (ipv4 && PRIVATE_IPV4_RE.test(ipv4)) return true;
    }

    const firstGroup = zoneStripped.split(":")[0] ?? "";
    if (/^f[cd][0-9a-f]{2}$/.test(firstGroup)) return true;
    if (/^fe[89ab][0-9a-f]$/.test(firstGroup)) return true;
  }
  return false;
}

/** True ONLY for explicit loopback hosts (`localhost`, `127.0.0.1`, `::1`). */
export function isLoopbackHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  return (
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host === "127.0.0.1" ||
    /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
    host === "::1" ||
    host === "::ffff:7f00:1" ||
    host === "::ffff:127.0.0.1"
  );
}

/** Override for users who intentionally want to fetch a local dev server. */
export function privateFetchAllowed(): boolean {
  return process.env.AIVO_ALLOW_PRIVATE_FETCH === "1" || process.env.AIVO_ALLOW_PRIVATE_FETCH === "true";
}

class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

async function assertHostResolvesPublic(hostname: string): Promise<void> {
  const stripped = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "").replace(/\.+$/, "");
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(stripped) || stripped.includes(":")) return;
  let records: Array<{ address: string }>;
  try {
    records = await lookup(stripped, { all: true, verbatim: true });
  } catch {
    return;
  }
  for (const record of records) {
    if (isPrivateOrLocalHost(record.address)) {
      throw new SsrfBlockedError(
        `Refusing to fetch host '${hostname}' because it resolves to private/local address '${record.address}'.`,
      );
    }
  }
}

function combineSignals(signals: AbortSignal[]): AbortSignal {
  if (typeof AbortSignal.any === "function") {
    return AbortSignal.any(signals);
  }
  const controller = new AbortController();
  for (const signal of signals) {
    if (signal.aborted) {
      controller.abort();
      break;
    }
    signal.addEventListener("abort", () => controller.abort(), { once: true });
  }
  return controller.signal;
}

async function readTextCapped(res: Response, maxBytes: number): Promise<{ text: string; truncated: boolean }> {
  const declared = Number(res.headers.get("content-length") ?? "");
  if (Number.isFinite(declared) && declared > maxBytes * 4) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Response body too large (${declared} bytes; limit ${maxBytes} bytes).`);
  }
  if (!res.body) {
    const raw = await res.text();
    return raw.length > maxBytes
      ? { text: raw.slice(0, maxBytes), truncated: true }
      : { text: raw, truncated: false };
  }
  const reader = res.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: false });
  let total = 0;
  let truncated = false;
  const parts: string[] = [];
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          parts.push(decoder.decode(value.subarray(0, remaining), { stream: true }));
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      total += value.byteLength;
      parts.push(decoder.decode(value, { stream: true }));
    }
    parts.push(decoder.decode());
  } finally {
    reader.releaseLock();
  }
  return { text: parts.join(""), truncated };
}

async function fetchWithRedirectGuard(
  initialUrl: string,
  fetchFn: typeof fetch,
  headers: Record<string, string>,
  signal: AbortSignal,
  allowPrivate: boolean,
  checkDns: boolean,
  authorizeHost?: (hostname: string, url: string) => Promise<void>,
): Promise<{ res: Response; finalUrl: string }> {
  const redirectStatuses = new Set([301, 302, 303, 307, 308]);
  let current = initialUrl;
  for (let hop = 0; hop <= 5; hop++) {
    const parsed = new URL(current);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new SsrfBlockedError(`Refusing to follow redirect to disallowed protocol '${parsed.protocol}'.`);
    }
    if (parsed.username || parsed.password) {
      throw new SsrfBlockedError("Refusing to follow redirect containing embedded credentials.");
    }
    if (!allowPrivate && isPrivateOrLocalHost(parsed.hostname)) {
      throw new SsrfBlockedError(
        `Refusing to follow redirect to local/private host '${parsed.hostname}'.`,
      );
    }
    if (!allowPrivate && checkDns) {
      await assertHostResolvesPublic(parsed.hostname);
    }
    if (hop > 0 && authorizeHost) {
      await authorizeHost(parsed.hostname, current);
    }
    const res = await fetchFn(current, {
      headers,
      redirect: "manual",
      signal,
    });
    if (redirectStatuses.has(res.status)) {
      const location = res.headers.get("location");
      if (!location) return { res, finalUrl: current };
      await res.body?.cancel().catch(() => {});
      current = new URL(location, current).href;
      continue;
    }
    return { res, finalUrl: current };
  }
  throw new Error("Too many redirects while fetching URL.");
}

export interface ClientWebFetchOptions {
  url: string;
  format?: "markdown" | "text" | "html";
  timeoutSec?: number;
  signal?: AbortSignal;
  fetchFn?: typeof fetch;
  /** Permit localhost/private targets (used by tests and explicit local-dev workflows). */
  allowPrivateHosts?: boolean;
  /** Optional policy hook invoked on redirect hops and fallback hosts (throws to block). */
  authorizeHost?: (hostname: string, url: string) => Promise<void>;
}

export interface ClientWebFetchResult {
  url: string;
  contentType: string;
  content: string;
  savedFullPath?: string;
}

const MAX_WEBFETCH_INLINE_CHARS = 32_000;
const MAX_WEBFETCH_BODY_CHARS = 5 * 1024 * 1024;

export async function clientWebFetch(
  opts: ClientWebFetchOptions,
): Promise<ClientWebFetchResult> {
  const url = opts.url.trim();
  if (!/^https?:\/\//i.test(url)) {
    throw new Error(`Invalid URL (must start with http:// or https://): ${url}`);
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(url);
  } catch {
    throw new Error(`Invalid URL: ${url}`);
  }
  if (parsedUrl.username || parsedUrl.password) {
    throw new Error("Refusing to fetch a URL containing embedded credentials.");
  }
  const allowPrivate = opts.allowPrivateHosts ?? privateFetchAllowed();
  if (!allowPrivate && isPrivateOrLocalHost(parsedUrl.hostname)) {
    throw new SsrfBlockedError(
      `Refusing to fetch local/private host '${parsedUrl.hostname}'. Set AIVO_ALLOW_PRIVATE_FETCH=1 to override for local development.`,
    );
  }

  const format = opts.format ?? "markdown";
  const timeoutMs = Math.min(120_000, Math.max(1_000, (opts.timeoutSec ?? 30) * 1000));
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const signal = opts.signal ? combineSignals([opts.signal, timeoutSignal]) : timeoutSignal;

  const fetchFn = opts.fetchFn ?? fetch;
  const checkDns = opts.fetchFn === undefined || opts.fetchFn === fetch;

  const tryExaMcpFetch = async (): Promise<ClientWebFetchResult | null> => {
    if (
      format === "html" ||
      allowPrivate ||
      signal.aborted ||
      isPrivateOrLocalHost(parsedUrl.hostname)
    ) {
      return null;
    }
    try {
      if (opts.authorizeHost) {
        await opts.authorizeHost("mcp.exa.ai", EXA_MCP_BASE_URL);
      }
      const mcpRes = await fetchFn(EXA_MCP_BASE_URL, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "user-agent": USER_AGENT,
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: "web_fetch_exa",
            arguments: {
              urls: [url],
              maxCharacters: MAX_WEBFETCH_INLINE_CHARS,
            },
          },
        }),
        signal,
      });
      if (!mcpRes.ok) return null;
      const { text: mcpBody } = await readTextCapped(mcpRes, MAX_WEBFETCH_BODY_CHARS);
      const extractedText = parseMcpTextResponse(mcpBody);
      if (extractedText && extractedText.trim().length > 0) {
        return {
          url,
          contentType: "text/markdown",
          content: extractedText.trim(),
        };
      }
    } catch {
      /* fallback failed */
    }
    return null;
  };

  let res: Response | null = null;
  let finalUrl = url;
  try {
    const guarded = await fetchWithRedirectGuard(
      url,
      fetchFn,
      {
        "user-agent": USER_AGENT,
        accept: "text/html,application/xhtml+xml,application/json,text/plain,*/*;q=0.8",
      },
      signal,
      allowPrivate,
      checkDns,
      opts.authorizeHost,
    );
    res = guarded.res;
    finalUrl = guarded.finalUrl;
  } catch (fetchErr) {
    if (fetchErr instanceof SsrfBlockedError || signal.aborted) {
      throw fetchErr;
    }
    const exaFallback = await tryExaMcpFetch();
    if (exaFallback) return exaFallback;
    throw fetchErr;
  }

  if (!res.ok) {
    if (res.status === 403 || res.status === 429 || res.status === 503) {
      const exaFallback = await tryExaMcpFetch();
      if (exaFallback) return exaFallback;
    }
    throw new Error(`HTTP ${res.status} (${res.statusText}) fetching ${finalUrl}`);
  }

  const contentType = (res.headers.get("content-type") ?? "text/plain").toLowerCase();
  if (
    contentType.startsWith("image/") ||
    contentType.startsWith("video/") ||
    contentType.startsWith("audio/") ||
    contentType.includes("application/octet-stream")
  ) {
    await res.body?.cancel().catch(() => {});
    throw new Error(`Binary content-type '${contentType}' is not supported by web_fetch; use vision tools for images.`);
  }

  const { text: rawBody } = await readTextCapped(res, MAX_WEBFETCH_BODY_CHARS);
  let formatted: string;
  if (format === "html") {
    formatted = rawBody;
  } else if (contentType.includes("html")) {
    formatted =
      format === "text"
        ? htmlToMarkdown(rawBody).replace(/[#*`[\]()]/g, "")
        : htmlToMarkdown(rawBody);
  } else {
    formatted = rawBody;
  }

  let savedFullPath: string | undefined;
  if (formatted.length > MAX_WEBFETCH_INLINE_CHARS) {
    savedFullPath = writeSpillFile("webfetch", "page", "md", formatted);
    formatted =
      formatted.slice(0, MAX_WEBFETCH_INLINE_CHARS) +
      `\n\n... [Content truncated (${formatted.length} chars total). Full page saved to ${savedFullPath}]`;
  }

  return {
    url: finalUrl,
    contentType,
    content: formatted,
    savedFullPath,
  };
}
