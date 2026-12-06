import { createAIClient, type AIClient, type ProviderRegistrationInput } from "@aelvo/sdk";
import { UsageLedger } from "@aelvo/sdk/accounting";
import { ModelCatalog } from "@aelvo/sdk/catalog";
import { evaluateContextBudget, type ContextBudgetDiagnostic } from "@aelvo/sdk/context";
import type {
  EmbeddingRequest,
  EmbeddingResponse,
  InferenceRequest,
  ModelMetadata,
  RerankRequest,
  RerankResponse,
} from "@aelvo/sdk/contracts";
import { createAnthropicAdapter } from "@aelvo/sdk/providers/anthropic";
import { createAzureOpenAIAdapter } from "@aelvo/sdk/providers/azure";
import { createBedrockAdapter } from "@aelvo/sdk/providers/bedrock";
import { createCohereAdapter } from "@aelvo/sdk/providers/cohere";
import { createCompatibleAdapter } from "@aelvo/sdk/providers/compatible";
import { createGoogleAdapter } from "@aelvo/sdk/providers/google";
import { createOllamaAdapter } from "@aelvo/sdk/providers/ollama";
import { createOpenAIAdapter } from "@aelvo/sdk/providers/openai";
import { createVertexAdapter } from "@aelvo/sdk/providers/vertex";
import { ProviderHealthTracker } from "@aelvo/sdk/resilience";
import { createModelRouter, type ModelRouter, type RoutingTaskRequirements, type RoutingDecision } from "@aelvo/sdk/routing";
import type { AelvoConfig } from "../../config/index.js";
import type { Logger } from "../../observability/logger.js";
import type { RuntimeMetrics } from "../../observability/metrics.js";
import { GOOGLE_API_KEY_CREDENTIAL } from "../../security/credentials/provider.js";
import type { CredentialService } from "../../security/credentials/service.js";
import { AelvoError } from "../../shared/errors/index.js";
import type { ProviderGateway } from "../providers/types.js";
import { UnconfiguredGateway } from "../providers/unconfigured.js";
import { ApplicationCredentialBridge, type ProviderCredentialStatus } from "./credential-bridge.js";
import {
  buildProviderConfig,
  loadPersistedIntelligenceConfig,
  savePersistedIntelligenceConfig,
  type IntelligenceProviderCatalogConfig,
  type ModelRole,
  type ModelRoleBinding,
  type PersistedProviderPatch,
  type ProviderEndpointConfig,
} from "./provider-config.js";
import { SdkProviderGateway } from "./sdk-gateway.js";
import { SdkLiveTransport } from "./sdk-live-transport.js";

export interface IntelligenceRuntimeOptions {
  readonly config: AelvoConfig;
  readonly credentials: CredentialService;
  readonly logger: Logger;
  readonly metrics: RuntimeMetrics;
  readonly env?: NodeJS.ProcessEnv;
}

export interface ProviderSummary {
  readonly providerId: string;
  readonly kind: ProviderEndpointConfig["kind"];
  readonly enabled: boolean;
  readonly credentialConfigured: boolean;
  readonly credentialSource: ProviderCredentialStatus["source"];
  readonly verificationTier: ProviderEndpointConfig["verificationTier"];
  readonly verificationNote: string;
  readonly baseUrl?: string;
}

/**
 * Unified host-level Intelligence Runtime bridging AELVO Assistant to `@aelvo/sdk`.
 * Owns lazy `AIClient` lifecycle, credential rotation invalidation, multi-provider
 * configuration, role bindings, optional routing, usage accounting, and context budgets.
 */
export class IntelligenceRuntime {
  readonly credentialBridge: ApplicationCredentialBridge;
  readonly providerConfig: IntelligenceProviderCatalogConfig;
  readonly catalog: ModelCatalog;
  readonly health: ProviderHealthTracker;
  readonly ledger: UsageLedger;
  private client: AIClient | undefined;
  private router: ModelRouter | undefined;
  private closed = false;

  constructor(private readonly options: IntelligenceRuntimeOptions) {
    this.credentialBridge = new ApplicationCredentialBridge(
      options.credentials,
      options.config,
      options.env,
    );
    const persisted = loadPersistedIntelligenceConfig(options.config.dataDir);
    this.providerConfig = buildProviderConfig(options.config, options.env, persisted);
    this.catalog = new ModelCatalog();
    this.health = new ProviderHealthTracker();
    this.ledger = new UsageLedger();
  }

  get engineMode() {
    return this.providerConfig.engine;
  }

  get activeProviderId(): string {
    return this.providerConfig.activeProviderId;
  }

