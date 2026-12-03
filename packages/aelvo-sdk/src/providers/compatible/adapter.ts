import { assertValidCredential, extractCredentialSecrets } from "../../auth/credentials.js";
import type { ModelMetadata, ProviderCapabilities } from "../../contracts/capabilities.js";
import type {
  EmbeddingRequest,
  EmbeddingResponse,
  InferenceRequest,
  InferenceResponse,
  InferenceStream,
} from "../../contracts/inference.js";
import { InvalidConfigError, UnsupportedOperationError } from "../../errors/sdk-error.js";
import { isLoopbackHostname, validateTrustedEndpoint } from "../../transport/endpoint.js";
import type {
  ProviderAdapterContext,
  ProviderAdapterFactory,
  ProviderAdapterInstance,
} from "../adapter.js";
import {
  buildOpenAIChatRequestBody,
  discoverOpenAIModels,
  executeOpenAIChatGenerate,
  type OpenAIStructuredValidator,
} from "../openai/chat/client.js";
import { streamOpenAIChatCompletion } from "../openai/chat/streaming.js";
import { executeOpenAIEmbeddings } from "../openai/embeddings.js";
import { getSharedLocalConcurrencyLimiter, type LocalConcurrencyOptions } from "../local/limiter.js";
import { getCompatibleProfileCapabilities } from "./capabilities.js";
import {
  COMPATIBLE_PROFILES,
  type CompatibleProfileId,
  type CompatibleProviderProfile,
} from "./profiles.js";

export interface CompatibleAdapterOptions {
  readonly profile?: CompatibleProfileId;
  readonly baseUrl?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly requireAuth?: boolean;
  readonly apiVersion?: string;
  readonly allowInsecureLocalHttp?: boolean;
  readonly allowPlainHttpForPrivateLan?: boolean;
  readonly trustKind?: "cloud_https" | "explicit_local_http" | "explicit_trusted_http";
  readonly concurrency?: LocalConcurrencyOptions;
  readonly structuredValidator?: OpenAIStructuredValidator;
}

