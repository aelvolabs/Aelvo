import type {
  FinishReason,
  InferenceRequest,
  InferenceResponse,
  UsageMetadata,
} from "../../contracts/inference.js";
import type { MessagePart, ToolCall } from "../../contracts/messages.js";
import {
  ContentFilterError,
  InvalidProtocolResponseError,
  InvalidRequestError,
  UnsupportedCapabilityError,
} from "../../errors/sdk-error.js";
import { getGoogleCapabilities, supportsGoogleSearchGrounding } from "./capabilities.js";
import { extractGoogleGroundingMetadata } from "./grounding.js";
import { translateMessagesToGemini } from "./messages.js";
import {
  normalizeGeminiModelId,
  type GeminiCandidate,
  type GeminiGenerateContentRequest,
  type GeminiGenerateContentResponse,
  type GeminiGenerationConfig,
  type GeminiSafetySetting,
  type GeminiThinkingConfig,
  type GeminiTool,
  type GeminiUsageMetadata,
} from "./protocol.js";
import { sanitizeGeminiSchema, toGeminiFunctionDeclarations } from "./schema.js";

export type GoogleStructuredValidator = (value: unknown) => {
  readonly valid: boolean;
  readonly reason?: string;
};

function mapThinkingLevel(
  effort: "minimal" | "low" | "medium" | "high" | undefined,
): GeminiThinkingConfig["thinkingLevel"] | undefined {
  switch (effort) {
    case undefined:
      return undefined;
    case "minimal":
      return "MINIMAL";
    case "low":
      return "LOW";
    case "medium":
      return "MEDIUM";
    case "high":
      return "HIGH";
  }
}

export function mapGeminiFinishReason(raw: string | undefined): FinishReason {
  switch (raw) {
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "content_filter";
    case undefined:
      return "unknown";
    default:
      return "unknown";
  }
}

export function mapGeminiUsage(raw: GeminiUsageMetadata | undefined): UsageMetadata | undefined {
  if (raw === undefined) return undefined;
  return {
    ...(raw.promptTokenCount === undefined ? {} : { inputTokens: raw.promptTokenCount }),
    ...(raw.candidatesTokenCount === undefined ? {} : { outputTokens: raw.candidatesTokenCount }),
    ...(raw.totalTokenCount === undefined ? {} : { totalTokens: raw.totalTokenCount }),
    ...(raw.thoughtsTokenCount === undefined ? {} : { reasoningTokens: raw.thoughtsTokenCount }),
    ...(raw.cachedContentTokenCount === undefined ? {} : { cachedInputTokens: raw.cachedContentTokenCount }),
  };
}

