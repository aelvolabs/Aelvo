import { capability, createCapabilities } from "../capabilities/matrix.js";
import type { ModelMetadata, ProviderCapabilities } from "../contracts/capabilities.js";
import type {
  InferenceRequest,
  InferenceResponse,
  InferenceStream,
  StreamEvent,
} from "../contracts/inference.js";
import { UnsupportedOperationError } from "../errors/sdk-error.js";
import type { ProviderAdapterFactory, ProviderAdapterInstance } from "../providers/adapter.js";

export interface MockTurnBehavior {
  readonly response?: Partial<InferenceResponse>;
  readonly streamEvents?: readonly StreamEvent[];
  readonly error?: Error;
}

/**
 * Deterministic test adapter exported strictly from `@aelvo/sdk/testing`.
 * Never auto-registered in production client instances.
 */
export function createMockAdapter(
  options: {
    readonly id?: string;
    readonly capabilities?: ProviderCapabilities;
    readonly models?: readonly ModelMetadata[];
    readonly turns?: readonly MockTurnBehavior[];
    readonly onInit?: () => void;
    readonly onClose?: () => void;
  } = {},
): ProviderAdapterFactory {
  const id = options.id ?? "mock";
  const caps =
    options.capabilities ??
    createCapabilities(
      {
        textGeneration: capability("supported", "tested_deterministic"),
        streaming: capability("supported", "tested_deterministic"),
        functionCalling: capability("supported", "tested_deterministic"),
        structuredOutputs: capability("supported", "tested_deterministic"),
        embeddings: capability("unsupported", "tested_deterministic"),
        realtimeSessions: capability("unsupported", "tested_deterministic"),
      },
      "unknown",
      "tested_deterministic",
    );

  return {
    id,
    displayName: "Deterministic Test Adapter",
    create(): ProviderAdapterInstance {
      options.onInit?.();
      let turnIndex = 0;

      const nextTurn = (): MockTurnBehavior => {
        const t = options.turns?.[turnIndex] ?? options.turns?.[options.turns.length - 1] ?? {};
        turnIndex++;
        return t;
      };

      const buildDefaultResponse = (req: InferenceRequest, partial?: Partial<InferenceResponse>): InferenceResponse => {
        const modelId = typeof req.model === "string" ? req.model : req.model.modelId;
        const text = partial?.text ?? "mock-response";
        return {
          providerId: id,
          modelId,
          message: partial?.message ?? {
            role: "assistant",
            content: [{ type: "text", text }],
          },
          text,
          toolCalls: partial?.toolCalls ?? [],
          finishReason: partial?.finishReason ?? "stop",
          ...(partial?.usage === undefined ? {} : { usage: partial.usage }),
          ...(partial?.requestId === undefined ? {} : { requestId: partial.requestId }),
          ...(partial?.structuredJson === undefined ? {} : { structuredJson: partial.structuredJson }),
        };
      };

      return {
        providerId: id,
        capabilities: () => caps,
        async generate(request): Promise<InferenceResponse> {
          const turn = nextTurn();
          if (turn.error !== undefined) throw turn.error;
          return buildDefaultResponse(request, turn.response);
        },
        stream(request): InferenceStream {
          const turn = nextTurn();
          const finalResp = buildDefaultResponse(request, turn.response);
          let aborted = false;

          const events: StreamEvent[] =
            turn.streamEvents !== undefined
              ? [...turn.streamEvents]
              : [
                  { type: "start", providerId: id, modelId: finalResp.modelId },
                  { type: "text_delta", delta: finalResp.text },
                  { type: "done", finishReason: finalResp.finishReason, response: finalResp },
                ];

          const streamGen = async function* (): AsyncGenerator<StreamEvent> {
            if (turn.error !== undefined) throw turn.error;
            for (const evt of events) {
              if (aborted || request.options?.signal?.aborted) break;
              yield evt;
            }
          };

          return {
            response: turn.error !== undefined ? Promise.reject(turn.error) : Promise.resolve(finalResp),
            abort: () => {
              aborted = true;
            },
            [Symbol.asyncIterator]: () => streamGen(),
          };
        },
        async discoverModels(): Promise<readonly ModelMetadata[]> {
          if (options.models === undefined) {
            throw new UnsupportedOperationError("Mock adapter has no configured discovery models", {
              providerId: id,
            });
          }
          return options.models;
        },
        close() {
          options.onClose?.();
        },
      };
    },
  };
}
