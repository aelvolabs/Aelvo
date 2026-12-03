import type { ModelMetadata } from "../contracts/capabilities.js";
import type { AIClient } from "../core/client.js";
import type { LocalLifecycleOperations } from "../providers/local/types.js";
import type {
  CatalogLocalResourceInfo,
  CatalogModelEntry,
  CatalogPricingRate,
  CatalogProviderEntry,
  CatalogQualityEvidence,
  HardwareProfile,
} from "./metadata.js";

export interface ModelCatalogOptions {
  readonly defaultTtlMs?: number;
  readonly now?: () => number;
  readonly hardware?: HardwareProfile;
}

function modelKey(providerId: string, modelId: string): string {
  return `${providerId}\u0000${modelId}`;
}

/**
 * Explicit, zero-network-on-import catalog aggregating configured providers,
 * discovered/declared models, capability matrices, provenance/TTL metadata,
 * optional consumer-supplied pricing, and local hardware resource profiles.
 */
export class ModelCatalog {
  private readonly providers = new Map<string, CatalogProviderEntry>();
  private readonly models = new Map<string, CatalogModelEntry>();
  private readonly defaultTtlMs: number | undefined;
  private readonly now: () => number;
  private hardware: HardwareProfile | undefined;

  constructor(options: ModelCatalogOptions = {}) {
    this.defaultTtlMs = options.defaultTtlMs;
    this.now = options.now ?? (() => Date.now());
    this.hardware = options.hardware;
  }

  setHardwareProfile(hardware: HardwareProfile): void {
    this.hardware = hardware;
  }

  getHardwareProfile(): HardwareProfile | undefined {
    return this.hardware;
  }

  registerProvider(entry: CatalogProviderEntry): void {
    const expiresAtMs =
      entry.expiresAtMs ??
      (entry.discoveredAtMs !== undefined && this.defaultTtlMs !== undefined
        ? entry.discoveredAtMs + this.defaultTtlMs
        : undefined);
    this.providers.set(entry.providerId, {
      ...entry,
      ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
    });
  }

  registerModel(entry: CatalogModelEntry): void {
    const expiresAtMs =
      entry.expiresAtMs ??
      (entry.discoveredAtMs !== undefined && this.defaultTtlMs !== undefined
        ? entry.discoveredAtMs + this.defaultTtlMs
        : undefined);
    this.models.set(modelKey(entry.providerId, entry.modelId), {
      ...entry,
      ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
    });
  }

  registerDiscoveredModels(
    models: readonly ModelMetadata[],
    options: {
      readonly isLocal?: boolean;
      readonly region?: string;
      readonly ttlMs?: number;
      readonly pricingByModel?: Readonly<Record<string, CatalogPricingRate>>;
      readonly qualityByModel?: Readonly<Record<string, CatalogQualityEvidence>>;
    } = {},
  ): void {
    const ts = this.now();
    const ttl = options.ttlMs ?? this.defaultTtlMs;
    const expiresAtMs = ttl === undefined ? undefined : ts + ttl;

    for (const m of models) {
      const existing = this.models.get(modelKey(m.providerId, m.modelId));
      const isLocal =
        options.isLocal ??
        (m.capabilities.localInference.support === "supported" ||
          existing?.isLocal === true);
      const pricing = options.pricingByModel?.[m.modelId] ?? existing?.pricing;
      const qualityEvidence = options.qualityByModel?.[m.modelId] ?? existing?.qualityEvidence;

      this.models.set(modelKey(m.providerId, m.modelId), {
        providerId: m.providerId,
        modelId: m.modelId,
        ...(m.displayName === undefined ? {} : { displayName: m.displayName }),
        endpointOrigin: m.endpointOrigin ?? existing?.endpointOrigin ?? "unknown",
        ...(options.region !== undefined
          ? { region: options.region }
          : existing?.region !== undefined
            ? { region: existing.region }
            : {}),
        isLocal,
        capabilities: m.capabilities,
        provenance: "discovered",
        discoveredAtMs: ts,
        ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
        ...(existing?.lastSuccessAtMs === undefined ? {} : { lastSuccessAtMs: existing.lastSuccessAtMs }),
        ...(existing?.lastFailureAtMs === undefined ? {} : { lastFailureAtMs: existing.lastFailureAtMs }),
        ...(existing?.lastFailureCode === undefined ? {} : { lastFailureCode: existing.lastFailureCode }),
        ...(pricing === undefined ? {} : { pricing }),
        ...(existing?.localResource === undefined ? {} : { localResource: existing.localResource }),
        ...(qualityEvidence === undefined ? {} : { qualityEvidence }),
        ...(existing?.tags === undefined ? {} : { tags: existing.tags }),
      });
    }
  }

