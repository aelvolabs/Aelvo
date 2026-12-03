import type { CredentialResolver } from "../contracts/auth.js";
import type { TelemetrySink } from "../contracts/telemetry.js";
import { InvalidConfigError, UnknownProviderError } from "../errors/sdk-error.js";
import { HttpTransport } from "../transport/http.js";
import { validateTrustedEndpoint, type DestinationPolicyHook, type EndpointTrustKind, type NormalizedEndpoint } from "../transport/endpoint.js";
import type { ProviderAdapterFactory, ProviderAdapterInstance } from "./adapter.js";

export interface ProviderRegistrationOptions {
  readonly id: string;
  readonly factory: ProviderAdapterFactory;
  readonly baseUrl?: string;
  readonly trustKind?: EndpointTrustKind;
  readonly allowInsecureLocalHttp?: boolean;
  readonly allowPlainHttpForPrivateLan?: boolean;
  readonly destinationPolicy?: DestinationPolicyHook;
  readonly config?: Readonly<Record<string, unknown>>;
}

interface RegisteredEntry {
  readonly options: ProviderRegistrationOptions;
  endpointPromise: Promise<NormalizedEndpoint> | undefined;
  instancePromise: Promise<ProviderAdapterInstance> | undefined;
  resolvedInstance: ProviderAdapterInstance | undefined;
}

const VALID_PROVIDER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;

export class ProviderRegistry {
  private readonly entries = new Map<string, RegisteredEntry>();
  private readonly http: HttpTransport;
  private readonly credentials: CredentialResolver | undefined;
  private readonly telemetry: TelemetrySink | undefined;
  private closed = false;

  constructor(params: {
    readonly http?: HttpTransport;
    readonly credentials?: CredentialResolver;
    readonly telemetry?: TelemetrySink;
  } = {}) {
    this.http = params.http ?? new HttpTransport();
    this.credentials = params.credentials;
    this.telemetry = params.telemetry;
  }

  register(options: ProviderRegistrationOptions): void {
    if (this.closed) {
      throw new InvalidConfigError("Cannot register providers on a closed registry", {});
    }
    if (!VALID_PROVIDER_ID.test(options.id)) {
      throw new InvalidConfigError(`Invalid provider identifier "${options.id}"`, {
        providerId: options.id,
      });
    }
    if (this.entries.has(options.id)) {
      throw new InvalidConfigError(`Provider "${options.id}" is already registered`, {
        providerId: options.id,
      });
    }
    options.factory.validateConfig?.(options.config ?? {});
    this.entries.set(options.id, {
      options,
      endpointPromise: undefined,
      instancePromise: undefined,
      resolvedInstance: undefined,
    });
  }

  has(providerId: string): boolean {
    return this.entries.has(providerId);
  }

  listIds(): string[] {
    return [...this.entries.keys()];
  }

  isInitialized(providerId: string): boolean {
    return this.entries.get(providerId)?.resolvedInstance !== undefined;
  }

  async getInstance(providerId: string): Promise<ProviderAdapterInstance> {
    if (this.closed) {
      throw new InvalidConfigError("Provider registry has been closed", { providerId });
    }
    const entry = this.entries.get(providerId);
    if (entry === undefined) {
      throw new UnknownProviderError(providerId);
    }
    if (entry.resolvedInstance !== undefined) {
      return entry.resolvedInstance;
    }
    if (entry.instancePromise === undefined) {
      entry.instancePromise = this.initializeEntry(entry);
    }
    try {
      const instance = await entry.instancePromise;
      entry.resolvedInstance = instance;
      return instance;
    } catch (err) {
      entry.instancePromise = undefined;
      throw err;
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const closers: Array<Promise<void>> = [];
    for (const entry of this.entries.values()) {
      if (entry.resolvedInstance?.close !== undefined) {
        closers.push(Promise.resolve(entry.resolvedInstance.close()));
      } else if (entry.instancePromise !== undefined) {
        closers.push(
          entry.instancePromise
            .then((inst) => (inst.close !== undefined ? Promise.resolve(inst.close()) : undefined))
            .catch(() => undefined),
        );
      }
      entry.resolvedInstance = undefined;
      entry.instancePromise = undefined;
    }
    await Promise.allSettled(closers);
  }

  private async initializeEntry(entry: RegisteredEntry): Promise<ProviderAdapterInstance> {
    const { options } = entry;
    let endpoint: NormalizedEndpoint | undefined;
    if (options.baseUrl !== undefined) {
      endpoint = await validateTrustedEndpoint(
        {
          baseUrl: options.baseUrl,
          ...(options.trustKind === undefined ? {} : { trustKind: options.trustKind }),
          ...(options.allowInsecureLocalHttp === undefined
            ? {}
            : { allowInsecureLocalHttp: options.allowInsecureLocalHttp }),
          ...(options.allowPlainHttpForPrivateLan === undefined
            ? {}
            : { allowPlainHttpForPrivateLan: options.allowPlainHttpForPrivateLan }),
          ...(options.destinationPolicy === undefined
            ? {}
            : { destinationPolicy: options.destinationPolicy }),
        },
        options.id,
      );
    }

    return await options.factory.create({
      providerId: options.id,
      ...(endpoint === undefined ? {} : { endpoint }),
      ...(this.credentials === undefined ? {} : { credentials: this.credentials }),
      http: this.http,
      ...(this.telemetry === undefined ? {} : { telemetry: this.telemetry }),
      config: options.config ?? {},
    });
  }
}
