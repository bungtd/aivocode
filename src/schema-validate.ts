/**
 * Zero-dependency JSON Schema validator & structured output helper for
 * headless CLI automation (`aivo -p ... --output-schema <file.json>`).
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";

export interface LoadedOutputSchema {
  schema: Record<string, unknown>;
  source: string;
}

export type JsonSchemaValidationResult =
  | { ok: true }
  | { ok: false; errors: string[] };

export type ExtractedJsonResult =
  | { ok: true; value: unknown; rawJson: string }
  | { ok: false; error: string };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function deepEqual(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== typeof b || a === null || b === null) return false;
  if (Array.isArray(a) && Array.isArray(b)) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!deepEqual(a[i], b[i])) return false;
    }
    return true;
  }
  if (isPlainObject(a) && isPlainObject(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    for (const k of aKeys) {
      if (!Object.prototype.hasOwnProperty.call(b, k)) return false;
      if (!deepEqual(a[k], b[k])) return false;
    }
    return true;
  }
  return false;
}

function jsonTypeOf(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  if (typeof value === "number") return Number.isInteger(value) ? "integer" : "number";
  return typeof value;
}

function matchesSingleType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "string":
      return typeof value === "string";
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "array":
      return Array.isArray(value);
    case "object":
      return isPlainObject(value);
    default:
      return true;
  }
}

/**
 * Loads a JSON Schema object either from a file path (resolved against `cwd`)
 * or an inline JSON string (`--output-schema '{"type":"object",...}'`).
 */
export function loadOutputSchema(rawArg: string, cwd: string): LoadedOutputSchema {
  const trimmed = rawArg.trim();
  if (!trimmed) {
    throw new Error("--output-schema requires a file path or inline JSON schema object.");
  }

  let rawJson: string;
  let source: string;
  if (trimmed.startsWith("{")) {
    rawJson = trimmed;
    source = "<inline>";
  } else {
    const absPath = resolve(cwd, trimmed);
    if (!existsSync(absPath)) {
      throw new Error(`Output schema file not found: ${absPath}`);
    }
    rawJson = readFileSync(absPath, "utf8");
    source = absPath;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw new Error(
      `Invalid JSON in output schema (${source}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Output schema (${source}) must be a JSON object.`);
  }
  return { schema: parsed, source };
}

/**
 * Extracts a JSON value from model output (raw JSON, fenced ```json``` block,
 * or outermost balanced JSON object/array).
 */
export function extractJsonCandidate(rawText: string): ExtractedJsonResult {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return { ok: false, error: "Model returned empty output; expected valid JSON." };
  }

  const candidates: string[] = [];
  if (
    (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
    (trimmed.startsWith("[") && trimmed.endsWith("]"))
  ) {
    candidates.push(trimmed);
  }

  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  const fenced: string[] = [];
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    if (match[1]?.trim()) fenced.push(match[1].trim());
  }
  for (let i = fenced.length - 1; i >= 0; i--) {
    candidates.push(fenced[i]!);
  }

  // Fallback: outermost `{ ... }` or `[ ... ]` slice
  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace !== -1 && lastBrace > firstBrace) {
    candidates.push(trimmed.slice(firstBrace, lastBrace + 1));
  }
  const firstBracket = trimmed.indexOf("[");
  const lastBracket = trimmed.lastIndexOf("]");
  if (firstBracket !== -1 && lastBracket > firstBracket) {
    candidates.push(trimmed.slice(firstBracket, lastBracket + 1));
  }

  for (const candidate of candidates) {
    try {
      const value = JSON.parse(candidate) as unknown;
      return { ok: true, value, rawJson: candidate };
    } catch {
      /* try next candidate */
    }
  }

  return { ok: false, error: "Could not parse valid JSON from model response." };
}

