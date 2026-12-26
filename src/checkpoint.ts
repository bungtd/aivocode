import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { writeFileAtomic } from "./fs-util.js";

import { asText, captureFile, commitFiles, fingerprint, RollbackError, type FileChange, type FileSnapshot } from "./workspace-files.js";
export type { FileSnapshot } from "./workspace-files.js";

export interface RestorePreview {
  turnIds: string[];
  files: {
    path: string;
    action: "create" | "delete" | "update" | "unchanged";
    conflict: boolean;
    diff?: { before: string; after: string };
  }[];
}

export interface TurnCheckpoint {
  turnId: string;
  createdAt: number;
  files: Map<string, FileSnapshot>;
}

export interface UndoResult {
  turnId: string | null;
  restoredFiles: string[];
}

export interface CheckpointTurnSummary {
  turnId: string;
  createdAt: number;
  fileCount: number;
  files: string[];
}

export interface RewindResult {
  turnsRewound: number;
  turnIds: string[];
  restoredFiles: string[];
}

export interface CheckpointManagerOptions {
  /** Directory for on-disk persistence. Omit for in-memory only (tests, one-shot). */
  dir?: string;
  /** Maximum number of turns kept on disk (oldest pruned first). Default 30. */
  maxTurns?: number;
  /** Maximum total bytes of persisted snapshots. Default 256 MiB. */
  maxBytes?: number;
}

interface PersistedSnapshot {
  turnId: string;
  createdAt: number;
  files: Array<{ path: string; existed: boolean; content: string | null; expected?: string; mode?: number; target?: string }>;
}

function decodeFiles(raw: PersistedSnapshot): Map<string, FileSnapshot> {
  const files = new Map<string, FileSnapshot>();
  for (const entry of raw.files) {
    if (typeof entry.path !== "string" || typeof entry.existed !== "boolean") {
      throw new Error("Invalid checkpoint file.");
    }
    files.set(entry.path, {
      existed: entry.existed,
      content: entry.content === null ? null : Buffer.from(entry.content, "base64"),
      mode: typeof entry.mode === "number" ? entry.mode & 0o777 : undefined,
      expected: typeof entry.expected === "string" ? entry.expected : undefined,
      target: typeof entry.target === "string" ? entry.target : undefined,
    });
  }
  return files;
}

interface PersistedRedo {
  turns: PersistedSnapshot[];
}

const DEFAULT_MAX_TURNS = 30;
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;

/** Default per-session checkpoint directory. */
export function defaultCheckpointDir(sessionId: string): string {
  const safe = sessionId.replace(/[^a-zA-Z0-9_-]/g, "");
  return join(homedir(), ".aivokey", "checkpoints", safe);
}

let checkpointCounter = 0;

function nextSequence(): string {
  checkpointCounter++;
  return `${Date.now().toString(36)}-${checkpointCounter.toString(36).padStart(6, "0")}`;
}

/**
 * Tracks pre-modification file snapshots per turn so `/undo` and `/redo` can cleanly
 * revert and restore file edits without running destructive git resets.
 *
 * When `dir` is provided, turns are persisted as JSON files so undo history
 * survives a process restart and a crash. Snapshots are pruned by count and size.
 */
export class CheckpointManager {
  private turns: TurnCheckpoint[] = [];
  private redoStack: TurnCheckpoint[] = [];
  private activeTurn: TurnCheckpoint | null = null;
  /** Maps a turn ID to its on-disk file name (without directory). */
  private readonly persistNames = new Map<string, string>();
  private readonly dir: string | undefined;
  private readonly maxTurns: number;
  private readonly maxBytes: number;

  constructor(options: CheckpointManagerOptions = {}) {
    this.dir = options.dir;
    this.maxTurns = Math.max(1, options.maxTurns ?? DEFAULT_MAX_TURNS);
    this.maxBytes = Math.max(1_000_000, options.maxBytes ?? DEFAULT_MAX_BYTES);
    if (this.dir) {
      try {
        mkdirSync(this.dir, { recursive: true });
        this.restoreFromDisk();
      } catch {
        // A corrupt or unreadable checkpoint directory must never block a session.
        this.turns = [];
      }
    }
  }

