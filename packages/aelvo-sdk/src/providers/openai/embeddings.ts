import type {
  EmbeddingRequest,
  EmbeddingResponse,
  EmbeddingVector,
} from "../../contracts/inference.js";
import type { TelemetrySink } from "../../contracts/telemetry.js";
import { InvalidProtocolResponseError, InvalidRequestError } from "../../errors/sdk-error.js";
import type { NormalizedEndpoint } from "../../transport/endpoint.js";
import type { HttpTransport } from "../../transport/http.js";
import {
  mapOpenAIUsage,
  normalizeThrownOpenAIError,
  type OpenAIEmbeddingsResponse,
} from "./protocol.js";

export async function executeOpenAIEmbeddings(params: {
  readonly providerId: string;
  readonly request: EmbeddingRequest;
  readonly endpoint: NormalizedEndpoint;
  readonly http: HttpTransport;
  readonly path?: string;
  readonly query?: Readonly<Record<string, string>>;
  readonly isLocal?: boolean;
  readonly resolveHeaders: () => Promise<{
    readonly headers: Readonly<Record<string, string>>;
    readonly secrets: readonly string[];
  }>;
  readonly telemetry?: TelemetrySink;
}): Promise<EmbeddingResponse> {
  if (params.request.inputs.length === 0) {
    throw new InvalidRequestError("EmbeddingRequest.inputs must contain at least one string", {
      providerId: params.providerId,
      stage: "validation",
    });
  }

  const modelId =
    typeof params.request.model === "string" ? params.request.model : params.request.model.modelId;
  const body: Record<string, unknown> = {
    model: modelId,
    input: params.request.inputs.length === 1 ? params.request.inputs[0] : [...params.request.inputs],
    ...(params.request.dimensions === undefined ? {} : { dimensions: params.request.dimensions }),
  };

  const { headers, secrets } = await params.resolveHeaders();
  try {
    const res = await params.http.requestJson<OpenAIEmbeddingsResponse>({
      providerId: params.providerId,
      endpoint: params.endpoint,
      method: "POST",
      path: params.path ?? "/embeddings",
      ...(params.query === undefined ? {} : { query: params.query }),
      headers,
      body,
      ...(params.request.timeoutMs === undefined ? {} : { timeoutMs: params.request.timeoutMs }),
      ...(params.request.signal === undefined ? {} : { signal: params.request.signal }),
      extraSecrets: secrets,
      ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
    });

    const rawData = res.data.data;
    if (!Array.isArray(rawData) || rawData.length === 0) {
      throw new InvalidProtocolResponseError(`${params.providerId} embeddings response has no data`, {
        providerId: params.providerId,
        stage: "response",
      });
    }

    const embeddings: EmbeddingVector[] = rawData.map((item) => {
      if (!Array.isArray(item.embedding) || item.embedding.length === 0) {
        throw new InvalidProtocolResponseError(`${params.providerId} embedding vector is empty`, {
          providerId: params.providerId,
          stage: "response",
        });
      }
      for (const v of item.embedding) {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          throw new InvalidProtocolResponseError(
            `${params.providerId} embedding vector contains non-finite number`,
            { providerId: params.providerId, stage: "response" },
          );
        }
      }
      if (
        params.request.dimensions !== undefined &&
        item.embedding.length !== params.request.dimensions
      ) {
        throw new InvalidProtocolResponseError(
          `${params.providerId} returned ${item.embedding.length} dimensions, expected ${params.request.dimensions}`,
          { providerId: params.providerId, stage: "response" },
        );
      }
      return { index: item.index, values: item.embedding };
    });

    embeddings.sort((a, b) => a.index - b.index);
    const usage = mapOpenAIUsage(res.data.usage);
    return {
      providerId: params.providerId,
      modelId: res.data.model ?? modelId,
      embeddings,
      ...(usage === undefined ? {} : { usage }),
    };
  } catch (err) {
    throw normalizeThrownOpenAIError({
      providerId: params.providerId,
      error: err,
      ...(params.isLocal === undefined ? {} : { isLocal: params.isLocal }),
      extraSecrets: secrets,
    });
  }
}
