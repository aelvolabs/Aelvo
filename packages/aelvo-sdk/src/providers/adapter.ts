import type { CredentialResolver } from "../contracts/auth.js";
import type { ModelMetadata, ProviderCapabilities } from "../contracts/capabilities.js";
import type {
  EmbeddingRequest,
  EmbeddingResponse,
  InferenceRequest,
  InferenceResponse,
  InferenceStream,
  RerankRequest,
  RerankResponse,
} from "../contracts/inference.js";
import type { RealtimeSessionBoundary, RealtimeSessionConfig } from "../contracts/realtime.js";
import type { TelemetrySink } from "../contracts/telemetry.js";
import type { HttpTransport } from "../transport/http.js";
import type { NormalizedEndpoint } from "../transport/endpoint.js";

export interface ProviderAdapterContext {
  readonly providerId: string;
  readonly endpoint?: NormalizedEndpoint;
  readonly credentials?: CredentialResolver;
  readonly http: HttpTransport;
  readonly telemetry?: TelemetrySink;
  readonly config: Readonly<Record<string, unknown>>;
}

export interface ProviderAdapterInstance {
  readonly providerId: string;
  capabilities(modelId?: string): Promise<ProviderCapabilities> | ProviderCapabilities;
  generate(request: InferenceRequest): Promise<InferenceResponse>;
  stream(request: InferenceRequest): InferenceStream;
  embed?(request: EmbeddingRequest): Promise<EmbeddingResponse>;
  rerank?(request: RerankRequest): Promise<RerankResponse>;
  countTokens?(request: InferenceRequest): Promise<{ readonly totalTokens: number }>;
  discoverModels?(): Promise<readonly ModelMetadata[]>;
  connectRealtime?(config: RealtimeSessionConfig): Promise<RealtimeSessionBoundary>;
  close?(): Promise<void> | void;
}

export interface ProviderAdapterFactory {
  readonly id: string;
  readonly displayName: string;
  readonly requireAuth?: boolean;
  validateConfig?(config: Readonly<Record<string, unknown>>): void;
  create(context: ProviderAdapterContext): Promise<ProviderAdapterInstance> | ProviderAdapterInstance;
}
