/**
 * Zero-dependency JSON Schema validator & structured output helper for
 * headless CLI automation (`aivo -p ... --output-schema <file.json>`).
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { compileSchema, isPlainObject, type Schema, type SchemaObject } from "./schema-check.js";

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

function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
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
      return false;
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
    parsed = JSON.parse(rawJson.replace(/^\uFEFF/, ""));
  } catch (err) {
    throw new Error(
      `Invalid JSON in output schema (${source}): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!isPlainObject(parsed)) {
    throw new Error(`Output schema (${source}) must be a JSON object.`);
  }
  compileSchema(parsed);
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

  // JSON permits scalar values too. Prefer the entire answer over a nested object.
  const candidates: string[] = [trimmed];

  const fenceRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match: RegExpExecArray | null;
  const fenced: string[] = [];
  while ((match = fenceRegex.exec(trimmed)) !== null) {
    if (match[1]?.trim()) fenced.push(match[1].trim());
  }
  for (let i = fenced.length - 1; i >= 0; i--) {
    candidates.push(fenced[i]!);
  }

  // With surrounding prose, preserve the outer container. Never accept an
  // inner object from a truncated array or a malformed enclosing document.
  const start = trimmed.search(/[\[{]/);
  if (start !== -1 && !fenced.length) {
    const end = trimmed.lastIndexOf(trimmed[start] === "[" ? "]" : "}");
    if (end > start && !/[{}\[\]]/.test(trimmed.slice(end + 1))) candidates.push(trimmed.slice(start, end + 1));
  }

  for (const candidate of new Set(candidates)) {
    try {
      const value = JSON.parse(candidate) as unknown;
      return { ok: true, value, rawJson: candidate };
    } catch {
      /* try next candidate */
    }
  }

  return { ok: false, error: "Could not parse valid JSON from model response." };
}

// Use decimal places from the JSON representation to avoid binary rounding
// errors such as 0.3 % 0.1. This is exact for the values JSON.parse produced.
function isMultipleOf(n: number, by: number): boolean {
  function decimal(value: number) {
    const [mantissa, exponent = "0"] = value.toString().split("e");
    const [whole, fraction = ""] = mantissa!.split(".");
    return { digits: BigInt(whole + fraction), scale: Number(exponent) - fraction.length };
  }
  const a = decimal(n);
  const b = decimal(by);
  const shift = a.scale - b.scale;
  return (a.digits * 10n ** BigInt(Math.max(0, shift))) % (b.digits * 10n ** BigInt(Math.max(0, -shift))) === 0n;
}

function canonicalKey(value: unknown, depth = 0): string {
  if (depth > 64) throw new Error("Maximum item depth exceeded.");
  if (Array.isArray(value)) return "[" + value.map((v) => canonicalKey(v, depth + 1)).join(",") + "]";
  if (!isPlainObject(value)) return JSON.stringify(value);
  return "{" + Object.keys(value).sort().map((key) =>
    JSON.stringify(key) + ":" + canonicalKey(value[key], depth + 1)).join(",") + "}";
}

