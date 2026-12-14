/**
 * Smart workspace onboarding (`aivo init` & `/init`).
 *
 * Scans the repository for language/framework manifests, package managers, build/test/lint
 * scripts, and recommended LSPs/teams, then generates a tailored `AGENTS.md` and optional
 * non-secret `.aivokey.json` without ever overwriting existing files unless `--force` is set.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { spawnSync } from "node:child_process";
import { writeFileAtomic } from "./fs-util.js";
import type { TeamId } from "./teams.js";

export type DetectedStack =
  | "node-ts"
  | "node-js"
  | "python"
  | "go"
  | "rust"
  | "flutter"
  | "android"
  | "docker"
  | "unknown";

export type DetectedPackageManager =
  | "pnpm"
  | "npm"
  | "yarn"
  | "bun"
  | "uv"
  | "poetry"
  | "pip"
  | "cargo"
  | "go"
  | "flutter"
  | "gradle";

export interface WorkspaceCommands {
  install?: string;
  build?: string;
  test?: string;
  lint?: string;
  typecheck?: string;
  dev?: string;
}

export interface WorkspaceProfile {
  cwd: string;
  name: string;
  stacks: DetectedStack[];
  packageManager?: DetectedPackageManager;
  monorepo: boolean;
  hasGit: boolean;
  defaultBranch: string;
  commands: WorkspaceCommands;
  recommendedTeam: TeamId;
  recommendedLsp: string[];
  keyPaths: string[];
}

export interface InitFileAction {
  file: string;
  path: string;
  status: "created" | "overwritten" | "skipped" | "would-create" | "would-overwrite";
  content: string;
}

export interface WorkspaceInitResult {
  profile: WorkspaceProfile;
  actions: InitFileAction[];
}

function safeReadJson(path: string): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function detectGitInfo(cwd: string): { hasGit: boolean; defaultBranch: string } {
  const check = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 5_000,
  });
  if (check.status !== 0 || (check.stdout ?? "").trim() !== "true") {
    return { hasGit: false, defaultBranch: "main" };
  }
  const branchRes = spawnSync("git", ["branch", "--show-current"], {
    cwd,
    encoding: "utf8",
    windowsHide: true,
    timeout: 5_000,
  });
  const branch = (branchRes.stdout ?? "").trim() || "main";
  return { hasGit: true, defaultBranch: branch };
}

function collectKeyPaths(cwd: string): string[] {
  const interesting = new Set([
    "src",
    "app",
    "apps",
    "packages",
    "lib",
    "cmd",
    "internal",
    "ui",
    "web",
    "server",
    "api",
    "test",
    "tests",
    "docs",
    "scripts",
    "deploy",
    "android",
    "ios",
  ]);
  try {
    return readdirSync(cwd, { withFileTypes: true })
      .filter((e) => !e.name.startsWith(".") && interesting.has(e.name.toLowerCase()))
      .map((e) => (e.isDirectory() ? `${e.name}/` : e.name))
      .sort()
      .slice(0, 12);
  } catch {
    return [];
  }
}

/** Inspects a repository root and builds a structured profile for onboarding. */
export function detectWorkspaceProfile(cwd: string): WorkspaceProfile {
  const stacks: DetectedStack[] = [];
  const recommendedLsp = new Set<string>();
  const commands: WorkspaceCommands = {};
  let packageManager: DetectedPackageManager | undefined;
  let monorepo = false;
  let name = basename(cwd) || "project";
  let hasFrontendHint = false;
  let hasBackendHint = false;

  const pkg = safeReadJson(join(cwd, "package.json"));
  if (pkg) {
    if (typeof pkg.name === "string" && pkg.name.trim()) name = pkg.name.trim();
    const hasTs =
      existsSync(join(cwd, "tsconfig.json")) ||
      typeof (pkg.devDependencies as Record<string, unknown> | undefined)?.typescript === "string" ||
      typeof (pkg.dependencies as Record<string, unknown> | undefined)?.typescript === "string";
    stacks.push(hasTs ? "node-ts" : "node-js");
    recommendedLsp.add("typescript-language-server");

    if (existsSync(join(cwd, "pnpm-lock.yaml")) || existsSync(join(cwd, "pnpm-workspace.yaml"))) {
      packageManager = "pnpm";
    } else if (existsSync(join(cwd, "bun.lock")) || existsSync(join(cwd, "bun.lockb"))) {
      packageManager = "bun";
    } else if (existsSync(join(cwd, "yarn.lock"))) {
      packageManager = "yarn";
    } else {
      packageManager = "npm";
    }
    const pnpmWorkspacePath = join(cwd, "pnpm-workspace.yaml");
    const hasPnpmWorkspacePackages =
      existsSync(pnpmWorkspacePath) &&
      (() => {
        try {
          return /^\s*packages\s*:/m.test(readFileSync(pnpmWorkspacePath, "utf8"));
        } catch {
          return false;
        }
      })();
    if (hasPnpmWorkspacePackages || pkg.workspaces !== undefined) {
      monorepo = true;
    }

    const runPrefix = packageManager === "npm" ? "npm run" : packageManager;
    commands.install = `${packageManager} install`;
    const scripts =
      pkg.scripts && typeof pkg.scripts === "object" && !Array.isArray(pkg.scripts)
        ? (pkg.scripts as Record<string, unknown>)
        : {};
    if (typeof scripts.build === "string") commands.build = `${runPrefix} build`;
    if (typeof scripts.test === "string") {
      commands.test = packageManager === "npm" ? "npm test" : `${packageManager} test`;
    }
    if (typeof scripts.lint === "string") commands.lint = `${runPrefix} lint`;
    if (typeof scripts.typecheck === "string") commands.typecheck = `${runPrefix} typecheck`;
    if (typeof scripts.dev === "string") commands.dev = `${runPrefix} dev`;

    const allDeps = {
      ...((pkg.dependencies as Record<string, unknown> | undefined) ?? {}),
      ...((pkg.devDependencies as Record<string, unknown> | undefined) ?? {}),
    };
    const depNames = Object.keys(allDeps);
    if (depNames.some((d) => /^(react|vue|svelte|next|vite|nuxt|astro|tailwindcss)$/.test(d))) {
      hasFrontendHint = true;
    }
    if (depNames.some((d) => /^(hono|express|fastify|koa|nestjs|@nestjs\/core|pg|prisma|drizzle-orm)$/.test(d))) {
      hasBackendHint = true;
    }
  }

  if (existsSync(join(cwd, "pyproject.toml")) || existsSync(join(cwd, "requirements.txt"))) {
    stacks.push("python");
    recommendedLsp.add("pyright");
    hasBackendHint = true;
    if (!packageManager) {
      if (existsSync(join(cwd, "uv.lock"))) packageManager = "uv";
      else if (existsSync(join(cwd, "poetry.lock"))) packageManager = "poetry";
      else packageManager = "pip";
    }
    if (!commands.test) {
      commands.test = packageManager === "uv" ? "uv run pytest" : "pytest";
    }
    if (!commands.lint) {
      commands.lint = packageManager === "uv" ? "uv run ruff check ." : "ruff check .";
    }
  }

  if (existsSync(join(cwd, "go.mod"))) {
    stacks.push("go");
    recommendedLsp.add("gopls");
    hasBackendHint = true;
    if (!packageManager) packageManager = "go";
    if (!commands.build) commands.build = "go build ./...";
    if (!commands.test) commands.test = "go test ./...";
    if (!commands.lint) commands.lint = "go vet ./...";
  }

  if (existsSync(join(cwd, "Cargo.toml"))) {
    stacks.push("rust");
    recommendedLsp.add("rust-analyzer");
    hasBackendHint = true;
    if (!packageManager) packageManager = "cargo";
    if (!commands.build) commands.build = "cargo build";
    if (!commands.test) commands.test = "cargo test";
    if (!commands.lint) commands.lint = "cargo clippy --all-targets";
  }

  if (existsSync(join(cwd, "pubspec.yaml"))) {
    stacks.push("flutter");
    recommendedLsp.add("dart");
    if (!packageManager) packageManager = "flutter";
    if (!commands.test) commands.test = "flutter test";
    if (!commands.lint) commands.lint = "flutter analyze";
  }

  if (
    existsSync(join(cwd, "build.gradle")) ||
    existsSync(join(cwd, "build.gradle.kts")) ||
    existsSync(join(cwd, "settings.gradle.kts"))
  ) {
    stacks.push("android");
    if (!packageManager) packageManager = "gradle";
    if (!commands.test) commands.test = "./gradlew test";
  }

  if (existsSync(join(cwd, "Dockerfile")) || existsSync(join(cwd, "docker-compose.yml"))) {
    stacks.push("docker");
  }

  if (stacks.length === 0) stacks.push("unknown");

  let recommendedTeam: TeamId = "fullstack";
  if (stacks.includes("android") || stacks.includes("flutter")) {
    recommendedTeam = "android";
  } else if (hasFrontendHint && !hasBackendHint) {
    recommendedTeam = "frontend";
  } else if (hasBackendHint && !hasFrontendHint) {
    recommendedTeam = "backend";
  }

  const { hasGit, defaultBranch } = detectGitInfo(cwd);
  const keyPaths = collectKeyPaths(cwd);

  return {
    cwd,
    name,
    stacks,
    ...(packageManager ? { packageManager } : {}),
    monorepo,
    hasGit,
    defaultBranch,
    commands,
    recommendedTeam,
    recommendedLsp: [...recommendedLsp],
    keyPaths,
  };
}

