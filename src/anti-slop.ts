export interface SlopIssue {
  line: number;
  rule:
    | "todo_stub"
    | "placeholder_truncation"
    | "unimplemented_throw"
    | "blind_any_cast"
    | "empty_catch";
  severity: "error" | "warning";
  message: string;
  excerpt: string;
}

export interface SlopAuditReport {
  filePath: string;
  clean: boolean;
  issues: SlopIssue[];
}

const NON_CODE_FILE_RX = /\.(?:md|mdx|txt|json|jsonl|lock|csv|svg|xml|yml|yaml|toml|ini|env)$/i;

/**
 * Audits source code for common AI Slop anti-patterns:
 * - Lazy truncation comments (`// ... rest of code`, `# ... existing code`)
 * - Unfinished `// TODO: implement` or `# TODO: implement` stubs
 * - `throw new Error("Not implemented")`, `raise NotImplementedError`, `todo!()`
 * - Blind `as any` or `: any` in TypeScript
 * - Silent empty `catch {}` blocks without explanation
 */
export function auditCodeForSlop(filePath: string, content: string): SlopAuditReport {
  if (NON_CODE_FILE_RX.test(filePath)) {
    return { filePath, clean: true, issues: [] };
  }

  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const issues: SlopIssue[] = [];
  const isTs = /\.(ts|tsx|mts|cts)$/i.test(filePath);
  const isPy = /\.py$/i.test(filePath);
  const isRs = /\.rs$/i.test(filePath);
  let inBlockComment = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (inBlockComment) {
      if (trimmed.includes("*/")) inBlockComment = false;
      continue;
    }
    if (trimmed.startsWith("/*")) {
      if (!trimmed.includes("*/")) inBlockComment = true;
      continue;
    }

    const isCommentLine =
      trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*");

    if (/(?:\/\/|#)\s*\.\.\.\s*(rest of|existing|remaining|keep|other)\b/i.test(trimmed)) {
      issues.push({
        line: i + 1,
        rule: "placeholder_truncation",
        severity: "error",
        message: "Lazy AI placeholder comment truncating implementation code",
        excerpt: trimmed.slice(0, 120),
      });
    }

    if (/(?:\/\/|#)\s*(TODO|FIXME):\s*(implement|add|write|complete|fill)\b/i.test(trimmed)) {
      issues.push({
        line: i + 1,
        rule: "todo_stub",
        severity: "error",
        message: "Unfinished TODO stub left in implementation",
        excerpt: trimmed.slice(0, 120),
      });
    }

    if (!isCommentLine) {
      if (
        /\bthrow\s+new\s+Error\(\s*["'`]not\s+implemented/i.test(trimmed) ||
        (isPy && /\braise\s+NotImplementedError\b/.test(trimmed)) ||
        (isRs && /\b(?:todo|unimplemented)!\s*\(/.test(trimmed))
      ) {
        issues.push({
          line: i + 1,
          rule: "unimplemented_throw",
          severity: "error",
          message: "Unimplemented function stub throwing 'Not implemented'",
          excerpt: trimmed.slice(0, 120),
        });
      }

      // Strip quoted strings & trailing line comments before checking TS `any` and empty `catch`
      const codeOnly = trimmed
        .replace(/(["'`])(?:\\.|(?!\1).)*\1/g, '""')
        .replace(/\/\/.*$/, "");

      if (isTs && /(\bas\s+any\b|:\s*any\b)/.test(codeOnly)) {
        issues.push({
          line: i + 1,
          rule: "blind_any_cast",
          severity: "warning",
          message: "Avoid `any` in TypeScript; use `unknown` or explicit interfaces",
          excerpt: trimmed.slice(0, 120),
        });
      }

      if (/\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}/.test(codeOnly)) {
        issues.push({
          line: i + 1,
          rule: "empty_catch",
          severity: "warning",
          message: "Empty catch block silently swallows errors; log or explain why it is ignored",
          excerpt: trimmed.slice(0, 120),
        });
      }
    }
  }

  return {
    filePath,
    clean: issues.filter((x) => x.severity === "error").length === 0,
    issues,
  };
}
