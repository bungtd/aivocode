/** Preflight the supported output-schema vocabulary before calling a model. */
export type SchemaObject = Record<string, unknown>;
export type Schema = SchemaObject | boolean;

export function isPlainObject(v: unknown): v is SchemaObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const types = new Set(["null", "boolean", "number", "integer", "object", "array", "string"]);
const annotations = new Set([
  "$schema", "$comment", "$id", "title", "description", "default", "examples", "example",
  "deprecated", "readOnly", "writeOnly", "format", "const",
]);
const counts = new Set([
  "minItems", "maxItems", "minLength", "maxLength", "minProperties", "maxProperties", "minContains", "maxContains",
]);
const numbers = new Set(["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"]);
const children = new Set(["items", "additionalProperties", "contains", "propertyNames", "not", "if", "then", "else"]);
const lists = new Set(["oneOf", "anyOf", "allOf", "prefixItems"]);
const maps = new Set(["properties", "$defs", "definitions"]);

export function compileSchema(root: SchemaObject) {
  const patterns = new Map<SchemaObject, RegExp>();
  const refs = new Map<SchemaObject, Schema>();
  const nodes = new Map<string, Schema>();
  const pointers = new Map<SchemaObject, string>();
  const escapeKey = (key: string) => key.replaceAll("~", "~0").replaceAll("/", "~1");

  function visit(value: unknown, path: string, depth: number): void {
    if (depth > 64 || nodes.size >= 4096) throw new Error("Output schema is too large or deeply nested.");
    if (typeof value === "boolean") {
      nodes.set(path, value);
      return;
    }
    if (!isPlainObject(value)) throw new Error(`${path} must be a schema object or boolean.`);
    nodes.set(path, value);
    for (const [key, entry] of Object.entries(value)) {
      const at = `${path}/${escapeKey(key)}`;
      if (annotations.has(key) || key.startsWith("x-")) {
        if (key === "$id" && depth > 0) throw new Error(`Nested schema identifiers are unsupported at ${at}.`);
        continue;
      }
      if (maps.has(key) && isPlainObject(entry)) {
        for (const [name, child] of Object.entries(entry)) visit(child, `${at}/${escapeKey(name)}`, depth + 1);
      } else if (lists.has(key) && Array.isArray(entry) && entry.length) {
        entry.forEach((child, i) => visit(child, `${at}/${i}`, depth + 1));
      } else if (children.has(key)) {
        visit(entry, at, depth + 1);
      } else if (key === "$ref") {
        if (typeof entry !== "string" || !entry.startsWith("#")) {
          throw new Error(`Only local JSON Pointer references are supported at ${at}.`);
        }
        try { pointers.set(value, decodeURIComponent(entry)); }
        catch { throw new Error(`Invalid JSON Pointer at ${at}.`); }
      } else if (key === "pattern" && typeof entry === "string") {
        try { patterns.set(value, new RegExp(entry, "u")); }
        catch { throw new Error(`Invalid regular expression at ${at}.`); }
      } else if (key === "type") {
        const names = Array.isArray(entry) ? entry : [entry];
        if (!names.length || new Set(names).size !== names.length ||
            names.some((n) => typeof n !== "string" || !types.has(n))) {
          throw new Error(`Invalid JSON Schema type at ${at}.`);
        }
      } else if (key === "required" && Array.isArray(entry) && entry.every((k) => typeof k === "string")
                 && new Set(entry).size === entry.length) {
        continue;
      } else if (key === "enum" && Array.isArray(entry) && entry.length) {
        continue;
      } else if (key === "uniqueItems" && typeof entry === "boolean") {
        continue;
      } else if (numbers.has(key) && typeof entry === "number" && Number.isFinite(entry) &&
                 (key !== "multipleOf" || entry > 0)) {
        continue;
      } else if (counts.has(key) && typeof entry === "number" && Number.isSafeInteger(entry) && entry >= 0) {
        continue;
      } else {
        throw new Error(`Unsupported or invalid JSON Schema keyword at ${at}.`);
      }
    }
  }

  visit(root, "#", 0);
  // Only registered subschema locations can be referenced, never object prototypes,
  // file paths, arbitrary data inside an enum, or network resources.
  for (const [from, path] of pointers) {
    const target = nodes.get(path);
    if (target === undefined) throw new Error(`Unresolved local schema reference ${path}.`);
    refs.set(from, target);
  }
  const checked = new Set<SchemaObject>();
  const active = new Set<SchemaObject>();
  function checkCycles(schema: Schema, depth: number): void {
    if (typeof schema === "boolean" || checked.has(schema)) return;
    if (depth > 64 || active.has(schema)) throw new Error("Recursive schema reference without a nested value.");
    active.add(schema);
    const target = refs.get(schema);
    if (target !== undefined) checkCycles(target, depth + 1);
    for (const key of ["allOf", "anyOf", "oneOf", "not", "if", "then", "else"]) {
      const child = schema[key];
      if (child === undefined) continue;
      for (const branch of Array.isArray(child) ? child : [child]) checkCycles(branch as Schema, depth + 1);
    }
    active.delete(schema);
    checked.add(schema);
  }
  for (const node of nodes.values()) checkCycles(node, 0);
  return { patterns, refs };
}
