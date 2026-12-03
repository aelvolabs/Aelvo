import { inspect } from "node:util";
import type { CredentialResolver } from "../contracts/auth.js";
import type { ModelMetadata, ProviderCapabilities } from "../contracts/capabilities.js";
import type {
  EmbeddingRequest,
  EmbeddingResponse,
  InferenceRequest,
  InferenceResponse,
  InferenceStream,
  ModelIdentifier,
  RerankRequest,
  RerankResponse,
  StreamEvent,
} from "../contracts/inference.js";
import type { RealtimeSessionBoundary, RealtimeSessionConfig } from "../contracts/realtime.js";
import type { TelemetrySink } from "../contracts/telemetry.js";
import {
  AelvoSdkError,
  CancellationError,
  InvalidConfigError,
  InvalidRequestError,
  UnsupportedOperationError,
} from "../errors/sdk-error.js";
import { safeTelemetry } from "../observability/telemetry.js";
import type { ProviderAdapterFactory, ProviderAdapterInstance } from "../providers/adapter.js";
import { ProviderRegistry, type ProviderRegistrationOptions } from "../providers/registry.js";
import { assertSafeExtensions } from "../transport/endpoint.js";
import { HttpTransport } from "../transport/http.js";
import { composeSignals } from "./cancellation.js";
import { executeWithRetry, type RetryPolicy } from "./retry.js";

export interface ProviderRegistrationInput {
  readonly adapter: ProviderAdapterFactory;
  readonly baseUrl?: string;
  readonly trustKind?: ProviderRegistrationOptions["trustKind"];
  readonly allowInsecureLocalHttp?: boolean;
  readonly allowPlainHttpForPrivateLan?: boolean;
  readonly destinationPolicy?: ProviderRegistrationOptions["destinationPolicy"];
  readonly config?: Readonly<Record<string, unknown>>;
}

export interface AIClientConfig {
  readonly defaultProvider?: string;
  readonly provider?: string;
  readonly adapter?: ProviderAdapterFactory;
  readonly baseUrl?: string;
  readonly trustKind?: ProviderRegistrationOptions["trustKind"];
  readonly allowInsecureLocalHttp?: boolean;
  readonly allowPlainHttpForPrivateLan?: boolean;
  readonly destinationPolicy?: ProviderRegistrationOptions["destinationPolicy"];
  readonly providerConfig?: Readonly<Record<string, unknown>>;
  readonly providers?: Readonly<Record<string, ProviderRegistrationInput>>;
  readonly credentials?: CredentialResolver;
  readonly http?: HttpTransport;
  readonly retry?: Partial<RetryPolicy>;
  readonly telemetry?: TelemetrySink;
}

export interface AIClient {
  readonly registry: ProviderRegistry;
  generate(request: InferenceRequest): Promise<InferenceResponse>;
  stream(request: InferenceRequest): InferenceStream;
  embed(request: EmbeddingRequest): Promise<EmbeddingResponse>;
  rerank(request: RerankRequest): Promise<RerankResponse>;
  capabilities(providerId?: string, modelId?: string): Promise<ProviderCapabilities>;
  discoverModels(providerId?: string): Promise<readonly ModelMetadata[]>;
  connectRealtime(config: RealtimeSessionConfig): Promise<RealtimeSessionBoundary>;
  close(): Promise<void>;
  toJSON(): Record<string, unknown>;
}

function resolveModelAndProvider(
  explicitProvider: string | undefined,
  model: ModelIdentifier,
  defaultProvider: string | undefined,
): { readonly providerId: string; readonly modelId: string } {
  const modelId = typeof model === "string" ? model : model.modelId;
  const modelProvider = typeof model === "string" ? undefined : model.providerId;
  const providerId = explicitProvider ?? modelProvider ?? defaultProvider;

  if (providerId === undefined || providerId.trim().length === 0) {
    throw new InvalidConfigError("No provider specified and no defaultProvider configured", {
      stage: "validation",
    });
  }
  if (modelId.trim().length === 0) {
    throw new InvalidRequestError("Model identifier must not be empty", { providerId });
  }
  return { providerId, modelId };
}

function validateInferenceRequest(request: InferenceRequest, providerId: string): void {
  if (request.messages.length === 0) {
    throw new InvalidRequestError("InferenceRequest.messages must contain at least one message", {
      providerId,
    });
  }
  assertSafeExtensions(request.options?.extensions, providerId);
}

class ClientImpl implements AIClient {
  readonly registry: ProviderRegistry;
  private readonly defaultProvider: string | undefined;
  private readonly retryPolicy: Partial<RetryPolicy> | undefined;
  private readonly telemetry: TelemetrySink | undefined;
  private readonly clientAbort = new AbortController();
  private closed = false;

