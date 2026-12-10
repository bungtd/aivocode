/**
 * Glob brace expansion, `.gitignore`-aware workspace traversal, and path helpers
 * shared by `glob_files`, `grep_search`, and the `@file` autocomplete picker.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

export const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".wrangler",
  ".pgdata",
  ".pgdata-gateway-test",
  ".tanstack",
  ".next",
  ".pnpm-store",
  "coverage",
]);

export function resolveWorkspacePath(cwd: string, p: string): string {
  const cleaned = p.trim();
  return isAbsolute(cleaned) ? resolve(cleaned) : resolve(cwd, cleaned);
}

/** Expands `{ts,tsx}` brace groups into a bounded list of plain glob patterns. */
export function expandGlobBraces(glob: string, limit: number = 64): string[] {
  const open = glob.indexOf("{");
  if (open === -1) return [glob];
  let depth = 0;
  let close = -1;
  for (let i = open; i < glob.length; i++) {
    if (glob[i] === "{") depth++;
    else if (glob[i] === "}") {
      depth--;
      if (depth === 0) {
        close = i;
        break;
      }
    }
  }
  if (close === -1) return [glob];
  const body = glob.slice(open + 1, close);
  const parts: string[] = [];
  let current = "";
  let nested = 0;
  for (const ch of body) {
    if (ch === "{") nested++;
    else if (ch === "}") nested--;
    if (ch === "," && nested === 0) {
      parts.push(current);
      current = "";
    } else {
      current += ch;
    }
  }
  parts.push(current);
  if (parts.length <= 1) return [glob];

  const prefix = glob.slice(0, open);
  const suffix = glob.slice(close + 1);
  const results: string[] = [];
  for (const part of parts) {
    if (results.length >= limit) break;
    for (const expanded of expandGlobBraces(`${prefix}${part}${suffix}`, limit - results.length)) {
      if (results.length >= limit) break;
      results.push(expanded);
    }
  }
  return results;
}

function globSourceToRegExp(normalized: string): string {
  let regexStr = "";
  for (let i = 0; i < normalized.length; i++) {
    const c = normalized[i]!;
    if (c === "*") {
      if (normalized[i + 1] === "*") {
        if (normalized[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 2;
        } else {
          regexStr += ".*";
          i += 1;
        }
      } else {
        regexStr += "[^/]*";
      }
    } else if (c === "?") {
      regexStr += "[^/]";
    } else if (".+^${}()|[]\\".includes(c)) {
      regexStr += "\\" + c;
    } else {
      regexStr += c;
    }
  }
  return regexStr;
}

export function globToRegExp(glob: string): RegExp {
  const expanded = expandGlobBraces(glob).map((g) => globSourceToRegExp(g.replace(/\\/g, "/")));
  return new RegExp(`^(?:${expanded.join("|")})$`, "i");
}

interface GitIgnoreRule {
  baseDir: string;
  regex: RegExp;
  negated: boolean;
  dirOnly: boolean;
  basenameOnly: boolean;
}

function readGitIgnoreRules(dir: string): GitIgnoreRule[] {
  const file = join(dir, ".gitignore");
  if (!existsSync(file)) return [];
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const rules: GitIgnoreRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    let negated = false;
    if (line.startsWith("!")) {
      negated = true;
      line = line.slice(1);
    }
    if (!line) continue;
    let dirOnly = false;
    if (line.endsWith("/")) {
      dirOnly = true;
      line = line.slice(0, -1);
    }
    let anchored = false;
    if (line.startsWith("/")) {
      anchored = true;
      line = line.slice(1);
    }
    if (!line) continue;
    const hasSlash = line.includes("/");
    try {
      rules.push({
        baseDir: dir,
        regex: globToRegExp(line),
        negated,
        dirOnly,
        basenameOnly: !anchored && !hasSlash,
      });
    } catch {
      /* ignore invalid pattern */
    }
  }
  return rules;
}

function isIgnoredByRules(
  rules: GitIgnoreRule[],
  absPath: string,
  isDirectory: boolean,
): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDirectory) continue;
    const rel = relative(rule.baseDir, absPath).replace(/\\/g, "/");
    if (!rel || rel === ".." || rel.startsWith("../") || isAbsolute(rel)) continue;
    const target = rule.basenameOnly ? (rel.split("/").pop() ?? rel) : rel;
    if (rule.regex.test(target)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

/**
 * Walks the workspace while honoring `.gitignore` files (including nested ones) and
 * the built-in heavy-directory ignore list.
 */
export function walkWorkspaceFiles(
  rootDir: string,
  includeHidden: boolean = false,
  maxFiles: number = 2000,
  respectGitignore: boolean = true,
): string[] {
  const absFiles = walkFiles(rootDir, includeHidden, maxFiles, respectGitignore);
  return absFiles.map((f) => relative(rootDir, f).replace(/\\/g, "/"));
}

export function walkFiles(
  rootDir: string,
  includeHidden: boolean = false,
  maxFiles: number = 2000,
  respectGitignore: boolean = true,
): string[] {
  const results: string[] = [];
  const ruleStack: GitIgnoreRule[] = [];

  function visit(currentDir: string) {
    if (results.length >= maxFiles) return;
    let entries;
    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch {
      return;
    }
    const pushed = respectGitignore ? readGitIgnoreRules(currentDir) : [];
    if (pushed.length > 0) ruleStack.push(...pushed);

    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      if (!includeHidden && entry.name.startsWith(".")) continue;
      const entryPath = join(currentDir, entry.name);
      const isDirectory = entry.isDirectory();
      if (respectGitignore && isIgnoredByRules(ruleStack, entryPath, isDirectory)) continue;
      if (isDirectory) {
        if (IGNORED_DIRS.has(entry.name)) continue;
        visit(entryPath);
      } else if (entry.isFile()) {
        results.push(entryPath);
      }
    }

    if (pushed.length > 0) ruleStack.length -= pushed.length;
  }
  visit(rootDir);
  return results;
}
