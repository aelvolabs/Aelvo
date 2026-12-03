import type { MediaSource, Message, MessagePart } from "../../contracts/messages.js";
import { InvalidRequestError } from "../../errors/sdk-error.js";
import type { GeminiContent, GeminiPart } from "./protocol.js";

export const GEMINI_MAX_INLINE_BYTES = 20 * 1024 * 1024; // 20 MiB documented inline limit

const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/heic",
  "image/heif",
]);

const ALLOWED_AUDIO_MIMES = new Set([
  "audio/wav",
  "audio/mp3",
  "audio/mpeg",
  "audio/aiff",
  "audio/aac",
  "audio/ogg",
  "audio/flac",
  "audio/pcm",
]);

function validateInlineBytes(base64Length: number, label: string): void {
  const approxBytes = Math.floor((base64Length * 3) / 4);
  if (approxBytes > GEMINI_MAX_INLINE_BYTES) {
    throw new InvalidRequestError(
      `${label} inline payload exceeds Gemini 20 MiB inline limit (${approxBytes} bytes)`,
      { providerId: "google", stage: "validation" },
    );
  }
}

function toGeminiMediaPart(
  source: MediaSource,
  expectedKind: "image" | "audio" | "file",
): GeminiPart {
  if (source.kind === "bytes") {
    if (source.data.byteLength > GEMINI_MAX_INLINE_BYTES) {
      throw new InvalidRequestError(
        `${expectedKind} binary payload exceeds 20 MiB inline limit`,
        { providerId: "google", stage: "validation" },
      );
    }
    validateMimeType(source.mimeType, expectedKind);
    return {
      inlineData: {
        mimeType: source.mimeType,
        data: Buffer.from(source.data).toString("base64"),
      },
    };
  }

  if (source.kind === "base64") {
    validateMimeType(source.mimeType, expectedKind);
    validateInlineBytes(source.data.length, expectedKind);
    return {
      inlineData: {
        mimeType: source.mimeType,
        data: source.data,
      },
    };
  }

  if (source.kind === "file_id") {
    // Gemini File API references use generativelanguage.googleapis.com URIs
    const fileUri = source.fileId.startsWith("https://")
      ? source.fileId
      : `https://generativelanguage.googleapis.com/v1beta/${source.fileId.replace(/^\/+/, "")}`;
    return {
      fileData: {
        fileUri,
        ...(source.mimeType === undefined ? {} : { mimeType: source.mimeType }),
      },
    };
  }

  // source.kind === "uri": only permit Google File API URIs; reject arbitrary external URLs
  // rather than fetching them automatically.
  if (
    source.uri.startsWith("https://generativelanguage.googleapis.com/") ||
    source.uri.startsWith("gs://")
  ) {
    return {
      fileData: {
        fileUri: source.uri,
        ...(source.mimeType === undefined ? {} : { mimeType: source.mimeType }),
      },
    };
  }

  throw new InvalidRequestError(
    `Arbitrary external ${expectedKind} URI "${source.uri}" is not supported directly by Gemini REST; supply inline bytes/base64 or a Gemini File API URI`,
    { providerId: "google", stage: "validation" },
  );
}

function validateMimeType(mimeType: string, kind: "image" | "audio" | "file"): void {
  const lower = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (lower.length === 0) {
    throw new InvalidRequestError(`Missing MIME type for ${kind} part`, {
      providerId: "google",
      stage: "validation",
    });
  }
  if (kind === "image" && !ALLOWED_IMAGE_MIMES.has(lower)) {
    throw new InvalidRequestError(`Unsupported Gemini image MIME type "${mimeType}"`, {
      providerId: "google",
      stage: "validation",
    });
  }
  if (kind === "audio" && !ALLOWED_AUDIO_MIMES.has(lower)) {
    throw new InvalidRequestError(`Unsupported Gemini audio MIME type "${mimeType}"`, {
      providerId: "google",
      stage: "validation",
    });
  }
}

