import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { exec } from "node:child_process";
import { createServer, type Server } from "node:http";
import { fileURLToPath, pathToFileURL } from "node:url";
import { buildChildEnv } from "./env-utils.js";
import { ensurePrivateDir } from "./fs-util.js";
import { isPathInside, policyRealPath } from "./path-utils.js";
import { quotePosixShellArg, quotePowerShellLiteral } from "./shared/process-tree.js";
import { loadImageAttachment, type ImageAttachment } from "./vision.js";

export type ComputerUseAction =
  | "screenshot"
  | "serve_preview"
  | "inspect_viewports"
  | "window_list"
  | "open_url"
  | "mouse_move"
  | "mouse_click"
  | "keyboard_type"
  | "key_press";

export type ViewportPresetName = "desktop" | "tablet" | "mobile";

export const VIEWPORT_PRESETS: Record<
  ViewportPresetName,
  { width: number; height: number; label: string }
> = {
  desktop: { width: 1440, height: 900, label: "Desktop (1440×900)" },
  tablet: { width: 768, height: 1024, label: "Tablet (768×1024)" },
  mobile: { width: 390, height: 844, label: "Mobile (390×844)" },
};

export interface ComputerUseInput {
  action: ComputerUseAction;
  x?: number;
  y?: number;
  button?: "left" | "right" | "double";
  text?: string;
  key?: string;
  url?: string;
  cwd?: string;
  viewports?: ViewportPresetName[];
}

export interface ComputerUseResult {
  output: string;
  isError?: boolean;
  screenshotAttachment?: ImageAttachment;
  screenshotAttachments?: ImageAttachment[];
}

export interface ComputerUseDeps {
  platform?: NodeJS.Platform;
  cwd?: string;
  runCommand?: (cmd: string, shell?: string) => Promise<string>;
}

let activePreviewServer: { server: Server; port: number; rootDir: string } | null = null;
let pendingPreviewStart: Promise<string> | null = null;
const MAX_PREVIEW_FILE_BYTES = 20 * 1024 * 1024;
const SAFE_OPEN_FILE_EXTS = new Set([
  ".html",
  ".htm",
  ".svg",
  ".pdf",
  ".png",
  ".jpg",
  ".jpeg",
  ".webp",
  ".gif",
  ".txt",
  ".md",
]);

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".mjs": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
};

export async function ensureLocalPreviewServer(rootDir: string): Promise<string> {
  const canonicalRoot = policyRealPath(rootDir);
  if (activePreviewServer && activePreviewServer.rootDir === canonicalRoot) {
    return `http://127.0.0.1:${activePreviewServer.port}/`;
  }
  if (pendingPreviewStart) {
    await pendingPreviewStart.catch(() => {});
    if (activePreviewServer && activePreviewServer.rootDir === canonicalRoot) {
      return `http://127.0.0.1:${activePreviewServer.port}/`;
    }
  }
  if (activePreviewServer) {
    try {
      activePreviewServer.server.close();
    } catch {
      /* ignore */
    }
    activePreviewServer = null;
  }

  const startPromise = new Promise<string>((resolvePromise, rejectPromise) => {
    const server = createServer((req, res) => {
      try {
        let urlPath: string;
        try {
          urlPath = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/").replace(/\0/g, "");
        } catch {
          res.writeHead(400);
          res.end("Bad request");
          return;
        }
        const rel = urlPath === "/" ? "index.html" : urlPath.replace(/^\/+/, "");
        if (rel.split(/[\\/]/).some((seg) => seg.startsWith("."))) {
          res.writeHead(403);
          res.end("Forbidden");
          return;
        }
        const filePath = resolve(canonicalRoot, rel);
        if (!isPathInside(canonicalRoot, filePath)) {
          res.writeHead(403);
          res.end("Forbidden");
          return;
        }
        if (!existsSync(filePath)) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        const st = statSync(filePath);
        if (!st.isFile()) {
          res.writeHead(404);
          res.end("Not found");
          return;
        }
        if (st.size > MAX_PREVIEW_FILE_BYTES) {
          res.writeHead(413);
          res.end("File too large");
          return;
        }
        const ext = extname(filePath).toLowerCase();
        res.writeHead(200, {
          "Content-Type": MIME_TYPES[ext] ?? "application/octet-stream",
          "Cache-Control": "no-store",
        });
        res.end(readFileSync(filePath));
      } catch {
        if (!res.headersSent) res.writeHead(500);
        res.end("Preview server error");
      }
    });

    server.on("error", rejectPromise);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      const port = typeof addr === "object" && addr ? addr.port : 5173;
      server.unref();
      activePreviewServer = { server, port, rootDir: canonicalRoot };
      resolvePromise(`http://127.0.0.1:${port}/`);
    });
  });

  pendingPreviewStart = startPromise;
  try {
    return await startPromise;
  } finally {
    if (pendingPreviewStart === startPromise) pendingPreviewStart = null;
  }
}