/** Renders a clean, actionable `AGENTS.md` file tailored to the detected workspace profile. */
export function renderAgentsMarkdown(profile: WorkspaceProfile): string {
  const cmdLines: string[] = [];
  if (profile.commands.install) cmdLines.push(`- **Install:** \`${profile.commands.install}\``);
  if (profile.commands.dev) cmdLines.push(`- **Dev:** \`${profile.commands.dev}\``);
  if (profile.commands.typecheck) cmdLines.push(`- **Typecheck:** \`${profile.commands.typecheck}\``);
  if (profile.commands.lint) cmdLines.push(`- **Lint:** \`${profile.commands.lint}\``);
  if (profile.commands.test) cmdLines.push(`- **Test:** \`${profile.commands.test}\``);
  if (profile.commands.build) cmdLines.push(`- **Build:** \`${profile.commands.build}\``);

  return [
    `# AGENTS.md — ${profile.name}`,
    "",
    "Repository instructions for AI coding agents working with AivoCode (`aivo`).",
    "",
    "## Project Profile",
    `- **Detected Stack:** ${profile.stacks.join(", ")}${profile.monorepo ? " (monorepo)" : ""}`,
    ...(profile.packageManager ? [`- **Package Manager:** \`${profile.packageManager}\``] : []),
    `- **Recommended Team:** \`${profile.recommendedTeam}\``,
    ...(profile.recommendedLsp.length > 0
      ? [`- **Recommended LSP:** ${profile.recommendedLsp.map((s) => `\`${s}\``).join(", ")}`]
      : []),
    ...(profile.hasGit ? [`- **Active Git Branch:** \`${profile.defaultBranch}\``] : []),
    "",
    ...(profile.keyPaths.length > 0
      ? [
          "## Key Directories",
          ...profile.keyPaths.map((p) => `- \`${p}\``),
          "",
        ]
      : []),
    "## Verification Commands",
    ...(cmdLines.length > 0
      ? cmdLines
      : ["- Add your project's build, lint, and test commands here."]),
    "",
    "## Engineering Guidelines",
    "1. Read relevant files and existing tests before making edits; keep diffs minimal and focused.",
    "2. Run the verification commands above after every non-trivial change before finishing.",
    "3. Never commit secrets, `.env` files, API keys, or unrelated temporary artifacts.",
    "4. Prefer existing project conventions, types, and error-handling patterns over introducing new abstractions.",
    "",
  ].join("\n");
}

