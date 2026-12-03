import type { InferenceRequest } from "../contracts/inference.js";
import type { MessagePart } from "../contracts/messages.js";
import { InvalidRequestError } from "../errors/sdk-error.js";

export interface Tokenizer {
  readonly name: string;
  countTokens(text: string): number;
}

export interface ContextBudgetDiagnostic {
  readonly estimatedInputTokens: number;
  readonly reservedOutputTokens: number;
  readonly totalEstimatedTokens: number;
  readonly maxContextTokens: number | undefined;
  readonly maxInputTokens: number | undefined;
  readonly maxOutputTokens: number | undefined;
  readonly availableInputTokens: number | undefined;
  readonly fits: boolean;
  readonly isExact: boolean;
  readonly estimatorName: string;
}

const DEFAULT_TOKENS_PER_IMAGE = 500;
const DEFAULT_TOKENS_PER_AUDIO = 300;
const DEFAULT_TOKENS_PER_VIDEO = 1_500;
const DEFAULT_MESSAGE_OVERHEAD = 8;

/**
 * Estimates tokens using either a consumer-supplied Tokenizer or a UTF-8 aware
 * heuristic (ASCII ~4 chars/token; non-ASCII / Indic / CJK / emoji ~1.2 tokens
 * per UTF-8 byte/char so Telugu, Hindi, and Chinese are not undercounted 8-12x).
 */
function estimateTextTokens(text: string, tokenizer?: Tokenizer): number {
  if (text.length === 0) return 0;
  if (tokenizer !== undefined) return Math.max(0, tokenizer.countTokens(text));

  let asciiCount = 0;
  let nonAsciiCount = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) < 128) {
      asciiCount += 1;
    } else {
      nonAsciiCount += 1;
    }
  }
  return Math.ceil(asciiCount / 4) + Math.ceil(nonAsciiCount * 1.25);
}

function estimatePartTokens(part: MessagePart, tokenizer?: Tokenizer): number {
  switch (part.type) {
    case "text":
    case "thinking":
      return estimateTextTokens(part.text, tokenizer);
    case "tool_call":
      return estimateTextTokens(
        `${part.call.name}${JSON.stringify(part.call.arguments)}`,
        tokenizer,
      );
    case "tool_result":
      if (typeof part.response.content === "string") {
        return estimateTextTokens(part.response.content, tokenizer);
      }
      if (Array.isArray(part.response.content)) {
        let sum = 0;
        for (const sub of part.response.content) {
          sum += estimatePartTokens(sub, tokenizer);
        }
        return sum;
      }
      return estimateTextTokens(JSON.stringify(part.response.content), tokenizer);
    case "image":
      return DEFAULT_TOKENS_PER_IMAGE;
    case "audio":
      return DEFAULT_TOKENS_PER_AUDIO;
    case "video":
      return DEFAULT_TOKENS_PER_VIDEO;
    case "file":
      if (part.source.kind === "bytes") {
        return Math.max(64, Math.ceil(part.source.data.byteLength / 4));
      }
      if (part.source.kind === "base64") {
        return Math.max(64, Math.ceil(part.source.data.length / 4));
      }
      return 256;
    case "binary":
      return Math.max(64, Math.ceil(part.data.byteLength / 4));
    default:
      return 64;
  }
}

/**
 * Estimates input + reserved output context consumption using either a
 * consumer-supplied Tokenizer (`isExact: true`) or explicit UTF-8 aware heuristic
 * estimation (`isExact: false`). Never silently mutates or strips system
 * instructions, tool-call/result pairs, or continuation signatures.
 */
export function evaluateContextBudget(params: {
  readonly request: InferenceRequest;
  readonly maxContextTokens?: number;
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
  readonly defaultReservedOutputTokens?: number;
  readonly tokenizer?: Tokenizer;
}): ContextBudgetDiagnostic {
  const { request, tokenizer } = params;
  let estimatedInput = 0;

  if (request.systemInstruction !== undefined) {
    estimatedInput += estimateTextTokens(request.systemInstruction, tokenizer);
  }
  for (const msg of request.messages) {
    estimatedInput += DEFAULT_MESSAGE_OVERHEAD;
    for (const part of msg.content) {
      estimatedInput += estimatePartTokens(part, tokenizer);
    }
  }
  if (request.tools !== undefined) {
    for (const tool of request.tools) {
      estimatedInput += estimateTextTokens(
        `${tool.name} ${tool.description ?? ""} ${JSON.stringify(tool.parameters ?? {})}`,
        tokenizer,
      );
    }
  }

  const reservedOutputTokens =
    request.options?.maxOutputTokens ?? params.defaultReservedOutputTokens ?? 1_024;
  const totalEstimatedTokens = estimatedInput + reservedOutputTokens;
  const maxCtx = params.maxContextTokens;
  const maxIn = params.maxInputTokens;
  const maxOut = params.maxOutputTokens;
  const availableInputTokens =
    maxCtx === undefined ? maxIn : Math.max(0, maxCtx - reservedOutputTokens);

  const fitsContext = maxCtx === undefined || totalEstimatedTokens <= maxCtx;
  const fitsInput = maxIn === undefined || estimatedInput <= maxIn;
  const fitsOutput =
    maxOut === undefined ||
    request.options?.maxOutputTokens === undefined ||
    request.options.maxOutputTokens <= maxOut;

  return {
    estimatedInputTokens: estimatedInput,
    reservedOutputTokens,
    totalEstimatedTokens,
    maxContextTokens: maxCtx,
    maxInputTokens: maxIn,
    maxOutputTokens: maxOut,
    availableInputTokens,
    fits: fitsContext && fitsInput && fitsOutput,
    isExact: tokenizer !== undefined,
    estimatorName: tokenizer?.name ?? "utf8_aware_heuristic",
  };
}

export function assertContextFits(diagnostic: ContextBudgetDiagnostic, providerId?: string): void {
  if (!diagnostic.fits) {
    throw new InvalidRequestError(
      `Estimated context (${diagnostic.totalEstimatedTokens} total / ${diagnostic.estimatedInputTokens} input tokens) exceeds model limits`,
      {
        ...(providerId === undefined ? {} : { providerId }),
        stage: "validation",
        details: {
          estimatedInputTokens: diagnostic.estimatedInputTokens,
          reservedOutputTokens: diagnostic.reservedOutputTokens,
          maxContextTokens: diagnostic.maxContextTokens,
          maxInputTokens: diagnostic.maxInputTokens,
          maxOutputTokens: diagnostic.maxOutputTokens,
        },
      },
    );
  }
}
