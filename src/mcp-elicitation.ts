/**
 * Zero-dependency JSON Schema parser, coercer, and validator for MCP
 * `elicitation/create` interactive forms.
 */

export type ElicitationFieldType = "string" | "boolean" | "number" | "integer" | "enum";

export interface ElicitationFieldSpec {
  name: string;
  title: string;
  description?: string;
  type: ElicitationFieldType;
  required: boolean;
  enumValues?: string[];
  defaultValue?: string | number | boolean;
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  format?: string;
}

export interface ParsedElicitationSchema {
  fields: ElicitationFieldSpec[];
  unsupportedReason?: string;
}

export interface McpElicitationFormRequest {
  server: string;
  message: string;
  fields: ElicitationFieldSpec[];
}

export interface McpElicitationFormResult {
  action: "accept" | "decline" | "cancel";
  content?: Record<string, string | number | boolean>;
}

/**
 * Parses a flat MCP `requestedSchema` (JSON Schema draft 7 / 2020-12 object)
 * into renderable primitive form fields.
 */
export function parseElicitationSchema(schema: unknown): ParsedElicitationSchema {
  if (typeof schema !== "object" || schema === null || Array.isArray(schema)) {
    return { fields: [] };
  }
  const obj = schema as Record<string, unknown>;
  const props =
    typeof obj.properties === "object" && obj.properties !== null && !Array.isArray(obj.properties)
      ? (obj.properties as Record<string, unknown>)
      : null;
  if (!props) {
    return { fields: [] };
  }

  const requiredSet = new Set<string>(
    Array.isArray(obj.required)
      ? obj.required.filter((item): item is string => typeof item === "string")
      : [],
  );

  const fields: ElicitationFieldSpec[] = [];
  for (const [name, rawProp] of Object.entries(props)) {
    if (typeof rawProp !== "object" || rawProp === null || Array.isArray(rawProp)) {
      continue;
    }
    const prop = rawProp as Record<string, unknown>;
    const required = requiredSet.has(name);
    const title = typeof prop.title === "string" && prop.title.trim() ? prop.title.trim() : name;
    const description =
      typeof prop.description === "string" && prop.description.trim()
        ? prop.description.trim()
        : undefined;

    const rawEnum = Array.isArray(prop.enum)
      ? prop.enum.filter(
          (v): v is string | number | boolean =>
            typeof v === "string" || typeof v === "number" || typeof v === "boolean",
        )
      : null;

    let type: ElicitationFieldType;
    let enumValues: string[] | undefined;

    if (rawEnum && rawEnum.length > 0) {
      type = "enum";
      enumValues = rawEnum.map((v) => String(v));
    } else if (prop.type === "boolean") {
      type = "boolean";
    } else if (prop.type === "integer") {
      type = "integer";
    } else if (prop.type === "number") {
      type = "number";
    } else if (prop.type === "string" || prop.type === undefined) {
      type = "string";
    } else {
      if (required) {
        return {
          fields: [],
          unsupportedReason: `Field '${name}' has unsupported schema type '${String(prop.type)}'.`,
        };
      }
      continue;
    }

    const defaultValue =
      typeof prop.default === "string" ||
      typeof prop.default === "number" ||
      typeof prop.default === "boolean"
        ? prop.default
        : undefined;

    fields.push({
      name,
      title,
      ...(description ? { description } : {}),
      type,
      required,
      ...(enumValues ? { enumValues } : {}),
      ...(defaultValue !== undefined ? { defaultValue } : {}),
      ...(typeof prop.minLength === "number" ? { minLength: prop.minLength } : {}),
      ...(typeof prop.maxLength === "number" ? { maxLength: prop.maxLength } : {}),
      ...(typeof prop.minimum === "number" ? { minimum: prop.minimum } : {}),
      ...(typeof prop.maximum === "number" ? { maximum: prop.maximum } : {}),
      ...(typeof prop.format === "string" ? { format: prop.format } : {}),
    });
  }

  return { fields };
}

/** Builds initial string values for each field in an elicitation form UI. */
export function initialElicitationValues(
  fields: readonly ElicitationFieldSpec[],
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const field of fields) {
    if (field.defaultValue !== undefined) {
      out[field.name] = String(field.defaultValue);
    } else if (field.type === "boolean") {
      out[field.name] = "false";
    } else if (field.type === "enum" && field.required && field.enumValues?.length) {
      out[field.name] = field.enumValues[0]!;
    } else {
      out[field.name] = "";
    }
  }
  return out;
}

/**
 * Validates and coerces user-entered string values against parsed JSON Schema fields.
 */
export function coerceAndValidateElicitation(
  fields: readonly ElicitationFieldSpec[],
  rawValues: Record<string, string>,
):
  | { ok: true; content: Record<string, string | number | boolean> }
  | { ok: false; errors: Record<string, string> } {
  const content: Record<string, string | number | boolean> = {};
  const errors: Record<string, string> = {};

  for (const field of fields) {
    const raw = (rawValues[field.name] ?? "").trim();
    if (raw === "") {
      if (field.required) {
        errors[field.name] = "Required field";
      }
      continue;
    }

    if (field.type === "boolean") {
      const lower = raw.toLowerCase();
      if (["true", "yes", "y", "1", "on"].includes(lower)) {
        content[field.name] = true;
      } else if (["false", "no", "n", "0", "off"].includes(lower)) {
        content[field.name] = false;
      } else {
        errors[field.name] = "Expected true or false";
      }
      continue;
    }

    if (field.type === "enum") {
      if (!field.enumValues || !field.enumValues.includes(raw)) {
        errors[field.name] = `Must be one of: ${(field.enumValues ?? []).join(", ")}`;
      } else {
        content[field.name] = raw;
      }
      continue;
    }

    if (field.type === "number" || field.type === "integer") {
      const num = Number(raw);
      if (!Number.isFinite(num)) {
        errors[field.name] = "Must be a valid number";
        continue;
      }
      if (field.type === "integer" && !Number.isInteger(num)) {
        errors[field.name] = "Must be a whole integer";
        continue;
      }
      if (field.minimum !== undefined && num < field.minimum) {
        errors[field.name] = `Must be >= ${field.minimum}`;
        continue;
      }
      if (field.maximum !== undefined && num > field.maximum) {
        errors[field.name] = `Must be <= ${field.maximum}`;
        continue;
      }
      content[field.name] = num;
      continue;
    }

    // String field
    if (field.minLength !== undefined && raw.length < field.minLength) {
      errors[field.name] = `Minimum length is ${field.minLength}`;
      continue;
    }
    if (field.maxLength !== undefined && raw.length > field.maxLength) {
      errors[field.name] = `Maximum length is ${field.maxLength}`;
      continue;
    }
    if (field.format === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(raw)) {
      errors[field.name] = "Must be a valid email address";
      continue;
    }
    if (field.format === "uri") {
      try {
        new URL(raw);
      } catch {
        errors[field.name] = "Must be a valid URI";
        continue;
      }
    }
    content[field.name] = raw;
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors };
  }
  return { ok: true, content };
}
