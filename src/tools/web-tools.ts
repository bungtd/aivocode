/**
 * Web search (`web_search`, `code_search`) and URL fetch (`web_fetch`) tool handlers.
 */
import { clientWebFetch, type ClientWebSearchRouter } from "../web.js";
import type { ToolExecutionResult } from "./specs.js";

export type AuthorizeWebFetch = (
  subject: string,
  label: string,
) => Promise<ToolExecutionResult | null>;

export async function executeWebSearchTool(params: {
  toolName: "web_search" | "code_search";
  args: Record<string, unknown>;
  webSearchEnabled?: boolean;
  webSearchRouter: ClientWebSearchRouter;
  signal?: AbortSignal;
  authorizeWebFetch: AuthorizeWebFetch;
}): Promise<ToolExecutionResult> {
  if (params.webSearchEnabled === false) {
    return {
      isError: true,
      output: "Web search is currently disabled in settings (enable with `/web on`).",
    };
  }
  const startedAt = Date.now();
  const query = String(params.args.query ?? "").trim();
  if (!query) return { isError: true, output: "query is required" };
  const networkDenied = await params.authorizeWebFetch(`search:${query}`, "web_search");
  if (networkDenied) return networkDenied;
  const maxResults = typeof params.args.maxResults === "number" ? params.args.maxResults : 8;
  const searchType =
    params.toolName === "code_search"
      ? "code"
      : params.args.type === "fast" ||
          params.args.type === "deep" ||
          params.args.type === "code"
        ? params.args.type
        : "auto";
  const livecrawl = params.args.livecrawl === "preferred" ? "preferred" : "fallback";
  const res = await params.webSearchRouter.search({
    query,
    maxResults,
    type: searchType,
    livecrawl,
    signal: params.signal,
  });
  const formatted = res.sources
    .map(
      (s, idx) =>
        `${idx + 1}. **${s.title}**\n   URL: ${s.url}${s.publishedAt ? `\n   Published: ${s.publishedAt}` : ""}${s.snippet ? `\n   Highlights: ${s.snippet}` : ""}`,
    )
    .join("\n\n");
  return {
    output:
      res.sources.length > 0
        ? `Search results via ${res.provider} (${res.sources.length} sources):\n\n${formatted}`
        : `No web search results found for: ${query}`,
    summary: `${res.sources.length} results via ${res.provider}`,
    durationMs: Date.now() - startedAt,
  };
}

export async function executeWebFetchTool(params: {
  args: Record<string, unknown>;
  fetchFn?: typeof fetch;
  signal?: AbortSignal;
  authorizeWebFetch: AuthorizeWebFetch;
}): Promise<ToolExecutionResult> {
  const startedAt = Date.now();
  const url = String(params.args.url ?? "").trim();
  const format =
    params.args.format === "text" || params.args.format === "html"
      ? params.args.format
      : "markdown";
  let host = "";
  try {
    host = new URL(url).hostname;
  } catch {
    /* clientWebFetch will return a clearer invalid-URL error */
  }
  const networkDenied = await params.authorizeWebFetch(host || url, `web_fetch(${url})`);
  if (networkDenied) return networkDenied;
  const res = await clientWebFetch({
    url,
    format,
    fetchFn: params.fetchFn,
    signal: params.signal,
    authorizeHost: async (targetHost, targetUrl) => {
      const hopDenied = await params.authorizeWebFetch(
        targetHost || targetUrl,
        `web_fetch(${targetUrl})`,
      );
      if (hopDenied) {
        throw new Error(hopDenied.output);
      }
    },
  });
  return {
    output: res.content,
    summary: `${res.contentType.split(";")[0]} (${res.content.length} chars)`,
    durationMs: Date.now() - startedAt,
  };
}
