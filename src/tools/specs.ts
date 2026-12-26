/**
 * Tool schema declarations and shared types for AivoCode's built-in toolset.
 */
import type { PermissionMode } from "../config.js";
import type { ToolSpec } from "../protocol.js";
import type { CheckpointManager } from "../checkpoint.js";
import type { ClientWebSearchRouter } from "../web.js";
import type { ImageAttachment } from "../vision.js";
import type { BackgroundJobManager } from "../background-jobs.js";
import type { SelfLearningMemory } from "../memory.js";
import type { SkillRegistry } from "../skills.js";
import type { TeamId } from "../teams.js";
import type { McpManager } from "../mcp.js";
import type { LspManager } from "../lsp.js";
import type { PermissionEngine } from "../permissions.js";
import type { ShellSandbox } from "../sandbox.js";
import type { HookRunner } from "../hooks.js";

export interface TodoItem {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed";
}

export interface ToolExecutionDiff {
  filePath: string;
  before: string;
  after: string;
}

export interface ToolExecutionResult {
  output: string;
  /** Present only when a foreground shell command actually ran. */
  exitCode?: number;
  isError?: boolean;
  summary?: string;
  durationMs?: number;
  diff?: ToolExecutionDiff;
  /** All changed paths in order. The last diff is also exposed through the legacy field. */
  diffs?: ToolExecutionDiff[];
  imageAttachment?: ImageAttachment;
  imageAttachments?: ImageAttachment[];
}

export function toolDiffs(result?: Pick<ToolExecutionResult, "diff" | "diffs">): ToolExecutionDiff[] {
  return result?.diffs ?? (result?.diff ? [result.diff] : []);
}

export interface HostTerminalResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut?: boolean;
  aborted?: boolean;
}

/**
 * Optional host-editor capability bridge (used by ACP IDE hosts such as Zed/Neovim/VS Code
 * to delegate file reads/writes to open editor buffers and foreground shell commands to IDE terminals).
 * Returning `null` (or `false` for `writeTextFile`) transparently falls back to local disk/process execution.
 */
export interface HostCapabilitiesBridge {
  readTextFile?: (params: {
    absPath: string;
    line?: number;
    limit?: number;
  }) => Promise<string | null>;
  writeTextFile?: (params: { absPath: string; content: string }) => Promise<boolean>;
  runTerminal?: (params: {
    command: string;
    args?: string[];
    cwd: string;
    env: Record<string, string>;
    timeoutMs: number;
    signal?: AbortSignal;
  }) => Promise<HostTerminalResult | null>;
}

export interface ToolsetOptions {
  cwd: string;
  mode: PermissionMode;
  checkpoints: CheckpointManager;
  todos: TodoItem[];
  apiKey?: string;
  baseUrl?: string;
  defaultImageModel?: string;
  memory?: SelfLearningMemory;
  skills?: SkillRegistry;
  backgroundJobs?: BackgroundJobManager;
  webSearchRouter?: ClientWebSearchRouter;
  webSearchEnabled?: boolean;
  readOnlyOnly?: boolean;
  confirmAction?: (description: string) => Promise<boolean>;
  customAgentIds?: string[];
  onSubagent?: (input: {
    agent: string;
    description: string;
    prompt: string;
  }) => Promise<string>;
  onTeamWorkflow?: (input: { teamId: TeamId; goal: string }) => Promise<string>;
  fetchFn?: typeof fetch;
  /** Cancels long-running tools (shell, web fetch/search, image generation) when the turn is aborted. */
  signal?: AbortSignal;
  /** MCP manager (tools/resources from configured MCP servers). */
  mcpManager?: McpManager;
  /** LSP manager (diagnostics, definitions, references, hover, symbols). */
  lspManager?: LspManager;
  /** Lifecycle hooks (PreToolUse/PostToolUse). */
  hooks?: HookRunner;
  /** Session id passed to hook payloads. */
  sessionId?: string;
  /** Receives additional context emitted by hooks. */
  onHookContext?: (toolName: string, context: string) => void;
  /** Extra tools registered by plugins. */
  extraTools?: Array<{
    spec: ToolSpec;
    handler: (args: Record<string, unknown>) => Promise<ToolExecutionResult>;
  }>;
  permissionEngine?: PermissionEngine;
  shellSandbox?: ShellSandbox;
  /** Secret env-var name patterns explicitly allowed through to child processes. */
  envAllow?: string[];
  /** Session network policy, enforced by browser navigation. */
  network?: "allow" | "deny";
  /** Optional host-editor bridge for ACP fs/* and terminal/* delegation. */
  hostBridge?: HostCapabilitiesBridge;
}

