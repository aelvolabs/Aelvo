import { assertValidCredential, extractCredentialSecrets } from "../../auth/credentials.js";
import type { ModelMetadata, ProviderCapabilities } from "../../contracts/capabilities.js";
import type {
  EmbeddingRequest,
  EmbeddingResponse,
  InferenceRequest,
  InferenceResponse,
  InferenceStream,
} from "../../contracts/inference.js";
import type { RealtimeSessionBoundary, RealtimeSessionConfig } from "../../contracts/realtime.js";
import { AelvoSdkError, InvalidConfigError } from "../../errors/sdk-error.js";
import { validateTrustedEndpoint } from "../../transport/endpoint.js";
import type { RealtimeTransport } from "../../transport/realtime.js";
import type { ProviderAdapterContext, ProviderAdapterFactory, ProviderAdapterInstance } from "../adapter.js";
import { getGoogleCapabilities, toGoogleModelMetadata } from "./capabilities.js";
import {
  executeGoogleCountTokens,
  executeGoogleEmbeddings,
  type GoogleTokenCountResult,
} from "./embeddings.js";
import { normalizeGoogleApiError } from "./errors.js";
import {
  buildGeminiRequestBody,
  parseGeminiGenerateResponse,
  type GoogleStructuredValidator,
} from "./generation.js";
import { connectGoogleLiveSession } from "./live/adapter.js";
import {
  GEMINI_DEFAULT_BASE_URL,
  normalizeGeminiModelId,
  type GeminiApiModel,
  type GeminiGenerateContentResponse,
  type GeminiListModelsResponse,
} from "./protocol.js";
import { streamGeminiGenerateContent } from "./streaming.js";

export interface GoogleAdapterOptions {
  readonly baseUrl?: string;
  readonly wsBaseUrl?: string;
  readonly liveApiVersion?: "v1beta" | "v1alpha";
  readonly realtimeTransport?: RealtimeTransport;
  readonly structuredValidator?: GoogleStructuredValidator;
}