export function buildGeminiRequestBody(
  request: InferenceRequest,
): { readonly modelId: string; readonly body: GeminiGenerateContentRequest } {
  const rawModel = typeof request.model === "string" ? request.model : request.model.modelId;
  const modelId = normalizeGeminiModelId(rawModel);
  const caps = getGoogleCapabilities(modelId);

  if (caps.textGeneration.support === "unsupported") {
    throw new UnsupportedCapabilityError(
      `Gemini model "${modelId}" does not support text generation`,
      { providerId: "google", details: { modelId } },
    );
  }

  const { systemInstruction, contents } = translateMessagesToGemini(
    request.messages,
    request.systemInstruction,
  );

  const extensions = request.options?.extensions ?? {};
  const googleSearchEnabled = extensions["googleSearch"] === true;

  if (googleSearchEnabled && !supportsGoogleSearchGrounding(modelId)) {
    throw new UnsupportedCapabilityError(
      `Gemini model "${modelId}" does not support Google Search Grounding`,
      { providerId: "google", details: { modelId, capability: "googleSearch" } },
    );
  }

  if (googleSearchEnabled && request.tools !== undefined && request.tools.length > 0) {
    throw new InvalidRequestError(
      "Google Search Grounding cannot be silently combined with custom function declarations in the same request",
      { providerId: "google", stage: "validation" },
    );
  }

  const generationConfig: GeminiGenerationConfig = {};
  const opts = request.options;
  if (opts?.temperature !== undefined) generationConfig.temperature = opts.temperature;
  if (opts?.topP !== undefined) generationConfig.topP = opts.topP;
  if (opts?.topK !== undefined) generationConfig.topK = opts.topK;
  if (opts?.maxOutputTokens !== undefined) generationConfig.maxOutputTokens = opts.maxOutputTokens;
  if (opts?.stopSequences !== undefined) generationConfig.stopSequences = [...opts.stopSequences];
  if (opts?.seed !== undefined) generationConfig.seed = opts.seed;
  if (typeof extensions["candidateCount"] === "number") {
    generationConfig.candidateCount = extensions["candidateCount"];
  }
  if (Array.isArray(extensions["responseModalities"])) {
    generationConfig.responseModalities = extensions["responseModalities"].map(String);
  }

  if (opts?.reasoning !== undefined) {
    if (caps.reasoning.support === "unsupported") {
      throw new UnsupportedCapabilityError(
        `Model "${modelId}" does not support thinkingConfig`,
        { providerId: "google", details: { modelId, capability: "reasoning" } },
      );
    }
    const level = mapThinkingLevel(opts.reasoning.effort);
    const tc: GeminiThinkingConfig = {
      ...(opts.reasoning.budgetTokens === undefined ? {} : { thinkingBudget: opts.reasoning.budgetTokens }),
      ...(level === undefined ? {} : { thinkingLevel: level }),
      ...(opts.reasoning.includeThoughts === undefined ? {} : { includeThoughts: opts.reasoning.includeThoughts }),
    };
    if (Object.keys(tc).length > 0) {
      generationConfig.thinkingConfig = tc;
    }
  }

  if (opts?.structuredOutput !== undefined) {
    if (caps.structuredOutputs.support === "unsupported") {
      throw new UnsupportedCapabilityError(
        `Model "${modelId}" does not support structured outputs`,
        { providerId: "google", details: { modelId } },
      );
    }
    generationConfig.responseMimeType = "application/json";
    if (opts.structuredOutput.mode === "json_schema") {
      if (opts.structuredOutput.schema === undefined) {
        throw new InvalidRequestError("structuredOutput.schema is required when mode is json_schema", {
          providerId: "google",
          stage: "validation",
        });
      }
      generationConfig.responseSchema = sanitizeGeminiSchema(
        opts.structuredOutput.schema,
        "structuredOutput.schema",
      );
    }
  }

  const tools: GeminiTool[] = [];
  if (request.tools !== undefined && request.tools.length > 0) {
    if (caps.functionCalling.support === "unsupported") {
      throw new UnsupportedCapabilityError(
        `Model "${modelId}" does not support native function calling`,
        { providerId: "google", details: { modelId } },
      );
    }
    tools.push({ functionDeclarations: toGeminiFunctionDeclarations(request.tools) });
  } else if (googleSearchEnabled) {
    tools.push({ googleSearch: {} });
  }

  let toolConfig: GeminiGenerateContentRequest["toolConfig"];
  if (request.toolChoice !== undefined && tools.length > 0 && !googleSearchEnabled) {
    if (request.toolChoice === "auto") {
      toolConfig = { functionCallingConfig: { mode: "AUTO" } };
    } else if (request.toolChoice === "none") {
      toolConfig = { functionCallingConfig: { mode: "NONE" } };
    } else if (request.toolChoice === "required") {
      toolConfig = { functionCallingConfig: { mode: "ANY" } };
    } else {
      toolConfig = {
        functionCallingConfig: {
          mode: "ANY",
          allowedFunctionNames: [request.toolChoice.name],
        },
      };
    }
  }

  const body: GeminiGenerateContentRequest = {
    contents,
    ...(systemInstruction === undefined
      ? {}
      : {
          systemInstruction: {
            role: "user",
            parts: systemInstruction.parts.map((p) => ({ text: p.text })),
          },
        }),
    ...(tools.length === 0 ? {} : { tools }),
    ...(toolConfig === undefined ? {} : { toolConfig }),
    ...(Array.isArray(extensions["safetySettings"])
      ? { safetySettings: extensions["safetySettings"] as GeminiSafetySetting[] }
      : {}),
    ...(Object.keys(generationConfig).length === 0 ? {} : { generationConfig }),
  };

  return { modelId, body };
}