/** Validates a parsed JSON value against a JSON Schema subset with path-precise errors. */
export function validateAgainstJsonSchema(
  value: unknown,
  schema: SchemaObject,
  rootPath: string = "$",
): JsonSchemaValidationResult {
  const errors: string[] = [];
  try {
    const { patterns, refs } = compileSchema(schema);
    let visits = 0;
    function visit(v: unknown, node: Schema, path: string, out: string[], depth: number): void {
      if (depth > 128 || ++visits > 100_000) throw new Error("Schema validation complexity limit exceeded.");
      if (out.length >= 32 || node === true) return;
      if (node === false) {
        out.push(`${path}: value is not allowed`);
        return;
      }
      const check = (child: unknown) => visit(v, child as Schema, path, out, depth + 1);
      const matches = (child: unknown, item: unknown = v) => {
        const sub: string[] = [];
        visit(item, child as Schema, path, sub, depth + 1);
        return !sub.length;
      };
      const fail = (reason: string) => {
        if (out.length < 32) out.push(`${path}: ${reason}`);
      };
      const ref = refs.get(node);
      if (ref !== undefined) check(ref);
      if (node.type !== undefined) {
        const allowed = Array.isArray(node.type) ? node.type : [node.type];
        if (!allowed.some((t) => matchesSingleType(v, t))) {
          fail(`expected ${allowed.join(" or ")}, got ${jsonTypeOf(v)}`);
          return;
        }
      }
      if (Object.hasOwn(node, "const") && !deepEqual(v, node.const)) fail(`expected constant ${JSON.stringify(node.const)}`);
      if (Array.isArray(node.enum) && !node.enum.some((item) => deepEqual(v, item))) {
        fail(`value must be one of ${JSON.stringify(node.enum)}`);
      }
      if (typeof v === "string") {
        if (node.minLength !== undefined || node.maxLength !== undefined) {
          let length = 0;
          for (const _point of v) length++;
          if (typeof node.minLength === "number" && length < node.minLength) fail(`string length ${length} < minLength ${node.minLength}`);
          if (typeof node.maxLength === "number" && length > node.maxLength) fail(`string length ${length} > maxLength ${node.maxLength}`);
        }
        if (patterns.get(node)?.test(v) === false) fail(`string does not match pattern /${node.pattern}/`);
      }
      if (typeof v === "number") {
        if (!Number.isFinite(v)) fail("non-finite number");
        else {
          if (typeof node.minimum === "number" && v < node.minimum) fail(`${v} < minimum ${node.minimum}`);
          if (typeof node.maximum === "number" && v > node.maximum) fail(`${v} > maximum ${node.maximum}`);
          if (typeof node.exclusiveMinimum === "number" && v <= node.exclusiveMinimum) fail(`${v} <= exclusiveMinimum ${node.exclusiveMinimum}`);
          if (typeof node.exclusiveMaximum === "number" && v >= node.exclusiveMaximum) fail(`${v} >= exclusiveMaximum ${node.exclusiveMaximum}`);
          if (typeof node.multipleOf === "number" && !isMultipleOf(v, node.multipleOf)) fail(`expected a multiple of ${node.multipleOf}`);
        }
      }
      if (Array.isArray(v)) {
        if (typeof node.minItems === "number" && v.length < node.minItems) fail(`array length ${v.length} < minItems ${node.minItems}`);
        if (typeof node.maxItems === "number" && v.length > node.maxItems) fail(`array length ${v.length} > maxItems ${node.maxItems}`);
        const seen = node.uniqueItems ? new Set<string>() : null;
        const prefix = Array.isArray(node.prefixItems) ? node.prefixItems : [];
        let count = 0;
        for (let i = 0; i < v.length && out.length < 32; i++) {
          const child = i < prefix.length ? prefix[i] : node.items;
          if (child !== undefined) visit(v[i], child, `${path}[${i}]`, out, depth + 1);
          if (node.contains !== undefined && matches(node.contains, v[i])) count++;
          if (seen) {
            const key = canonicalKey(v[i]);
            if (seen.has(key)) fail(`duplicate item at index ${i} (uniqueItems)`);
            seen.add(key);
          }
        }
        if (node.contains !== undefined && (count < (typeof node.minContains === "number" ? node.minContains : 1)
            || (typeof node.maxContains === "number" && count > node.maxContains))) fail(`contains matched ${count} item(s)`);
      }
      if (isPlainObject(v)) {
        const keys = Object.keys(v);
        if (typeof node.minProperties === "number" && keys.length < node.minProperties) fail(`fewer than ${node.minProperties} properties`);
        if (typeof node.maxProperties === "number" && keys.length > node.maxProperties) fail(`more than ${node.maxProperties} properties`);
        if (Array.isArray(node.required)) {
          for (const name of node.required) {
            if (!Object.hasOwn(v, name) && out.length < 32) out.push(`${path}.${name}: missing required property`);
          }
        }
        const props = isPlainObject(node.properties) ? node.properties : {};
        for (const key of keys) {
          if (out.length >= 32) break;
          const at = `${path}.${key}`;
          if (node.propertyNames !== undefined) visit(key, node.propertyNames as Schema, at, out, depth + 1);
          const declared = Object.hasOwn(props, key);
          const child = declared ? props[key] : node.additionalProperties;
          if (!declared && child === false) out.push(`${at}: additional property is not allowed`);
          else if (child !== undefined) visit(v[key], child as Schema, at, out, depth + 1);
        }
      }
      if (Array.isArray(node.allOf)) node.allOf.forEach(check);
      if (Array.isArray(node.anyOf) && !node.anyOf.some((branch) => matches(branch))) fail("value does not satisfy any branch in anyOf");
      if (Array.isArray(node.oneOf)) {
        const count = node.oneOf.filter((branch) => matches(branch)).length;
        if (count !== 1) fail(`expected exactly one matching branch in oneOf (matched ${count})`);
      }
      if (node.not !== undefined && matches(node.not)) fail("matches a prohibited schema");
      if (node.if !== undefined) {
        const branch = matches(node.if) ? node.then : node.else;
        if (branch !== undefined) check(branch);
      }
    }
    visit(value, schema, rootPath, errors, 0);
  } catch (err) {
    errors.push(err instanceof Error ? err.message : "Could not validate schema.");
  }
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