export function createGoogleAdapter(options: GoogleAdapterOptions = {}): ProviderAdapterFactory {
  return {
    id: "google",
    displayName: "Google Gemini (Direct REST v1beta)",
    requireAuth: true,
    async create(context: ProviderAdapterContext): Promise<ProviderAdapterInstance> {
      const endpoint =
        context.endpoint ??
        (await validateTrustedEndpoint(
          { baseUrl: options.baseUrl ?? GEMINI_DEFAULT_BASE_URL, trustKind: "cloud_https" },
          context.providerId,
        ));

      const resolveHeaders = async (
        operation: "generate" | "stream" | "embed" | "discover_models",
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
          return { headers: { "x-goog-api-key": valid.apiKey }, secrets };
        }
        if (valid.kind === "bearer_token") {
          return { headers: { authorization: `Bearer ${valid.token}` }, secrets };
        }
        if (valid.kind === "oauth_token") {
          return { headers: { authorization: `${valid.tokenType ?? "Bearer"} ${valid.accessToken}` }, secrets };
        }
        if (valid.kind === "custom_headers") {
          return { headers: valid.headers, secrets };
        }
        throw new InvalidConfigError(
          `Unsupported credential kind "${valid.kind}" for Google Gemini adapter`,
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
          return getGoogleCapabilities(modelId);
        },

        async generate(request: InferenceRequest): Promise<InferenceResponse> {
          const { modelId, body } = buildGeminiRequestBody(request);
          const { headers, secrets } = await resolveHeaders("generate");
          try {
            const res = await context.http.requestJson<GeminiGenerateContentResponse>({
              providerId: context.providerId,
              endpoint,
              method: "POST",
              path: `/models/${encodeURIComponent(modelId)}:generateContent`,
              headers,
              body,
              ...(request.options?.timeoutMs === undefined
                ? {}
                : { timeoutMs: request.options.timeoutMs }),
              ...(request.options?.signal === undefined
                ? {}
                : { signal: request.options.signal }),
              extraSecrets: secrets,
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
            return parseGeminiGenerateResponse(
              res.data,
              modelId,
              res.requestId,
              options.structuredValidator,
              request.options?.structuredOutput?.mode,
            );
          } catch (err) {
            return reclassifyIfHttp(err, secrets);
          }
        },

        stream(request: InferenceRequest): InferenceStream {
          return streamGeminiGenerateContent({
            request,
            endpoint,
            http: context.http,
            resolveHeaders: () => resolveHeaders("stream"),
            ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
          });
        },

        async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
          const { secrets } = await resolveHeaders("embed");
          try {
            return await executeGoogleEmbeddings({
              providerId: context.providerId,
              request,
              endpoint,
              http: context.http,
              resolveHeaders: () => resolveHeaders("embed"),
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
          } catch (err) {
            return reclassifyIfHttp(err, secrets);
          }
        },

        async countTokens(request: InferenceRequest): Promise<GoogleTokenCountResult> {
          const { secrets } = await resolveHeaders("generate");
          try {
            return await executeGoogleCountTokens({
              providerId: context.providerId,
              request,
              endpoint,
              http: context.http,
              resolveHeaders: () => resolveHeaders("generate"),
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
          } catch (err) {
            return reclassifyIfHttp(err, secrets);
          }
        },

        async connectRealtime(config: RealtimeSessionConfig): Promise<RealtimeSessionBoundary> {
          return await connectGoogleLiveSession({
            config,
            ...(context.credentials === undefined ? {} : { credentials: context.credentials }),
            ...(options.wsBaseUrl === undefined
              ? options.baseUrl === undefined
                ? {}
                : { baseUrl: options.baseUrl }
              : { baseUrl: options.wsBaseUrl }),
            ...(options.liveApiVersion === undefined ? {} : { apiVersion: options.liveApiVersion }),
            ...(options.realtimeTransport === undefined ? {} : { transport: options.realtimeTransport }),
            ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
          });
        },

        async discoverModels(): Promise<readonly ModelMetadata[]> {
          const { headers, secrets } = await resolveHeaders("discover_models");
          const models: ModelMetadata[] = [];
          let pageToken: string | undefined;

          try {
            for (let page = 0; page < 20; page++) {
              const query: Record<string, string> = { pageSize: "100" };
              if (pageToken !== undefined) query["pageToken"] = pageToken;

              const res = await context.http.requestJson<GeminiListModelsResponse>({
                providerId: context.providerId,
                endpoint,
                method: "GET",
                path: "/models",
                query,
                headers,
                extraSecrets: secrets,
                ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
              });

              for (const apiModel of res.data.models ?? []) {
                models.push(toGoogleModelMetadata(apiModel, endpoint.origin));
              }

              if (!res.data.nextPageToken) break;
              pageToken = res.data.nextPageToken;
            }
            return models;
          } catch (err) {
            return reclassifyIfHttp(err, secrets);
          }
        },
      };
    },
  };
}

/**
 * Helper to fetch single model metadata via documented GET /v1beta/models/{model}.
 */
export async function fetchGoogleModelMetadata(params: {
  readonly modelId: string;
  readonly apiKey: string;
  readonly baseUrl?: string;
}): Promise<ModelMetadata> {
  const { HttpTransport } = await import("../../transport/http.js");
  const endpoint = await validateTrustedEndpoint(
    { baseUrl: params.baseUrl ?? GEMINI_DEFAULT_BASE_URL, trustKind: "cloud_https" },
    "google",
  );
  const http = new HttpTransport();
  const cleanId = normalizeGeminiModelId(params.modelId);
  const res = await http.requestJson<GeminiApiModel>({
    providerId: "google",
    endpoint,
    method: "GET",
    path: `/models/${encodeURIComponent(cleanId)}`,
    headers: { "x-goog-api-key": params.apiKey },
    extraSecrets: [params.apiKey],
  });
  return toGoogleModelMetadata(res.data, endpoint.origin);
}
