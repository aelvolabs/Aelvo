import type { RealtimeSessionConfig } from "../../../contracts/realtime.js";
import { InvalidRequestError, UnsupportedCapabilityError } from "../../../errors/sdk-error.js";

export const OPENAI_REALTIME_MODELS = [
  "gpt-realtime",
  "gpt-realtime-mini",
  "gpt-4o-realtime-preview",
  "gpt-4o-mini-realtime-preview",
] as const;

export const OPENAI_REALTIME_DEFAULT_MODEL = "gpt-realtime";

/**
 * Returns true if the model ID is a dedicated OpenAI Realtime speech-to-speech model.
 * Ordinary text/chat models such as `gpt-4o`, `gpt-4.1`, or `o3` return false.
 */
export function isOpenAIRealtimeModel(modelId: string): boolean {
  const normalized = modelId.trim().toLowerCase();
  if (normalized.length === 0) return false;
  if (normalized === "gpt-realtime" || normalized.startsWith("gpt-realtime-")) return true;
  if (normalized.includes("realtime-preview")) return true;
  return false;
}

/**
 * Validates an OpenAI Realtime session configuration before opening the WebSocket.
 * Rejects non-realtime models unless `allowCustomModel` (or `extensions.allowCustomRealtimeModel`) is enabled
 * for explicitly configured compatible/local realtime endpoints.
 */
export function validateOpenAIRealtimeSessionConfig(
  config: RealtimeSessionConfig,
  options: { readonly providerId?: string; readonly allowCustomModel?: boolean } = {},
): void {
  const providerId = options.providerId ?? "openai";
  const model = config.model.trim();
  if (model.length === 0) {
    throw new InvalidRequestError("Realtime session config requires a non-empty model", {
      providerId,
      stage: "validation",
    });
  }

  const allowCustom =
    options.allowCustomModel === true || config.extensions?.["allowCustomRealtimeModel"] === true;
  if (!allowCustom && !isOpenAIRealtimeModel(model)) {
    throw new UnsupportedCapabilityError(
      `Model "${model}" is not a dedicated OpenAI Realtime model; use gpt-realtime or gpt-4o-realtime-preview`,
      {
        providerId,
        stage: "validation",
        details: { model, supportedModels: OPENAI_REALTIME_MODELS },
      },
    );
  }

  if (config.responseModalities !== undefined) {
    if (config.responseModalities.length === 0) {
      throw new InvalidRequestError("Realtime responseModalities cannot be empty", {
        providerId,
        stage: "validation",
      });
    }
    for (const mod of config.responseModalities) {
      const lower = mod.toLowerCase();
      if (lower !== "text" && lower !== "audio") {
        throw new InvalidRequestError(`Unsupported OpenAI Realtime modality "${mod}"`, {
          providerId,
          stage: "validation",
        });
      }
    }
  }

  if (config.temperature !== undefined) {
    if (!Number.isFinite(config.temperature) || config.temperature < 0.6 || config.temperature > 1.2) {
      throw new InvalidRequestError(
        `OpenAI Realtime temperature must be between 0.6 and 1.2, got ${String(config.temperature)}`,
        { providerId, stage: "validation" },
      );
    }
  }

  if (config.maxOutputTokens !== undefined) {
    if (!Number.isInteger(config.maxOutputTokens) || config.maxOutputTokens <= 0) {
      throw new InvalidRequestError("Realtime maxOutputTokens must be a positive integer", {
        providerId,
        stage: "validation",
      });
    }
  }

  if (config.speech?.speed !== undefined) {
    if (!Number.isFinite(config.speech.speed) || config.speech.speed < 0.25 || config.speech.speed > 1.5) {
      throw new InvalidRequestError(
        `OpenAI Realtime speech.speed must be between 0.25 and 1.5, got ${String(config.speech.speed)}`,
        { providerId, stage: "validation" },
      );
    }
  }

  if (config.vad?.threshold !== undefined) {
    if (!Number.isFinite(config.vad.threshold) || config.vad.threshold < 0 || config.vad.threshold > 1) {
      throw new InvalidRequestError("Realtime vad.threshold must be between 0 and 1", {
        providerId,
        stage: "validation",
      });
    }
  }
}
