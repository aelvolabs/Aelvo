import { createHash } from "node:crypto";

const MAX_SCHEMA_BYTES = 65_536;
const MAX_SCHEMA_DEPTH = 8;

export interface SchemaValidationIssue {
  readonly path: string;
  readonly message: string;
}

export function hashToolSchema(
  toolName: string,
  inputSchema: Record<string, unknown>,
  description = "",
): string {
  return createHash("sha256")
    .update(JSON.stringify({ toolName, description, inputSchema }))
    .digest("hex")
    .slice(0, 16);
}

function inspectSchemaNode(
  node: unknown,
  path: string,
  depth: number,
  issues: SchemaValidationIssue[],
): void {
  if (depth > MAX_SCHEMA_DEPTH) {
    issues.push({ path, message: `Schema depth exceeds maximum ${MAX_SCHEMA_DEPTH}` });
    return;
  }
  if (node === null || typeof node !== "object" || Array.isArray(node)) {
    return;
  }
  const obj = node as Record<string, unknown>;
  if (typeof obj["$ref"] === "string") {
    const ref = obj["$ref"];
    if (/^https?:\/\//i.test(ref)) {
      issues.push({ path, message: `Remote $ref (${ref}) is forbidden for security` });
    }
  }
  if (obj["properties"] && typeof obj["properties"] === "object" && !Array.isArray(obj["properties"])) {
    for (const [k, v] of Object.entries(obj["properties"] as Record<string, unknown>)) {
      inspectSchemaNode(v, `${path}.properties.${k}`, depth + 1, issues);
    }
  }
  if (obj["items"]) {
    inspectSchemaNode(obj["items"], `${path}.items`, depth + 1, issues);
  }
  for (const key of ["anyOf", "oneOf", "allOf"] as const) {
    if (Array.isArray(obj[key])) {
      (obj[key] as unknown[]).forEach((branch, idx) =>
        inspectSchemaNode(branch, `${path}.${key}[${idx}]`, depth + 1, issues),
      );
    }
  }
}

export function validateMcpJsonSchema(schema: Record<string, unknown>): {
  readonly valid: boolean;
  readonly issues: readonly SchemaValidationIssue[];
} {
  const serialized = JSON.stringify(schema);
  if (Buffer.byteLength(serialized, "utf8") > MAX_SCHEMA_BYTES) {
    return {
      valid: false,
      issues: [{ path: "$", message: `Schema exceeds max ${MAX_SCHEMA_BYTES} bytes` }],
    };
  }
  const issues: SchemaValidationIssue[] = [];
  inspectSchemaNode(schema, "$", 0, issues);
  return { valid: issues.length === 0, issues };
}

function checkType(val: unknown, expectedType: string): boolean {
  switch (expectedType) {
    case "string":
      return typeof val === "string";
    case "number":
      return typeof val === "number" && Number.isFinite(val);
    case "integer":
      return typeof val === "number" && Number.isInteger(val);
    case "boolean":
      return typeof val === "boolean";
    case "array":
      return Array.isArray(val);
    case "object":
      return val !== null && typeof val === "object" && !Array.isArray(val);
    case "null":
      return val === null;
    default:
      return true;
  }
}

function validateValue(
  value: unknown,
  schema: Record<string, unknown>,
  path: string,
  depth: number,
  issues: SchemaValidationIssue[],
): void {
  if (depth > MAX_SCHEMA_DEPTH) return;

  if (Array.isArray(schema["enum"])) {
    if (!(schema["enum"] as unknown[]).some((e) => e === value)) {
      issues.push({ path, message: `Value must be one of enum [${(schema["enum"] as unknown[]).join(", ")}]` });
      return;
    }
  }

  const schemaType = schema["type"];
  if (typeof schemaType === "string") {
    if (!checkType(value, schemaType)) {
      issues.push({ path, message: `Expected ${schemaType}, received ${Array.isArray(value) ? "array" : typeof value}` });
      return;
    }
  } else if (Array.isArray(schemaType)) {
    const ok = (schemaType as unknown[]).some((t) => typeof t === "string" && checkType(value, t));
    if (!ok) {
      issues.push({ path, message: `Expected one of [${schemaType.join(", ")}]` });
      return;
    }
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const required = Array.isArray(schema["required"]) ? (schema["required"] as string[]) : [];
    for (const reqKey of required) {
      if (!(reqKey in obj) || obj[reqKey] === undefined) {
        issues.push({ path: `${path}.${reqKey}`, message: `Missing required property "${reqKey}"` });
      }
    }
    const props =
      schema["properties"] && typeof schema["properties"] === "object"
        ? (schema["properties"] as Record<string, Record<string, unknown>>)
        : undefined;
    if (props) {
      for (const [k, v] of Object.entries(obj)) {
        if (props[k]) {
          validateValue(v, props[k]!, `${path}.${k}`, depth + 1, issues);
        } else if (schema["additionalProperties"] === false) {
          issues.push({ path: `${path}.${k}`, message: `Unexpected additional property "${k}"` });
        }
      }
    }
  } else if (Array.isArray(value) && schema["items"] && typeof schema["items"] === "object") {
    const itemSchema = schema["items"] as Record<string, unknown>;
    value.forEach((item, idx) => validateValue(item, itemSchema, `${path}[${idx}]`, depth + 1, issues));
  }
}

export function validateArgsAgainstJsonSchema(
  args: Record<string, unknown>,
  schema: Record<string, unknown>,
): { readonly valid: boolean; readonly issues: readonly SchemaValidationIssue[] } {
  const issues: SchemaValidationIssue[] = [];
  validateValue(args, schema, "$", 0, issues);
  return { valid: issues.length === 0, issues };
}