function partToGemini(part: MessagePart): GeminiPart {
  switch (part.type) {
    case "text":
      return {
        text: part.text,
        ...(typeof part.providerMetadata?.["thoughtSignature"] === "string"
          ? { thoughtSignature: part.providerMetadata["thoughtSignature"] }
          : {}),
      };
    case "thinking":
      return {
        thought: true,
        text: part.text,
        ...(part.signature === undefined ? {} : { thoughtSignature: part.signature }),
      };
    case "image":
      return toGeminiMediaPart(part.source, "image");
    case "audio":
      return toGeminiMediaPart(part.source, "audio");
    case "file":
      return toGeminiMediaPart(part.source, "file");
    case "binary":
      if (part.data.byteLength > GEMINI_MAX_INLINE_BYTES) {
        throw new InvalidRequestError("Binary payload exceeds 20 MiB inline limit", {
          providerId: "google",
          stage: "validation",
        });
      }
      return {
        inlineData: {
          mimeType: part.mimeType,
          data: Buffer.from(part.data).toString("base64"),
        },
      };
    case "video":
      return toGeminiMediaPart(part.source, "file");
    case "tool_call": {
      const thoughtSignature =
        typeof part.call.providerMetadata?.["thoughtSignature"] === "string"
          ? part.call.providerMetadata["thoughtSignature"]
          : undefined;
      return {
        functionCall: {
          ...(part.call.providerMetadata?.["syntheticId"] === true ? {} : { id: part.call.id }),
          name: part.call.name,
          args: part.call.arguments,
        },
        ...(thoughtSignature === undefined ? {} : { thoughtSignature }),
      };
    }
    case "tool_result": {
      const rawContent = part.response.content;
      const responseObj: Record<string, unknown> =
        typeof rawContent === "string"
          ? { result: rawContent }
          : Array.isArray(rawContent)
            ? { result: rawContent }
            : (rawContent as Record<string, unknown>);
      return {
        functionResponse: {
          ...(part.response.callId.startsWith("synthetic_") ? {} : { id: part.response.callId }),
          name: part.response.name,
          response: part.response.isError
            ? { error: responseObj }
            : responseObj,
        },
      };
    }
  }
}

export function translateMessagesToGemini(
  messages: readonly Message[],
  explicitSystem?: string,
): {
  readonly systemInstruction?: { readonly role: "user"; readonly parts: Array<{ readonly text: string }> };
  readonly contents: GeminiContent[];
} {
  const systemTexts: string[] = [];
  if (explicitSystem !== undefined && explicitSystem.trim().length > 0) {
    systemTexts.push(explicitSystem);
  }

  const contents: GeminiContent[] = [];

  for (const msg of messages) {
    if (msg.role === "system") {
      for (const part of msg.content) {
        if (part.type === "text") {
          systemTexts.push(part.text);
        } else {
          throw new InvalidRequestError(
            `System messages only support text parts in Gemini; received "${part.type}"`,
            { providerId: "google", stage: "validation" },
          );
        }
      }
      continue;
    }

    const geminiRole: "user" | "model" = msg.role === "assistant" ? "model" : "user";
    const parts = msg.content.map(partToGemini);
    if (parts.length === 0) {
      throw new InvalidRequestError("Message must contain at least one content part", {
        providerId: "google",
        stage: "validation",
      });
    }

    // Merge consecutive tool responses into the same user turn if needed, preserving exact order
    const prev = contents[contents.length - 1];
    if (msg.role === "tool" && prev !== undefined && prev.role === "user" && prev.parts.every((p) => p.functionResponse !== undefined)) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role: geminiRole, parts });
    }
  }

  if (contents.length === 0) {
    throw new InvalidRequestError("At least one non-system message is required for Gemini", {
      providerId: "google",
      stage: "validation",
    });
  }

  const joinedSystem = systemTexts.join("\n\n").trim();
  return {
    ...(joinedSystem.length === 0
      ? {}
      : { systemInstruction: { role: "user" as const, parts: [{ text: joinedSystem }] } }),
    contents,
  };
}
