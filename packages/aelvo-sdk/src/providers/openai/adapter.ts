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
import { InvalidConfigError } from "../../errors/sdk-error.js";
import { validateTrustedEndpoint } from "../../transport/endpoint.js";
import type { RealtimeTransport } from "../../transport/realtime.js";
import type {
  ProviderAdapterContext,
  ProviderAdapterFactory,
  ProviderAdapterInstance,
} from "../adapter.js";
import { getOpenAICapabilities } from "./capabilities.js";
import {
  buildOpenAIChatRequestBody,
  discoverOpenAIModels,
  executeOpenAIChatGenerate,
  type OpenAIChatProfileConfig,
  type OpenAIStructuredValidator,
} from "./chat/client.js";
import { streamOpenAIChatCompletion } from "./chat/streaming.js";
import { executeOpenAIEmbeddings } from "./embeddings.js";
import { OPENAI_DEFAULT_BASE_URL } from "./protocol.js";
import {
  connectOpenAIRealtimeSession,
  type OpenAIRealtimeProtocolVersion,
} from "./realtime/index.js";
import {
  executeOpenAIResponsesGenerate,
  streamOpenAIResponsesGenerate,
} from "./responses/client.js";

export interface OpenAIAdapterOptions {
  readonly baseUrl?: string;
  readonly realtimeBaseUrl?: string;
  readonly realtimeProtocolVersion?: OpenAIRealtimeProtocolVersion;
  readonly realtimeTransport?: RealtimeTransport;
  readonly apiMode?: "chat" | "responses";
  readonly organization?: string;
  readonly project?: string;
  readonly structuredValidator?: OpenAIStructuredValidator;
}

const OPENAI_CHAT_PROFILE: OpenAIChatProfileConfig = {
  providerId: "openai",
  supportsDeveloperRole: true,
  supportsMaxCompletionTokens: true,
  supportsTools: true,
  supportsToolChoice: true,
  supportsParallelToolCalls: true,
  supportsJsonSchema: true,
  supportsJsonObject: true,
  supportsStreamIncludeUsage: true,
  supportsReasoningEffort: true,
  supportsImageDetail: true,
  preserveReasoningContent: false,
  supportsModelsDiscovery: true,
  isLocal: false,
};

export function createOpenAIAdapter(options: OpenAIAdapterOptions = {}): ProviderAdapterFactory {
  const defaultMode = options.apiMode ?? "chat";

  return {
    id: "openai",
    displayName: "OpenAI (Direct Chat Completions & Responses)",
    requireAuth: true,
    async create(context: ProviderAdapterContext): Promise<ProviderAdapterInstance> {
      const endpoint =
        context.endpoint ??
        (await validateTrustedEndpoint(
          { baseUrl: options.baseUrl ?? OPENAI_DEFAULT_BASE_URL, trustKind: "cloud_https" },
          context.providerId,
        ));

      const resolveHeaders = async (
        operation: "generate" | "stream" | "embed" | "discover_models",
      ): Promise<{
        readonly headers: Readonly<Record<string, string>>;
        readonly secrets: readonly string[];
      }> => {
        const rawCred = await context.credentials?.resolve({
          providerId: context.providerId,
          endpointOrigin: endpoint.origin,
          operation,
          forceRefresh: false,
        });
        const valid = assertValidCredential(rawCred, context.providerId, true);
        const secrets = extractCredentialSecrets(valid);
        const headers: Record<string, string> = {};
        if (options.organization !== undefined) headers["openai-organization"] = options.organization;
        if (options.project !== undefined) headers["openai-project"] = options.project;

        if (valid.kind === "api_key") {
          headers["authorization"] = `Bearer ${valid.apiKey}`;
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
          `Unsupported credential kind "${valid.kind}" for OpenAI adapter`,
          { providerId: context.providerId },
        );
      };

      const useResponses = (request: InferenceRequest): boolean => {
        const extApi = request.options?.extensions?.["api"];
        if (extApi === "responses") return true;
        if (extApi === "chat") return false;
        return defaultMode === "responses";
      };

      return {
        providerId: context.providerId,

        capabilities(modelId?: string): ProviderCapabilities {
          return getOpenAICapabilities(modelId);
        },

        async generate(request: InferenceRequest): Promise<InferenceResponse> {
          if (useResponses(request)) {
            return await executeOpenAIResponsesGenerate({
              request,
              endpoint,
              http: context.http,
              resolveHeaders: () => resolveHeaders("generate"),
              ...(options.structuredValidator === undefined
                ? {}
                : { structuredValidator: options.structuredValidator }),
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
          }
          return await executeOpenAIChatGenerate({
            request,
            profile: { ...OPENAI_CHAT_PROFILE, providerId: context.providerId },
            endpoint,
            http: context.http,
            path: "/chat/completions",
            resolveHeaders: () => resolveHeaders("generate"),
            ...(options.structuredValidator === undefined
              ? {}
              : { structuredValidator: options.structuredValidator }),
            ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
          });
        },

        stream(request: InferenceRequest): InferenceStream {
          if (useResponses(request)) {
            return streamOpenAIResponsesGenerate({
              request,
              endpoint,
              http: context.http,
              resolveHeaders: () => resolveHeaders("stream"),
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
          }
          const { modelId, body } = buildOpenAIChatRequestBody(
            request,
            { ...OPENAI_CHAT_PROFILE, providerId: context.providerId },
            true,
          );
          return streamOpenAIChatCompletion({
            providerId: context.providerId,
            modelId,
            path: "/chat/completions",
            body,
            endpoint,
            http: context.http,
            resolveHeaders: () => resolveHeaders("stream"),
            ...(request.options?.signal === undefined ? {} : { signal: request.options.signal }),
            ...(request.options?.timeoutMs === undefined ? {} : { timeoutMs: request.options.timeoutMs }),
            ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
          });
        },

        async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
          return await executeOpenAIEmbeddings({
            providerId: context.providerId,
            request,
            endpoint,
            http: context.http,
            resolveHeaders: () => resolveHeaders("embed"),
            ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
          });
        },

        async discoverModels(): Promise<readonly ModelMetadata[]> {
          return await discoverOpenAIModels({
            providerId: context.providerId,
            endpoint,
            http: context.http,
            resolveHeaders: () => resolveHeaders("discover_models"),
            ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
          });
        },

        async connectRealtime(config: RealtimeSessionConfig): Promise<RealtimeSessionBoundary> {
          return await connectOpenAIRealtimeSession({
            config,
            providerId: context.providerId,
            ...(context.credentials === undefined ? {} : { credentials: context.credentials }),
            ...(options.realtimeBaseUrl === undefined ? {} : { baseUrl: options.realtimeBaseUrl }),
            ...(options.realtimeProtocolVersion === undefined
              ? {}
              : { protocolVersion: options.realtimeProtocolVersion }),
            ...(options.realtimeTransport === undefined
              ? {}
              : { transport: options.realtimeTransport }),
            ...(options.organization === undefined ? {} : { organization: options.organization }),
            ...(options.project === undefined ? {} : { project: options.project }),
            ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
          });
        },
      };
    },
  };
}