export function formatTodoList(todos: TodoItem[]): string {
  if (todos.length === 0) return "No todos tracked.";
  return todos
    .map((t) => {
      const box = t.status === "completed" ? "[x]" : t.status === "in_progress" ? "[~]" : "[ ]";
      return `${box} ${t.content} (id: ${t.id})`;
    })
    .join("\n");
}

const LSP_TOOL_SPECS: ToolSpec[] = [
  {
    name: "lsp_diagnostics",
    description:
      "Return compiler/language-server diagnostics for a workspace file (errors, warnings, hints) at 1-based positions.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace file path" },
      },
      required: ["path"],
    },
  },
  {
    name: "lsp_hover",
    description:
      "Return type/signature/documentation hover information at a 1-based line and character position.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace file path" },
        line: { type: "number", description: "1-based line number" },
        character: { type: "number", description: "1-based column number" },
      },
      required: ["path", "line", "character"],
    },
  },
  {
    name: "lsp_definition",
    description: "Find the definition location for the symbol at a 1-based position.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace file path" },
        line: { type: "number", description: "1-based line number" },
        character: { type: "number", description: "1-based column number" },
      },
      required: ["path", "line", "character"],
    },
  },
  {
    name: "lsp_references",
    description: "Find all references to the symbol at a 1-based position.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace file path" },
        line: { type: "number", description: "1-based line number" },
        character: { type: "number", description: "1-based column number" },
      },
      required: ["path", "line", "character"],
    },
  },
  {
    name: "lsp_document_symbols",
    description: "List symbols (functions, classes, variables, ...) in a workspace file.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Workspace file path" },
      },
      required: ["path"],
    },
  },
  {
    name: "lsp_workspace_symbols",
    description: "Search workspace symbols by name across all configured LSP servers.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Symbol name or query" },
      },
      required: ["query"],
    },
  },
];