  getOrCreateClient(): AIClient {
    if (this.closed) {
      throw new Error("IntelligenceRuntime has been closed");
    }
    if (this.client !== undefined) return this.client;

    const providers: Record<string, ProviderRegistrationInput> = {};
    for (const [id, cfg] of Object.entries(this.providerConfig.providers)) {
      if (!cfg.enabled) continue;
      const reg = this.buildProviderRegistration(id, cfg);
      if (reg !== undefined) {
        providers[id] = reg;
      }
    }

    this.client = createAIClient({
      defaultProvider: this.providerConfig.activeProviderId,
      providers,
      credentials: this.credentialBridge,
    });
    return this.client;
  }

  getRouter(): ModelRouter {
    if (this.router !== undefined) return this.router;
    this.router = createModelRouter({
      clients: this.getOrCreateClient(),
      catalog: this.catalog,
      health: this.health,
    });
    return this.router;
  }

  async createGatewayForRole(role: ModelRole = "primary"): Promise<{
    gateway: ProviderGateway;
    credentialStatus: ProviderCredentialStatus;
  }> {
    const binding = this.providerConfig.roles[role];
    const providerId = binding.providerId;
    const model = binding.modelId;
    const credentialStatus = await this.credentialBridge.inspectStatus(providerId);

    if (!credentialStatus.configured) {
      return {
        gateway: new UnconfiguredGateway(
          `Provider '${providerId}' has no credential configured. Open Settings -> Intelligence to add a key or configure a local endpoint.`,
        ),
        credentialStatus,
      };
    }
    if (model === undefined) {
      return {
        gateway: new UnconfiguredGateway(
          `Provider '${providerId}' is authenticated, but no '${role}' model is selected. Open Settings -> Intelligence, click Discover models, and click 'Use primary' on a model.`,
        ),
        credentialStatus,
      };
    }

    const gateway = new SdkProviderGateway({
      client: this.getOrCreateClient(),
      providerId,
      model,
      logger: this.options.logger,
      metrics: this.options.metrics,
    });
    return { gateway, credentialStatus };
  }

  createLiveTransport(providerId = this.providerConfig.roles.voice.providerId): SdkLiveTransport {
    return new SdkLiveTransport(() => this.getOrCreateClient(), providerId);
  }

  async discoverModels(providerId = this.providerConfig.activeProviderId): Promise<readonly ModelMetadata[]> {
    const models = await this.getOrCreateClient().discoverModels(providerId);
    for (const m of models) {
      this.catalog.registerModel({
        ...m,
        endpointOrigin: m.endpointOrigin ?? "unknown://discovered",
        isLocal: m.capabilities.localInference.support === "supported",
        provenance: "discovered",
      });
    }
    return models;
  }

