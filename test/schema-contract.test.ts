import { describe, expect, it } from "vitest";
import { extractJsonCandidate, loadOutputSchema, validateAgainstJsonSchema as check } from "../src/schema-validate.js";

describe("structured output schema preflight", () => {
  it.each([
    { type: "strng" }, { type: ["number", "number"] }, { pattern: "[" }, { minItems: -1 },
    { required: [1] }, { uniqueItems: 1 }, { properties: { foo: { type: "foo" } } },
    { multipleOf: 0 }, { oneOf: [] }, { $ref: "https://example.org/schema" },
    { $ref: "#/properties/missing" }, { $ref: "#/constructor" }, { $ref: "#" },
    { items: [{ type: "integer" }] }, { properties: { value: { unevaluatedProperties: false } } },
    { $defs: { a: { $ref: "#/$defs/b" }, b: { allOf: [{ $ref: "#/$defs/a" }] } } },
  ])("rejects invalid or unsupported assertions before network I/O (%j)", (schema) => {
    expect(() => loadOutputSchema(JSON.stringify(schema), process.cwd())).toThrow();
    expect(check({}, schema).ok).toBe(false);
  });
  it("resolves escaped local pointers and recursively validates child nodes", () => {
    const node = {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id: { $ref: "#/$defs/id~1code~0%20unit" },
        children: { type: "array", items: { $ref: "#" } },
      },
      $defs: { "id/code~ unit": { type: "integer", minimum: 1 } },
    };
    expect(check({ id: 1, children: [{ id: 2, children: [{ id: 3 }] }] }, node).ok).toBe(true);
    const bad = check({ id: 1, children: [{ id: 0 }] }, node);
    expect(!bad.ok && bad.errors.join()).toContain("$.children[0].id");
  });
  it("supports false schemas, conditional requirements and property limits", () => {
    const s = {
      type: "object", minProperties: 1, maxProperties: 2, propertyNames: { pattern: "^[a-z]+$" },
      if: { required: ["a"] }, then: { required: ["b"] }, else: { not: { required: ["b"] } },
      properties: { forbidden: false },
    };
    expect(check({ a: 1, b: 2 }, s).ok).toBe(true);
    expect(check({ foo: 1 }, s).ok).toBe(true);
    for (const val of [{}, { a: 1 }, { a: 1, b: 2, c: 3 }, { b: 2 }, { "20": 2 }, { forbidden: 1 }]) {
      expect(check(val, s).ok).toBe(false);
    }
  });
  it("enforces uniqueness independent of key order and supports tuples with contains", () => {
    const s = { uniqueItems: true, contains: { type: "integer" }, minContains: 1, maxContains: 1 };
    expect(check([2, { x: 0, y: [] }, { y: [], x: -0 }], s).ok).toBe(false);
    expect(check([null, 2, 5], s).ok).toBe(false);
    expect(check([null, 2, {}], s).ok).toBe(true);
    expect(check([1], { prefixItems: [{ const: 1 }], items: false }).ok).toBe(true);
    expect(check([1, 2], { prefixItems: [{ const: 1 }], items: false }).ok).toBe(false);
  });
  it("counts Unicode code points and handles decimal multiples", () => {
    expect(check("🌏", { minLength: 1, maxLength: 1, pattern: "^.$" }).ok).toBe(true);
    expect(check("🌏", { minLength: 2 }).ok).toBe(false);
    expect(check(0.3, { multipleOf: 0.1 }).ok).toBe(true);
    expect(check(-1.5, { multipleOf: 0.3 }).ok).toBe(true);
    expect(check(1e-7, { multipleOf: 1e-9 }).ok).toBe(true);
    expect(check(0.301, { multipleOf: 0.1 }).ok).toBe(false);
  });
  it("keeps the outermost container and rejects incomplete nested output", () => {
    expect(extractJsonCandidate('Here is the result [{"x":1}].')).toMatchObject({ ok: true, value: [{ x: 1 }] });
    expect(extractJsonCandidate('[{"x":1}').ok).toBe(false);
    expect(extractJsonCandidate('{"x":[1,2]').ok).toBe(false);
    expect(extractJsonCandidate('{"x":1} {"x":2}').ok).toBe(false);
  });
});
