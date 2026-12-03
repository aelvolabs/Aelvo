import { assertValidCredential, extractCredentialSecrets } from "../../auth/credentials.js";
import { capability, createCapabilities } from "../../capabilities/matrix.js";
import type { ProviderCapabilities } from "../../contracts/capabilities.js";
import type {
  EmbeddingRequest,
  EmbeddingResponse,
  InferenceRequest,
  InferenceResponse,
  InferenceStream,
} from "../../contracts/inference.js";
import {
  AuthenticationError,
  InvalidConfigError,
  UnsupportedModelError,
} from "../../errors/sdk-error.js";
import { validateTrustedEndpoint } from "../../transport/endpoint.js";
import type {
  ProviderAdapterContext,
  ProviderAdapterFactory,
  ProviderAdapterInstance,
} from "../adapter.js";
import {
  buildOpenAIChatRequestBody,
  executeOpenAIChatGenerate,
  type OpenAIChatProfileConfig,
  type OpenAIStructuredValidator,
} from "../openai/chat/client.js";
import { streamOpenAIChatCompletion } from "../openai/chat/streaming.js";
import { executeOpenAIEmbeddings } from "../openai/embeddings.js";

export interface AzureOpenAIAdapterOptions {
  readonly resourceName?: string;
  readonly baseUrl?: string;
  readonly deployment?: string;
  readonly apiVersion?: string;
  readonly apiMode?: "deployments" | "v1";
  readonly structuredValidator?: OpenAIStructuredValidator;
}

const AZURE_CHAT_PROFILE: OpenAIChatProfileConfig = {
  providerId: "azure",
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
  supportsModelsDiscovery: false,
  isLocal: false,
};

export function buildAzureOpenAIEndpointOrigin(resourceName: string): string {
  const clean = resourceName.trim();
  if (!clean) {
    throw new InvalidConfigError("Azure OpenAI resourceName must not be empty", {
      providerId: "azure",
    });
  }
  return `https://${clean}.openai.azure.com`;
}

/**
 * Dedicated Azure OpenAI enterprise adapter supporting deployment-scoped URLs,
 * Azure OpenAI v1 paths, `api-key` authentication, and Entra ID OAuth tokens
 * with automatic force-refresh on 401.
 */