  /**
   * Explicitly invokes model discovery on a configured AIClient (never called automatically on import).
   * Also enriches local running/installed resource info if the adapter exposes `lifecycle`.
   */
  async discoverFromClient(
    client: AIClient,
    providerId?: string,
    options: {
      readonly isLocal?: boolean;
      readonly region?: string;
      readonly ttlMs?: number;
    } = {},
  ): Promise<readonly ModelMetadata[]> {
    const discovered = await client.discoverModels(providerId);
    this.registerDiscoveredModels(discovered, options);

    if (providerId !== undefined) {
      const instance = (await client.registry.getInstance(providerId)) as {
        readonly lifecycle?: LocalLifecycleOperations;
      };
      if (instance.lifecycle?.listRunning !== undefined) {
        try {
          const running = await instance.lifecycle.listRunning();
          for (const r of running) {
            this.updateLocalResource(providerId, r.modelId, {
              loaded: true,
              ...(r.sizeBytes === undefined ? {} : { sizeBytes: r.sizeBytes }),
              ...(r.sizeVramBytes === undefined ? {} : { sizeVramBytes: r.sizeVramBytes }),
            });
          }
        } catch {
          // Non-fatal lifecycle enrichment failure
        }
      }
    }
    return discovered;
  }

  updateLocalResource(
    providerId: string,
    modelId: string,
    resource: CatalogLocalResourceInfo,
  ): void {
    const key = modelKey(providerId, modelId);
    const existing = this.models.get(key);
    if (existing === undefined) return;
    this.models.set(key, {
      ...existing,
      localResource: { ...existing.localResource, ...resource },
    });
  }

  recordExecutionOutcome(params: {
    readonly providerId: string;
    readonly modelId: string;
    readonly success: boolean;
    readonly failureCode?: string;
  }): void {
    const ts = this.now();
    const prov = this.providers.get(params.providerId);
    if (prov !== undefined) {
      this.providers.set(params.providerId, {
        ...prov,
        ...(params.success
          ? { lastSuccessAtMs: ts }
          : {
              lastFailureAtMs: ts,
              ...(params.failureCode === undefined ? {} : { lastFailureCode: params.failureCode }),
            }),
      });
    }

    const key = modelKey(params.providerId, params.modelId);
    const mod = this.models.get(key);
    if (mod !== undefined) {
      this.models.set(key, {
        ...mod,
        ...(params.success
          ? { lastSuccessAtMs: ts }
          : {
              lastFailureAtMs: ts,
              ...(params.failureCode === undefined ? {} : { lastFailureCode: params.failureCode }),
            }),
      });
    }
  }

  getProvider(providerId: string): CatalogProviderEntry | undefined {
    return this.providers.get(providerId);
  }

  getModel(providerId: string, modelId: string): CatalogModelEntry | undefined {
    return this.models.get(modelKey(providerId, modelId));
  }

  isModelExpired(entry: CatalogModelEntry): boolean {
    if (entry.expiresAtMs === undefined) return false;
    return this.now() >= entry.expiresAtMs;
  }

  listProviders(): readonly CatalogProviderEntry[] {
    return [...this.providers.values()];
  }

  listModels(options: { readonly includeExpired?: boolean } = {}): readonly CatalogModelEntry[] {
    const includeExpired = options.includeExpired ?? true;
    if (includeExpired) {
      return [...this.models.values()];
    }
    const ts = this.now();
    const out: CatalogModelEntry[] = [];
    for (const entry of this.models.values()) {
      if (entry.expiresAtMs === undefined || ts < entry.expiresAtMs) {
        out.push(entry);
      }
    }
    return out;
  }

  get size(): number {
    return this.models.size;
  }
}
