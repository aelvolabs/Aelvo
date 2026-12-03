import type {
  EmbeddingRequest,
  EmbeddingResponse,
  EmbeddingVector,
  RerankRequest,
  RerankResponse,
} from "../../contracts/inference.js";
import type { TelemetrySink } from "../../contracts/telemetry.js";
import { InvalidProtocolResponseError, InvalidRequestError } from "../../errors/sdk-error.js";
import type { NormalizedEndpoint } from "../../transport/endpoint.js";
import type { HttpTransport } from "../../transport/http.js";
import {
  normalizeThrownCohereError,
  type CohereEmbedResponseWire,
  type CohereRerankResponseWire,
} from "./protocol.js";

export async function executeCohereEmbeddings(params: {
  readonly request: EmbeddingRequest;
  readonly endpoint: NormalizedEndpoint;
  readonly http: HttpTransport;
  readonly resolveHeaders: () => Promise<{
    readonly headers: Readonly<Record<string, string>>;
    readonly secrets: readonly string[];
  }>;
  readonly telemetry?: TelemetrySink;
}): Promise<EmbeddingResponse> {
  if (params.request.inputs.length === 0) {
    throw new InvalidRequestError("EmbeddingRequest.inputs must contain at least one string", {
      providerId: "cohere",
      stage: "validation",
    });
  }
  if (
    params.request.dimensions !== undefined &&
    (!Number.isInteger(params.request.dimensions) || params.request.dimensions <= 0)
  ) {
    throw new InvalidRequestError("EmbeddingRequest.dimensions must be a positive integer", {
      providerId: "cohere",
      stage: "validation",
    });
  }
  const modelId =
    typeof params.request.model === "string" ? params.request.model : params.request.model.modelId;

  const body: Record<string, unknown> = {
    model: modelId,
    texts: [...params.request.inputs],
    input_type: params.request.taskType ?? "search_document",
    embedding_types: ["float"],
    ...(params.request.dimensions === undefined
      ? {}
      : { output_dimension: params.request.dimensions }),
  };

  const { headers, secrets } = await params.resolveHeaders();
  try {
    const res = await params.http.requestJson<CohereEmbedResponseWire>({
      providerId: "cohere",
      endpoint: params.endpoint,
      method: "POST",
      path: "/embed",
      headers,
      body,
      ...(params.request.timeoutMs === undefined ? {} : { timeoutMs: params.request.timeoutMs }),
      ...(params.request.signal === undefined ? {} : { signal: params.request.signal }),
      extraSecrets: secrets,
      ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
    });

    const floats = res.data.embeddings?.float;
    if (!Array.isArray(floats) || floats.length !== params.request.inputs.length) {
      throw new InvalidProtocolResponseError(
        `Cohere /embed returned ${Array.isArray(floats) ? floats.length : 0} vectors for ${params.request.inputs.length} inputs`,
        { providerId: "cohere", stage: "response" },
      );
    }

    const embeddings: EmbeddingVector[] = floats.map((vec, index) => {
      if (!Array.isArray(vec) || vec.length === 0) {
        throw new InvalidProtocolResponseError(`Cohere embedding vector at index ${index} is empty`, {
          providerId: "cohere",
          stage: "response",
        });
      }
      for (const v of vec) {
        if (typeof v !== "number" || !Number.isFinite(v)) {
          throw new InvalidProtocolResponseError(
            `Cohere embedding vector at index ${index} contains non-finite number`,
            { providerId: "cohere", stage: "response" },
          );
        }
      }
      if (params.request.dimensions !== undefined && vec.length !== params.request.dimensions) {
        throw new InvalidProtocolResponseError(
          `Cohere returned ${vec.length} dimensions, expected ${params.request.dimensions}`,
          { providerId: "cohere", stage: "response" },
        );
      }
      return { index, values: vec };
    });

    const inputTokens = res.data.meta?.billed_units?.input_tokens;
    return {
      providerId: "cohere",
      modelId,
      embeddings,
      ...(inputTokens === undefined ? {} : { usage: { inputTokens } }),
    };
  } catch (err) {
    throw normalizeThrownCohereError(err, secrets);
  }
}

export async function executeCohereRerank(params: {
  readonly request: RerankRequest;
  readonly endpoint: NormalizedEndpoint;
  readonly http: HttpTransport;
  readonly resolveHeaders: () => Promise<{
    readonly headers: Readonly<Record<string, string>>;
    readonly secrets: readonly string[];
  }>;
  readonly telemetry?: TelemetrySink;
}): Promise<RerankResponse> {
  if (params.request.query.trim().length === 0) {
    throw new InvalidRequestError("RerankRequest.query must not be empty", {
      providerId: "cohere",
      stage: "validation",
    });
  }
  if (params.request.documents.length === 0) {
    throw new InvalidRequestError("RerankRequest.documents must contain at least one document", {
      providerId: "cohere",
      stage: "validation",
    });
  }
  if (
    params.request.topN !== undefined &&
    (!Number.isInteger(params.request.topN) || params.request.topN <= 0)
  ) {
    throw new InvalidRequestError("RerankRequest.topN must be a positive integer", {
      providerId: "cohere",
      stage: "validation",
    });
  }

  const modelId =
    typeof params.request.model === "string" ? params.request.model : params.request.model.modelId;

  const body: Record<string, unknown> = {
    model: modelId,
    query: params.request.query,
    documents: [...params.request.documents],
    ...(params.request.topN === undefined ? {} : { top_n: params.request.topN }),
    ...(params.request.returnDocuments === undefined
      ? {}
      : { return_documents: params.request.returnDocuments }),
  };

  const { headers, secrets } = await params.resolveHeaders();
  try {
    const res = await params.http.requestJson<CohereRerankResponseWire>({
      providerId: "cohere",
      endpoint: params.endpoint,
      method: "POST",
      path: "/rerank",
      headers,
      body,
      ...(params.request.timeoutMs === undefined ? {} : { timeoutMs: params.request.timeoutMs }),
      ...(params.request.signal === undefined ? {} : { signal: params.request.signal }),
      extraSecrets: secrets,
      ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
    });

    const rawResults = res.data.results;
    if (!Array.isArray(rawResults)) {
      throw new InvalidProtocolResponseError("Cohere /rerank returned no results array", {
        providerId: "cohere",
        stage: "response",
      });
    }

    const seenIndices = new Set<number>();
    const results = rawResults.map((r) => {
      if (
        !Number.isInteger(r.index) ||
        r.index < 0 ||
        r.index >= params.request.documents.length ||
        seenIndices.has(r.index) ||
        typeof r.relevance_score !== "number" ||
        !Number.isFinite(r.relevance_score)
      ) {
        throw new InvalidProtocolResponseError("Cohere /rerank returned invalid or duplicate result index/score", {
          providerId: "cohere",
          stage: "response",
        });
      }
      seenIndices.add(r.index);
      return {
        index: r.index,
        relevanceScore: r.relevance_score,
        ...(r.document?.text === undefined ? {} : { document: r.document.text }),
      };
    });

    return {
      providerId: "cohere",
      modelId,
      results,
    };
  } catch (err) {
    throw normalizeThrownCohereError(err, secrets);
  }
}