export function extractPartsFromCandidate(
  candidate: GeminiCandidate,
  syntheticCounter: { value: number },
): {
  readonly text: string;
  readonly parts: MessagePart[];
  readonly toolCalls: ToolCall[];
} {
  const rawParts = candidate.content?.parts ?? [];
  const parts: MessagePart[] = [];
  const toolCalls: ToolCall[] = [];
  let text = "";

  for (const part of rawParts) {
    if (part.thought === true) {
      parts.push({
        type: "thinking",
        text: typeof part.text === "string" ? part.text : "",
        ...(part.thoughtSignature === undefined ? {} : { signature: part.thoughtSignature }),
      });
      continue;
    }

    if (typeof part.text === "string") {
      text += part.text;
      parts.push({
        type: "text",
        text: part.text,
        ...(part.thoughtSignature === undefined
          ? {}
          : { providerMetadata: { thoughtSignature: part.thoughtSignature } }),
      });
    }

    if (part.functionCall !== undefined) {
      const hasProviderId = typeof part.functionCall.id === "string" && part.functionCall.id.length > 0;
      const callId = hasProviderId
        ? part.functionCall.id!
        : `synthetic_fc_${++syntheticCounter.value}`;
      const call: ToolCall = {
        id: callId,
        name: part.functionCall.name,
        arguments: part.functionCall.args ?? {},
        providerMetadata: {
          ...(hasProviderId ? {} : { syntheticId: true }),
          ...(part.thoughtSignature === undefined ? {} : { thoughtSignature: part.thoughtSignature }),
        },
      };
      toolCalls.push(call);
      parts.push({ type: "tool_call", call });
    }
  }

  return { text, parts, toolCalls };
}

export function parseGeminiGenerateResponse(
  raw: GeminiGenerateContentResponse,
  modelId: string,
  requestId?: string,
  structuredValidator?: GoogleStructuredValidator,
  structuredMode?: "json_object" | "json_schema",
): InferenceResponse {
  if (raw.promptFeedback?.blockReason !== undefined) {
    throw new ContentFilterError(
      raw.promptFeedback.blockReasonMessage ??
        `Gemini prompt blocked: ${raw.promptFeedback.blockReason}`,
      {
        providerId: "google",
        ...(requestId === undefined ? {} : { requestId }),
        stage: "response",
        details: { blockReason: raw.promptFeedback.blockReason },
      },
    );
  }

  const candidate = raw.candidates?.[0];
  if (candidate === undefined) {
    throw new InvalidProtocolResponseError("Gemini returned no candidates in response", {
      providerId: "google",
      ...(requestId === undefined ? {} : { requestId }),
      stage: "response",
    });
  }

  const finishReason = mapGeminiFinishReason(candidate.finishReason);
  if (finishReason === "content_filter") {
    throw new ContentFilterError(
      candidate.finishMessage ?? `Gemini output blocked (${candidate.finishReason})`,
      {
        providerId: "google",
        ...(requestId === undefined ? {} : { requestId }),
        stage: "response",
        details: { finishReason: candidate.finishReason },
      },
    );
  }

  const counter = { value: 0 };
  const extracted = extractPartsFromCandidate(candidate, counter);
  if (extracted.text.length === 0 && extracted.toolCalls.length === 0 && extracted.parts.length === 0) {
    throw new InvalidProtocolResponseError("Gemini candidate contained no usable parts", {
      providerId: "google",
      ...(requestId === undefined ? {} : { requestId }),
      stage: "response",
    });
  }

  let structuredJson: unknown;
  if (structuredMode !== undefined) {
    try {
      structuredJson = JSON.parse(extracted.text);
    } catch (cause) {
      throw new InvalidProtocolResponseError(
        `Gemini structured output was not valid JSON: ${cause instanceof Error ? cause.message : String(cause)}`,
        {
          providerId: "google",
          ...(requestId === undefined ? {} : { requestId }),
          stage: "response",
          cause,
        },
      );
    }
    if (structuredValidator !== undefined) {
      const check = structuredValidator(structuredJson);
      if (!check.valid) {
        throw new InvalidProtocolResponseError(
          `Structured output failed local validation: ${check.reason ?? "invalid schema"}`,
          {
            providerId: "google",
            ...(requestId === undefined ? {} : { requestId }),
            stage: "response",
          },
        );
      }
    }
  }

  const grounding = extractGoogleGroundingMetadata(candidate.groundingMetadata);
  const usage = mapGeminiUsage(raw.usageMetadata);
  const effectiveFinish =
    extracted.toolCalls.length > 0 && finishReason === "stop" ? "tool_calls" : finishReason;

  return {
    providerId: "google",
    modelId: raw.modelVersion ?? modelId,
    ...(requestId === undefined && raw.responseId === undefined
      ? {}
      : { requestId: requestId ?? raw.responseId }),
    message: {
      role: "assistant",
      content: extracted.parts,
    },
    text: extracted.text,
    toolCalls: extracted.toolCalls,
    ...(structuredJson === undefined ? {} : { structuredJson }),
    finishReason: effectiveFinish,
    ...(usage === undefined ? {} : { usage }),
    ...(grounding === undefined ? {} : { rawMetadata: { grounding } }),
  };
}
