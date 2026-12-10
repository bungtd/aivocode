import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { writeFileAtomic } from "./fs-util.js";

export type MemoryCategory =
  | "preference"
  | "architecture"
  | "bug_lesson"
  | "workflow"
  | "skill_insight";

export interface MemoryEntry {
  id: string;
  category: MemoryCategory;
  title: string;
  content: string;
  tags: string[];
  projectScope: string;
  createdAt: string;
  updatedAt: string;
  useCount: number;
}

export function defaultMemoryFilePath(): string {
  return join(homedir(), ".aivokey", "memory", "memories.jsonl");
}

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, " ")
    .split(/\s+/)
    .filter((w) => w.length >= 2);
}

/**
 * Self-Learning Persistent Memory Engine (inspired by OpenViking in DSH & Hermes Agent).
 * Stores reusable engineering lessons, bug root-causes, and user preferences across sessions.
 * Recalled memories are injected as pre-step user context so the static system prompt cache
 * is never invalidated.
 */
export class SelfLearningMemory {
  readonly filePath: string;
  private entries: MemoryEntry[] = [];

  constructor(filePath: string = defaultMemoryFilePath()) {
    this.filePath = filePath;
    this.load();
  }

  private load(): void {
    if (!existsSync(this.filePath)) {
      this.entries = [];
      return;
    }
    try {
      const lines = readFileSync(this.filePath, "utf8")
        .split(/\r?\n/)
        .filter((l) => l.trim().length > 0);
      this.entries = [];
      for (const line of lines) {
        try {
          const entry = JSON.parse(line) as Partial<MemoryEntry>;
          if (
            entry &&
            typeof entry.id === "string" &&
            typeof entry.title === "string" &&
            typeof entry.content === "string"
          ) {
            const tags = Array.isArray(entry.tags)
              ? entry.tags
                  .filter((t): t is string => typeof t === "string")
                  .map((t) => t.toLowerCase().trim())
                  .filter(Boolean)
              : [];
            const nowFallback = new Date(0).toISOString();
            this.entries.push({
              id: entry.id,
              category: entry.category ?? "workflow",
              title: entry.title,
              content: entry.content,
              tags,
              projectScope: typeof entry.projectScope === "string" ? entry.projectScope : "global",
              createdAt: typeof entry.createdAt === "string" ? entry.createdAt : nowFallback,
              updatedAt: typeof entry.updatedAt === "string" ? entry.updatedAt : nowFallback,
              useCount: typeof entry.useCount === "number" && Number.isFinite(entry.useCount) ? entry.useCount : 1,
            });
          }
        } catch {
          // Keep the healthy entries even if one line was truncated by an interrupted write.
        }
      }
    } catch {
      this.entries = [];
    }
  }

  private save(): void {
    const payload =
      this.entries.length > 0
        ? this.entries.map((e) => JSON.stringify(e)).join("\n") + "\n"
        : "";
    writeFileAtomic(this.filePath, payload, 0o600);
  }

  remember(input: {
    category: MemoryCategory;
    title: string;
    content: string;
    tags?: string[];
    projectScope?: string;
  }): MemoryEntry {
    // Re-read from disk before mutating so concurrent sessions do not overwrite each other.
    this.load();
    const now = new Date().toISOString();
    const scope = (input.projectScope ?? "global").trim() || "global";
    const normTitle = input.title.trim().toLowerCase();
    const normTags = input.tags
      ? [...new Set(input.tags.map((t) => t.toLowerCase().trim()).filter(Boolean))]
      : undefined;

    const existing = this.entries.find(
      (e) =>
        e.title.trim().toLowerCase() === normTitle &&
        e.projectScope === scope,
    );

    if (existing) {
      existing.category = input.category;
      existing.content = input.content.trim();
      if (normTags) existing.tags = normTags;
      existing.updatedAt = now;
      existing.useCount += 1;
      this.save();
      return existing;
    }

    const entry: MemoryEntry = {
      id: `mem_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      category: input.category,
      title: input.title.trim(),
      content: input.content.trim(),
      tags: normTags ?? [],
      projectScope: scope,
      createdAt: now,
      updatedAt: now,
      useCount: 1,
    };

    this.entries.push(entry);
    this.save();
    return entry;
  }

  recall(query: string, projectScope: string = "global", limit: number = 5): MemoryEntry[] {
    this.load();
    if (this.entries.length === 0) return [];
    const qTokens = new Set(tokenize(query));
    if (qTokens.size === 0) {
      return this.entries
        .filter((e) => e.projectScope === projectScope || e.projectScope === "global")
        .slice(-limit)
        .reverse();
    }

    const scored: Array<{ entry: MemoryEntry; score: number }> = [];
    for (const entry of this.entries) {
      if (entry.projectScope !== "global" && entry.projectScope !== projectScope) {
        continue;
      }

      let lexicalScore = 0;
      const hayTokens = new Set(tokenize(`${entry.title} ${entry.content} ${entry.tags.join(" ")}`));
      for (const t of hayTokens) {
        if (qTokens.has(t)) lexicalScore += 3;
      }
      for (const tag of entry.tags) {
        if (qTokens.has(tag)) lexicalScore += 5;
      }
      if (lexicalScore === 0) continue;

      let score = lexicalScore;
      if (entry.projectScope === projectScope) score += 2;
      if (entry.category === "preference") score += 1;

      scored.push({ entry, score });
    }

    scored.sort(
      (a, b) =>
        b.score - a.score || b.entry.updatedAt.localeCompare(a.entry.updatedAt),
    );
    return scored.slice(0, limit).map((s) => s.entry);
  }

  formatRecallBlock(query: string, projectScope: string = "global", limit: number = 4): string {
    const recalled = this.recall(query, projectScope, limit);
    if (recalled.length === 0) return "";
    const bullets = recalled.map(
      (m) => `- [${m.category}] **${m.title}**: ${m.content}`,
    );
    return `<recalled-memories>\n${bullets.join("\n")}\n</recalled-memories>`;
  }

  listAll(): MemoryEntry[] {
    this.load();
    return [...this.entries];
  }

  forget(id: string): boolean {
    this.load();
    const before = this.entries.length;
    this.entries = this.entries.filter((e) => e.id !== id);
    if (this.entries.length !== before) {
      this.save();
      return true;
    }
    return false;
  }
}
