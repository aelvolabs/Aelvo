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
  readonly availableInputTokens: number | undefined;
  readonly fits: boolean;
  readonly isExact: boolean;
  readonly estimatorName: string;
}

const DEFAULT_TOKENS_PER_IMAGE = 500;
const DEFAULT_TOKENS_PER_AUDIO = 300;
const DEFAULT_MESSAGE_OVERHEAD = 8;

function estimateTextTokens(text: string, tokenizer?: Tokenizer): number {
  if (text.length === 0) return 0;
  if (tokenizer !== undefined) return Math.max(0, tokenizer.countTokens(text));
  return Math.ceil(text.length / 4);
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
      return estimateTextTokens(
        typeof part.response.content === "string"
          ? part.response.content
          : JSON.stringify(part.response.content),
        tokenizer,
      );
    case "image":
      return DEFAULT_TOKENS_PER_IMAGE;
    case "audio":
      return DEFAULT_TOKENS_PER_AUDIO;
    default:
      return 64;
  }
}

/**
 * Estimates input + reserved output context consumption using either a
 * consumer-supplied Tokenizer (`isExact: true`) or explicit heuristic
 * estimation (`isExact: false`). Never silently mutates or strips system
 * instructions, tool-call/result pairs, or continuation signatures.
 */
export function evaluateContextBudget(params: {
  readonly request: InferenceRequest;
  readonly maxContextTokens?: number;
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
  const availableInputTokens =
    maxCtx === undefined ? undefined : Math.max(0, maxCtx - reservedOutputTokens);
  const fits = maxCtx === undefined ? true : totalEstimatedTokens <= maxCtx;

  return {
    estimatedInputTokens: estimatedInput,
    reservedOutputTokens,
    totalEstimatedTokens,
    maxContextTokens: maxCtx,
    availableInputTokens,
    fits,
    isExact: tokenizer !== undefined,
    estimatorName: tokenizer?.name ?? "heuristic_chars_div_4",
  };
}

export function assertContextFits(diagnostic: ContextBudgetDiagnostic, providerId?: string): void {
  if (!diagnostic.fits && diagnostic.maxContextTokens !== undefined) {
    throw new InvalidRequestError(
      `Estimated context (${diagnostic.totalEstimatedTokens} tokens) exceeds model limit (${diagnostic.maxContextTokens} tokens)`,
      {
        ...(providerId === undefined ? {} : { providerId }),
        stage: "validation",
        details: {
          estimatedInputTokens: diagnostic.estimatedInputTokens,
          reservedOutputTokens: diagnostic.reservedOutputTokens,
          maxContextTokens: diagnostic.maxContextTokens,
        },
      },
    );
  }
}
