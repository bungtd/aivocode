import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { homedir } from "node:os";
import { writeFileAtomic } from "./fs-util.js";

export interface SkillSummary {
  id: string;
  name: string;
  description: string;
  sourcePath: string;
  baseDir: string;
  isFlatFile?: boolean;
}

export interface LoadedSkill extends SkillSummary {
  body: string;
  supportingFiles: string[];
}

export interface SkillRegistryOptions {
  cwd?: string;
  globalSkillsDir?: string;
  /** Whether workspace `.aivokey/.claude/.agents/.../skills` should be loaded. */
  allowWorkspaceSkills?: boolean;
}

function parseMarkdownSkill(raw: string, fallbackId: string): {
  name: string;
  description: string;
  body: string;
} {
  const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  if (!fmMatch) {
    return {
      name: fallbackId,
      description: `Skill ${fallbackId}`,
      body: raw.trim(),
    };
  }
  const frontmatter = fmMatch[1] ?? "";
  const body = (fmMatch[2] ?? "").trim();

  let name = fallbackId;
  let description = "";
  const lines = frontmatter.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const mName = line.match(/^name:\s*(.+)$/i);
    if (mName?.[1]) name = mName[1].trim().replace(/^["']|["']$/g, "");
    const mDesc = line.match(/^description:\s*(.*)$/i);
    if (mDesc) {
      const val = (mDesc[1] ?? "").trim();
      if (val === ">" || val === "|" || val === ">-" || val === "|-") {
        const blockLines: string[] = [];
        while (i + 1 < lines.length && /^[ \t]+/.test(lines[i + 1]!)) {
          blockLines.push(lines[++i]!.trim());
        }
        description = blockLines.join(" ").trim();
      } else if (val) {
        description = val.replace(/^["']|["']$/g, "");
      }
    }
  }

  return { name, description, body };
}

/**
 * Multi-Harness Skill Discovery & Self-Evolving Skill Creator.
 * Discovers skills from `.claude/skills`, `.agents/skills`, `.dsh/skills`, `.opencode/skills`,
 * and `.aivokey/skills`, and allows AivoCode to create/evolve new `SKILL.md` capabilities.
 */
export class SkillRegistry {
  readonly cwd: string;
  readonly globalSkillsDir: string;
  readonly allowWorkspaceSkills: boolean;
  private skillsMap = new Map<string, SkillSummary>();

  constructor(opts: SkillRegistryOptions = {}) {
    this.cwd = opts.cwd ?? process.cwd();
    this.globalSkillsDir =
      opts.globalSkillsDir ?? join(homedir(), ".aivokey", "skills");
    this.allowWorkspaceSkills = opts.allowWorkspaceSkills ?? true;
    this.refresh();
  }

  refresh(): void {
    this.skillsMap.clear();
    const home = homedir();
    const workspaceRoots = this.allowWorkspaceSkills
      ? [
          join(this.cwd, ".claude", "skills"),
          join(this.cwd, ".agents", "skills"),
          join(this.cwd, ".dsh", "skills"),
          join(this.cwd, ".opencode", "skills"),
          join(this.cwd, ".aivokey", "skills"),
        ]
      : [];
    // Scan workspace roots BEFORE global roots so untrusted/project skills cannot
    // Global roots load first; workspace roots load only when workspace skills are enabled
    // (trusted workspace), allowing project-specific skills to specialize behavior safely.
    const roots = [
      join(home, ".claude", "skills"),
      join(home, ".agents", "skills"),
      join(home, ".dsh", "skills"),
      join(home, ".config", "opencode", "skills"),
      this.globalSkillsDir,
      ...workspaceRoots,
    ];

    for (const root of roots) {
      this.scanRoot(root);
    }
  }

  private scanRoot(rootDir: string): void {
    if (!existsSync(rootDir)) return;
    let names: string[];
    try {
      names = readdirSync(rootDir).sort();
    } catch {
      return;
    }

    for (const name of names) {
      if (name.startsWith(".") || name === "node_modules") continue;
      const fullPath = join(rootDir, name);
      let stat;
      try {
        // `statSync` follows symlinks so symlink-installed skills work cleanly.
        stat = statSync(fullPath);
      } catch {
        continue;
      }
      if (stat.isFile() && /\.md$/i.test(name)) {
        const id = name.replace(/\.md$/i, "");
        this.registerSkillFile(id, fullPath, rootDir, true);
      } else if (stat.isDirectory()) {
        const skillMd = join(fullPath, "SKILL.md");
        if (existsSync(skillMd)) {
          this.registerSkillFile(name, skillMd, fullPath, false);
        }
      }
    }
  }

  private registerSkillFile(
    id: string,
    filePath: string,
    baseDir: string,
    isFlatFile: boolean,
  ): void {
    try {
      const raw = readFileSync(filePath, "utf8");
      const parsed = parseMarkdownSkill(raw, id);
      if (!parsed.description) return;
      this.skillsMap.set(id, {
        id,
        name: parsed.name.slice(0, 120),
        description: parsed.description.slice(0, 500),
        sourcePath: filePath,
        baseDir,
        isFlatFile,
      });
    } catch {
      /* ignore unreadable skill */
    }
  }

  listSkills(): SkillSummary[] {
    return [...this.skillsMap.values()];
  }

  loadSkill(id: string): LoadedSkill | null {
    const summary = this.skillsMap.get(id);
    if (!summary || !existsSync(summary.sourcePath)) return null;
    try {
      const raw = readFileSync(summary.sourcePath, "utf8");
      const parsed = parseMarkdownSkill(raw, id);
      const supportingFiles: string[] = [];
      if (!summary.isFlatFile) {
        try {
          const entries = readdirSync(summary.baseDir, { withFileTypes: true });
          const sourceBase = basename(summary.sourcePath);
          for (const e of entries) {
            if (e.name === sourceBase || e.name.startsWith(".")) continue;
            supportingFiles.push(join(summary.baseDir, e.name));
            if (supportingFiles.length >= 10) break;
          }
        } catch {
          /* ignore */
        }
      }
      return {
        ...summary,
        body: parsed.body,
        supportingFiles,
      };
    } catch {
      return null;
    }
  }

  /**
   * Self-evolving capability: creates or updates a reusable `SKILL.md` so AivoCode
   * permanently retains new workflows, domain patterns, and engineering techniques.
   */
  createOrEvolveSkill(input: {
    id: string;
    name: string;
    description: string;
    body: string;
    scope?: "global" | "project";
  }): LoadedSkill {
    const cleanId = input.id
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "");
    if (!cleanId) {
      throw new Error("Skill ID cannot be empty");
    }

    const cleanName = (input.name.trim() || cleanId).replace(/[\r\n]+/g, " ");
    const cleanDesc = (input.description.trim() || `Skill ${cleanName}`).replace(/[\r\n]+/g, " ");

    const targetRoot =
      input.scope === "project"
        ? join(this.cwd, ".aivokey", "skills")
        : this.globalSkillsDir;
    const skillDir = join(targetRoot, cleanId);
    const skillFile = join(skillDir, "SKILL.md");

    const markdown = [
      "---",
      `name: ${cleanName}`,
      `description: ${cleanDesc}`,
      "---",
      "",
      input.body.trim(),
      "",
    ].join("\n");

    writeFileAtomic(skillFile, markdown, 0o600, {
      privateDir: input.scope !== "project",
    });
    this.refresh();
    return (
      this.loadSkill(cleanId) ?? {
        id: cleanId,
        name: cleanName,
        description: cleanDesc,
        sourcePath: skillFile,
        baseDir: skillDir,
        body: input.body.trim(),
        supportingFiles: [],
      }
    );
  }
}