const MUTATING_TOOL_SPECS: ToolSpec[] = [
  {
    name: "write_file",
    description:
      "Create or overwrite a file. Automatically creates parent directories and records an undo checkpoint.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File path to write" },
        content: { type: "string", description: "Complete file content" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "image_generate",
    description:
      "Generate or edit an image using AivoKey's image models ('gemini-2.5-flash-image' or 'gpt-image-2') via /v1/images/generations or /v1/images/edits and save the resulting PNG/JPEG file to the workspace.",
    parameters: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Detailed image generation or edit prompt" },
        outputPath: {
          type: "string",
          description: "Workspace file path to save the generated image (default: 'generated-image.png')",
        },
        model: {
          type: "string",
          description: "Image model ID on AivoKey (default: 'gemini-2.5-flash-image'; also supports 'gpt-image-2')",
        },
        size: {
          type: "string",
          description: "Image size such as '1024x1024' (default: '1024x1024')",
        },
        sourceImagePath: {
          type: "string",
          description: "Optional existing local image file path to edit via /v1/images/edits",
        },
      },
      required: ["prompt"],
    },
  },
  {
    name: "edit_file",
    description:
      "Replace exact text in a file (`oldString` -> `newString`). Preserves CRLF/LF line endings and records an undo checkpoint.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "File to edit" },
        oldString: { type: "string", description: "Exact text to find (never include line number prefixes)" },
        newString: { type: "string", description: "Replacement text" },
        replaceAll: { type: "boolean", description: "Replace all occurrences (default: false)" },
      },
      required: ["path", "oldString", "newString"],
    },
  },
  {
    name: "apply_patch",
    description:
      "Apply a multi-file patch. Use '*** Add File: <new path>' with +lines, '*** Delete File: <path>', or '*** Update File: <path>' with optional '*** Move to: <new path>'. Start hunks with @@, prefix complete lines with space (unique context), - or +. Optional '*** End of File' anchors the last hunk.",
    parameters: {
      type: "object",
      properties: {
        patchText: { type: "string", description: "Patch text" },
      },
      required: ["patchText"],
    },
  },
  {
    name: "run_shell",
    description:
      "Execute a shell command in the workspace and return stdout/stderr. Commands may run inside an OS sandbox (bubblewrap/sandbox-exec/Windows AppContainer) depending on --sandbox. Set background=true for dev servers or long-running processes.",
    parameters: {
      type: "object",
      properties: {
        command: { type: "string", description: "Shell command to run" },
        workdir: { type: "string", description: "Working directory (optional)" },
        timeoutMs: { type: "number", description: "Timeout in milliseconds (default: 60000)" },
        background: { type: "boolean", description: "Run in background and return immediately (for servers)" },
      },
      required: ["command"],
    },
  },
  {
    name: "skill_create",
    description:
      "Self-evolving capability: create or update a reusable `SKILL.md` skill when you master a reusable workflow or domain pattern.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Kebab-case skill ID (e.g. 'blender-rigging')" },
        name: { type: "string", description: "Display name" },
        description: { type: "string", description: "When to use this skill" },
        body: { type: "string", description: "Complete Markdown instructions for the skill" },
        scope: { type: "string", enum: ["global", "project"] },
      },
      required: ["id", "name", "description", "body"],
    },
  },
  {
    name: "computer_use",
    description:
      "Inspect and interact with UI: 'inspect_viewports' / 'serve_preview' (renders web app in isolated headless Desktop 1440×900, Tablet 768×1024, and Mobile 390×844 viewports without desktop clutter), 'screenshot', 'window_list', 'open_url', 'mouse_move', 'mouse_click', 'keyboard_type', or 'key_press'.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: [
            "inspect_viewports",
            "serve_preview",
            "screenshot",
            "window_list",
            "open_url",
            "mouse_move",
            "mouse_click",
            "keyboard_type",
            "key_press",
          ],
        },
        viewports: {
          type: "array",
          items: { type: "string", enum: ["desktop", "tablet", "mobile"] },
          description: "Viewports to capture (default: ['desktop', 'tablet', 'mobile'])",
        },
        x: { type: "number" },
        y: { type: "number" },
        button: { type: "string", enum: ["left", "right", "double"] },
        text: { type: "string" },
        key: { type: "string" },
        url: { type: "string" },
      },
      required: ["action"],
    },
  },
  {
    name: "browser_navigate",
    description:
      "Open a URL or workspace HTML file in a real headless Chrome/Edge page and return its title, visible text, links, buttons, inputs, console messages, and network errors. Use this for web apps instead of screenshotting the desktop.",
    parameters: {
      type: "object",
      properties: {
        url: { type: "string", description: "Absolute URL or workspace-relative path" },
      },
      required: ["url"],
    },
  },
  {
    name: "browser_snapshot",
    description:
      "Re-read the current browser page: text, links, buttons, inputs, console logs, and failed network requests.",
    parameters: { type: "object", properties: {} },
  },
  {
    name: "browser_interact",
    description:
      "Interact with the current page: 'click' a CSS selector, 'fill' an input, 'press' a key (Enter/Tab/Escape/Backspace), 'wait' for a selector, or 'eval' JavaScript. Returns the updated page state.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["click", "fill", "press", "wait", "eval"],
        },
        selector: { type: "string", description: "CSS selector for click/fill/wait" },
        value: { type: "string", description: "Value for fill, key for press, or JS for eval" },
        timeoutMs: { type: "number", description: "Timeout for wait (default 20000)" },
      },
      required: ["action"],
    },
  },
  {
    name: "browser_screenshot",
    description:
      "Capture a PNG of the current page (full page by default) and attach it for visual inspection.",
    parameters: {
      type: "object",
      properties: {
        fullPage: { type: "boolean", description: "Capture beyond the viewport (default true)" },
      },
    },
  },
  {
    name: "memory_remember",
    description:
      "Save a durable engineering lesson, architectural decision, or user preference into persistent self-learning memory.",
    parameters: {
      type: "object",
      properties: {
        category: {
          type: "string",
          enum: ["preference", "architecture", "bug_lesson", "workflow", "skill_insight"],
        },
        title: { type: "string", description: "Short summary title" },
        content: { type: "string", description: "Concise reusable rule or lesson" },
        tags: { type: "array", items: { type: "string" } },
      },
      required: ["category", "title", "content"],
    },
  },
  {
    name: "memory_forget",
    description: "Delete a stale or incorrect entry from persistent self-learning memory by ID.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Memory entry ID to remove" },
      },
      required: ["id"],
    },
  },
  {
    name: "notebook_edit",
    description:
      "Edit, insert, or delete notebook cells while preserving structure and outputs. Use action 'edit' with a 1-based cell index, 'insert' with an index, or 'delete'.",
    parameters: {
      type: "object",
      properties: {
        path: { type: "string", description: "Notebook path" },
        action: { type: "string", enum: ["edit", "insert", "delete"] },
        cell: { type: "number", description: "1-based cell index (edit/delete)" },
        index: { type: "number", description: "1-based insert position (insert)" },
        source: { type: "string", description: "New cell source/markdown" },
        cellType: { type: "string", enum: ["code", "markdown", "raw"] },
      },
      required: ["path", "action"],
    },
  },
];

