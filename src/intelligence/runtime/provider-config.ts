import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AelvoConfig } from "../../config/index.js";

export type ModelRole =
  | "primary"
  | "voice"
  | "planning"
  | "reasoning"
  | "fast"
  | "embedding"
  | "local"
  | "structured";

export type ProviderVerificationTier =
  | "actual_provider_verified"
  | "deterministically_tested"
  | "unconfigured";

export type ProviderEngineMode = "sdk" | "legacy_google";

export interface ProviderEndpointConfig {
  readonly providerId: string;
  readonly kind: "cloud" | "local" | "compatible";
  readonly enabled: boolean;
  readonly baseUrl?: string;
  readonly allowInsecureLocalHttp?: boolean;
  readonly region?: string;
  readonly projectId?: string;
  readonly resourceName?: string;
  readonly deployment?: string;
  readonly verificationTier: ProviderVerificationTier;
  readonly verificationNote: string;
}

export interface ModelRoleBinding {
  readonly role: ModelRole;
  readonly providerId: string;
  readonly modelId?: string;
}

export interface IntelligenceRoutingConfig {
  readonly enabled: boolean;
  readonly localOnly: boolean;
  readonly privacy: "standard" | "local-only" | "approved-cloud-only";
  readonly maxCostPerRequest?: number;
}

export interface IntelligenceProviderCatalogConfig {
  readonly engine: ProviderEngineMode;
  activeProviderId: string;
  readonly providers: Record<string, ProviderEndpointConfig>;
  readonly roles: Record<ModelRole, ModelRoleBinding>;
  readonly routing: IntelligenceRoutingConfig;
}

export interface PersistedProviderPatch {
  readonly enabled?: boolean;
  readonly baseUrl?: string;
  readonly allowInsecureLocalHttp?: boolean;
  readonly region?: string;
  readonly projectId?: string;
  readonly resourceName?: string;
  readonly deployment?: string;
}

export interface PersistedIntelligenceConfig {
  readonly activeProviderId?: string;
  readonly providers?: Record<string, PersistedProviderPatch>;
  readonly roles?: Partial<Record<ModelRole, ModelRoleBinding>>;
  readonly routing?: Partial<IntelligenceRoutingConfig>;
}

const INTELLIGENCE_CONFIG_FILE = "intelligence-config.json";

export function loadPersistedIntelligenceConfig(dataDir: string): PersistedIntelligenceConfig {
  try {
    const filePath = join(dataDir, INTELLIGENCE_CONFIG_FILE);
    if (!existsSync(filePath)) return {};
    const parsed = JSON.parse(readFileSync(filePath, "utf8")) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return {};
    return parsed as PersistedIntelligenceConfig;
  } catch {
    return {};
  }
}

export function savePersistedIntelligenceConfig(dataDir: string, cfg: IntelligenceProviderCatalogConfig): void {
  const filePath = join(dataDir, INTELLIGENCE_CONFIG_FILE);
  mkdirSync(dirname(filePath), { recursive: true });
  const providers: Record<string, PersistedProviderPatch> = {};
  for (const [id, p] of Object.entries(cfg.providers)) {
    providers[id] = {
      enabled: p.enabled,
      ...(p.baseUrl !== undefined ? { baseUrl: p.baseUrl } : {}),
      ...(p.allowInsecureLocalHttp !== undefined ? { allowInsecureLocalHttp: p.allowInsecureLocalHttp } : {}),
      ...(p.region !== undefined ? { region: p.region } : {}),
      ...(p.projectId !== undefined ? { projectId: p.projectId } : {}),
      ...(p.resourceName !== undefined ? { resourceName: p.resourceName } : {}),
      ...(p.deployment !== undefined ? { deployment: p.deployment } : {}),
    };
  }
  const payload: PersistedIntelligenceConfig = {
    activeProviderId: cfg.activeProviderId,
    providers,
    roles: { ...cfg.roles },
    routing: { ...cfg.routing },
  };
  writeFileSync(filePath, JSON.stringify(payload, null, 2), { encoding: "utf8", mode: 0o600 });
}