/**
 * Translates human/Playwright key names (`Escape`, `Enter`, `Control+-`, `Ctrl+0`, `PageDown`)
 * into valid Windows Forms `SendKeys::SendWait` syntax (`{ESC}`, `{ENTER}`, `^-`, `^0`, `{PGDN}`).
 */
export function normalizeSendKeysExpression(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";

  const SPECIAL_KEYS: Record<string, string> = {
    escape: "{ESC}",
    esc: "{ESC}",
    enter: "{ENTER}",
    return: "{ENTER}",
    tab: "{TAB}",
    backspace: "{BACKSPACE}",
    bksp: "{BACKSPACE}",
    delete: "{DELETE}",
    del: "{DELETE}",
    insert: "{INSERT}",
    ins: "{INSERT}",
    home: "{HOME}",
    end: "{END}",
    pageup: "{PGUP}",
    pgup: "{PGUP}",
    pagedown: "{PGDN}",
    pgdn: "{PGDN}",
    up: "{UP}",
    arrowup: "{UP}",
    down: "{DOWN}",
    arrowdown: "{DOWN}",
    left: "{LEFT}",
    arrowleft: "{LEFT}",
    right: "{RIGHT}",
    arrowright: "{RIGHT}",
    space: " ",
    f1: "{F1}",
    f2: "{F2}",
    f3: "{F3}",
    f4: "{F4}",
    f5: "{F5}",
    f6: "{F6}",
    f7: "{F7}",
    f8: "{F8}",
    f9: "{F9}",
    f10: "{F10}",
    f11: "{F11}",
    f12: "{F12}",
  };

  const lower = trimmed.toLowerCase();
  if (SPECIAL_KEYS[lower]) {
    return SPECIAL_KEYS[lower]!;
  }

  // Handle modifier combos like "Control+-", "Ctrl++", "Ctrl+0", "Ctrl+Shift+I", "Alt+F4"
  if (/^(control|ctrl|alt|shift)\+/i.test(trimmed)) {
    let rest = trimmed;
    let prefix = "";
    while (/^(control|ctrl|alt|shift)\+/i.test(rest)) {
      const m = /^(control|ctrl|alt|shift)\+/i.exec(rest)!;
      const mod = m[1]!.toLowerCase();
      if (mod === "control" || mod === "ctrl") prefix += "^";
      else if (mod === "alt") prefix += "%";
      else if (mod === "shift") prefix += "+";
      rest = rest.slice(m[0].length);
    }
    const rawKey = rest.trim();
    const keyLower = rawKey.toLowerCase();
    const keyPart =
      SPECIAL_KEYS[keyLower] ??
      (rawKey ? rawKey.replace(/([+^%~(){}])/g, "{$1}") : "");
    return `${prefix}${keyPart}`;
  }

  // Only treat as pre-formatted SendKeys token when balanced `{NAME}`
  if (/^\{[A-Za-z0-9_ ]+\}$/.test(trimmed)) {
    return trimmed;
  }
  return trimmed.replace(/([+^%~(){}])/g, "{$1}");
}

