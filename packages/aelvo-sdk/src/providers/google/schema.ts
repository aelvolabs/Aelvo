import { InvalidRequestError } from "../../errors/sdk-error.js";
import type { ToolDefinition } from "../../contracts/messages.js";
import type { GeminiFunctionDeclaration } from "./protocol.js";

/**
 * Preserved and hardened from AELVO `src/intelligence/providers/google/schema.ts`.
 * Explicitly rejects unsupported JSON Schema constructs instead of silently dropping
 * constraints that alter validation semantics.
 */
const UNSUPPORTED_SCHEMA_KEYWORDS = [
  "patternProperties",
  "dependencies",
  "dependentRequired",
  "dependentSchemas",
  "propertyNames",
  "if",
  "then",
  "else",
  "allOf",
  "oneOf",
  "not",
  "contains",
  "unevaluatedProperties",
  "unevaluatedItems",
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveRef(
  ref: string,
  defs: Record<string, unknown> | undefined,
  location: string,
  seen: Set<string>,
): Record<string, unknown> {
  if (!ref.startsWith("#/$defs/") && !ref.startsWith("#/definitions/")) {
    throw new InvalidRequestError(
      `Unsupported $ref "${ref}" in ${location}; only local #/$defs/ and #/definitions/ are supported`,
      { providerId: "google", stage: "validation" },
    );
  }
  const key = ref.split("/").slice(2).join("/");
  if (seen.has(ref)) {
    throw new InvalidRequestError(
      `Recursive $ref "${ref}" in ${location} is not supported by Gemini schema subset`,
      { providerId: "google", stage: "validation" },
    );
  }
  const target = defs?.[key];
  if (!isRecord(target)) {
    throw new InvalidRequestError(`Unresolvable $ref "${ref}" in ${location}`, {
      providerId: "google",
      stage: "validation",
    });
  }
  const nextSeen = new Set(seen);
  nextSeen.add(ref);
  return sanitizeNode(target, location, defs, nextSeen);
}

function sanitizeNode(
  node: Record<string, unknown>,
  location: string,
  defs: Record<string, unknown> | undefined,
  seenRefs: Set<string>,
): Record<string, unknown> {
  if (typeof node["$ref"] === "string") {
    return resolveRef(node["$ref"], defs, location, seenRefs);
  }

  for (const kw of UNSUPPORTED_SCHEMA_KEYWORDS) {
    if (kw in node) {
      throw new InvalidRequestError(
        `JSON Schema keyword "${kw}" in ${location} is not supported by Gemini schema translation`,
        { providerId: "google", stage: "validation", details: { keyword: kw, location } },
      );
    }
  }

  if (node["additionalProperties"] === true) {
    throw new InvalidRequestError(
      `JSON Schema "additionalProperties: true" in ${location} is not supported by Gemini`,
      { providerId: "google", stage: "validation", details: { location } },
    );
  }

  const out: Record<string, unknown> = {};

  if (typeof node["type"] === "string") {
    out["type"] = node["type"];
  } else if (Array.isArray(node["type"])) {
    const types = node["type"].filter((t): t is string => typeof t === "string");
    if (types.length === 0) {
      throw new InvalidRequestError(`Invalid type array in ${location}`, {
        providerId: "google",
        stage: "validation",
      });
    }
    out["anyOf"] = types.map((t) => ({ type: t }));
  }

  if ("const" in node) {
    out["enum"] = [node["const"]];
  } else if (Array.isArray(node["enum"])) {
    out["enum"] = [...node["enum"]];
  }

  if (typeof node["description"] === "string") out["description"] = node["description"];
  if (typeof node["format"] === "string") out["format"] = node["format"];
  if (typeof node["nullable"] === "boolean") out["nullable"] = node["nullable"];
  if (typeof node["minimum"] === "number") out["minimum"] = node["minimum"];
  if (typeof node["maximum"] === "number") out["maximum"] = node["maximum"];
  if (typeof node["minLength"] === "number") out["minLength"] = node["minLength"];
  if (typeof node["maxLength"] === "number") out["maxLength"] = node["maxLength"];
  if (typeof node["pattern"] === "string") out["pattern"] = node["pattern"];
  if (typeof node["minItems"] === "number") out["minItems"] = node["minItems"];
  if (typeof node["maxItems"] === "number") out["maxItems"] = node["maxItems"];

  if (Array.isArray(node["required"])) {
    out["required"] = node["required"].filter((r): r is string => typeof r === "string");
  }

  if (isRecord(node["properties"])) {
    const cleanProps: Record<string, unknown> = {};
    for (const [propName, propSchema] of Object.entries(node["properties"])) {
      if (!isRecord(propSchema)) {
        throw new InvalidRequestError(`Property "${propName}" in ${location} must be an object schema`, {
          providerId: "google",
          stage: "validation",
        });
      }
      cleanProps[propName] = sanitizeNode(propSchema, `${location}.${propName}`, defs, seenRefs);
    }
    out["properties"] = cleanProps;
  }

  if (isRecord(node["items"])) {
    out["items"] = sanitizeNode(node["items"], `${location}[]`, defs, seenRefs);
  }

  if (Array.isArray(node["anyOf"])) {
    out["anyOf"] = node["anyOf"].map((branch, idx) => {
      if (!isRecord(branch)) {
        throw new InvalidRequestError(`anyOf[${idx}] in ${location} must be an object schema`, {
          providerId: "google",
          stage: "validation",
        });
      }
      return sanitizeNode(branch, `${location}.anyOf[${idx}]`, defs, seenRefs);
    });
  }

  return out;
}

export function sanitizeGeminiSchema(
  schema: Readonly<Record<string, unknown>>,
  location = "schema",
): Record<string, unknown> {
  const defs = isRecord(schema["$defs"])
    ? (schema["$defs"] as Record<string, unknown>)
    : isRecord(schema["definitions"])
      ? (schema["definitions"] as Record<string, unknown>)
      : undefined;
  return sanitizeNode(schema as Record<string, unknown>, location, defs, new Set());
}

export function toGeminiFunctionDeclarations(
  tools: readonly ToolDefinition[],
): GeminiFunctionDeclaration[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    parameters: sanitizeGeminiSchema(tool.parameters, `tool:${tool.name}`),
  }));
}
