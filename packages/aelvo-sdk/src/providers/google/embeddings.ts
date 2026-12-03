import type {
  EmbeddingRequest,
  EmbeddingResponse,
  EmbeddingVector,
  InferenceRequest,
} from "../../contracts/inference.js";
import type { TelemetrySink } from "../../contracts/telemetry.js";
import {
  InvalidProtocolResponseError,
  InvalidRequestError,
  UnsupportedOperationError,
} from "../../errors/sdk-error.js";
import type { NormalizedEndpoint } from "../../transport/endpoint.js";
import type { HttpTransport } from "../../transport/http.js";
import { getGoogleCapabilities } from "./capabilities.js";
import { buildGeminiRequestBody } from "./generation.js";
import { normalizeGeminiModelId } from "./protocol.js";

export interface GeminiContentEmbeddingWire {
  readonly values?: readonly number[];
}

export interface GeminiEmbedContentResponseWire {
  readonly embedding?: GeminiContentEmbeddingWire;
}

export interface GeminiBatchEmbedContentsResponseWire {
  readonly embeddings?: readonly GeminiContentEmbeddingWire[];
}

export interface GeminiCountTokensResponseWire {
  readonly totalTokens?: number;
  readonly cachedContentTokenCount?: number;
}

export interface GoogleTokenCountResult {
  readonly providerId: string;
  readonly modelId: string;
  readonly totalTokens: number;
  readonly cachedContentTokens?: number;
}

const VALID_GEMINI_EMBEDDING_TASK_TYPES = new Set([
  "TASK_TYPE_UNSPECIFIED",
  "RETRIEVAL_QUERY",
  "RETRIEVAL_DOCUMENT",
  "SEMANTIC_SIMILARITY",
  "CLASSIFICATION",
  "CLUSTERING",
  "QUESTION_ANSWERING",
  "FACT_VERIFICATION",
  "CODE_RETRIEVAL_QUERY",
]);

function validateEmbeddingVector(
  raw: GeminiContentEmbeddingWire | undefined,
  index: number,
  expectedDimensions: number | undefined,
  providerId: string,
): EmbeddingVector {
  const values = raw?.values;
  if (!Array.isArray(values) || values.length === 0) {
    throw new InvalidProtocolResponseError(
      `Google embedding response vector ${index} is missing or empty`,
      { providerId, stage: "response" },
    );
  }
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new InvalidProtocolResponseError(
        `Google embedding vector ${index}[${i}] contains non-finite value`,
        { providerId, stage: "response" },
      );
    }
  }
  if (expectedDimensions !== undefined && values.length !== expectedDimensions) {
    throw new InvalidProtocolResponseError(
      `Google embedding returned ${values.length} dimensions, expected ${expectedDimensions}`,
      { providerId, stage: "response" },
    );
  }
  return { index, values };
}