  constructor(
    registry: ProviderRegistry,
    defaultProvider: string | undefined,
    retryPolicy: Partial<RetryPolicy> | undefined,
    telemetry: TelemetrySink | undefined,
  ) {
    this.registry = registry;
    this.defaultProvider = defaultProvider;
    this.retryPolicy = retryPolicy;
    this.telemetry = telemetry;
  }

  async generate(request: InferenceRequest): Promise<InferenceResponse> {
    this.assertOpen();
    const { providerId, modelId } = resolveModelAndProvider(
      request.provider,
      request.model,
      this.defaultProvider,
    );
    validateInferenceRequest(request, providerId);

    const startedAt = performance.now();
    this.telemetry?.emit({
      type: "request_start",
      operation: "generate",
      providerId,
      modelId,
      initDurationMs: 0,
    });

    const composed = composeSignals({
      ...(request.options?.signal === undefined ? {} : { callerSignal: request.options.signal }),
      clientSignal: this.clientAbort.signal,
      ...(request.options?.timeoutMs === undefined ? {} : { timeoutMs: request.options.timeoutMs }),
      providerId,
    });

    try {
      const adapter = await this.registry.getInstance(providerId);
      const boundRequest: InferenceRequest = {
        ...request,
        provider: providerId,
        model: { providerId, modelId },
        options: {
          ...request.options,
          signal: composed.signal,
        },
      };

      const run = () => adapter.generate(boundRequest);
      const response =
        this.retryPolicy === undefined
          ? await run()
          : await executeWithRetry(() => run(), {
              policy: this.retryPolicy,
              signal: composed.signal,
            });

      this.telemetry?.emit({
        type: "request_complete",
        operation: "generate",
        providerId,
        modelId,
        durationMs: Math.round(performance.now() - startedAt),
        bytesProcessed: 0,
        ...(response.usage === undefined ? {} : { usage: response.usage }),
      });
      return response;
    } catch (err) {
      this.emitFailure("generate", providerId, err, startedAt);
      throw err;
    } finally {
      composed.dispose();
    }
  }

  stream(request: InferenceRequest): InferenceStream {
    this.assertOpen();
    const { providerId, modelId } = resolveModelAndProvider(
      request.provider,
      request.model,
      this.defaultProvider,
    );
    validateInferenceRequest(request, providerId);

    const startedAt = performance.now();
    this.telemetry?.emit({
      type: "request_start",
      operation: "stream",
      providerId,
      modelId,
      initDurationMs: 0,
    });

    const localAbort = new AbortController();
    const composed = composeSignals({
      ...(request.options?.signal === undefined ? {} : { callerSignal: request.options.signal }),
      clientSignal: this.clientAbort.signal,
      ...(request.options?.timeoutMs === undefined ? {} : { timeoutMs: request.options.timeoutMs }),
      providerId,
    });

    const onLocalAbort = (): void => {
      if (!composed.signal.aborted) {
        // Trigger local signal cancellation propagation via bound abort controller
        streamAbortController.abort(localAbort.signal.reason);
      }
    };
    const streamAbortController = new AbortController();
    composed.signal.addEventListener(
      "abort",
      () => streamAbortController.abort(composed.signal.reason),
      { once: true },
    );
    localAbort.signal.addEventListener("abort", onLocalAbort, { once: true });

    const boundRequest: InferenceRequest = {
      ...request,
      provider: providerId,
      model: { providerId, modelId },
      options: {
        ...request.options,
        signal: streamAbortController.signal,
      },
    };

    let resolveResponse!: (value: InferenceResponse) => void;
    let rejectResponse!: (reason?: unknown) => void;
    const responsePromise = new Promise<InferenceResponse>((res, rej) => {
      resolveResponse = res;
      rejectResponse = rej;
    });
    void responsePromise.catch(() => undefined);

    const telemetry = this.telemetry;
    const registry = this.registry;
    let settled = false;

    const iteratorFactory = async function* (): AsyncGenerator<StreamEvent> {
      let adapter: ProviderAdapterInstance;
      try {
        adapter = await registry.getInstance(providerId);
        const inner = adapter.stream(boundRequest);
        let sawFirstEvent = false;
        for await (const evt of inner) {
          if (!sawFirstEvent) {
            sawFirstEvent = true;
            telemetry?.emit({
              type: "first_event",
              providerId,
              ttfeMs: Math.round(performance.now() - startedAt),
            });
          }
          yield evt;
          if (evt.type === "done") {
            settled = true;
            resolveResponse(evt.response);
            telemetry?.emit({
              type: "request_complete",
              operation: "stream",
              providerId,
              modelId,
              durationMs: Math.round(performance.now() - startedAt),
              bytesProcessed: 0,
              ...(evt.response.usage === undefined ? {} : { usage: evt.response.usage }),
            });
          } else if (evt.type === "error") {
            settled = true;
            rejectResponse(evt.error);
          }
        }
        if (!settled) {
          const finalRes = await inner.response;
          settled = true;
          resolveResponse(finalRes);
        }
      } catch (err) {
        if (!settled) {
          settled = true;
          rejectResponse(err);
        }
        if (err instanceof AelvoSdkError) {
          telemetry?.emit({
            type: "request_error",
            operation: "stream",
            providerId,
            errorCode: err.code,
            stage: err.stage,
            durationMs: Math.round(performance.now() - startedAt),
          });
        }
        throw err;
      } finally {
        composed.dispose();
        localAbort.signal.removeEventListener("abort", onLocalAbort);
      }
    };

    const gen = iteratorFactory();
    const wrappedStream: InferenceStream = {
      response: responsePromise,
      abort: (reason?: string) => {
        const msg = reason ?? "Stream aborted by caller";
        localAbort.abort(new CancellationError(msg, { providerId, stage: "stream_parse" }));
        composed.dispose();
        localAbort.signal.removeEventListener("abort", onLocalAbort);
        if (!settled) {
          settled = true;
          rejectResponse(new CancellationError(msg, { providerId, stage: "stream_parse" }));
        }
        this.telemetry?.emit({
          type: "request_cancelled",
          operation: "stream",
          providerId,
          cancellationLatencyMs: 0,
        });
      },
      [Symbol.asyncIterator]: () => ({
        next: () => gen.next(),
        return: async (value?: unknown) => {
          composed.dispose();
          localAbort.signal.removeEventListener("abort", onLocalAbort);
          if (!settled) {
            settled = true;
            rejectResponse(new CancellationError("Stream consumer closed early", { providerId, stage: "stream_parse" }));
          }
          return await gen.return(value as never);
        },
        throw: (err?: unknown) => gen.throw(err),
      }),
    };
    return wrappedStream;
  }