/**
 * Renders a safe, non-secret `.aivokey.json` template (strictly excluding global-only
 * credential/trust/plugin keys).
 */
export function renderProjectConfig(profile: WorkspaceProfile): Record<string, unknown> {
  return {
    team: profile.recommendedTeam,
    strategy: "auto",
    worktreeIsolation: true,
    autoReviewFix: true,
  };
}

/**
 * Generates `AGENTS.md` (and optionally `.aivokey.json`) for a repository.
 * Refuses to overwrite existing files unless `force: true`.
 */
export function runWorkspaceInit(options: {
  cwd: string;
  dryRun?: boolean;
  force?: boolean;
  withConfig?: boolean;
}): WorkspaceInitResult {
  const profile = detectWorkspaceProfile(options.cwd);
  const actions: InitFileAction[] = [];

  const targets: Array<{ file: string; content: string }> = [
    { file: "AGENTS.md", content: renderAgentsMarkdown(profile) },
  ];
  if (options.withConfig) {
    targets.push({
      file: ".aivokey.json",
      content: JSON.stringify(renderProjectConfig(profile), null, 2) + "\n",
    });
  }

  for (const target of targets) {
    const absPath = join(options.cwd, target.file);
    const exists = existsSync(absPath);

    if (exists && !options.force) {
      actions.push({
        file: target.file,
        path: absPath,
        status: "skipped",
        content: target.content,
      });
      continue;
    }

    if (options.dryRun) {
      actions.push({
        file: target.file,
        path: absPath,
        status: exists ? "would-overwrite" : "would-create",
        content: target.content,
      });
      continue;
    }

    writeFileAtomic(absPath, target.content, 0o644, { privateDir: false });
    actions.push({
      file: target.file,
      path: absPath,
      status: exists ? "overwritten" : "created",
      content: target.content,
    });
  }

  return { profile, actions };
}
