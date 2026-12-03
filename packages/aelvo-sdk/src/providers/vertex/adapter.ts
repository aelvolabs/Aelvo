import { assertValidCredential, extractCredentialSecrets } from "../../auth/credentials.js";
import { capability, createCapabilities } from "../../capabilities/matrix.js";
import type { ProviderCapabilities } from "../../contracts/capabilities.js";
import type {
  InferenceRequest,
  InferenceResponse,
  InferenceStream,
} from "../../contracts/inference.js";
import { AelvoSdkError, AuthenticationError, InvalidConfigError } from "../../errors/sdk-error.js";
import { validateTrustedEndpoint } from "../../transport/endpoint.js";
import type {
  ProviderAdapterContext,
  ProviderAdapterFactory,
  ProviderAdapterInstance,
} from "../adapter.js";
import { getGoogleCapabilities } from "../google/capabilities.js";
import { executeGoogleCountTokens, type GoogleTokenCountResult } from "../google/embeddings.js";
import { normalizeGoogleApiError } from "../google/errors.js";
import {
  buildGeminiRequestBody,
  parseGeminiGenerateResponse,
  type GoogleStructuredValidator,
} from "../google/generation.js";
import { normalizeGeminiModelId, type GeminiGenerateContentResponse } from "../google/protocol.js";
import { streamGeminiGenerateContent } from "../google/streaming.js";

export interface VertexAdapterOptions {
  readonly projectId: string;
  readonly location?: string;
  readonly baseUrl?: string;
  readonly publisher?: "google";
  readonly structuredValidator?: GoogleStructuredValidator;
}

export function buildVertexEndpointOrigin(location: string): string {
  const clean = location.trim();
  if (clean === "global") {
    return "https://aiplatform.googleapis.com";
  }
  return `https://${clean}-aiplatform.googleapis.com`;
}

export function buildVertexPublisherModelPath(params: {
  readonly projectId: string;
  readonly location: string;
  readonly modelId: string;
  readonly action: "generateContent" | "streamGenerateContent" | "countTokens";
  readonly publisher?: string;
}): string {
  const publisher = params.publisher ?? "google";
  const cleanModel = normalizeGeminiModelId(params.modelId);
  return (
    `/v1/projects/${encodeURIComponent(params.projectId)}` +
    `/locations/${encodeURIComponent(params.location)}` +
    `/publishers/${encodeURIComponent(publisher)}` +
    `/models/${encodeURIComponent(cleanModel)}:${params.action}`
  );
}

/**
 * Direct Google Cloud Vertex AI Gemini adapter using explicit project/location
 * and injected OAuth2 access tokens (never bundles cloud IAM/ADC file discovery
 * and never reuses Gemini Developer API keys as Vertex access tokens).
 */