/**
 * Resolves `http://`, `https://`, or a safe viewable file inside `cwd` into a target URL.
 * Refuses executable extensions (.exe, .bat, .ps1, .app, etc.) and out-of-workspace file:// URLs.
 */
export function resolveOpenUrlTarget(rawUrlOrPath: string, cwd: string = process.cwd()): string | null {
  const trimmed = rawUrlOrPath.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (parsed.username || parsed.password) return null;
      return parsed.href;
    } catch {
      return null;
    }
  }
  if (/^file:\/\//i.test(trimmed)) {
    try {
      const abs = fileURLToPath(trimmed);
      if (!isPathInside(cwd, abs)) return null;
      if (!SAFE_OPEN_FILE_EXTS.has(extname(abs).toLowerCase())) return null;
      return pathToFileURL(abs).href;
    } catch {
      return null;
    }
  }
  const abs = isAbsolute(trimmed) ? resolve(trimmed) : resolve(cwd, trimmed);
  if (!isPathInside(cwd, abs)) return null;
  if (!SAFE_OPEN_FILE_EXTS.has(extname(abs).toLowerCase())) return null;
  if (existsSync(abs) || /\.(html?|svg|pdf)$/i.test(trimmed)) {
    return pathToFileURL(abs).href;
  }
  return null;
}

function defaultRunCommand(cmd: string, shell?: string): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    exec(
      cmd,
      {
        timeout: 20_000,
        maxBuffer: 4 * 1024 * 1024,
        env: buildChildEnv(),
        windowsHide: true,
        shell: shell ?? (process.platform === "win32" ? "powershell.exe" : "/bin/sh"),
      },
      (err, stdout, stderr) => {
        if (err) {
          rejectPromise(new Error(stderr?.trim() || err.message));
          return;
        }
        resolvePromise((stdout ?? "").trim());
      },
    );
  });
}

/** Quotes one POSIX shell argument (used for xdotool/osascript/open/browser on macOS/Linux). */
function posixShellQuote(value: string): string {
  return quotePosixShellArg(value);
}

const XDOTOOL_KEY_NAMES: Record<string, string> = {
  escape: "Escape",
  esc: "Escape",
  enter: "Return",
  return: "Return",
  tab: "Tab",
  backspace: "BackSpace",
  bksp: "BackSpace",
  delete: "Delete",
  del: "Delete",
  insert: "Insert",
  home: "Home",
  end: "End",
  pageup: "Page_Up",
  pgup: "Page_Up",
  pagedown: "Page_Down",
  pgdn: "Page_Down",
  up: "Up",
  arrowup: "Up",
  down: "Down",
  arrowdown: "Down",
  left: "Left",
  arrowleft: "Left",
  right: "Right",
  arrowright: "Right",
  space: "space",
};

function toXdotoolKey(raw: string): string {
  const parts = raw
    .trim()
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return "";
  const modifiers: string[] = [];
  let key = parts[parts.length - 1]!;
  for (const modifier of parts.slice(0, -1)) {
    const lower = modifier.toLowerCase();
    if (lower === "control" || lower === "ctrl") modifiers.push("ctrl");
    else if (lower === "alt" || lower === "option") modifiers.push("alt");
    else if (lower === "shift") modifiers.push("shift");
    else if (lower === "meta" || lower === "cmd" || lower === "super") modifiers.push("super");
  }
  const lowerKey = key.toLowerCase();
  key = XDOTOOL_KEY_NAMES[lowerKey] ?? key;
  if (key.length === 1) key = key.toLowerCase();
  return [...modifiers, key].join("+");
}

