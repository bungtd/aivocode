/**
 * Extracted `aivo review` subcommand handler (Stage-3 modularization).
 * Supports text, JSON, and SARIF 2.1.0 output, `--out <path>`, `--fail-on`,
 * and idempotent GitHub PR review comments via `--comment` / `--pr`.
 */
import { resolve } from "node:path";
import type { AivoAgent } from "../agent.js";
import { AIVO_CLIENT_VERSION } from "../client-identity.js";
import { writeFileAtomic } from "../fs-util.js";
import {
  buildStructuredReviewPrompt,
  collectReviewDiff,
  evaluateFailThreshold,
  parseReviewFindings,
  postGitHubPrComment,
  renderReviewPrComment,
  renderReviewSarif,
  type ReviewOutputFormat,
  type ReviewSeverity,
} from "../review.js";
import { persistMetricsSnapshot } from "../telemetry.js";
import { c, sanitizeTerminalText } from "../ui/theme.js";

export interface ReviewCommandContext {
  cwd: string;
  prompt: string;
  staged?: boolean;
  baseBranch?: string;
  failOn?: ReviewSeverity;
  json: boolean;
  format?: ReviewOutputFormat;
  outPath?: string;
  comment?: boolean;
  prNumber?: string;
  env: NodeJS.ProcessEnv;
  fetchFn: typeof fetch;
  hasCustomWriteOut: boolean;
  streamedAnyText: () => boolean;
  flushTextStream: () => void;
  stopSpinner: () => void;
  closeThinkingBlock: () => void;
  writeOut: (text: string) => void;
  writeErr: (text: string) => void;
}

