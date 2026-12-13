/**
 * Child-process environment hygiene.
 *
 * A coding agent inherits the user's full environment. Passing that environment
 * blindly to model-generated shell commands or third-party MCP servers leaks API
 * keys and other credentials. The default policy strips secret-looking variables
 * while leaving ordinary tooling variables (PATH, HOME, TEMP, ...) intact.
 */

const HARD_DENY_ENV = new Set(["AIVOKEY_API_KEY"]);

/**
 * Variables that match the credential pattern but carry no secret value.
 * SSH_AUTH_SOCK is deliberately NOT excepted: it is a capability that lets a
 * sandboxed process sign with the user's keys, so it must be allowlisted
 * explicitly via `permissions.env`.
 */
const SECRET_NAME_EXCEPTIONS = new Set([
  "TOKENIZERS_PARALLELISM",
  "AUTH_TYPE",
]);

/**
 * Matches variable names that commonly carry credentials. Boundaries keep
 * ordinary variables such as `TOKENIZERS_PARALLELISM` intact while catching
 * standard database/CLI secrets (`PGPASSWORD`, `MYSQL_PWD`, `SSH_PASSPHRASE`,
 * `*_PAT`, `*_URI`, `*_DSN`, plural forms, etc.).
 */
const SECRET_ENV_NAME =
  /(^|_)(API_?KEYS?|ACCESS_?KEYS?|SECRETS?|TOKENS?|PASSWORDS?|PASSWD|PASS|PWD|PASSPHRASE|PRIVATE_?KEYS?|CREDENTIALS?|AUTH|KEYS?|PAT|DSN|CONNECTION_?STRING|DATABASE_?UR[IL]|DB_?UR[IL]|MONGO(?:DB)?_UR[IL]|REDIS_?UR[IL]|POSTGRES(?:QL)?_UR[IL]|MYSQL_?UR[IL]|PGPASSWORD|MYSQL_PWD)(_|$)/i;

const PROXY_ENV_NAME = /^(?:HTTP|HTTPS|ALL|NO)_PROXY$/i;

export function isSecretEnvName(name: string): boolean {
  if (SECRET_NAME_EXCEPTIONS.has(name.toUpperCase())) return false;
  return SECRET_ENV_NAME.test(name);
}

export function isHardDeniedEnvName(name: string, extraHardDeny?: Iterable<string>): boolean {
  const upper = name.toUpperCase();
  if (HARD_DENY_ENV.has(upper)) return true;
  if (extraHardDeny) {
    for (const item of extraHardDeny) {
      if (item.toUpperCase() === upper) return true;
    }
  }
  return false;
}

function wildcardToRegExp(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(`^${escaped}$`, "i");
}

export function envNameMatches(pattern: string, name: string): boolean {
  return wildcardToRegExp(pattern).test(name);
}

/**
 * Expands `${VAR}` placeholders safely without exposing hard-denied credentials
 * (such as `AIVOKEY_API_KEY`) or un-allowlisted secret variables from `process.env`.
 */
export function expandSafeEnvVars(
  value: string,
  options: {
    allow?: string[];
    base?: NodeJS.ProcessEnv;
    hardDeny?: Iterable<string>;
  } = {},
): string {
  const base = options.base ?? process.env;
  const allow = options.allow ?? [];
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => {
    if (isHardDeniedEnvName(name, options.hardDeny)) return "";
    if (isSecretEnvName(name) && !allow.some((pattern) => envNameMatches(pattern, name))) {
      return "";
    }
    return base[name] ?? "";
  });
}

/**
 * Redacts common API key/bearer/credential tokens from strings written to logs or
 * trace files so diagnostics never leak secrets.
 */
export function redactSecretsInText(text: string): string {
  return text
    .replace(/\bsk-aivo_[A-Za-z0-9_-]{4,}\b/g, "sk-aivo_[REDACTED]")
    .replace(/\bavk-[A-Za-z0-9_-]{8,}\b/g, "avk-[REDACTED]")
    .replace(/\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{16,}|AIza[0-9A-Za-z_-]{20,}|AKIA[0-9A-Z]{16})\b/g, "[REDACTED]")
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1[REDACTED]")
    .replace(/([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)([^/\s@]+)(@)/gi, "$1[REDACTED]$3")
    .replace(/\b((?:api[_-]?key|token|secret|password|passwd|authorization)\s*[:=]\s*["']?)([^\s"',;}{]{6,})(["']?)/gi, "$1[REDACTED]$3");
}

export interface BuildChildEnvOptions {
  /** Environment variable name patterns explicitly allowed through, e.g. `GITHUB_TOKEN`. */
  allow?: string[];
  /** Explicit values from a trusted config (MCP `env`, terminal policy, ...). */
  extra?: Record<string, string>;
  /** Extra hard-denied names (case-insensitive) in addition to AIVOKEY_API_KEY. */
  hardDeny?: Iterable<string>;
  /** Base environment, defaults to `process.env`. */
  base?: NodeJS.ProcessEnv;
}

/**
 * Builds a scrubbed environment for a child process.
 *
 * Precedence: base -> strip secrets unless allowed -> trusted `extra` overlay ->
 * hard deny (`AIVOKEY_API_KEY` and caller-supplied names) applied last, so even a
 * mistaken explicit value cannot leak the Aivocode credential.
 */
export function buildChildEnv(options: BuildChildEnvOptions = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...(options.base ?? process.env) };
  const allow = options.allow ?? [];
  const hardDeny = new Set(
    [...HARD_DENY_ENV, ...(options.hardDeny ?? [])].map((name) => name.toUpperCase()),
  );

  for (const key of Object.keys(env)) {
    if (hardDeny.has(key.toUpperCase())) {
      delete env[key];
      continue;
    }
    const allowed = allow.some((pattern) => envNameMatches(pattern, key));
    if (isSecretEnvName(key) && !allowed) {
      delete env[key];
      continue;
    }
    if (PROXY_ENV_NAME.test(key) && !allowed) {
      const val = env[key];
      if (typeof val === "string" && /:\/\/[^/\s@]+:[^/\s@]+@/.test(val)) {
        delete env[key];
      }
    }
  }

  if (options.extra) {
    const isWin = process.platform === "win32";
    for (const [key, value] of Object.entries(options.extra)) {
      if (isWin) {
        const upper = key.toUpperCase();
        for (const existingKey of Object.keys(env)) {
          if (existingKey !== key && existingKey.toUpperCase() === upper) {
            delete env[existingKey];
          }
        }
      }
      env[key] = value;
    }
  }

  for (const key of Object.keys(env)) {
    if (hardDeny.has(key.toUpperCase())) delete env[key];
  }
  return env;
}