function appleScriptString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n")}"`;
}

const APPLE_KEY_CODES: Record<string, number> = {
  escape: 53,
  esc: 53,
  enter: 36,
  return: 36,
  tab: 48,
  backspace: 51,
  delete: 117,
  home: 115,
  end: 119,
  pageup: 116,
  pgup: 116,
  pagedown: 121,
  pgdn: 121,
  up: 126,
  arrowup: 126,
  down: 125,
  arrowdown: 125,
  left: 123,
  arrowleft: 123,
  right: 124,
  arrowright: 124,
  space: 49,
  f1: 122,
  f2: 120,
  f3: 99,
  f4: 118,
  f5: 96,
  f6: 97,
  f7: 98,
  f8: 100,
  f9: 101,
  f10: 109,
  f11: 103,
  f12: 111,
};

function toAppleKeyScript(raw: string): string {
  const parts = raw
    .trim()
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return `key code 36`;
  const modifiers: string[] = [];
  const key = parts[parts.length - 1]!;
  for (const modifier of parts.slice(0, -1)) {
    const lower = modifier.toLowerCase();
    if (lower === "control" || lower === "ctrl") modifiers.push("control down");
    else if (lower === "alt" || lower === "option") modifiers.push("option down");
    else if (lower === "shift") modifiers.push("shift down");
    else if (lower === "meta" || lower === "cmd" || lower === "super") modifiers.push("command down");
  }
  const using = modifiers.length > 0 ? ` using {${modifiers.join(", ")}}` : "";
  const code = APPLE_KEY_CODES[key.toLowerCase()];
  if (code !== undefined) {
    return `key code ${code}${using}`;
  }
  return `keystroke ${appleScriptString(key)}${using}`;
}

const WIN32_DPI_PREAMBLE = [
  `$dpiSig = '[DllImport("user32.dll")] public static extern bool SetProcessDPIAware();';`,
  `$dpiType = Add-Type -MemberDefinition $dpiSig -Name 'Win32Dpi' -Namespace 'Win32' -PassThru -ErrorAction SilentlyContinue;`,
  `if ($dpiType) { [void]$dpiType::SetProcessDPIAware() };`,
].join(" ");

export function findHeadlessBrowserBinary(): string | null {
  const configured = process.env.AIVO_BROWSER_PATH?.trim();
  if (configured && isAbsolute(configured)) {
    try {
      if (statSync(configured, { throwIfNoEntry: false })?.isFile()) return configured;
    } catch { /* Continue with standard paths if the override is inaccessible. */ }
  }
  const candidates =
    process.platform === "win32"
      ? [
          "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
          "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
          "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
        ]
      : process.platform === "darwin"
        ? [
            "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
            "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          ]
        : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];

  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

export async function executeComputerUse(
  input: ComputerUseInput,
  deps: ComputerUseDeps = {},
): Promise<ComputerUseResult> {
  const platform = deps.platform ?? process.platform;
  const cwd = input.cwd ?? deps.cwd ?? process.cwd();
  const runCmd = deps.runCommand ?? defaultRunCommand;

  try {
    switch (input.action) {
      case "screenshot": {
        const dir = join(tmpdir(), "aivokey-cli-screenshots");
        ensurePrivateDir(dir);
        const outPath = join(dir, `screen-${Date.now()}-${randomBytes(3).toString("hex")}.png`);
        let nativeResolutionNote = "";

        if (platform === "win32") {
          const psOutLiteral = quotePowerShellLiteral(outPath);
          const psScript = [
            WIN32_DPI_PREAMBLE,
            "Add-Type -AssemblyName System.Windows.Forms;",
            "Add-Type -AssemblyName System.Drawing;",
            "$b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;",
            "$full = New-Object System.Drawing.Bitmap($b.Width, $b.Height);",
            "$g = [System.Drawing.Graphics]::FromImage($full);",
            "$g.CopyFromScreen($b.Location, [System.Drawing.Point]::Empty, $b.Size);",
            "$g.Dispose();",
            "$maxW = 1280;",
            "if ($b.Width -gt $maxW) {",
            "  $scale = $maxW / [double]$b.Width;",
            "  $newH = [int][Math]::Round($b.Height * $scale);",
            "  $resized = New-Object System.Drawing.Bitmap($maxW, $newH);",
            "  $gr = [System.Drawing.Graphics]::FromImage($resized);",
            "  $gr.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic;",
            "  $gr.DrawImage($full, 0, 0, $maxW, $newH);",
            "  $gr.Dispose(); $full.Dispose();",
            `  $resized.Save(${psOutLiteral}, [System.Drawing.Imaging.ImageFormat]::Png);`,
            "  $resized.Dispose();",
            "} else {",
            `  $full.Save(${psOutLiteral}, [System.Drawing.Imaging.ImageFormat]::Png);`,
            "  $full.Dispose();",
            "}",
            `Write-Output ("NATIVE=" + $b.Width + "x" + $b.Height)`,
          ].join(" ");
          const psOut = await runCmd(psScript, "powershell.exe");
          const mNative = /NATIVE=(\d+)x(\d+)/.exec(psOut);
          if (mNative) {
            nativeResolutionNote = ` (native screen ${mNative[1]}x${mNative[2]}; scale click coords from image space to native screen space)`;
          }
        } else if (platform === "darwin") {
          await runCmd(`screencapture -x ${posixShellQuote(outPath)}`);
        } else {
          const q = posixShellQuote(outPath);
          await runCmd(`import -window root ${q} || grim ${q}`);
        }

        try {
          const attachment = loadImageAttachment(outPath);
          return {
            output: `Captured full-DPI desktop screenshot (${attachment.width}x${attachment.height})${nativeResolutionNote} at ${outPath}`,
            screenshotAttachment: attachment,
          };
        } catch {
          return {
            output: `Captured desktop screenshot${nativeResolutionNote} at ${outPath}`,
          };
        }
      }

      case "serve_preview":
      case "inspect_viewports": {
        const previewUrl = await ensureLocalPreviewServer(cwd);
        const targetUrl =
          input.url && /^https?:\/\//i.test(input.url)
            ? input.url
            : input.url
              ? new URL(input.url.replace(/^\/+/, ""), previewUrl).href
              : previewUrl;

        const browserBin = findHeadlessBrowserBinary();
        const requestedViewports: ViewportPresetName[] =
          Array.isArray(input.viewports) && input.viewports.length > 0
            ? input.viewports
            : ["desktop", "tablet", "mobile"];

        if (browserBin) {
          const dir = join(tmpdir(), "aivokey-cli-screenshots");
          ensurePrivateDir(dir);
          const captured: ImageAttachment[] = [];
          const summaryParts: string[] = [];

          for (const vpName of requestedViewports) {
            const preset = VIEWPORT_PRESETS[vpName] ?? VIEWPORT_PRESETS.desktop;
            const outPath = join(
              dir,
              `viewport-${vpName}-${Date.now()}-${randomBytes(3).toString("hex")}.png`,
            );
            const cmd =
              platform === "win32"
                ? `& ${quotePowerShellLiteral(browserBin)} --headless=new --disable-gpu --hide-scrollbars --window-size=${preset.width},${preset.height} --screenshot=${quotePowerShellLiteral(outPath)} ${quotePowerShellLiteral(targetUrl)}`
                : `${posixShellQuote(browserBin)} --headless=new --disable-gpu --hide-scrollbars --window-size=${preset.width},${preset.height} --screenshot=${posixShellQuote(outPath)} ${posixShellQuote(targetUrl)}`;
            try {
              await runCmd(cmd, platform === "win32" ? "powershell.exe" : "/bin/sh");
              if (existsSync(outPath)) {
                const att = loadImageAttachment(outPath);
                captured.push(att);
                summaryParts.push(`${preset.label} -> ${outPath}`);
              }
            } catch {
              /* fallback if one viewport fails */
            }
          }

          if (captured.length > 0) {
            return {
              output: [
                `Rendered multi-viewport preview of ${targetUrl} across ${captured.length} viewports (isolated headless browser, no desktop clutter):`,
                ...summaryParts.map((s) => `  - ${s}`),
              ].join("\n"),
              screenshotAttachment: captured[0],
              screenshotAttachments: captured,
            };
          }
        }

        // Fallback if no headless Chromium/Edge binary was found
        if (platform === "win32") {
          await runCmd(
            `Start-Process ${quotePowerShellLiteral(targetUrl)}; Start-Sleep -Milliseconds 1500`,
            "powershell.exe",
          );
        } else if (platform === "darwin") {
          await runCmd(`open ${posixShellQuote(targetUrl)} && sleep 1`);
        } else {
          await runCmd(`xdg-open ${posixShellQuote(targetUrl)} && sleep 1`);
        }
        const shot = await executeComputerUse({ action: "screenshot", cwd }, deps);
        return {
          output: `Started local preview server at ${targetUrl}, opened in browser, and captured screenshot.`,
          screenshotAttachment: shot.screenshotAttachment,
          screenshotAttachments: shot.screenshotAttachment ? [shot.screenshotAttachment] : undefined,
        };
      }

      case "window_list": {
        if (platform === "win32") {
          const ps =
            "Get-Process | Where-Object { $_.MainWindowTitle -ne '' } | Select-Object -First 25 ProcessName, MainWindowTitle | ForEach-Object { \"$($_.ProcessName) | $($_.MainWindowTitle)\" }";
          const out = await runCmd(ps, "powershell.exe");
          return { output: out || "No visible application windows found." };
        }
        if (platform === "darwin") {
          const out = await runCmd(
            `osascript -e 'tell application "System Events" to get name of (processes where background only is false)'`,
          );
          return { output: out };
        }
        const out = await runCmd("wmctrl -l || ps -e -o comm=");
        return { output: out };
      }

      case "open_url": {
        const target = resolveOpenUrlTarget(input.url ?? "", cwd);
        if (!target) {
          return {
            isError: true,
            output: `Invalid or disallowed URL/file path: ${input.url ?? ""}. Provide http(s):// or a viewable workspace file (.html, .svg, .pdf, image, text).`,
          };
        }
        if (platform === "win32") {
          await runCmd(`Start-Process ${quotePowerShellLiteral(target)}`, "powershell.exe");
        } else if (platform === "darwin") {
          await runCmd(`open ${posixShellQuote(target)}`);
        } else {
          await runCmd(`xdg-open ${posixShellQuote(target)}`);
        }
        return { output: `Opened in default browser: ${target}` };
      }

      case "mouse_move": {
        const x = Math.round(Number(input.x ?? 0));
        const y = Math.round(Number(input.y ?? 0));
        if (platform === "win32") {
          const ps = `${WIN32_DPI_PREAMBLE} Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${x}, ${y})`;
          await runCmd(ps, "powershell.exe");
          return { output: `Moved mouse cursor to (${x}, ${y})` };
        }
        if (platform === "darwin") {
          await runCmd(`cliclick m:${x},${y}`);
          return { output: `Moved mouse cursor to (${x}, ${y})` };
        }
        if (platform === "linux") {
          await runCmd(`xdotool mousemove ${x} ${y}`);
          return { output: `Moved mouse cursor to (${x}, ${y})` };
        }
        return {
          isError: true,
          output: `mouse_move is not supported on ${platform}. Install xdotool (Linux) or cliclick (macOS) and retry.`,
        };
      }

      case "mouse_click": {
        const x = Math.round(Number(input.x ?? 0));
        const y = Math.round(Number(input.y ?? 0));
        const button = input.button ?? "left";
        if (platform === "win32") {
          const downFlag = button === "right" ? 0x0008 : 0x0002;
          const upFlag = button === "right" ? 0x0010 : 0x0004;
          const ps = [
            WIN32_DPI_PREAMBLE,
            "Add-Type -AssemblyName System.Windows.Forms;",
            `[System.Windows.Forms.Cursor]::Position = New-Object System.Drawing.Point(${x}, ${y});`,
            `$sig = '[DllImport("user32.dll")] public static extern void mouse_event(int dwFlags, int dx, int dy, int cButtons, int dwExtraInfo);';`,
            "$type = Add-Type -MemberDefinition $sig -Name 'Win32Mouse' -Namespace 'Win32' -PassThru -ErrorAction SilentlyContinue;",
            `$type::mouse_event(${downFlag}, 0, 0, 0, 0); $type::mouse_event(${upFlag}, 0, 0, 0, 0);`,
            button === "double"
              ? `Start-Sleep -Milliseconds 60; $type::mouse_event(${downFlag}, 0, 0, 0, 0); $type::mouse_event(${upFlag}, 0, 0, 0, 0);`
              : "",
          ].join(" ");
          await runCmd(ps, "powershell.exe");
          return { output: `Clicked mouse (${button}) at (${x}, ${y})` };
        }
        if (platform === "darwin") {
          const clickCmd =
            button === "right" ? `rc:${x},${y}` : button === "double" ? `dc:${x},${y}` : `c:${x},${y}`;
          await runCmd(`cliclick ${clickCmd}`);
          return { output: `Clicked mouse (${button}) at (${x}, ${y})` };
        }
        if (platform === "linux") {
          const buttonCode = button === "right" ? 3 : 1;
          const repeat = button === "double" ? "--repeat 2 " : "";
          await runCmd(`xdotool mousemove ${x} ${y} click ${repeat}${buttonCode}`);
          return { output: `Clicked mouse (${button}) at (${x}, ${y})` };
        }
        return {
          isError: true,
          output: `mouse_click is not supported on ${platform}. Install xdotool (Linux) or cliclick (macOS) and retry.`,
        };
      }

      case "keyboard_type":
      case "key_press": {
        const rawText = input.text ?? input.key ?? "";
        if (!rawText) return { isError: true, output: "text or key is required" };
        const sendKeysExpr =
          input.action === "key_press"
            ? normalizeSendKeysExpression(rawText)
            : rawText.replace(/([+^%~(){}])/g, "{$1}").replace(/\r?\n/g, "{ENTER}");
        if (platform === "win32") {
          const ps = `Add-Type -AssemblyName System.Windows.Forms; [System.Windows.Forms.SendKeys]::SendWait(${quotePowerShellLiteral(sendKeysExpr)})`;
          await runCmd(ps, "powershell.exe");
          return { output: `Sent keystrokes: ${rawText} (${sendKeysExpr})` };
        }
        if (platform === "darwin") {
          const keyScript = rawText
            .split(/\r?\n/)
            .map((line) => appleScriptString(line))
            .join(" & (ASCII character 13) & ");
          const script =
            input.action === "key_press"
              ? `tell application "System Events" to ${toAppleKeyScript(rawText)}`
              : `tell application "System Events" to keystroke ${keyScript}`;
          await runCmd(`osascript -e ${posixShellQuote(script)}`);
          return { output: `Sent keystrokes: ${rawText}` };
        }
        if (platform === "linux") {
          const command =
            input.action === "key_press"
              ? `xdotool key --clearmodifiers ${posixShellQuote(toXdotoolKey(rawText))}`
              : `xdotool type --clearmodifiers -- ${posixShellQuote(rawText)}`;
          await runCmd(command);
          return { output: `Sent keystrokes: ${rawText}` };
        }
        return {
          isError: true,
          output: `Keyboard control is not supported on ${platform}. Install xdotool (Linux) or use macOS System Events/cliclick.`,
        };
      }

      default:
        return { isError: true, output: `Unknown computer_use action: ${String(input.action)}` };
    }
  } catch (err) {
    return {
      isError: true,
      output: `computer_use (${input.action}) failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}
