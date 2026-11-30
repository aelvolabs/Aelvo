import { capability, createCapabilities } from "../../../capabilities/matrix.js";
import type { ProviderCapabilities } from "../../../contracts/capabilities.js";
import type { RealtimeSessionConfig } from "../../../contracts/realtime.js";
import { InvalidRequestError, UnsupportedCapabilityError } from "../../../errors/sdk-error.js";
import { normalizeGeminiModelId } from "../protocol.js";

export interface GoogleLiveModelProfile {
  readonly modelId: string;
  readonly nativeAudioOnly: boolean;
  readonly thinking: "supported" | "unsupported" | "unknown";
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
}

const LIVE_MODEL_PROFILES: ReadonlyMap<string, GoogleLiveModelProfile> = new Map([
  [
    "gemini-3.8-live",
    {
      modelId: "gemini-3.8-live",
      nativeAudioOnly: true,
      thinking: "unknown",
      maxInputTokens: 131_072,
      maxOutputTokens: 65_536,
    },
  ],
  [
    "gemini-3.8-live-extended-thinking",
    {
      modelId: "gemini-3.8-live-extended-thinking",
      nativeAudioOnly: true,
      thinking: "supported",
      maxInputTokens: 131_072,
      maxOutputTokens: 65_536,
    },
  ],
  [
    "gemini-3.1-flash-live-preview",
    {
      modelId: "gemini-3.1-flash-live-preview",
      nativeAudioOnly: true,
      thinking: "unknown",
      maxInputTokens: 131_072,
      maxOutputTokens: 65_536,
    },
  ],
  [
    "gemini-2.5-flash-native-audio-latest",
    {
      modelId: "gemini-2.5-flash-native-audio-latest",
      nativeAudioOnly: true,
      thinking: "supported",
      maxInputTokens: 131_072,
      maxOutputTokens: 8_192,
    },
  ],
  [
    "gemini-2.5-flash-native-audio-preview-09-2025",
    {
      modelId: "gemini-2.5-flash-native-audio-preview-09-2025",
      nativeAudioOnly: true,
      thinking: "supported",
      maxInputTokens: 131_072,
      maxOutputTokens: 8_192,
    },
  ],
  [
    "gemini-2.5-flash-native-audio-preview-12-2025",
    {
      modelId: "gemini-2.5-flash-native-audio-preview-12-2025",
      nativeAudioOnly: true,
      thinking: "supported",
      maxInputTokens: 131_072,
      maxOutputTokens: 8_192,
    },
  ],
]);

export function getGoogleLiveProfile(modelId: string): GoogleLiveModelProfile | undefined {
  const normalized = normalizeGeminiModelId(modelId);
  const direct = LIVE_MODEL_PROFILES.get(normalized);
  if (direct !== undefined) return direct;
  if (normalized.includes("native-audio") || normalized.includes("-live")) {
    return {
      modelId: normalized,
      nativeAudioOnly: normalized.includes("native-audio") || normalized.includes("3.8-live") || normalized.includes("3.1-flash-live"),
      thinking: normalized.includes("extended-thinking") ? "supported" : "unknown",
      maxInputTokens: 131_072,
      maxOutputTokens: 65_536,
    };
  }
  return undefined;
}

export function getGoogleLiveCapabilities(modelId: string): ProviderCapabilities {
  const profile = getGoogleLiveProfile(modelId);
  if (profile === undefined) {
    return createCapabilities(
      {
        realtimeSessions: capability("unsupported", "declared", "Model is not a Gemini Live model"),
        audioOutput: capability("unsupported", "declared"),
      },
      "unknown",
      "declared",
    );
  }
  return createCapabilities(
    {
      textGeneration: capability("supported", "documented"),
      streaming: capability("supported", "documented"),
      functionCalling: capability("supported", "documented"),
      parallelFunctionCalling: capability("supported", "documented"),
      structuredOutputs: capability("unsupported", "documented", "Gemini Live uses tool/audio modalities"),
      embeddings: capability("unsupported", "documented"),
      reasoning:
        profile.thinking === "supported"
          ? capability("supported", "discovered")
          : capability(profile.thinking, "documented"),
      imageInput: capability("supported", "documented"),
      audioInput: capability("supported", "documented"),
      audioOutput: capability("supported", "documented"),
      videoInput: capability("supported", "documented"),
      realtimeSessions: capability("supported", "documented"),
      sessionResumption: capability("supported", "documented"),
      inputTranscription: capability("supported", "documented"),
      outputTranscription: capability("supported", "documented"),
      activityDetection: capability("supported", "documented"),
      interruption: capability("supported", "documented"),
      contextCompression: capability("supported", "documented"),
      localInference: capability("unsupported", "documented"),
      limits: {
        maxInputTokens: profile.maxInputTokens,
        maxOutputTokens: profile.maxOutputTokens,
      },
    },
    "unknown",
    "documented",
  );
}

export function validateGoogleLiveSessionConfig(config: RealtimeSessionConfig): void {
  const modelId = normalizeGeminiModelId(config.model);
  if (modelId.length === 0) {
    throw new InvalidRequestError("Gemini Live model identifier must not be empty", {
      providerId: "google",
      stage: "validation",
    });
  }

  const profile = getGoogleLiveProfile(modelId);
  if (profile === undefined) {
    throw new UnsupportedCapabilityError(
      `Model "${modelId}" does not support native Gemini Live WebSocket sessions; use a dedicated Live model such as gemini-3.8-live`,
      { providerId: "google", details: { modelId, capability: "realtimeSessions" } },
    );
  }

  const modalities = (config.responseModalities ?? ["AUDIO"]).map((m) => m.toUpperCase());
  if (modalities.length === 0) {
    throw new InvalidRequestError("RealtimeSessionConfig.responseModalities must not be empty", {
      providerId: "google",
      stage: "validation",
    });
  }
  if (profile.nativeAudioOnly && !modalities.includes("AUDIO")) {
    throw new UnsupportedCapabilityError(
      `Native-audio Live model "${modelId}" requires AUDIO response modality and does not support TEXT-only output`,
      { providerId: "google", details: { modelId, responseModalities: modalities } },
    );
  }

  if (config.reasoning !== undefined && profile.thinking === "unsupported") {
    throw new UnsupportedCapabilityError(
      `Gemini Live model "${modelId}" does not support thinkingConfig`,
      { providerId: "google", details: { modelId, capability: "reasoning" } },
    );
  }

  if (config.contextCompression !== undefined) {
    const { triggerTokens, targetTokens } = config.contextCompression;
    if (triggerTokens !== undefined && (triggerTokens < 5_000 || triggerTokens > 128_000)) {
      throw new InvalidRequestError(
        "Gemini Live contextCompression.triggerTokens must be between 5,000 and 128,000",
        { providerId: "google", stage: "validation" },
      );
    }
    if (
      targetTokens !== undefined &&
      (targetTokens < 0 ||
        targetTokens > 128_000 ||
        (triggerTokens !== undefined && targetTokens >= triggerTokens))
    ) {
      throw new InvalidRequestError(
        "Gemini Live contextCompression.targetTokens must be in 0..128,000 and below triggerTokens",
        { providerId: "google", stage: "validation" },
      );
    }
  }
}