function validateNode(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  errors: string[],
  depth: number,
): void {
  if (depth > 32) {
    errors.push(`${path}: maximum schema nesting depth exceeded`);
    return;
  }

  if (Object.prototype.hasOwnProperty.call(schema, "const")) {
    if (!deepEqual(value, schema.const)) {
      errors.push(`${path}: expected constant ${JSON.stringify(schema.const)}`);
    }
  }

  if (Array.isArray(schema.enum)) {
    if (!schema.enum.some((entry) => deepEqual(value, entry))) {
      errors.push(`${path}: value must be one of ${JSON.stringify(schema.enum)}`);
    }
  }

  if (typeof schema.type === "string") {
    if (!matchesSingleType(value, schema.type)) {
      errors.push(`${path}: expected ${schema.type}, got ${jsonTypeOf(value)}`);
      return;
    }
  } else if (Array.isArray(schema.type)) {
    const allowed = schema.type.filter((t): t is string => typeof t === "string");
    if (allowed.length > 0 && !allowed.some((t) => matchesSingleType(value, t))) {
      errors.push(`${path}: expected one of [${allowed.join(", ")}], got ${jsonTypeOf(value)}`);
      return;
    }
  }

  if (typeof value === "string") {
    if (typeof schema.minLength === "number" && value.length < schema.minLength) {
      errors.push(`${path}: string length ${value.length} < minLength ${schema.minLength}`);
    }
    if (typeof schema.maxLength === "number" && value.length > schema.maxLength) {
      errors.push(`${path}: string length ${value.length} > maxLength ${schema.maxLength}`);
    }
    if (typeof schema.pattern === "string") {
      try {
        const re = new RegExp(schema.pattern);
        if (!re.test(value)) {
          errors.push(`${path}: string does not match pattern /${schema.pattern}/`);
        }
      } catch {
        /* ignore invalid regex in user schema */
      }
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    if (typeof schema.minimum === "number" && value < schema.minimum) {
      errors.push(`${path}: ${value} < minimum ${schema.minimum}`);
    }
    if (typeof schema.maximum === "number" && value > schema.maximum) {
      errors.push(`${path}: ${value} > maximum ${schema.maximum}`);
    }
    if (typeof schema.exclusiveMinimum === "number" && value <= schema.exclusiveMinimum) {
      errors.push(`${path}: ${value} <= exclusiveMinimum ${schema.exclusiveMinimum}`);
    }
    if (typeof schema.exclusiveMaximum === "number" && value >= schema.exclusiveMaximum) {
      errors.push(`${path}: ${value} >= exclusiveMaximum ${schema.exclusiveMaximum}`);
    }
  }

  if (Array.isArray(value)) {
    if (typeof schema.minItems === "number" && value.length < schema.minItems) {
      errors.push(`${path}: array length ${value.length} < minItems ${schema.minItems}`);
    }
    if (typeof schema.maxItems === "number" && value.length > schema.maxItems) {
      errors.push(`${path}: array length ${value.length} > maxItems ${schema.maxItems}`);
    }
    if (isPlainObject(schema.items)) {
      for (let i = 0; i < value.length; i++) {
        validateNode(value[i], schema.items, `${path}[${i}]`, errors, depth + 1);
      }
    }
  }

  if (isPlainObject(value)) {
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === "string" && !Object.prototype.hasOwnProperty.call(value, reqKey)) {
          errors.push(`${path}.${reqKey}: missing required property`);
        }
      }
    }

    const props = isPlainObject(schema.properties) ? schema.properties : {};
    for (const [k, propSchema] of Object.entries(props)) {
      if (Object.prototype.hasOwnProperty.call(value, k) && isPlainObject(propSchema)) {
        validateNode(value[k], propSchema, `${path}.${k}`, errors, depth + 1);
      }
    }

    if (schema.additionalProperties === false) {
      for (const k of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) {
          errors.push(`${path}.${k}: additional property is not allowed`);
        }
      }
    } else if (isPlainObject(schema.additionalProperties)) {
      for (const k of Object.keys(value)) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) {
          validateNode(value[k], schema.additionalProperties, `${path}.${k}`, errors, depth + 1);
        }
      }
    }
  }

  if (Array.isArray(schema.allOf)) {
    for (const branch of schema.allOf) {
      if (isPlainObject(branch)) {
        validateNode(value, branch, path, errors, depth + 1);
      }
    }
  }

  if (Array.isArray(schema.anyOf)) {
    const branches = schema.anyOf.filter(isPlainObject);
    if (branches.length > 0) {
      const matched = branches.some((branch) => {
        const sub: string[] = [];
        validateNode(value, branch, path, sub, depth + 1);
        return sub.length === 0;
      });
      if (!matched) {
        errors.push(`${path}: value does not satisfy any branch in anyOf`);
      }
    }
  }

  if (Array.isArray(schema.oneOf)) {
    const branches = schema.oneOf.filter(isPlainObject);
    if (branches.length > 0) {
      let matchCount = 0;
      for (const branch of branches) {
        const sub: string[] = [];
        validateNode(value, branch, path, sub, depth + 1);
        if (sub.length === 0) matchCount++;
      }
      if (matchCount !== 1) {
        errors.push(`${path}: expected value to match exactly 1 branch in oneOf (matched ${matchCount})`);
      }
    }
  }
}

/** Validates a parsed JSON value against a JSON Schema subset with path-precise errors. */
export function validateAgainstJsonSchema(
  value: unknown,
  schema: Record<string, unknown>,
  rootPath: string = "$",
): JsonSchemaValidationResult {
  const errors: string[] = [];
  validateNode(value, schema, rootPath, errors, 0);
  return errors.length === 0 ? { ok: true } : { ok: false, errors };
}

/** Appends strict structured JSON output instructions to a user prompt. */
export function buildStructuredOutputInstruction(schema: Record<string, unknown>): string {
  return [
    "",
    "IMPORTANT — STRUCTURED OUTPUT REQUIREMENT:",
    "Your final response MUST be a single valid JSON value (no prose before or after, or inside one ```json``` block) that strictly conforms to this JSON Schema:",
    "```json",
    JSON.stringify(schema, null, 2),
    "```",
  ].join("\n");
}

/** Builds a corrective follow-up prompt when structured output fails JSON/schema validation. */
export function buildSchemaCorrectionPrompt(
  schema: Record<string, unknown>,
  errors: readonly string[],
): string {
  return [
    "Your previous response did not satisfy the required JSON Schema.",
    "Validation errors:",
    ...errors.slice(0, 12).map((e) => `- ${e}`),
    "",
    "Respond ONLY with valid JSON conforming strictly to this schema:",
    "```json",
    JSON.stringify(schema, null, 2),
    "```",
  ].join("\n");
}