export function buildProviderConfig(
  config: AelvoConfig,
  env: NodeJS.ProcessEnv = process.env,
  persisted: PersistedIntelligenceConfig = {},
): IntelligenceProviderCatalogConfig {
  const engine: ProviderEngineMode =
    env["AELVO_PROVIDER_ENGINE"] === "legacy_google" ? "legacy_google" : "sdk";
  const activeProviderId = persisted.activeProviderId?.trim() || env["AELVO_PROVIDER"]?.trim() || "google";
  const primaryModel = persisted.roles?.primary?.modelId ?? config.model;
  const voiceModel = persisted.roles?.voice?.modelId ?? config.liveModel;

  const providers: Record<string, ProviderEndpointConfig> = {
    google: {
      providerId: "google",
      kind: "cloud",
      enabled: true,
      verificationTier: "actual_provider_verified",
      verificationNote: "Verified against live Gemini REST & Live APIs with GEMINI_API_KEY (gemini-3.5-flash-lite, gemini-embedding-001, gemini-3.8-live).",
    },
    openai: {
      providerId: "openai",
      kind: "cloud",
      enabled: true,
      verificationTier: "deterministically_tested",
      verificationNote: "Verified via loopback wire protocol & differential tests; live OpenAI API credential-blocked on host.",
    },
    anthropic: {
      providerId: "anthropic",
      kind: "cloud",
      enabled: true,
      verificationTier: "deterministically_tested",
      verificationNote: "Verified via loopback Messages API tests; live Anthropic API credential-blocked on host.",
    },
    cohere: {
      providerId: "cohere",
      kind: "cloud",
      enabled: true,
      verificationTier: "deterministically_tested",
      verificationNote: "Verified via loopback Cohere v2 tests; live Cohere API credential-blocked on host.",
    },
    bedrock: {
      providerId: "bedrock",
      kind: "cloud",
      enabled: Boolean(env["AWS_REGION"]),
      ...(env["AWS_REGION"] ? { region: env["AWS_REGION"] } : {}),
      verificationTier: "deterministically_tested",
      verificationNote: "Verified via AWS SigV4 known-answer vector & binary EventStream loopback tests; live Bedrock credential-blocked on host.",
    },
    azure: {
      providerId: "azure",
      kind: "cloud",
      enabled: Boolean(env["AZURE_OPENAI_RESOURCE"] && env["AZURE_OPENAI_DEPLOYMENT"]),
      ...(env["AZURE_OPENAI_RESOURCE"] ? { resourceName: env["AZURE_OPENAI_RESOURCE"] } : {}),
      ...(env["AZURE_OPENAI_DEPLOYMENT"] ? { deployment: env["AZURE_OPENAI_DEPLOYMENT"] } : {}),
      verificationTier: "deterministically_tested",
      verificationNote: "Verified via loopback Azure OpenAI tests; live Azure endpoint credential-blocked on host.",
    },
    vertex: {
      providerId: "vertex",
      kind: "cloud",
      enabled: Boolean(env["GOOGLE_CLOUD_PROJECT"]),
      ...(env["GOOGLE_CLOUD_PROJECT"] ? { projectId: env["GOOGLE_CLOUD_PROJECT"] } : {}),
      region: env["GOOGLE_CLOUD_LOCATION"] || "us-central1",
      verificationTier: "deterministically_tested",
      verificationNote: "Verified via loopback Vertex AI tests; live Vertex OAuth2 credential-blocked on host.",
    },
    ollama: {
      providerId: "ollama",
      kind: "local",
      enabled: Boolean(env["OLLAMA_BASE_URL"]),
      ...(env["OLLAMA_BASE_URL"] ? { baseUrl: env["OLLAMA_BASE_URL"], allowInsecureLocalHttp: true } : {}),
      verificationTier: "deterministically_tested",
      verificationNote: "Verified via loopback Ollama native tests; no live Ollama daemon running on host.",
    },
    llamacpp: {
      providerId: "llamacpp",
      kind: "local",
      enabled: Boolean(env["LLAMACPP_BASE_URL"]),
      ...(env["LLAMACPP_BASE_URL"] ? { baseUrl: env["LLAMACPP_BASE_URL"], allowInsecureLocalHttp: true } : {}),
      verificationTier: "deterministically_tested",
      verificationNote: "Verified via loopback compatible tests; no live llama.cpp server running on host.",
    },
    lmstudio: {
      providerId: "lmstudio",
      kind: "local",
      enabled: Boolean(env["LMSTUDIO_BASE_URL"]),
      ...(env["LMSTUDIO_BASE_URL"] ? { baseUrl: env["LMSTUDIO_BASE_URL"], allowInsecureLocalHttp: true } : {}),
      verificationTier: "deterministically_tested",
      verificationNote: "Verified via loopback compatible tests; no live LM Studio server running on host.",
    },
    vllm: {
      providerId: "vllm",
      kind: "local",
      enabled: Boolean(env["VLLM_BASE_URL"]),
      ...(env["VLLM_BASE_URL"] ? { baseUrl: env["VLLM_BASE_URL"], allowInsecureLocalHttp: true } : {}),
      verificationTier: "deterministically_tested",
      verificationNote: "Verified via loopback compatible tests; no live vLLM server running on host.",
    },
    sglang: {
      providerId: "sglang",
      kind: "local",
      enabled: Boolean(env["SGLANG_BASE_URL"]),
      ...(env["SGLANG_BASE_URL"] ? { baseUrl: env["SGLANG_BASE_URL"], allowInsecureLocalHttp: true } : {}),
      verificationTier: "deterministically_tested",
      verificationNote: "Verified via loopback compatible tests; no live SGLang server running on host.",
    },
  };

  if (persisted.providers) {
    for (const [id, patch] of Object.entries(persisted.providers)) {
      const existing = providers[id];
      if (!existing || !patch) continue;
      providers[id] = {
        ...existing,
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
        ...(patch.baseUrl !== undefined ? { baseUrl: patch.baseUrl } : {}),
        ...(patch.allowInsecureLocalHttp !== undefined ? { allowInsecureLocalHttp: patch.allowInsecureLocalHttp } : {}),
        ...(patch.region !== undefined ? { region: patch.region } : {}),
        ...(patch.projectId !== undefined ? { projectId: patch.projectId } : {}),
        ...(patch.resourceName !== undefined ? { resourceName: patch.resourceName } : {}),
        ...(patch.deployment !== undefined ? { deployment: patch.deployment } : {}),
      };
    }
  }

  const roles: Record<ModelRole, ModelRoleBinding> = {
    primary: { role: "primary", providerId: activeProviderId, ...(primaryModel ? { modelId: primaryModel } : {}) },
    voice: { role: "voice", providerId: activeProviderId, ...(voiceModel ? { modelId: voiceModel } : {}) },
    planning: { role: "planning", providerId: activeProviderId, ...(primaryModel ? { modelId: primaryModel } : {}) },
    reasoning: { role: "reasoning", providerId: activeProviderId, ...(primaryModel ? { modelId: primaryModel } : {}) },
    fast: { role: "fast", providerId: activeProviderId, ...(primaryModel ? { modelId: primaryModel } : {}) },
    embedding: {
      role: "embedding",
      providerId: activeProviderId,
      modelId: env["AELVO_EMBEDDING_MODEL"]?.trim() || "gemini-embedding-001",
    },
    local: {
      role: "local",
      providerId: "ollama",
      ...(env["AELVO_LOCAL_MODEL"] ? { modelId: env["AELVO_LOCAL_MODEL"] } : {}),
    },
    structured: { role: "structured", providerId: activeProviderId, ...(primaryModel ? { modelId: primaryModel } : {}) },
  };

  if (persisted.roles) {
    for (const roleKey of Object.keys(roles) as ModelRole[]) {
      const saved = persisted.roles[roleKey];
      if (saved && typeof saved.providerId === "string" && saved.providerId.trim()) {
        roles[roleKey] = {
          role: roleKey,
          providerId: saved.providerId.trim(),
          ...(saved.modelId ? { modelId: saved.modelId } : {}),
        };
      }
    }
  }

  const routing: IntelligenceRoutingConfig = {
    enabled: env["AELVO_ROUTING_ENABLED"] === "1",
    localOnly: env["AELVO_LOCAL_ONLY"] === "1",
    privacy:
      env["AELVO_LOCAL_ONLY"] === "1"
        ? "local-only"
        : env["AELVO_PRIVACY_MODE"] === "approved-cloud-only"
          ? "approved-cloud-only"
          : "standard",
  };

  return {
    engine,
    activeProviderId,
    providers,
    roles,
    routing,
  };
}
