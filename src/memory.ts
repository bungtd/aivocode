import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";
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

export interface MemoryEditPatch {
  title?: string;
  content?: string;
  category?: MemoryCategory;
  tags?: string[];
}

export interface MemoryPruneOptions {
  /** Remove entries whose `updatedAt` is older than this many days. */
  maxAgeDays?: number;
  /** Keep at most this many most-recent/highest-use entries. */
  maxEntries?: number;
  /** Preview removals without mutating the store on disk. */
  dryRun?: boolean;
}

export interface MemoryPruneResult {
  removed: MemoryEntry[];
  remaining: number;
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

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_TIMEOUT_MS = 500;
const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  try {
    Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
  } catch {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      /* fallback spin */
    }
  }
}

/**
 * Acquires an exclusive advisory lockfile (`<filePath>.lock`) across concurrent
 * `aivo` processes so read-modify-write mutations on `memories.jsonl` never race.
 */
function withMemoryLock<T>(filePath: string, fn: () => T): T {
  const lockPath = `${filePath}.lock`;
  try {
    mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  } catch {
    /* directory may already exist */
  }

  let acquired = false;
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;

  while (true) {
    try {
      const fd = openSync(lockPath, "wx", 0o600);
      try {
        writeSync(fd, `${process.pid}\n`);
      } finally {
        closeSync(fd);
      }
      acquired = true;
      break;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EEXIST") {
        // Non-contention filesystem error: run best-effort without lock.
        break;
      }
      // Recover stale lock left behind by a crashed process.
      try {
        const st = statSync(lockPath);
        if (Date.now() - st.mtimeMs > LOCK_STALE_MS) {
          rmSync(lockPath, { force: true });
          continue;
        }
      } catch {
        // Lock disappeared between EEXIST and stat; retry immediately.
        continue;
      }
      if (Date.now() >= deadline) {
        break;
      }
      sleepSyncMs(12);
    }
  }

  try {
    return fn();
  } finally {
    if (acquired) {
      try {
        rmSync(lockPath, { force: true });
      } catch {
        /* best-effort cleanup */
      }
    }
  }
}