  async embed(request: EmbeddingRequest): Promise<EmbeddingResponse> {
    this.assertOpen();
    const { providerId, modelId } = resolveModelAndProvider(
      request.provider,
      request.model,
      this.defaultProvider,
    );
    assertSafeExtensions(request.extensions, providerId);
    const composed = composeSignals({
      ...(request.signal === undefined ? {} : { callerSignal: request.signal }),
      clientSignal: this.clientAbort.signal,
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
      providerId,
    });
    try {
      const adapter = await this.registry.getInstance(providerId);
      if (adapter.embed === undefined) {
        throw new UnsupportedOperationError(
          `Provider "${providerId}" does not implement embeddings`,
          { providerId, details: { operation: "embed", modelId } },
        );
      }
      return await adapter.embed({
        ...request,
        provider: providerId,
        model: { providerId, modelId },
        signal: composed.signal,
      });
    } finally {
      composed.dispose();
    }
  }

  async rerank(request: RerankRequest): Promise<RerankResponse> {
    this.assertOpen();
    const { providerId, modelId } = resolveModelAndProvider(
      request.provider,
      request.model,
      this.defaultProvider,
    );
    const composed = composeSignals({
      ...(request.signal === undefined ? {} : { callerSignal: request.signal }),
      clientSignal: this.clientAbort.signal,
      ...(request.timeoutMs === undefined ? {} : { timeoutMs: request.timeoutMs }),
      providerId,
    });
    try {
      const adapter = await this.registry.getInstance(providerId);
      if (adapter.rerank === undefined) {
        throw new UnsupportedOperationError(
          `Provider "${providerId}" does not implement reranking`,
          { providerId, details: { operation: "rerank", modelId } },
        );
      }
      return await adapter.rerank({
        ...request,
        provider: providerId,
        model: { providerId, modelId },
        signal: composed.signal,
      });
    } finally {
      composed.dispose();
    }
  }

  async capabilities(providerId?: string, modelId?: string): Promise<ProviderCapabilities> {
    this.assertOpen();
    const id = providerId ?? this.defaultProvider;
    if (id === undefined) {
      throw new InvalidConfigError("Provider ID is required to inspect capabilities", {});
    }
    const adapter = await this.registry.getInstance(id);
    return await adapter.capabilities(modelId);
  }

  async discoverModels(providerId?: string): Promise<readonly ModelMetadata[]> {
    this.assertOpen();
    const id = providerId ?? this.defaultProvider;
    if (id === undefined) {
      throw new InvalidConfigError("Provider ID is required to discover models", {});
    }
    const adapter = await this.registry.getInstance(id);
    if (adapter.discoverModels === undefined) {
      throw new UnsupportedOperationError(
        `Provider "${id}" does not implement model discovery`,
        { providerId: id, details: { operation: "discoverModels" } },
      );
    }
    return await adapter.discoverModels();
  }