export async function runReviewSubcommand(
  agent: AivoAgent,
  ctx: ReviewCommandContext,
): Promise<number> {
  const outputFormat: ReviewOutputFormat = ctx.format ?? (ctx.json ? "json" : "text");
  const diffCtx = collectReviewDiff(ctx.cwd, {
    staged: ctx.staged,
    baseBranch: ctx.baseBranch,
  });
  if (!diffCtx.isGitRepo) {
    ctx.writeErr(`Error: ${diffCtx.error ?? "Current workspace is not a git repository."}`);
    agent.dispose();
    return 1;
  }

  if (diffCtx.files.length === 0) {
    const emptyReport = { summary: "No changes to review.", findings: [] };
    if (outputFormat === "sarif") {
      const sarifJson = JSON.stringify(
        renderReviewSarif(diffCtx, emptyReport, AIVO_CLIENT_VERSION),
        null,
        2,
      );
      if (ctx.outPath && ctx.outPath !== "-") {
        writeFileAtomic(resolve(ctx.cwd, ctx.outPath), sarifJson + "\n", 0o644, {
          privateDir: false,
        });
      } else {
        ctx.writeOut(sarifJson);
      }
    } else if (outputFormat === "json") {
      ctx.writeOut(
        JSON.stringify(
          {
            branch: diffCtx.branch,
            mode: diffCtx.mode,
            files: [],
            summary: emptyReport.summary,
            findings: [],
            failedThreshold: false,
            failOn: ctx.failOn ?? null,
          },
          null,
          2,
        ),
      );
    } else {
      ctx.writeOut("No changes found to review.");
    }
    agent.dispose();
    return 0;
  }

  const reviewPrompt = buildStructuredReviewPrompt(diffCtx, ctx.prompt);
  try {
    const res = await agent.runUserPrompt(reviewPrompt);
    ctx.flushTextStream();
    const report = parseReviewFindings(res.finalText);
    const failedThreshold = evaluateFailThreshold(report.findings, ctx.failOn);

    let commentResult: { ok: boolean; action: string; url?: string; message: string } | undefined;
    if (ctx.comment) {
      const markdown = renderReviewPrComment(diffCtx, report, {
        failOn: ctx.failOn,
        failedThreshold,
        toolVersion: AIVO_CLIENT_VERSION,
      });
      commentResult = await postGitHubPrComment(ctx.cwd, markdown, {
        prNumber: ctx.prNumber,
        env: ctx.env,
        fetchFn: ctx.fetchFn,
      });
      if (!commentResult.ok) {
        ctx.writeErr(`Warning: ${commentResult.message}`);
      } else if (outputFormat === "text") {
        ctx.writeOut(
          `${c.emerald("✓")} ${commentResult.message}${commentResult.url ? ` (${commentResult.url})` : ""}`,
        );
      }
    }

    if (outputFormat === "sarif") {
      const sarifDoc = renderReviewSarif(diffCtx, report, AIVO_CLIENT_VERSION);
      const sarifJson = JSON.stringify(sarifDoc, null, 2);
      if (ctx.outPath && ctx.outPath !== "-") {
        const dest = resolve(ctx.cwd, ctx.outPath);
        writeFileAtomic(dest, sarifJson + "\n", 0o644, { privateDir: false });
        if (ctx.json) {
          ctx.writeOut(
            JSON.stringify(
              {
                format: "sarif",
                path: dest,
                findingsCount: report.findings.length,
                failedThreshold,
                ...(commentResult ? { comment: commentResult } : {}),
              },
              null,
              2,
            ),
          );
        } else {
          ctx.writeOut(
            `${c.emerald("✓")} Wrote SARIF 2.1.0 report (${report.findings.length} finding(s)) to ${sanitizeTerminalText(dest)}.`,
          );
        }
      } else {
        ctx.writeOut(sarifJson);
      }
    } else if (outputFormat === "json") {
      const payload = JSON.stringify(
        {
          branch: diffCtx.branch,
          mode: diffCtx.mode,
          ...(diffCtx.baseBranch ? { baseBranch: diffCtx.baseBranch } : {}),
          files: diffCtx.files.map((f) => ({ path: f.path, added: f.added, removed: f.removed })),
          summary: report.summary,
          findings: report.findings,
          failedThreshold,
          failOn: ctx.failOn ?? null,
          ...(commentResult ? { comment: commentResult } : {}),
        },
        null,
        2,
      );
      if (ctx.outPath && ctx.outPath !== "-") {
        writeFileAtomic(resolve(ctx.cwd, ctx.outPath), payload + "\n", 0o644, {
          privateDir: false,
        });
      }
      ctx.writeOut(payload);
    } else if (ctx.hasCustomWriteOut || !ctx.streamedAnyText()) {
      const lines = [
        `${c.cyan("◆")} ${c.bold(`AivoCode Review (${diffCtx.files.length} file(s), ${report.findings.length} finding(s))`)}`,
        `  ${sanitizeTerminalText(report.summary)}`,
        ...report.findings.map((f) => {
          const loc = f.line ? `${f.file}:${f.line}` : f.file;
          const sevTag =
            f.severity === "critical" || f.severity === "high"
              ? c.rose(`[${f.severity.toUpperCase()}]`)
              : f.severity === "medium"
                ? c.amber(`[${f.severity.toUpperCase()}]`)
                : c.cyan(`[${f.severity.toUpperCase()}]`);
          return `  • ${sevTag} ${c.white(sanitizeTerminalText(loc))} — ${c.bold(sanitizeTerminalText(f.title))}\n    ${c.slate(sanitizeTerminalText(f.detail))}${f.suggestion ? `\n    Fix: ${sanitizeTerminalText(f.suggestion)}` : ""}`;
        }),
      ];
      const rendered = lines.join("\n");
      if (ctx.outPath && ctx.outPath !== "-") {
        writeFileAtomic(resolve(ctx.cwd, ctx.outPath), rendered + "\n", 0o644, {
          privateDir: false,
        });
      }
      ctx.writeOut(rendered);
    }
    return failedThreshold ? 2 : 0;
  } finally {
    ctx.stopSpinner();
    ctx.closeThinkingBlock();
    await agent.tracer.flush();
    persistMetricsSnapshot(agent.metrics);
    agent.backgroundJobs.stopAll();
    agent.dispose();
  }
}