export function createVertexAdapter(options: VertexAdapterOptions): ProviderAdapterFactory {
  const projectId = options.projectId?.trim();
  const location = (options.location ?? "us-central1").trim();
  const publisher = options.publisher ?? "google";

  if (!projectId) {
    throw new InvalidConfigError("Vertex AI adapter requires an explicit non-empty projectId", {
      providerId: "vertex",
    });
  }
  if (!location) {
    throw new InvalidConfigError("Vertex AI adapter requires a non-empty location", {
      providerId: "vertex",
    });
  }

  return {
    id: "vertex",
    displayName: `Google Cloud Vertex AI (${location})`,
    requireAuth: true,
    async create(context: ProviderAdapterContext): Promise<ProviderAdapterInstance> {
      const endpoint =
        context.endpoint ??
        (await validateTrustedEndpoint(
          {
            baseUrl: options.baseUrl ?? buildVertexEndpointOrigin(location),
            trustKind: "cloud_https",
          },
          context.providerId,
        ));

      const resolveHeaders = async (
        operation: "generate" | "stream",
        forceRefresh = false,
      ): Promise<{
        readonly headers: Readonly<Record<string, string>>;
        readonly secrets: readonly string[];
      }> => {
        const rawCred = await context.credentials?.resolve({
          providerId: context.providerId,
          endpointOrigin: endpoint.origin,
          operation,
          forceRefresh,
        });
        const valid = assertValidCredential(rawCred, context.providerId, true);
        const secrets = extractCredentialSecrets(valid);
        if (valid.kind === "api_key") {
          throw new InvalidConfigError(
            "Vertex AI publisher endpoints require an OAuth2 access token; Gemini Developer API keys cannot be used as Vertex access tokens",
            { providerId: context.providerId },
          );
        }
        if (valid.kind === "oauth_token") {
          return {
            headers: { authorization: `${valid.tokenType ?? "Bearer"} ${valid.accessToken}` },
            secrets,
          };
        }
        if (valid.kind === "bearer_token") {
          return { headers: { authorization: `Bearer ${valid.token}` }, secrets };
        }
        if (valid.kind === "custom_headers") {
          return { headers: valid.headers, secrets };
        }
        throw new InvalidConfigError(
          `Unsupported credential kind "${valid.kind}" for Vertex AI adapter`,
          { providerId: context.providerId },
        );
      };

      const reclassifyIfHttp = (err: unknown, secrets: readonly string[]): never => {
        if (err instanceof AelvoSdkError && err.httpStatus !== undefined) {
          throw normalizeGoogleApiError({
            status: err.httpStatus,
            rawBody: err.message,
            ...(err.requestId === undefined ? {} : { requestId: err.requestId }),
            ...(err.retryAfterMs === undefined ? {} : { retryAfterMs: err.retryAfterMs }),
            stage: err.stage,
            extraSecrets: secrets,
          });
        }
        throw err;
      };

      return {
        providerId: context.providerId,

        capabilities(modelId?: string): ProviderCapabilities {
          const base = getGoogleCapabilities(modelId);
          return createCapabilities(
            {
              textGeneration: base.textGeneration,
              streaming: base.streaming,
              functionCalling: base.functionCalling,
              parallelFunctionCalling: base.parallelFunctionCalling,
              structuredOutputs: base.structuredOutputs,
              reasoning: base.reasoning,
              imageInput: base.imageInput,
              audioInput: base.audioInput,
              embeddings: capability("unsupported", "declared", "Vertex embeddings not enabled in this adapter"),
              realtimeSessions: capability("unsupported", "declared", "Use direct Gemini Live or dedicated Vertex Live endpoint"),
              localInference: capability("unsupported", "documented"),
              limits: base.limits,
            },
            "unknown",
            base.textGeneration.evidence,
          );
        },

        async generate(request: InferenceRequest): Promise<InferenceResponse> {
          const { modelId, body } = buildGeminiRequestBody(request);
          const path = buildVertexPublisherModelPath({
            projectId,
            location,
            modelId,
            action: "generateContent",
            publisher,
          });

          const executeOnce = async (forceRefresh: boolean): Promise<InferenceResponse> => {
            const { headers, secrets } = await resolveHeaders("generate", forceRefresh);
            try {
              const res = await context.http.requestJson<GeminiGenerateContentResponse>({
                providerId: context.providerId,
                endpoint,
                method: "POST",
                path,
                headers,
                body,
                ...(request.options?.timeoutMs === undefined
                  ? {}
                  : { timeoutMs: request.options.timeoutMs }),
                ...(request.options?.signal === undefined ? {} : { signal: request.options.signal }),
                extraSecrets: secrets,
                ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
              });
              const parsed = parseGeminiGenerateResponse(
                res.data,
                modelId,
                res.requestId,
                options.structuredValidator,
                request.options?.structuredOutput?.mode,
              );
              return {
                ...parsed,
                providerId: context.providerId,
                rawMetadata: {
                  ...parsed.rawMetadata,
                  vertexProjectId: projectId,
                  vertexLocation: location,
                  vertexPublisher: publisher,
                },
              };
            } catch (err) {
              return reclassifyIfHttp(err, secrets);
            }
          };

          try {
            return await executeOnce(false);
          } catch (err) {
            if (err instanceof AuthenticationError) {
              return await executeOnce(true);
            }
            throw err;
          }
        },

        stream(request: InferenceRequest): InferenceStream {
          const { modelId } = buildGeminiRequestBody(request);
          const path = buildVertexPublisherModelPath({
            projectId,
            location,
            modelId,
            action: "streamGenerateContent",
            publisher,
          });
          return streamGeminiGenerateContent({
            providerId: context.providerId,
            path,
            request,
            endpoint,
            http: context.http,
            resolveHeaders: () => resolveHeaders("stream"),
            ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
          });
        },

        async countTokens(request: InferenceRequest): Promise<GoogleTokenCountResult> {
          const { modelId } = buildGeminiRequestBody(request);
          const path = buildVertexPublisherModelPath({
            projectId,
            location,
            modelId,
            action: "countTokens",
            publisher,
          });
          const executeOnce = async (forceRefresh: boolean): Promise<GoogleTokenCountResult> => {
            const { secrets } = await resolveHeaders("generate", forceRefresh);
            try {
              return await executeGoogleCountTokens({
                providerId: context.providerId,
                path,
                request,
                endpoint,
                http: context.http,
                resolveHeaders: () => resolveHeaders("generate", forceRefresh),
                ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
              });
            } catch (err) {
              return reclassifyIfHttp(err, secrets);
            }
          };
          try {
            return await executeOnce(false);
          } catch (err) {
            if (err instanceof AuthenticationError) {
              return await executeOnce(true);
            }
            throw err;
          }
        },
      };
    },
  };
}