  private restoreFromDisk(): void {
    if (!this.dir) return;
    let entries: string[];
    try {
      entries = readdirSync(this.dir).filter((name) => name.startsWith("turn-") && name.endsWith(".json"));
    } catch {
      return;
    }
    const turns: TurnCheckpoint[] = [];
    for (const name of entries.sort()) {
      const path = join(this.dir, name);
      try {
        const raw = readFileSync(path, "utf8");
        const parsed = JSON.parse(raw) as PersistedSnapshot;
        if (!parsed?.turnId || !Array.isArray(parsed.files)) continue;
        const files = decodeFiles(parsed);
        const turn: TurnCheckpoint = {
          turnId: parsed.turnId,
          createdAt: Number(parsed.createdAt) || Date.now(),
          files,
        };
        this.persistNames.set(turn.turnId, name);
        turns.push(turn);
      } catch {
        // Skip individual corrupt checkpoint files.
      }
    }
    turns.sort((a, b) => a.createdAt - b.createdAt);
    this.turns = turns;
    this.restoreRedoFromDisk();
    this.prune();
  }

  private restoreRedoFromDisk(): void {
    if (!this.dir) return;
    const file = join(this.dir, "redo.json");
    if (!existsSync(file)) return;
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as PersistedRedo;
      if (!Array.isArray(parsed?.turns)) return;
      for (const raw of parsed.turns) {
        if (!raw?.turnId || !Array.isArray(raw.files)) continue;
        const files = decodeFiles(raw);
        this.redoStack.push({
          turnId: raw.turnId,
          createdAt: Number(raw.createdAt) || Date.now(),
          files,
        });
      }
    } catch {
      // ignore corrupt redo history
    }
  }

  private persistNameFor(turn: TurnCheckpoint): string {
    const existing = this.persistNames.get(turn.turnId);
    if (existing) return existing;
    const name = `turn-${nextSequence()}-${turn.turnId.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 40)}.json`;
    this.persistNames.set(turn.turnId, name);
    return name;
  }

  private serialize(turn: TurnCheckpoint): PersistedSnapshot {
    return {
      turnId: turn.turnId,
      createdAt: turn.createdAt,
      files: [...turn.files.entries()].map(([path, snap]) => ({
        path,
        existed: snap.existed,
        content: snap.content ? snap.content.toString("base64") : null,
        expected: snap.expected,
        target: snap.target,
        mode: snap.mode,
      })),
    };
  }

  private persist(turn: TurnCheckpoint): void {
    if (!this.dir) return;
    try {
      const name = this.persistNameFor(turn);
      writeFileAtomic(join(this.dir, name), JSON.stringify(this.serialize(turn)), 0o600);
    } catch {
      // Persistence is best-effort: the in-memory turn still works.
    }
  }

  private persistRedo(): void {
    if (!this.dir) return;
    try {
      const file = join(this.dir, "redo.json");
      if (this.redoStack.length === 0) {
        if (existsSync(file)) rmSync(file, { force: true });
        return;
      }
      const payload: PersistedRedo = { turns: this.redoStack.map((turn) => this.serialize(turn)) };
      writeFileAtomic(file, JSON.stringify(payload), 0o600);
    } catch {
      // ignore
    }
  }

  private removePersisted(turn: TurnCheckpoint): void {
    if (!this.dir) return;
    const name = this.persistNames.get(turn.turnId);
    if (!name) return;
    try {
      rmSync(join(this.dir, name), { force: true });
    } catch {
      // ignore
    }
    this.persistNames.delete(turn.turnId);
  }

  /** Drops the oldest non-empty turns and largest snapshots beyond the configured limits. */
  private prune(): void {
    // Drop stale empty turns (never evict the currently active turn) so read-only turns
    // never push real undoable checkpoints out of the maxTurns window.
    this.turns = this.turns.filter((turn) => {
      if (turn === this.activeTurn || turn.files.size > 0) return true;
      this.removePersisted(turn);
      return false;
    });

    const nonEmptyCount = () => this.turns.filter((t) => t.files.size > 0).length;
    while (nonEmptyCount() > this.maxTurns) {
      const idx = this.turns.findIndex((t) => t.files.size > 0);
      if (idx === -1) break;
      const [removed] = this.turns.splice(idx, 1);
      if (removed) this.removePersisted(removed);
    }
    if (!this.dir) return;
    let total = 0;
    for (const turn of this.turns) {
      let size = 0;
      for (const snap of turn.files.values()) size += snap.content?.byteLength ?? 0;
      total += size;
    }
    while (total > this.maxBytes && nonEmptyCount() > 1) {
      const idx = this.turns.findIndex((t) => t.files.size > 0);
      if (idx === -1) break;
      const [removed] = this.turns.splice(idx, 1);
      if (!removed) break;
      for (const snap of removed.files.values()) total -= snap.content?.byteLength ?? 0;
      this.removePersisted(removed);
    }
  }

  private clearRedo(): void {
    if (!this.redoStack.length) return;
    this.redoStack.length = 0;
    this.persistRedo();
  }

  /** A question or failed edit must not destroy the user's redo history. */
  beginPrompt(): string {
    return this.beginTurn(undefined, { preserveRedo: true });
  }

  beginTurn(turnId: string = `turn_${nextSequence()}`, options: { preserveRedo?: boolean } = {}): string {
    const turn: TurnCheckpoint = {
      turnId,
      createdAt: Date.now(),
      files: new Map(),
    };
    this.turns.push(turn);
    this.activeTurn = turn;
    if (!options.preserveRedo) this.clearRedo();
    this.prune();
    return turnId;
  }

  snapshotBeforeWrite(absPath: string): void {
    if (!this.activeTurn) this.beginTurn();
    const turn = this.activeTurn!;
    if (turn.files.has(absPath)) return;
    turn.files.set(absPath, captureFile(absPath));
    this.clearRedo();
    this.persist(turn);
    this.prune();
  }

  /** Persist the preimages as a batch before the first rename, including the expected postimages. */
  commitEdits(edits: FileChange[]): void {
    const changes = edits.filter(({ before, after }) => fingerprint(before) !== fingerprint(after));
    if (changes.length === 0) return;
    if (!this.activeTurn) this.beginPrompt();
    const turn = this.activeTurn!;
    const previous = turn.files;
    const next = new Map(previous);
    for (const { path, before, after } of changes) {
      const original = previous.get(path);
      if (original?.expected && original.expected !== fingerprint(before)) {
        throw new Error(`File changed outside this edit turn: ${path}. Start a new turn before replacing it.`);
      }
      next.set(path, { ...(original ?? before), expected: fingerprint(after) });
    }
    turn.files = next;
    this.persist(turn);
    try {
      commitFiles(changes);
    } catch (err) {
      // Keep recovery data when even the rollback failed.
      if (err instanceof RollbackError) {
        this.clearRedo();
      } else {
        turn.files = previous;
        if (previous.size) this.persist(turn);
        else this.removePersisted(turn);
      }
      throw err;
    }
    this.clearRedo();
    this.prune();
  }

  /** Record only primary workspace paths after a successful merge. */
  recordAppliedFiles(originals: Map<string, FileSnapshot>): void {
    if (!originals.size) return;
    if (!this.activeTurn) this.beginTurn();
    this.clearRedo();
    const turn = this.activeTurn!;
    for (const [path, before] of originals) {
      const original = turn.files.get(path) ?? before;
      let expected: string;
      try {
        expected = fingerprint(captureFile(path));
      } catch {
        // Preserve the preimage and require explicit confirmation for an unverified restore.
        expected = "unknown";
      }
      turn.files.set(path, { ...original, expected });
    }
    this.persist(turn);
    this.prune();
  }

  /** Record the result of a successful edit performed by an external writer. */
  finishWrite(absPath: string): void {
    const snap = this.activeTurn?.files.get(absPath);
    if (!snap || !this.activeTurn) return;
    snap.expected = fingerprint(captureFile(absPath));
    this.persist(this.activeTurn);
  }

  private selectTurns(target: number | string, redo: boolean): TurnCheckpoint[] {
    if (redo) return this.redoStack.slice(-1);
    const turns = this.turns.filter((turn) => turn.files.size > 0);
    if (typeof target === "string") {
      const index = turns.findIndex((turn) => turn.turnId === target.trim());
      return index < 0 ? [] : turns.slice(index).reverse();
    }
    if (!Number.isSafeInteger(target) || target < 1) return [];
    return turns.slice(-target).reverse();
  }

  /** Simulate the whole rewind, including repeated edits to one path, before touching any file. */
  private planRestore(target: number | string, redo: boolean) {
    const selected = this.selectTurns(target, redo);
    const changes = new Map<string, FileChange>();
    const inverses: TurnCheckpoint[] = [];
    const conflicts = new Set<string>();
    for (const turn of selected) {
      const inverse: TurnCheckpoint = { turnId: turn.turnId, createdAt: turn.createdAt, files: new Map() };
      for (const [path, snap] of turn.files) {
        const change = changes.get(path);
        const current = change?.after ?? captureFile(path);
        if (snap.target && snap.target !== current.target) {
          throw new Error(`Checkpoint path now resolves to a different location: ${path}`);
        }
        const after = { ...snap, target: current.target };
        // Old checkpoints predate permission tracking.
        if (after.existed) after.mode ??= current.mode ?? (process.platform === "win32" ? 0o666 : 0o600);
        if (snap.expected && snap.expected !== fingerprint(current)) conflicts.add(path);
        inverse.files.set(path, { ...current, expected: fingerprint(after) });
        changes.set(path, { path, before: change?.before ?? current, after });
      }
      inverses.push(inverse);
    }
    const files = [...changes.values()];
    const preview: RestorePreview = {
      turnIds: selected.map((t) => t.turnId),
      files: files.map(({ path, before, after }) => ({
        path,
        action: fingerprint(before) === fingerprint(after) ? "unchanged" :
          !before.existed ? "create" : !after.existed ? "delete" : "update",
        conflict: conflicts.has(path),
      })),
    };
    return { preview, selected, inverses, files };
  }

  previewRestore(target: number | string = 1, redo = false, includeDiffs = false): RestorePreview {
    const { preview, files } = this.planRestore(target, redo);
    if (!includeDiffs) return preview;
    // Opt in to showing source. Bound the text sent to the terminal and skip binary data.
    let remaining = 8;
    for (const [i, { path, before, after }] of files.entries()) {
      const item = preview.files[i]!;
      if (remaining === 0) break;
      if (item.action === "unchanged" ||
          (before.content?.length ?? 0) + (after.content?.length ?? 0) > 128 * 1024) continue;
      try {
        item.diff = { before: asText(before, path) ?? "", after: asText(after, path) ?? "" };
        remaining--;
      } catch {
        // A binary checkpoint is still restorable and listed by name.
      }
    }
    return preview;
  }

  private restore(target: number | string, redo: boolean, force: boolean): RewindResult {
    const { preview, selected, inverses, files } = this.planRestore(target, redo);
    const conflicts = preview.files.filter((f) => f.conflict);
    if (!force && conflicts.length) {
      throw new Error(`Restore blocked. Files changed since the checkpoint: ${conflicts.map((f) => f.path).join(", ")}. Review with --dry-run before using --force.`);
    }
    if (!selected.length) return { turnsRewound: 0, turnIds: [], restoredFiles: [] };
    commitFiles(files);
    this.activeTurn = null;
    if (redo) {
      this.redoStack.pop();
      for (const turn of inverses) {
        this.turns.push(turn);
        this.persist(turn);
      }
    } else {
      this.redoStack.push(...inverses);
      this.turns = this.turns.filter((turn) => !selected.includes(turn));
      for (const turn of selected) this.removePersisted(turn);
    }
    this.persistRedo();
    this.prune();
    return { turnsRewound: selected.length, turnIds: preview.turnIds, restoredFiles: files.map((f) => f.path) };
  }

  undoLastTurn(force = false): UndoResult {
    const result = this.restore(1, false, force);
    return { turnId: result.turnIds[0] ?? null, restoredFiles: result.restoredFiles };
  }

  redoLastUndo(force = false): UndoResult {
    const result = this.restore(1, true, force);
    return { turnId: result.turnIds[0] ?? null, restoredFiles: result.restoredFiles };
  }
  listModifiedFiles(): string[] {
    const all = new Set<string>();
    for (const t of this.turns) {
      for (const p of t.files.keys()) all.add(p);
    }
    return [...all];
  }

  /** Files touched by the currently active turn (used by the post-edit review gate). */
  listActiveTurnFiles(): string[] {
    return this.activeTurn ? [...this.activeTurn.files.keys()] : [];
  }

  /** Lists non-empty undoable turns in chronological order (oldest first). */
  listTurns(): CheckpointTurnSummary[] {
    return this.turns
      .filter((t) => t.files.size > 0)
      .map((t) => ({
        turnId: t.turnId,
        createdAt: t.createdAt,
        fileCount: t.files.size,
        files: [...t.files.keys()],
      }));
  }

  /**
   * Rewinds multiple turns at once (by step count `N` or back through a specific `turnId`).
   * Each rewound turn is pushed onto `redoStack` so `/redo` remains fully reversible.
   */
  rewindTurns(countOrTurnId: number | string, force = false): RewindResult {
    return this.restore(countOrTurnId, false, force);
  }
  /** Number of undoable turns still available (persisted turns included). */
  undoCount(): number {
    return this.turns.filter((turn) => turn.files.size > 0).length;
  }

  /** Number of redoable turns. */
  redoCount(): number {
    return this.redoStack.length;
  }

  /** Clears undo/redo history when the user starts a fresh session. */
  reset(): void {
    if (this.dir) {
      for (const turn of this.turns) this.removePersisted(turn);
      for (const turn of this.redoStack) this.removePersisted(turn);
      try {
        const redoFile = join(this.dir, "redo.json");
        if (existsSync(redoFile)) rmSync(redoFile, { force: true });
      } catch {
        // ignore
      }
    }
    this.turns = [];
    this.redoStack = [];
    this.activeTurn = null;
  }
}