  async connectRealtime(config: RealtimeSessionConfig): Promise<RealtimeSessionBoundary> {
    this.assertOpen();
    if (config.model.trim().length === 0) {
      throw new InvalidRequestError("RealtimeSessionConfig.model must not be empty", {});
    }
    const id = config.provider ?? this.defaultProvider;
    if (id === undefined) {
      throw new InvalidConfigError("Provider ID is required for realtime connection", {});
    }
    assertSafeExtensions(config.extensions, id);
    const adapter = await this.registry.getInstance(id);
    if (adapter.connectRealtime === undefined) {
      throw new UnsupportedOperationError(
        `Provider "${id}" does not implement realtime sessions`,
        { providerId: id, details: { operation: "connectRealtime" } },
      );
    }
    const composedSignal =
      config.signal === undefined
        ? this.clientAbort.signal
        : AbortSignal.any([this.clientAbort.signal, config.signal]);
    return await adapter.connectRealtime({
      ...config,
      provider: id,
      signal: composedSignal,
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.clientAbort.abort(new Error("AI client closed"));
    await this.registry.close();
  }

  toJSON(): Record<string, unknown> {
    return {
      defaultProvider: this.defaultProvider,
      registeredProviders: this.registry.listIds(),
      closed: this.closed,
    };
  }

  [inspect.custom](): string {
    return `AIClient(providers=[${this.registry.listIds().join(", ")}], closed=${this.closed})`;
  }

  private assertOpen(): void {
    if (this.closed) {
      throw new InvalidConfigError("AIClient has been closed", { stage: "config" });
    }
  }

  private emitFailure(operation: string, providerId: string, err: unknown, startedAt: number): void {
    if (err instanceof AelvoSdkError) {
      this.telemetry?.emit({
        type: "request_error",
        operation,
        providerId,
        errorCode: err.code,
        stage: err.stage,
        durationMs: Math.round(performance.now() - startedAt),
      });
    }
  }
}

export function createAIClient(config: AIClientConfig = {}): AIClient {
  const telemetry = safeTelemetry(config.telemetry);
  const registry = new ProviderRegistry({
    ...(config.http === undefined ? {} : { http: config.http }),
    ...(config.credentials === undefined ? {} : { credentials: config.credentials }),
    ...(telemetry === undefined ? {} : { telemetry }),
  });

  if (config.provider !== undefined || config.adapter !== undefined) {
    if (config.provider === undefined || config.adapter === undefined) {
      throw new InvalidConfigError(
        "Both `provider` and `adapter` must be supplied together in createAIClient()",
        {},
      );
    }
    registry.register({
      id: config.provider,
      factory: config.adapter,
      ...(config.baseUrl === undefined ? {} : { baseUrl: config.baseUrl }),
      ...(config.trustKind === undefined ? {} : { trustKind: config.trustKind }),
      ...(config.allowInsecureLocalHttp === undefined
        ? {}
        : { allowInsecureLocalHttp: config.allowInsecureLocalHttp }),
      ...(config.allowPlainHttpForPrivateLan === undefined
        ? {}
        : { allowPlainHttpForPrivateLan: config.allowPlainHttpForPrivateLan }),
      ...(config.destinationPolicy === undefined
        ? {}
        : { destinationPolicy: config.destinationPolicy }),
      ...(config.providerConfig === undefined ? {} : { config: config.providerConfig }),
    });
  }

  if (config.providers !== undefined) {
    for (const [id, reg] of Object.entries(config.providers)) {
      registry.register({
        id,
        factory: reg.adapter,
        ...(reg.baseUrl === undefined ? {} : { baseUrl: reg.baseUrl }),
        ...(reg.trustKind === undefined ? {} : { trustKind: reg.trustKind }),
        ...(reg.allowInsecureLocalHttp === undefined
          ? {}
          : { allowInsecureLocalHttp: reg.allowInsecureLocalHttp }),
        ...(reg.allowPlainHttpForPrivateLan === undefined
          ? {}
          : { allowPlainHttpForPrivateLan: reg.allowPlainHttpForPrivateLan }),
        ...(reg.destinationPolicy === undefined
          ? {}
          : { destinationPolicy: reg.destinationPolicy }),
        ...(reg.config === undefined ? {} : { config: reg.config }),
      });
    }
  }

  const defaultProvider = config.defaultProvider ?? config.provider;
  return new ClientImpl(registry, defaultProvider, config.retry, telemetry);
}