export function createCompatibleAdapter(
  options: CompatibleAdapterOptions = {},
): ProviderAdapterFactory {
  const profileId: CompatibleProfileId = options.profile ?? "openai-compatible";
  const baseProfile: CompatibleProviderProfile = COMPATIBLE_PROFILES[profileId];
  const requireAuth = options.requireAuth ?? baseProfile.requireAuth;

  return {
    id: baseProfile.id,
    displayName: baseProfile.displayName,
    requireAuth,
    async create(context: ProviderAdapterContext): Promise<ProviderAdapterInstance> {
      const rawUrl = options.baseUrl ?? baseProfile.defaultBaseUrl;
      if (rawUrl === undefined && context.endpoint === undefined) {
        throw new InvalidConfigError(
          `Provider "${context.providerId}" requires an explicit baseUrl`,
          { providerId: context.providerId },
        );
      }

      const resolvedEndpoint =
        context.endpoint ??
        (await (async () => {
          const parsed = new URL(rawUrl!);
          const isLoopback = parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
          return await validateTrustedEndpoint(
            {
              baseUrl: rawUrl!,
              ...(options.trustKind !== undefined
                ? { trustKind: options.trustKind }
                : isLoopback
                  ? { trustKind: "explicit_local_http", allowInsecureLocalHttp: true }
                  : { trustKind: "cloud_https" }),
              ...(options.allowInsecureLocalHttp === undefined
                ? {}
                : { allowInsecureLocalHttp: options.allowInsecureLocalHttp }),
              ...(options.allowPlainHttpForPrivateLan === undefined
                ? {}
                : { allowPlainHttpForPrivateLan: options.allowPlainHttpForPrivateLan }),
            },
            context.providerId,
          );
        })());

      const isLocalEndpoint =
        resolvedEndpoint.trustKind === "explicit_local_http" ||
        resolvedEndpoint.trustKind === "explicit_trusted_http" ||
        (baseProfile.isLocal && resolvedEndpoint.trustKind !== "cloud_https");

      const effectiveProfile: CompatibleProviderProfile = {
        ...baseProfile,
        providerId: context.providerId,
        isLocal: isLocalEndpoint,
      };
      const localLimiter = isLocalEndpoint
        ? getSharedLocalConcurrencyLimiter(resolvedEndpoint.origin, options.concurrency)
        : undefined;

      const query: Record<string, string> = {};
      if (profileId === "azure-openai") {
        query["api-version"] = options.apiVersion ?? "2024-10-21";
      }
      const hasQuery = Object.keys(query).length > 0;

      const resolveHeaders = async (
        operation: "generate" | "stream" | "embed" | "discover_models",
      ): Promise<{
        readonly headers: Readonly<Record<string, string>>;
        readonly secrets: readonly string[];
      }> => {
        const headers: Record<string, string> = {
          ...(baseProfile.defaultHeaders ?? {}),
          ...(options.headers ?? {}),
        };

        const rawCred = await context.credentials?.resolve({
          providerId: context.providerId,
          endpointOrigin: resolvedEndpoint.origin,
          operation,
          forceRefresh: false,
        });

        if (rawCred === undefined && !requireAuth) {
          return { headers, secrets: [] };
        }

        const valid = assertValidCredential(rawCred, context.providerId, requireAuth);
        const secrets = extractCredentialSecrets(valid);

        if (valid.kind === "none") {
          return { headers, secrets };
        }
        if (valid.kind === "api_key") {
          if (baseProfile.authHeaderMode === "azure_api_key") {
            headers["api-key"] = valid.apiKey;
          } else {
            headers["authorization"] = `Bearer ${valid.apiKey}`;
          }
          return { headers, secrets };
        }
        if (valid.kind === "bearer_token") {
          headers["authorization"] = `Bearer ${valid.token}`;
          return { headers, secrets };
        }
        if (valid.kind === "oauth_token") {
          headers["authorization"] = `${valid.tokenType ?? "Bearer"} ${valid.accessToken}`;
          return { headers, secrets };
        }
        if (valid.kind === "custom_headers") {
          Object.assign(headers, valid.headers);
          return { headers, secrets };
        }
        throw new InvalidConfigError(
          `Unsupported credential kind "${valid.kind}" for "${context.providerId}"`,
          { providerId: context.providerId },
        );
      };

      return {
        providerId: context.providerId,

        capabilities(modelId?: string): ProviderCapabilities {
          return getCompatibleProfileCapabilities(effectiveProfile, modelId);
        },

        async generate(request: InferenceRequest): Promise<InferenceResponse> {
          const runGenerate = () =>
            executeOpenAIChatGenerate({
              request,
              profile: effectiveProfile,
              endpoint: resolvedEndpoint,
              http: context.http,
              path: "/chat/completions",
              ...(hasQuery ? { query } : {}),
              resolveHeaders: () => resolveHeaders("generate"),
              ...(options.structuredValidator === undefined
                ? {}
                : { structuredValidator: options.structuredValidator }),
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
          return localLimiter !== undefined
            ? await localLimiter.run(runGenerate, request.options?.signal, context.providerId)
            : await runGenerate();
        },

        stream(request: InferenceRequest): InferenceStream {
          const { modelId, body } = buildOpenAIChatRequestBody(request, effectiveProfile, true);
          const startStream = () =>
            streamOpenAIChatCompletion({
              providerId: context.providerId,
              modelId,
              path: "/chat/completions",
              ...(hasQuery ? { query } : {}),
              body,
              endpoint: resolvedEndpoint,
              http: context.http,
              resolveHeaders: () => resolveHeaders("stream"),
              ...(request.options?.signal === undefined ? {} : { signal: request.options.signal }),
              ...(request.options?.timeoutMs === undefined ? {} : { timeoutMs: request.options.timeoutMs }),
              isLocal: isLocalEndpoint,
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
          return localLimiter !== undefined
            ? localLimiter.wrapStream(startStream, request.options?.signal, context.providerId)
            : startStream();
        },

        async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
          if (!effectiveProfile.supportsEmbeddings) {
            throw new UnsupportedOperationError(
              `Provider "${context.providerId}" does not support embeddings`,
              { providerId: context.providerId, details: { operation: "embed" } },
            );
          }
          const runEmbed = () =>
            executeOpenAIEmbeddings({
              providerId: context.providerId,
              request,
              endpoint: resolvedEndpoint,
              http: context.http,
              ...(hasQuery ? { query } : {}),
              isLocal: isLocalEndpoint,
              resolveHeaders: () => resolveHeaders("embed"),
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
          return localLimiter !== undefined
            ? await localLimiter.run(runEmbed, request.signal, context.providerId)
            : await runEmbed();
        },

        async discoverModels(): Promise<readonly ModelMetadata[]> {
          if (!effectiveProfile.supportsModelsDiscovery) {
            throw new UnsupportedOperationError(
              `Provider "${context.providerId}" does not expose /models discovery`,
              { providerId: context.providerId, details: { operation: "discoverModels" } },
            );
          }
          return await discoverOpenAIModels({
            providerId: context.providerId,
            endpoint: resolvedEndpoint,
            http: context.http,
            ...(hasQuery ? { query } : {}),
            isLocal: isLocalEndpoint,
            resolveHeaders: () => resolveHeaders("discover_models"),
            ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
          });
        },
      };
    },
  };
}