export function buildBuiltinToolSpecs(opts: ToolsetOptions): ToolSpec[] {
  const specs: ToolSpec[] = [
    {
      name: "read_file",
      description:
        "Read a text file, directory, or image (PNG/JPEG/GIF/WebP). Text reads return 1-based line numbers (`1: content`).",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File or directory path" },
          offset: { type: "number", description: "1-based starting line number (default: 1)" },
          limit: { type: "number", description: "Maximum lines to read (default: 2000)" },
        },
        required: ["path"],
      },
    },
    {
      name: "glob_files",
      description: "Find files by glob pattern (e.g. '**/*.ts', 'src/**/*.tsx', '*.json').",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Glob pattern" },
          path: { type: "string", description: "Subdirectory to search in (optional)" },
          hidden: { type: "boolean", description: "Include dotfiles (default: false)" },
        },
        required: ["pattern"],
      },
    },
    {
      name: "grep_search",
      description: "Search file contents using regular expression or literal string.",
      parameters: {
        type: "object",
        properties: {
          pattern: { type: "string", description: "Regex or literal search pattern" },
          path: { type: "string", description: "File or directory to search in (optional)" },
          include: { type: "string", description: "Glob filter for filenames (e.g. '*.ts')" },
          literal: { type: "boolean", description: "Treat pattern as literal text" },
          caseSensitive: { type: "boolean", description: "Case sensitive search (default: true)" },
        },
        required: ["pattern"],
      },
    },
    {
      name: "web_search",
      description:
        "Search the web using OpenCode-style keyless Exa MCP (mcp.exa.ai) & Parallel MCP (search.parallel.ai) with zero API keys required (plus optional Exa/Tavily/Firecrawl/Brave/DuckDuckGo failover). Set type='code' for code examples & SDK documentation.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Search query" },
          maxResults: { type: "number", description: "Max results (default: 8)" },
          type: {
            type: "string",
            enum: ["auto", "fast", "deep", "code"],
            description: "Search mode: 'auto' (default), 'fast', 'deep', or 'code' (SDK/library code examples)",
          },
          livecrawl: {
            type: "string",
            enum: ["fallback", "preferred"],
            description: "Live crawl mode (default: 'fallback')",
          },
        },
        required: ["query"],
      },
    },
    {
      name: "code_search",
      description:
        "Search for code examples, library/SDK documentation, and programming solutions via keyless Exa MCP (get_code_context_exa) with zero API keys required.",
      parameters: {
        type: "object",
        properties: {
          query: {
            type: "string",
            description: "Programming/SDK query (e.g. 'React useState hook examples', 'Node.js test runner mocking')",
          },
          maxResults: { type: "number", description: "Max results (default: 8)" },
        },
        required: ["query"],
      },
    },
    ...(opts.lspManager?.hasServers() ? LSP_TOOL_SPECS : []),
    {
      name: "web_fetch",
      description:
        "Fetch an HTTP/HTTPS URL and return its content converted to clean Markdown, text, or HTML.",
      parameters: {
        type: "object",
        properties: {
          url: { type: "string", description: "HTTP/HTTPS URL to fetch" },
          format: { type: "string", enum: ["markdown", "text", "html"], description: "Output format (default: markdown)" },
        },
        required: ["url"],
      },
    },
    {
      name: "vision_analyze",
      description:
        "Attach a local image file (PNG, JPEG, GIF, WebP) so the model can visually inspect UI screenshots, diagrams, or 3D renders.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Path to the image file" },
        },
        required: ["path"],
      },
    },
    {
      name: "todo_write",
      description: "Update the structured task checklist to track multi-step progress.",
      parameters: {
        type: "object",
        properties: {
          todos: {
            type: "array",
            items: {
              type: "object",
              properties: {
                id: { type: "string" },
                content: { type: "string" },
                status: { type: "string", enum: ["pending", "in_progress", "completed"] },
              },
              required: ["id", "content", "status"],
            },
          },
        },
        required: ["todos"],
      },
    },
    {
      name: "memory_search",
      description: "Search persistent self-learning memory for project conventions, past bug fixes, and user preferences.",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "Topic or keyword to search" },
        },
        required: ["query"],
      },
    },
    {
      name: "skill_load",
      description:
        "Load specialized instructions from an installed or project skill (`SKILL.md`). Use id='list' to discover available skills first.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Skill ID (or 'list' to list all available skills)" },
        },
        required: ["id"],
      },
    },
    {
      name: "notebook_read",
      description:
        "Read a Jupyter .ipynb notebook as numbered cells (code/markdown) instead of raw JSON.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "Notebook path" },
        },
        required: ["path"],
      },
    },
    {
      name: "anti_slop_audit",
      description: "Audit a file (or all modified files) for AI slop: placeholder comments, unfinished TODO stubs, or blind `any` casts.",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "File path to audit (optional; defaults to all modified files)" },
        },
      },
    },
  ];

  if (!opts.readOnlyOnly) {
    specs.push(...MUTATING_TOOL_SPECS);
    if (opts.onSubagent) {
      specs.push({
        name: "subagent",
        description:
          "Spawn an isolated child agent ('explore' for fast read-only codebase search on a cheaper model, or 'general' for multi-step coding tasks).",
        parameters: {
          type: "object",
          properties: {
            agent: { type: "string", enum: ["explore", "general", ...(opts.customAgentIds ?? [])] },
            description: { type: "string", description: "Short 3-5 word label" },
            prompt: { type: "string", description: "Detailed task instructions for the subagent" },
          },
          required: ["agent", "description", "prompt"],
        },
      });
    }
    if (opts.onTeamWorkflow) {
      specs.push({
        name: "team_workflow",
        description:
          "Execute a structured multi-stage specialist Agent Team workflow ('fullstack', 'backend', 'frontend', 'android', 'blender3d', 'gamedev', 'autopilot').",
        parameters: {
          type: "object",
          properties: {
            team: {
              type: "string",
              enum: ["fullstack", "backend", "frontend", "android", "blender3d", "gamedev", "autopilot"],
            },
            goal: { type: "string", description: "Detailed goal for the specialist team" },
          },
          required: ["team", "goal"],
        },
      });
    }
  }

  return specs;
}
