import type { Message, MessagePart } from "../../../contracts/messages.js";
import { InvalidRequestError } from "../../../errors/sdk-error.js";
import type { OpenAIChatMessageWire } from "../protocol.js";

const MAX_INLINE_IMAGE_BYTES = 20 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
]);

export interface OpenAIMessageTranslationOptions {
  readonly providerId: string;
  readonly supportsDeveloperRole: boolean;
  readonly supportsImageDetail: boolean;
  readonly preserveReasoningContent: boolean;
}

function toDataUrl(mimeType: string, base64Data: string, providerId: string): string {
  const lower = mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
  if (!ALLOWED_IMAGE_MIMES.has(lower)) {
    throw new InvalidRequestError(`Unsupported image MIME type "${mimeType}"`, {
      providerId,
      stage: "validation",
    });
  }
  return `data:${lower};base64,${base64Data}`;
}

function translateUserContentPart(
  part: MessagePart,
  opts: OpenAIMessageTranslationOptions,
): Record<string, unknown> {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "image": {
      let url: string;
      if (part.source.kind === "bytes") {
        if (part.source.data.byteLength > MAX_INLINE_IMAGE_BYTES) {
          throw new InvalidRequestError("Inline image exceeds 20 MiB limit", {
            providerId: opts.providerId,
            stage: "validation",
          });
        }
        url = toDataUrl(
          part.source.mimeType,
          Buffer.from(part.source.data).toString("base64"),
          opts.providerId,
        );
      } else if (part.source.kind === "base64") {
        url = toDataUrl(part.source.mimeType, part.source.data, opts.providerId);
      } else if (part.source.kind === "uri") {
        if (!part.source.uri.startsWith("https://") && !part.source.uri.startsWith("data:image/")) {
          throw new InvalidRequestError(
            "Image URI must use https:// or data:image/ scheme",
            { providerId: opts.providerId, stage: "validation" },
          );
        }
        url = part.source.uri;
      } else {
        throw new InvalidRequestError(
          `Image source kind "${part.source.kind}" is not supported in Chat Completions`,
          { providerId: opts.providerId, stage: "validation" },
        );
      }
      return {
        type: "image_url",
        image_url: {
          url,
          ...(opts.supportsImageDetail && part.detail !== undefined ? { detail: part.detail } : {}),
        },
      };
    }
    default:
      throw new InvalidRequestError(
        `Content part type "${part.type}" is not supported for user messages in Chat Completions`,
        { providerId: opts.providerId, stage: "validation" },
      );
  }
}

export function translateMessagesToOpenAIChat(
  messages: readonly Message[],
  systemInstruction: string | undefined,
  opts: OpenAIMessageTranslationOptions,
): OpenAIChatMessageWire[] {
  const out: OpenAIChatMessageWire[] = [];

  if (systemInstruction !== undefined && systemInstruction.trim().length > 0) {
    out.push({
      role: opts.supportsDeveloperRole ? "developer" : "system",
      content: systemInstruction,
    });
  }

  for (const msg of messages) {
    if (msg.role === "system") {
      const text = msg.content
        .filter((p) => p.type === "text")
        .map((p) => (p.type === "text" ? p.text : ""))
        .join("\n");
      if (text.length > 0) {
        out.push({
          role: opts.supportsDeveloperRole && msg.metadata?.["developer"] === true ? "developer" : "system",
          content: text,
          ...(msg.name === undefined ? {} : { name: msg.name }),
        });
      }
      continue;
    }

    if (msg.role === "user") {
      const hasOnlyText = msg.content.every((p) => p.type === "text");
      if (hasOnlyText) {
        out.push({
          role: "user",
          content: msg.content.map((p) => (p.type === "text" ? p.text : "")).join(""),
          ...(msg.name === undefined ? {} : { name: msg.name }),
        });
      } else {
        out.push({
          role: "user",
          content: msg.content.map((p) => translateUserContentPart(p, opts)),
          ...(msg.name === undefined ? {} : { name: msg.name }),
        });
      }
      continue;
    }

    if (msg.role === "assistant") {
      const textParts: string[] = [];
      const thinkingParts: string[] = [];
      const toolCalls: Array<{
        readonly id: string;
        readonly type: "function";
        readonly function: { readonly name: string; readonly arguments: string };
      }> = [];

      for (const part of msg.content) {
        if (part.type === "text") textParts.push(part.text);
        else if (part.type === "thinking") thinkingParts.push(part.text);
        else if (part.type === "tool_call") {
          toolCalls.push({
            id: part.call.id,
            type: "function",
            function: {
              name: part.call.name,
              arguments: part.call.rawArguments ?? JSON.stringify(part.call.arguments),
            },
          });
        }
      }

      const reasoningText =
        typeof msg.metadata?.["reasoning_content"] === "string"
          ? msg.metadata["reasoning_content"]
          : thinkingParts.length > 0
            ? thinkingParts.join("")
            : undefined;

      out.push({
        role: "assistant",
        content: textParts.length > 0 ? textParts.join("") : null,
        ...(toolCalls.length === 0 ? {} : { tool_calls: toolCalls }),
        ...(opts.preserveReasoningContent && reasoningText !== undefined
          ? { reasoning_content: reasoningText }
          : {}),
        ...(msg.name === undefined ? {} : { name: msg.name }),
      });
      continue;
    }

    if (msg.role === "tool") {
      for (const part of msg.content) {
        if (part.type !== "tool_result") continue;
        const raw = part.response.content;
        const contentStr =
          typeof raw === "string"
            ? raw
            : JSON.stringify(part.response.isError ? { error: raw } : raw);
        out.push({
          role: "tool",
          tool_call_id: part.response.callId,
          content: contentStr,
        });
      }
    }
  }

  return out;
}