export function createAzureOpenAIAdapter(
  options: AzureOpenAIAdapterOptions = {},
): ProviderAdapterFactory {
  const apiMode = options.apiMode ?? "deployments";
  const apiVersion = options.apiVersion ?? "2024-10-21";

  return {
    id: "azure",
    displayName: "Azure OpenAI (Enterprise)",
    requireAuth: true,
    async create(context: ProviderAdapterContext): Promise<ProviderAdapterInstance> {
      const rawUrl =
        options.baseUrl ??
        (options.resourceName !== undefined
          ? buildAzureOpenAIEndpointOrigin(options.resourceName)
          : undefined);
      if (rawUrl === undefined && context.endpoint === undefined) {
        throw new InvalidConfigError(
          "Azure OpenAI adapter requires either baseUrl or resourceName",
          { providerId: context.providerId },
        );
      }

      const endpoint =
        context.endpoint ??
        (await validateTrustedEndpoint(
          { baseUrl: rawUrl!, trustKind: "cloud_https" },
          context.providerId,
        ));

      const resolveHeaders = async (
        operation: "generate" | "stream" | "embed",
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
          return { headers: { "api-key": valid.apiKey }, secrets };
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
          `Unsupported credential kind "${valid.kind}" for Azure OpenAI adapter`,
          { providerId: context.providerId },
        );
      };

      const resolveDeployment = (requestModelId: string, extDeployment: unknown): string => {
        if (typeof extDeployment === "string" && extDeployment.trim().length > 0) {
          return extDeployment.trim();
        }
        if (options.deployment !== undefined && options.deployment.trim().length > 0) {
          return options.deployment.trim();
        }
        return requestModelId;
      };

      const buildPathAndQuery = (
        deployment: string,
        operation: "chat/completions" | "embeddings",
      ): { readonly path: string; readonly query?: Readonly<Record<string, string>> } => {
        if (apiMode === "v1") {
          return { path: `/openai/v1/${operation}` };
        }
        return {
          path: `/openai/deployments/${encodeURIComponent(deployment)}/${operation}`,
          query: { "api-version": apiVersion },
        };
      };

      const reclassifyDeploymentError = (err: unknown, deployment: string): never => {
        if (err instanceof UnsupportedModelError) {
          throw err;
        }
        if (
          err instanceof Error &&
          /DeploymentNotFound/i.test(err.message)
        ) {
          throw new UnsupportedModelError(
            `Azure OpenAI deployment "${deployment}" was not found`,
            { providerId: context.providerId, stage: "response", cause: err },
          );
        }
        throw err;
      };

      return {
        providerId: context.providerId,

        capabilities(): ProviderCapabilities {
          return createCapabilities(
            {
              textGeneration: capability("supported", "documented"),
              streaming: capability("supported", "documented"),
              functionCalling: capability("supported", "documented"),
              parallelFunctionCalling: capability("supported", "documented"),
              structuredOutputs: capability("supported", "documented"),
              embeddings: capability("supported", "documented"),
              reasoning: capability("supported", "documented"),
              imageInput: capability("supported", "documented"),
              localInference: capability("unsupported", "documented"),
            },
            "unknown",
            "documented",
          );
        },

        async generate(request: InferenceRequest): Promise<InferenceResponse> {
          const requestedModel =
            typeof request.model === "string" ? request.model : request.model.modelId;
          const deployment = resolveDeployment(
            requestedModel,
            request.options?.extensions?.["deployment"],
          );
          const { path, query } = buildPathAndQuery(deployment, "chat/completions");

          const executeOnce = async (forceRefresh: boolean): Promise<InferenceResponse> => {
            const res = await executeOpenAIChatGenerate({
              request,
              profile: { ...AZURE_CHAT_PROFILE, providerId: context.providerId },
              endpoint,
              http: context.http,
              path,
              ...(query === undefined ? {} : { query }),
              resolveHeaders: () => resolveHeaders("generate", forceRefresh),
              ...(options.structuredValidator === undefined
                ? {}
                : { structuredValidator: options.structuredValidator }),
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });
            return {
              ...res,
              rawMetadata: {
                ...res.rawMetadata,
                azureDeployment: deployment,
                azureApiMode: apiMode,
                azureApiVersion: apiVersion,
              },
            };
          };

          try {
            return await executeOnce(false);
          } catch (err) {
            if (err instanceof AuthenticationError) {
              try {
                return await executeOnce(true);
              } catch (retryErr) {
                return reclassifyDeploymentError(retryErr, deployment);
              }
            }
            return reclassifyDeploymentError(err, deployment);
          }
        },

        stream(request: InferenceRequest): InferenceStream {
          const requestedModel =
            typeof request.model === "string" ? request.model : request.model.modelId;
          const deployment = resolveDeployment(
            requestedModel,
            request.options?.extensions?.["deployment"],
          );
          const effectiveRequest =
            apiMode === "v1" && deployment !== requestedModel
              ? { ...request, model: deployment }
              : request;
          const { modelId, body } = buildOpenAIChatRequestBody(
            effectiveRequest,
            { ...AZURE_CHAT_PROFILE, providerId: context.providerId },
            true,
          );
          const { path, query } = buildPathAndQuery(deployment, "chat/completions");
          return streamOpenAIChatCompletion({
            providerId: context.providerId,
            modelId,
            path,
            ...(query === undefined ? {} : { query }),
            body,
            endpoint,
            http: context.http,
            resolveHeaders: () => resolveHeaders("stream", false),
            ...(request.options?.signal === undefined ? {} : { signal: request.options.signal }),
            ...(request.options?.timeoutMs === undefined ? {} : { timeoutMs: request.options.timeoutMs }),
            isLocal: false,
            ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
          });
        },

        async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
          const requestedModel =
            typeof request.model === "string" ? request.model : request.model.modelId;
          const deployment = resolveDeployment(
            requestedModel,
            request.extensions?.["deployment"],
          );
          const { path, query } = buildPathAndQuery(deployment, "embeddings");

          const executeOnce = async (forceRefresh: boolean): Promise<EmbeddingResponse> =>
            await executeOpenAIEmbeddings({
              providerId: context.providerId,
              request,
              endpoint,
              http: context.http,
              path,
              ...(query === undefined ? {} : { query }),
              isLocal: false,
              resolveHeaders: () => resolveHeaders("embed", forceRefresh),
              ...(context.telemetry === undefined ? {} : { telemetry: context.telemetry }),
            });

          try {
            return await executeOnce(false);
          } catch (err) {
            if (err instanceof AuthenticationError) {
              return await executeOnce(true);
            }
            return reclassifyDeploymentError(err, deployment);
          }
        },
      };
    },
  };
}