/**
 * Self-Learning Persistent Memory Engine.
 *
 * Uses BM25 lexical ranking (k1=1.2, b=0.75) over weighted fields (title 2.5x,
 * tags 3.0x, content 1.0x) combined with recency decay, usage boost, and project
 * scope affinity. Mutations are serialized across processes via advisory lockfile.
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
              useCount:
                typeof entry.useCount === "number" && Number.isFinite(entry.useCount)
                  ? entry.useCount
                  : 1,
            });
          }
        } catch {
          // Keep healthy entries even if one line was truncated by an interrupted write.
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
    return withMemoryLock(this.filePath, () => {
      this.load();
      const now = new Date().toISOString();
      const scope = (input.projectScope ?? "global").trim() || "global";
      const normTitle = input.title.trim().toLowerCase();
      const normTags = input.tags
        ? [...new Set(input.tags.map((t) => t.toLowerCase().trim()).filter(Boolean))]
        : undefined;

      const existing = this.entries.find(
        (e) => e.title.trim().toLowerCase() === normTitle && e.projectScope === scope,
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
    });
  }

  /**
   * Ranks memories using Okapi BM25 (`k1=1.2`, `b=0.75`) over weighted fields
   * (title 2.5x, tags 3.0x, content 1.0x), scaled by recency decay, usage boost,
   * and project-scope affinity. Strictly omits zero-match entries for non-empty queries.
   */
  recall(query: string, projectScope: string = "global", limit: number = 5): MemoryEntry[] {
    this.load();
    if (this.entries.length === 0) return [];
    const candidates = this.entries.filter(
      (e) => e.projectScope === projectScope || e.projectScope === "global",
    );
    if (candidates.length === 0) return [];

    const qTerms = [...new Set(tokenize(query))];
    if (qTerms.length === 0) {
      return candidates.slice(-limit).reverse();
    }

    const TITLE_W = 2.5;
    const TAG_W = 3.0;
    const CONTENT_W = 1.0;
    const K1 = 1.2;
    const B = 0.75;

    interface DocVec {
      entry: MemoryEntry;
      tf: Map<string, number>;
      length: number;
    }

    const docs: DocVec[] = [];
    const df = new Map<string, number>();
    let totalLen = 0;

    for (const entry of candidates) {
      const titleTokens = tokenize(entry.title);
      const tagTokens = entry.tags.flatMap((tag) => tokenize(tag));
      const contentTokens = tokenize(entry.content);

      const tf = new Map<string, number>();
      const addTerms = (tokens: string[], weight: number) => {
        for (const tok of tokens) {
          tf.set(tok, (tf.get(tok) ?? 0) + weight);
        }
      };
      addTerms(titleTokens, TITLE_W);
      addTerms(tagTokens, TAG_W);
      addTerms(contentTokens, CONTENT_W);

      const length =
        titleTokens.length * TITLE_W +
        tagTokens.length * TAG_W +
        contentTokens.length * CONTENT_W;
      totalLen += length;

      for (const term of tf.keys()) {
        df.set(term, (df.get(term) ?? 0) + 1);
      }
      docs.push({ entry, tf, length });
    }

    const N = docs.length;
    const avgdl = Math.max(1, totalLen / N);
    const nowMs = Date.now();
    const scored: Array<{ entry: MemoryEntry; score: number }> = [];

    for (const doc of docs) {
      let bm25 = 0;
      for (const term of qTerms) {
        const freq = doc.tf.get(term) ?? 0;
        if (freq <= 0) continue;
        const docFreq = df.get(term) ?? 0;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        const norm = freq + K1 * (1 - B + B * (doc.length / avgdl));
        bm25 += idf * ((freq * (K1 + 1)) / norm);
      }
      // Strictly skip documents with zero lexical relevance.
      if (bm25 <= 0) continue;

      const updatedMs = Date.parse(doc.entry.updatedAt);
      const ageDays = Number.isFinite(updatedMs)
        ? Math.max(0, (nowMs - updatedMs) / 86_400_000)
        : 0;
      const recencyDecay = 1 / (1 + ageDays / 90);
      const usageBoost = 1 + Math.log1p(Math.max(0, doc.entry.useCount)) * 0.1;
      const scopeBonus =
        doc.entry.projectScope === projectScope && projectScope !== "global" ? 1.35 : 1.0;
      const categoryBonus = doc.entry.category === "preference" ? 1.05 : 1.0;

      scored.push({
        entry: doc.entry,
        score: bm25 * recencyDecay * usageBoost * scopeBonus * categoryBonus,
      });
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
    const bullets = recalled.map((m) => `- [${m.category}] **${m.title}**: ${m.content}`);
    return `<recalled-memories>\n${bullets.join("\n")}\n</recalled-memories>`;
  }

  listAll(): MemoryEntry[] {
    this.load();
    return [...this.entries];
  }

  edit(id: string, patch: MemoryEditPatch): MemoryEntry | null {
    return withMemoryLock(this.filePath, () => {
      this.load();
      const target = this.entries.find((e) => e.id === id);
      if (!target) return null;
      if (typeof patch.title === "string" && patch.title.trim()) {
        target.title = patch.title.trim();
      }
      if (typeof patch.content === "string" && patch.content.trim()) {
        target.content = patch.content.trim();
      }
      if (patch.category) {
        target.category = patch.category;
      }
      if (Array.isArray(patch.tags)) {
        target.tags = [...new Set(patch.tags.map((t) => t.toLowerCase().trim()).filter(Boolean))];
      }
      target.updatedAt = new Date().toISOString();
      this.save();
      return { ...target };
    });
  }

  prune(options: MemoryPruneOptions = {}): MemoryPruneResult {
    const run = (): MemoryPruneResult => {
      this.load();
      const nowMs = Date.now();
      const removedIds = new Set<string>();

      if (
        typeof options.maxAgeDays === "number" &&
        Number.isFinite(options.maxAgeDays) &&
        options.maxAgeDays >= 0
      ) {
        const cutoffMs = nowMs - options.maxAgeDays * 86_400_000;
        for (const entry of this.entries) {
          const ts = Date.parse(entry.updatedAt);
          if (Number.isFinite(ts) && ts < cutoffMs) {
            removedIds.add(entry.id);
          }
        }
      }

      let survivors = this.entries.filter((e) => !removedIds.has(e.id));

      if (
        typeof options.maxEntries === "number" &&
        Number.isInteger(options.maxEntries) &&
        options.maxEntries >= 0 &&
        survivors.length > options.maxEntries
      ) {
        // Keep the newest/most-used entries; prune oldest low-use entries first.
        const rankedKeep = [...survivors].sort(
          (a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.useCount - a.useCount,
        );
        const dropList = rankedKeep.slice(options.maxEntries);
        for (const item of dropList) removedIds.add(item.id);
        survivors = survivors.filter((e) => !removedIds.has(e.id));
      }

      const removed = this.entries.filter((e) => removedIds.has(e.id));
      if (!options.dryRun && removed.length > 0) {
        this.entries = survivors;
        this.save();
      }
      return { removed, remaining: survivors.length };
    };

    return options.dryRun ? run() : withMemoryLock(this.filePath, run);
  }

  forget(id: string): boolean {
    return withMemoryLock(this.filePath, () => {
      this.load();
      const before = this.entries.length;
      this.entries = this.entries.filter((e) => e.id !== id);
      if (this.entries.length !== before) {
        this.save();
        return true;
      }
      return false;
    });
  }
}
