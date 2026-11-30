import type { Message, MessagePart } from "../../contracts/messages.js";
import { InvalidRequestError } from "../../errors/sdk-error.js";
import type { AnthropicContentBlock, AnthropicMessageWire } from "./protocol.js";

const ANTHROPIC_MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const ALLOWED_IMAGE_MIMES = new Set(["image/jpeg", "image/png", "image/gif", "image/webp"]);

function translateUserPart(part: MessagePart): AnthropicContentBlock {
  switch (part.type) {
    case "text":
      return { type: "text", text: part.text };
    case "image": {
      if (part.source.kind === "bytes") {
        if (part.source.data.byteLength > ANTHROPIC_MAX_IMAGE_BYTES) {
          throw new InvalidRequestError("Anthropic inline image exceeds 5 MiB limit", {
            providerId: "anthropic",
            stage: "validation",
          });
        }
        const mime = part.source.mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
        if (!ALLOWED_IMAGE_MIMES.has(mime)) {
          throw new InvalidRequestError(`Unsupported Anthropic image MIME type "${part.source.mimeType}"`, {
            providerId: "anthropic",
            stage: "validation",
          });
        }
        return {
          type: "image",
          source: {
            type: "base64",
            media_type: mime,
            data: Buffer.from(part.source.data).toString("base64"),
          },
        };
      }
      if (part.source.kind === "base64") {
        const mime = part.source.mimeType.toLowerCase().split(";")[0]?.trim() ?? "";
        if (!ALLOWED_IMAGE_MIMES.has(mime)) {
          throw new InvalidRequestError(`Unsupported Anthropic image MIME type "${part.source.mimeType}"`, {
            providerId: "anthropic",
            stage: "validation",
          });
        }
        return {
          type: "image",
          source: { type: "base64", media_type: mime, data: part.source.data },
        };
      }
      if (part.source.kind === "uri") {
        if (!part.source.uri.startsWith("https://")) {
          throw new InvalidRequestError("Anthropic image URI must use https://", {
            providerId: "anthropic",
            stage: "validation",
          });
        }
        return { type: "image", source: { type: "url", url: part.source.uri } };
      }
      throw new InvalidRequestError(
        `Unsupported image source kind "${part.source.kind}" for Anthropic Messages`,
        { providerId: "anthropic", stage: "validation" },
      );
    }
    case "tool_result": {
      const raw = part.response.content;
      const content =
        typeof raw === "string"
          ? raw
          : Array.isArray(raw)
            ? raw.map((p) => ({ type: "text", text: p.type === "text" ? p.text : JSON.stringify(p) }))
            : JSON.stringify(raw);
      return {
        type: "tool_result",
        tool_use_id: part.response.callId,
        content,
        ...(part.response.isError === undefined ? {} : { is_error: part.response.isError }),
      };
    }
    default:
      throw new InvalidRequestError(
        `Content part type "${part.type}" is not supported in Anthropic user messages`,
        { providerId: "anthropic", stage: "validation" },
      );
  }
}

export function translateMessagesToAnthropic(
  messages: readonly Message[],
  systemInstruction: string | undefined,
): { readonly system?: string; readonly messages: AnthropicMessageWire[] } {
  const sysParts: string[] = [];
  if (systemInstruction !== undefined && systemInstruction.trim().length > 0) {
    sysParts.push(systemInstruction);
  }

  const out: Array<{ role: "user" | "assistant"; content: AnthropicContentBlock[] }> = [];
  const pushBlocks = (role: "user" | "assistant", blocks: AnthropicContentBlock[]): void => {
    if (blocks.length === 0) return;
    const prev = out[out.length - 1];
    if (prev !== undefined && prev.role === role) {
      prev.content.push(...blocks);
    } else {
      out.push({ role, content: [...blocks] });
    }
  };

  for (const msg of messages) {
    if (msg.role === "system") {
      const text = msg.content
        .filter((p) => p.type === "text")
        .map((p) => (p.type === "text" ? p.text : ""))
        .join("\n");
      if (text.length > 0) sysParts.push(text);
      continue;
    }

    if (msg.role === "user" || msg.role === "tool") {
      const blocks = msg.content.map((p) => translateUserPart(p));
      pushBlocks("user", blocks);
      continue;
    }

    if (msg.role === "assistant") {
      const blocks: AnthropicContentBlock[] = [];
      for (const part of msg.content) {
        if (part.type === "thinking") {
          if (part.redacted === true) {
            blocks.push({
              type: "redacted_thinking",
              data: part.signature ?? part.text,
            });
          } else {
            blocks.push({
              type: "thinking",
              thinking: part.text,
              ...(part.signature === undefined ? {} : { signature: part.signature }),
            });
          }
        } else if (part.type === "text") {
          if (part.text.length > 0) blocks.push({ type: "text", text: part.text });
        } else if (part.type === "tool_call") {
          blocks.push({
            type: "tool_use",
            id: part.call.id,
            name: part.call.name,
            input: part.call.arguments,
          });
        }
      }
      pushBlocks("assistant", blocks);
    }
  }

  const system = sysParts.length > 0 ? sysParts.join("\n\n") : undefined;
  return {
    ...(system === undefined ? {} : { system }),
    messages: out,
  };
}