  async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
    return this.getOrCreateClient().embed(request);
  }

  async rerank(request: RerankRequest): Promise<RerankResponse> {
    return this.getOrCreateClient().rerank(request);
  }

  async selectRoute(requirements: RoutingTaskRequirements): Promise<RoutingDecision> {
    const effective: RoutingTaskRequirements = {
      ...requirements,
      ...(this.providerConfig.routing.localOnly ? { localOnly: true } : {}),
      privacy: requirements.privacy ?? this.providerConfig.routing.privacy,
    };
    return this.getRouter().select(effective);
  }

  estimateContextBudget(request: InferenceRequest, contextWindowTokens?: number): ContextBudgetDiagnostic {
    return evaluateContextBudget({
      request,
      ...(contextWindowTokens === undefined ? {} : { contextWindowTokens }),
    });
  }

  async configureProvider(providerId: string, patch: PersistedProviderPatch): Promise<ProviderSummary[]> {
    const existing = this.providerConfig.providers[providerId];
    if (!existing) {
      throw new AelvoError("TOOL_NOT_FOUND", `Unknown provider '${providerId}'`);
    }
    this.providerConfig.providers[providerId] = {
      ...existing,
      ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      ...(patch.baseUrl ? { baseUrl: patch.baseUrl } : {}),
      ...(patch.allowInsecureLocalHttp !== undefined
        ? { allowInsecureLocalHttp: patch.allowInsecureLocalHttp }
        : {}),
      ...(patch.region ? { region: patch.region } : {}),
      ...(patch.projectId ? { projectId: patch.projectId } : {}),
      ...(patch.resourceName ? { resourceName: patch.resourceName } : {}),
      ...(patch.deployment ? { deployment: patch.deployment } : {}),
    };
    savePersistedIntelligenceConfig(this.options.config.dataDir, this.providerConfig);
    await this.invalidateClients();
    return this.listProviderSummaries();
  }

  async setRoleBinding(role: ModelRole, binding: Omit<ModelRoleBinding, "role">): Promise<Readonly<Record<ModelRole, ModelRoleBinding>>> {
    if (!this.providerConfig.providers[binding.providerId]) {
      throw new AelvoError("TOOL_NOT_FOUND", `Unknown provider '${binding.providerId}'`);
    }
    this.providerConfig.roles[role] = {
      role,
      providerId: binding.providerId,
      ...(binding.modelId?.trim() ? { modelId: binding.modelId.trim() } : {}),
    };
    if (role === "primary") {
      this.providerConfig.activeProviderId = binding.providerId;
    }
    savePersistedIntelligenceConfig(this.options.config.dataDir, this.providerConfig);
    await this.invalidateClients();
    return this.providerConfig.roles;
  }

  async setProviderCredential(
    providerId: string,
    input: {
      readonly apiKey?: string;
      readonly accessKeyId?: string;
      readonly secretAccessKey?: string;
      readonly sessionToken?: string;
      readonly oauthToken?: string;
    },
  ): Promise<ProviderCredentialStatus> {
    if (!this.providerConfig.providers[providerId]) {
      throw new AelvoError("TOOL_NOT_FOUND", `Unknown provider '${providerId}'`);
    }
    if (providerId === "google") {
      const key = input.apiKey?.trim();
      if (!key) throw new AelvoError("CREDENTIAL_INVALID", "API key is required");
      await this.options.credentials.set(GOOGLE_API_KEY_CREDENTIAL, key, {
        credentialType: "api_key",
        label: "Google Gemini API Key",
      });
    } else if (providerId === "bedrock") {
      const ak = input.accessKeyId?.trim();
      const sk = input.secretAccessKey?.trim();
      if (!ak || !sk) {
        throw new AelvoError("CREDENTIAL_INVALID", "AWS access key ID and secret access key are required");
      }
      await this.options.credentials.set("bedrock.access-key-id", ak, {
        credentialType: "api_key",
        label: "AWS Bedrock Access Key ID",
      });
      await this.options.credentials.set("bedrock.secret-access-key", sk, {
        credentialType: "api_key",
        label: "AWS Bedrock Secret Access Key",
      });
      if (input.sessionToken?.trim()) {
        await this.options.credentials.set("bedrock.session-token", input.sessionToken.trim(), {
          credentialType: "oauth_token",
          label: "AWS Bedrock Session Token",
        });
      }
    } else if (providerId === "vertex") {
      const tok = (input.oauthToken ?? input.apiKey)?.trim();
      if (!tok) throw new AelvoError("CREDENTIAL_INVALID", "Vertex OAuth access token is required");
      await this.options.credentials.set("vertex.oauth-token", tok, {
        credentialType: "oauth_token",
        label: "Google Vertex AI OAuth Token",
      });
    } else {
      const key = (input.apiKey ?? input.oauthToken)?.trim();
      if (!key) throw new AelvoError("CREDENTIAL_INVALID", "API key is required");
      const storeKey =
        providerId === "openai"
          ? "openai.api-key"
          : providerId === "anthropic"
            ? "anthropic.api-key"
            : providerId === "cohere"
              ? "cohere.api-key"
              : providerId === "azure"
                ? "azure.api-key"
                : `${providerId}.api-key`;
      await this.options.credentials.set(storeKey, key, {
        credentialType: "api_key",
        label: `${providerId} API Key`,
      });
    }
    await this.invalidateClients();
    return this.credentialBridge.inspectStatus(providerId);
  }

  async removeProviderCredential(providerId: string): Promise<ProviderCredentialStatus> {
    if (providerId === "google") {
      await this.options.credentials.delete(GOOGLE_API_KEY_CREDENTIAL);
    } else if (providerId === "bedrock") {
      await this.options.credentials.delete("bedrock.access-key-id");
      await this.options.credentials.delete("bedrock.secret-access-key");
      await this.options.credentials.delete("bedrock.session-token");
    } else if (providerId === "vertex") {
      await this.options.credentials.delete("vertex.oauth-token");
    } else {
      const storeKey =
        providerId === "openai"
          ? "openai.api-key"
          : providerId === "anthropic"
            ? "anthropic.api-key"
            : providerId === "cohere"
              ? "cohere.api-key"
              : providerId === "azure"
                ? "azure.api-key"
                : `${providerId}.api-key`;
      await this.options.credentials.delete(storeKey);
    }
    await this.invalidateClients();
    return this.credentialBridge.inspectStatus(providerId);
  }

  async testProviderConnection(providerId: string): Promise<{
    readonly providerId: string;
    readonly status:
      | "connected"
      | "credential_invalid"
      | "quota_exhausted"
      | "endpoint_unavailable"
      | "unconfigured"
      | "unsupported";
    readonly detail: string;
    readonly models: readonly ModelMetadata[];
  }> {
    const cfg = this.providerConfig.providers[providerId];
    if (!cfg) {
      return { providerId, status: "unsupported", detail: `Unknown provider '${providerId}'`, models: [] };
    }
    if (!cfg.enabled) {
      return { providerId, status: "unconfigured", detail: "Provider is disabled; enable it first.", models: [] };
    }
    if (cfg.kind === "local" && !cfg.baseUrl) {
      return { providerId, status: "unconfigured", detail: "Local endpoint URL is required.", models: [] };
    }
    const cred = await this.credentialBridge.inspectStatus(providerId);
    if (!cred.configured && cfg.kind === "cloud") {
      return { providerId, status: "unconfigured", detail: "No credential configured.", models: [] };
    }
    try {
      const models = await this.discoverModels(providerId);
      return {
        providerId,
        status: "connected",
        detail: `Connected; discovered ${models.length} model(s).`,
        models,
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const lower = msg.toLowerCase();
      if (lower.includes("401") || lower.includes("403") || lower.includes("unauthorized") || lower.includes("invalid") || lower.includes("api key")) {
        return { providerId, status: "credential_invalid", detail: msg, models: [] };
      }
      if (lower.includes("429") || lower.includes("quota") || lower.includes("resource_exhausted")) {
        return { providerId, status: "quota_exhausted", detail: msg, models: [] };
      }
      if (lower.includes("econnrefused") || lower.includes("fetch failed") || lower.includes("enotfound") || lower.includes("timeout")) {
        return { providerId, status: "endpoint_unavailable", detail: msg, models: [] };
      }
      return { providerId, status: "endpoint_unavailable", detail: msg, models: [] };
    }
  }

  async listProviderSummaries(): Promise<ProviderSummary[]> {
    const out: ProviderSummary[] = [];
    for (const cfg of Object.values(this.providerConfig.providers)) {
      const cred = await this.credentialBridge.inspectStatus(cfg.providerId);
      out.push({
        providerId: cfg.providerId,
        kind: cfg.kind,
        enabled: cfg.enabled,
        credentialConfigured: cred.configured,
        credentialSource: cred.source,
        verificationTier: cfg.verificationTier,
        verificationNote: cfg.verificationNote,
        ...(cfg.baseUrl === undefined ? {} : { baseUrl: cfg.baseUrl }),
      });
    }
    return out;
  }

  getUsageTotals() {
    return this.ledger.getTotals();
  }

  /**
   * Rotate/invalidate cached SDK clients cleanly when credentials change so stale
   * clients cannot continue serving requests on revoked secret material.
   */
  async invalidateClients(): Promise<void> {
    this.router = undefined;
    const prev = this.client;
    this.client = undefined;
    if (prev !== undefined) {
      await prev.close();
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.invalidateClients();
  }

  private buildProviderRegistration(id: string, cfg: ProviderEndpointConfig): ProviderRegistrationInput | undefined {
    switch (id) {
      case "google":
        return { adapter: createGoogleAdapter() };
      case "openai":
        return { adapter: createOpenAIAdapter() };
      case "anthropic":
        return { adapter: createAnthropicAdapter() };
      case "cohere":
        return { adapter: createCohereAdapter() };
      case "bedrock":
        return cfg.region
          ? { adapter: createBedrockAdapter({ region: cfg.region }) }
          : undefined;
      case "azure":
        return cfg.resourceName && cfg.deployment
          ? { adapter: createAzureOpenAIAdapter({ resourceName: cfg.resourceName, deployment: cfg.deployment }) }
          : undefined;
      case "vertex":
        return cfg.projectId
          ? { adapter: createVertexAdapter({ projectId: cfg.projectId, location: cfg.region ?? "us-central1" }) }
          : undefined;
      case "ollama":
        return cfg.baseUrl
          ? {
              adapter: createOllamaAdapter({
                baseUrl: cfg.baseUrl,
                allowInsecureLocalHttp: cfg.allowInsecureLocalHttp ?? true,
              }),
              baseUrl: cfg.baseUrl,
              allowInsecureLocalHttp: cfg.allowInsecureLocalHttp ?? true,
            }
          : undefined;
      case "llamacpp":
      case "lmstudio":
      case "vllm":
      case "sglang":
        return cfg.baseUrl
          ? {
              adapter: createCompatibleAdapter({
                profile: id === "lmstudio" ? "lm-studio" : id,
                baseUrl: cfg.baseUrl,
                allowInsecureLocalHttp: cfg.allowInsecureLocalHttp ?? true,
              }),
              baseUrl: cfg.baseUrl,
              allowInsecureLocalHttp: cfg.allowInsecureLocalHttp ?? true,
            }
          : undefined;
      default:
        return undefined;
    }
  }
}