export async function executeGoogleEmbeddings(params: {
  readonly providerId: string;
  readonly request: EmbeddingRequest;
  readonly endpoint: NormalizedEndpoint;
  readonly http: HttpTransport;
  readonly resolveHeaders: () => Promise<{
    readonly headers: Readonly<Record<string, string>>;
    readonly secrets: readonly string[];
  }>;
  readonly telemetry?: TelemetrySink;
}): Promise<EmbeddingResponse> {
  const { providerId, request, endpoint, http } = params;
  if (request.inputs.length === 0) {
    throw new InvalidRequestError("EmbeddingRequest.inputs must contain at least one string", {
      providerId,
      stage: "validation",
    });
  }
  if (
    request.dimensions !== undefined &&
    (!Number.isInteger(request.dimensions) || request.dimensions <= 0)
  ) {
    throw new InvalidRequestError("EmbeddingRequest.dimensions must be a positive integer", {
      providerId,
      stage: "validation",
    });
  }

  const rawModel = typeof request.model === "string" ? request.model : request.model.modelId;
  const modelId = normalizeGeminiModelId(rawModel);
  const caps = getGoogleCapabilities(modelId);
  if (caps.embeddings.support === "unsupported") {
    throw new UnsupportedOperationError(
      `Google model "${modelId}" does not support embeddings`,
      { providerId, stage: "capability", details: { modelId } },
    );
  }

  const rawTaskType = request.taskType ?? request.extensions?.["taskType"];
  let taskType: string | undefined;
  if (rawTaskType !== undefined) {
    if (typeof rawTaskType !== "string" || !VALID_GEMINI_EMBEDDING_TASK_TYPES.has(rawTaskType)) {
      throw new InvalidRequestError(`Unsupported Google embedding taskType "${String(rawTaskType)}"`, {
        providerId,
        stage: "validation",
      });
    }
    taskType = rawTaskType;
  }

  const { headers, secrets } = await params.resolveHeaders();

  if (request.inputs.length === 1) {
    const body: Record<string, unknown> = {
      model: `models/${modelId}`,
      content: { parts: [{ text: request.inputs[0] }] },
      ...(taskType === undefined ? {} : { taskType }),
      ...(request.dimensions === undefined ? {} : { outputDimensionality: request.dimensions }),
    };

    const res = await http.requestJson<GeminiEmbedContentResponseWire>({
      providerId,
      endpoint,
      method: "POST",
      path: `/models/${encodeURIComponent(modelId)}:embedContent`,
      headers,
      body,
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      extraSecrets: secrets,
      ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
    });

    const vec = validateEmbeddingVector(res.data.embedding, 0, request.dimensions, providerId);
    return {
      providerId,
      modelId,
      embeddings: [vec],
      ...(res.requestId === undefined ? {} : { requestId: res.requestId }),
    };
  }

  const requests = request.inputs.map((text) => ({
    model: `models/${modelId}`,
    content: { parts: [{ text }] },
    ...(taskType === undefined ? {} : { taskType }),
    ...(request.dimensions === undefined ? {} : { outputDimensionality: request.dimensions }),
  }));

  const res = await http.requestJson<GeminiBatchEmbedContentsResponseWire>({
    providerId,
    endpoint,
    method: "POST",
    path: `/models/${encodeURIComponent(modelId)}:batchEmbedContents`,
    headers,
    body: { requests },
    ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
    ...(request.signal === undefined ? {} : { signal: request.signal }),
    extraSecrets: secrets,
    ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
  });

  const rawList = res.data.embeddings;
  if (!Array.isArray(rawList) || rawList.length !== request.inputs.length) {
    throw new InvalidProtocolResponseError(
      `Google batchEmbedContents returned ${Array.isArray(rawList) ? rawList.length : 0} vectors for ${request.inputs.length} inputs`,
      { providerId, stage: "response" },
    );
  }

  const embeddings = rawList.map((item, index) =>
    validateEmbeddingVector(item, index, request.dimensions, providerId),
  );
  return {
    providerId,
    modelId,
    embeddings,
    ...(res.requestId === undefined ? {} : { requestId: res.requestId }),
  };
}

export async function executeGoogleCountTokens(params: {
  readonly providerId: string;
  readonly path?: string;
  readonly request: InferenceRequest;
  readonly endpoint: NormalizedEndpoint;
  readonly http: HttpTransport;
  readonly resolveHeaders: () => Promise<{
    readonly headers: Readonly<Record<string, string>>;
    readonly secrets: readonly string[];
  }>;
  readonly telemetry?: TelemetrySink;
}): Promise<GoogleTokenCountResult> {
  const { modelId, body } = buildGeminiRequestBody(params.request);
  const { headers, secrets } = await params.resolveHeaders();

  const isVertexPath = params.path?.includes("/publishers/") === true;
  const countBody: Record<string, unknown> =
    !isVertexPath && (body.systemInstruction !== undefined || body.tools !== undefined)
      ? {
          generateContentRequest: {
            model: `models/${modelId}`,
            contents: body.contents,
            ...(body.systemInstruction === undefined ? {} : { systemInstruction: body.systemInstruction }),
            ...(body.tools === undefined ? {} : { tools: body.tools }),
          },
        }
      : {
          contents: body.contents,
          ...(body.systemInstruction === undefined ? {} : { systemInstruction: body.systemInstruction }),
          ...(body.tools === undefined ? {} : { tools: body.tools }),
        };

  const res = await params.http.requestJson<GeminiCountTokensResponseWire>({
    providerId: params.providerId,
    endpoint: params.endpoint,
    method: "POST",
    path: params.path ?? `/models/${encodeURIComponent(modelId)}:countTokens`,
    headers,
    body: countBody,
    ...(params.request.options?.timeoutMs === undefined
      ? {}
      : { timeoutMs: params.request.options.timeoutMs }),
    ...(params.request.options?.signal === undefined ? {} : { signal: params.request.options.signal }),
    extraSecrets: secrets,
    ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
  });

  if (typeof res.data.totalTokens !== "number" || !Number.isFinite(res.data.totalTokens)) {
    throw new InvalidProtocolResponseError("Google countTokens response missing numeric totalTokens", {
      providerId: params.providerId,
      stage: "response",
    });
  }

  return {
    providerId: params.providerId,
    modelId,
    totalTokens: res.data.totalTokens,
    ...(typeof res.data.cachedContentTokenCount === "number"
      ? { cachedContentTokens: res.data.cachedContentTokenCount }
      : {}),
  };
}
