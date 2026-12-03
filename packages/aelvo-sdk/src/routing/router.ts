import { randomUUID } from "node:crypto";
import {
  BudgetManager,
  estimateCostFromPricing,
  UsageLedger,
  type BudgetReservation,
} from "../accounting/usage-budget.js";
import {
  buildResponseCacheKey,
  RequestCoalescer,
  ResponseCache,
  type CacheKeyContext,
} from "../cache/response-cache.js";
import type { ModelCatalog } from "../catalog/catalog.js";
import type { CatalogModelEntry } from "../catalog/metadata.js";
import { assertContextFits, evaluateContextBudget, type Tokenizer } from "../context/budget.js";
import type {
  EmbeddingRequest,
  EmbeddingResponse,
  InferenceRequest,
  InferenceResponse,
  InferenceStream,
  StreamEvent,
} from "../contracts/inference.js";
import type { RealtimeSessionBoundary, RealtimeSessionConfig } from "../contracts/realtime.js";
import type { AIClient } from "../core/client.js";
import {
  AelvoSdkError,
  CancellationError,
  InvalidConfigError,
  InvalidRequestError,
  RateLimitError,
  UnsupportedCapabilityError,
} from "../errors/sdk-error.js";
import { CircuitBreakerRegistry } from "../resilience/circuit-breaker.js";
import { ProviderHealthTracker } from "../resilience/health.js";
import { AdaptiveRateLimiter } from "../resilience/rate-limiter.js";
import { filterEligibleCandidates } from "./constraints.js";
import { scoreEligibleCandidates } from "./scoring.js";
import type {
  FallbackAttemptRecord,
  RoutingDecision,
  RoutingPolicyConfig,
  RoutingTaskRequirements,
} from "./types.js";

export interface ModelRouterConfig {
  readonly clients: AIClient | Readonly<Record<string, AIClient>>;
  readonly catalog: ModelCatalog;
  readonly health?: ProviderHealthTracker;
  readonly circuitBreakers?: CircuitBreakerRegistry;
  readonly rateLimiter?: AdaptiveRateLimiter;
  readonly usageLedger?: UsageLedger;
  readonly budget?: BudgetManager;
  readonly cache?: ResponseCache;
  readonly coalescer?: RequestCoalescer;
  readonly tokenizer?: Tokenizer;
  readonly policy?: RoutingPolicyConfig;
  readonly now?: () => number;
}

export interface RoutedGenerateResult {
  readonly response: InferenceResponse;
  readonly decision: RoutingDecision;
  readonly attempts: readonly FallbackAttemptRecord[];
  readonly fromCache: boolean;
}

export interface ModelRouter {
  readonly catalog: ModelCatalog;
  readonly health: ProviderHealthTracker;
  readonly circuitBreakers: CircuitBreakerRegistry;
  readonly rateLimiter: AdaptiveRateLimiter;
  readonly usageLedger: UsageLedger;
  readonly budget: BudgetManager;
  select(requirements: RoutingTaskRequirements): Promise<RoutingDecision>;
  revalidate(decision: RoutingDecision): Promise<RoutingDecision>;
  generate(
    decisionOrRequirements: RoutingDecision | RoutingTaskRequirements,
    request: InferenceRequest,
  ): Promise<RoutedGenerateResult>;
  stream(
    decisionOrRequirements: RoutingDecision | RoutingTaskRequirements,
    request: InferenceRequest,
  ): InferenceStream;
  embed(
    decisionOrRequirements: RoutingDecision | RoutingTaskRequirements,
    request: EmbeddingRequest,
  ): Promise<{ readonly response: EmbeddingResponse; readonly decision: RoutingDecision }>;
  connectRealtime(
    decisionOrRequirements: RoutingDecision | RoutingTaskRequirements,
    config: Omit<RealtimeSessionConfig, "model"> & { readonly model?: string },
  ): Promise<{ readonly session: RealtimeSessionBoundary; readonly decision: RoutingDecision }>;
}

function isDecision(
  value: RoutingDecision | RoutingTaskRequirements,
): value is RoutingDecision {
  return "selected" in value && "rankedCandidates" in value;
}

function resolveClientForProvider(
  clients: AIClient | Readonly<Record<string, AIClient>>,
  providerId: string,
): AIClient {
  if ("generate" in clients && typeof clients.generate === "function") {
    return clients as AIClient;
  }
  const map = clients as Readonly<Record<string, AIClient>>;
  const client = map[providerId];
  if (client === undefined) {
    throw new InvalidConfigError(`No AIClient configured in ModelRouter for provider "${providerId}"`, {
      providerId,
    });
  }
  return client;
}

function isNonFallbackError(err: unknown): boolean {
  return (
    err instanceof CancellationError ||
    err instanceof InvalidRequestError ||
    err instanceof InvalidConfigError
  );
}

export function createModelRouter(config: ModelRouterConfig): ModelRouter {
  const catalog = config.catalog;
  const health = config.health ?? new ProviderHealthTracker({ ...(config.now === undefined ? {} : { now: config.now }) });
  const circuitBreakers =
    config.circuitBreakers ??
    new CircuitBreakerRegistry({ ...(config.now === undefined ? {} : { now: config.now }) });
  const rateLimiter =
    config.rateLimiter ??
    new AdaptiveRateLimiter({}, config.now);
  const usageLedger = config.usageLedger ?? new UsageLedger();
  const budget = config.budget ?? new BudgetManager();
  const cache = config.cache ?? new ResponseCache({ enabled: false });
  const coalescer = config.coalescer;
  const now = config.now ?? (() => Date.now());
  const policy: Required<
    Pick<
      RoutingPolicyConfig,
      | "allowCrossProviderFallback"
      | "allowSameProviderFallback"
      | "allowCloudFallbackForLocalRequests"
      | "maxFallbackAttempts"
      | "allowExperimental"
    >
  > = {
    allowCrossProviderFallback: config.policy?.allowCrossProviderFallback ?? false,
    allowSameProviderFallback: config.policy?.allowSameProviderFallback ?? true,
    allowCloudFallbackForLocalRequests: config.policy?.allowCloudFallbackForLocalRequests ?? false,
    maxFallbackAttempts: config.policy?.maxFallbackAttempts ?? 2,
    allowExperimental: config.policy?.allowExperimental ?? false,
  };

  const select = async (requirements: RoutingTaskRequirements): Promise<RoutingDecision> => {
    const effectiveReq: RoutingTaskRequirements = {
      ...requirements,
      allowExperimental: requirements.allowExperimental ?? policy.allowExperimental,
    };
    const candidates = catalog.listModels({
      includeExpired: effectiveReq.allowStaleCatalog === true,
    });

    const { eligible, excluded } = filterEligibleCandidates(candidates, effectiveReq, {
      catalog,
      health,
      circuitBreakers,
      budget,
    });

    if (eligible.length === 0) {
      throw new UnsupportedCapabilityError(
        `No eligible model found for operation "${effectiveReq.operation}" (${excluded.length} candidates excluded)`,
        {
          stage: "capability",
          details: {
            operation: effectiveReq.operation,
            excludedCount: excluded.length,
            excludedCandidates: excluded.slice(0, 20),
          },
        },
      );
    }

    const { ranked, scores } = scoreEligibleCandidates(
      eligible,
      effectiveReq,
      health,
      config.policy?.weights,
    );

    const selected = ranked[0]!;
    const topScore = scores[0]!;
    return {
      selected,
      rankedCandidates: ranked,
      excludedCandidates: excluded,
      scores,
      requirements: effectiveReq,
      decidedAtMs: now(),
      explanation:
        `Selected ${selected.providerId}/${selected.modelId} ` +
        `(score=${topScore.totalScore}, eligible=${ranked.length}, excluded=${excluded.length}` +
        `${topScore.uncertain ? ", uncertain=true" : ""})`,
    };
  };

  const revalidate = async (decision: RoutingDecision): Promise<RoutingDecision> => {
    const { eligible } = filterEligibleCandidates([decision.selected], decision.requirements, {
      catalog,
      health,
      circuitBreakers,
      budget,
    });
    if (eligible.length > 0) {
      return decision;
    }
    return await select(decision.requirements);
  };

  const buildAttemptList = (decision: RoutingDecision): CatalogModelEntry[] => {
    const primary = decision.selected;
    const list: CatalogModelEntry[] = [primary];
    const isLocalRequest =
      decision.requirements.localOnly === true || decision.requirements.privacy === "local-only";

    for (const candidate of decision.rankedCandidates.slice(1)) {
      if (list.length >= 1 + policy.maxFallbackAttempts) break;
      const sameProvider = candidate.providerId === primary.providerId;
      if (sameProvider && !policy.allowSameProviderFallback) continue;
      if (!sameProvider && !policy.allowCrossProviderFallback) continue;
      if (isLocalRequest && !candidate.isLocal && !policy.allowCloudFallbackForLocalRequests) {
        continue;
      }
      if (
        decision.requirements.privacy === "no-external-audio" &&
        !candidate.isLocal &&
        ((decision.requirements.requiredInputModalities?.includes("audio") ?? false) ||
          (decision.requirements.requiredOutputModalities?.includes("audio") ?? false) ||
          decision.requirements.operation === "realtime")
      ) {
        continue;
      }
      list.push(candidate);
    }
    return list;
  };

  const generate = async (
    decisionOrReq: RoutingDecision | RoutingTaskRequirements,
    request: InferenceRequest,
  ): Promise<RoutedGenerateResult> => {
    const initialDecision = isDecision(decisionOrReq)
      ? await revalidate(decisionOrReq)
      : await select(decisionOrReq);
    const candidates = buildAttemptList(initialDecision);
    const requestId = `req_${randomUUID()}`;
    const attempts: FallbackAttemptRecord[] = [];
    let lastError: unknown;

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]!;
      const attemptId = `${requestId}_a${i}`;
      const client = resolveClientForProvider(config.clients, candidate.providerId);

      // Context-budget check before transport
      const ctxDiag = evaluateContextBudget({
        request,
        ...(candidate.capabilities.limits.maxContextTokens === undefined
          ? {}
          : { maxContextTokens: candidate.capabilities.limits.maxContextTokens }),
        ...(config.tokenizer === undefined ? {} : { tokenizer: config.tokenizer }),
      });
      assertContextFits(ctxDiag, candidate.providerId);

      const cacheCtx: CacheKeyContext = {
        providerId: candidate.providerId,
        endpointOrigin: candidate.endpointOrigin,
        modelId: candidate.modelId,
        ...(initialDecision.requirements.tenantScope === undefined
          ? {}
          : { tenantScope: initialDecision.requirements.tenantScope }),
        ...(initialDecision.requirements.credentialScope === undefined
          ? {}
          : { credentialScope: initialDecision.requirements.credentialScope }),
        privacy:
          initialDecision.requirements.privacy === "no-cache"
            ? "no-cache"
            : initialDecision.requirements.privacy === "no-remote-persistence"
              ? "no-remote-persistence"
              : initialDecision.requirements.localOnly === true ||
                  initialDecision.requirements.privacy === "local-only"
                ? "local-only"
                : "standard",
      };

      const cached = cache.get(request, cacheCtx);
      if (cached.hit && cached.response !== undefined) {
        attempts.push({
          attemptIndex: i,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          succeeded: true,
          latencyMs: 0,
          reason: "cache_hit",
        });
        return {
          response: cached.response,
          decision: initialDecision,
          attempts,
          fromCache: true,
        };
      }

      const estCost = estimateCostFromPricing(candidate.pricing, {
        inputTokens: ctxDiag.estimatedInputTokens,
        outputTokens: ctxDiag.reservedOutputTokens,
      });
      let budgetReservation: BudgetReservation | undefined;
      if (estCost !== undefined) {
        budgetReservation = budget.reserve(estCost.cost, candidate.providerId);
      }

      const scope = {
        providerId: candidate.providerId,
        modelId: candidate.modelId,
        endpointOrigin: candidate.endpointOrigin,
        ...(initialDecision.requirements.workload === undefined
          ? {}
          : { workload: initialDecision.requirements.workload }),
      };

      let permit: Awaited<ReturnType<AdaptiveRateLimiter["acquire"]>> | undefined;
      const t0 = now();
      try {
        permit = await rateLimiter.acquire(scope, {
          estimatedTokens: ctxDiag.totalEstimatedTokens,
          ...(request.options?.signal === undefined ? {} : { signal: request.options.signal }),
        });

        const cb = circuitBreakers.get({
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          endpointOrigin: candidate.endpointOrigin,
        });

        const runCall = async (sharedSignal?: AbortSignal): Promise<InferenceResponse> => {
          const routedReq: InferenceRequest = {
            ...request,
            provider: candidate.providerId,
            model: candidate.modelId,
            ...(sharedSignal === undefined
              ? {}
              : { options: { ...request.options, signal: sharedSignal } }),
          };
          return await cb.execute(() => client.generate(routedReq), routedReq.options?.signal);
        };

        const response =
          coalescer !== undefined && cacheCtx.privacy === "standard" && (request.tools?.length ?? 0) === 0
            ? await coalescer.execute(
                buildResponseCacheKey(request, cacheCtx),
                (sharedSignal) => runCall(sharedSignal),
                request.options?.signal,
              )
            : await runCall();

        const latencyMs = Math.max(0, now() - t0);
        const totalTokens =
          response.usage?.totalTokens ??
          (response.usage?.inputTokens !== undefined || response.usage?.outputTokens !== undefined
            ? (response.usage.inputTokens ?? 0) + (response.usage.outputTokens ?? 0)
            : undefined);
        permit.reconcileTokens(totalTokens);

        const usageRec = usageLedger.recordFromMetadata({
          requestId,
          attemptId,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          operation: "generate",
          usage: response.usage,
          ...(candidate.pricing === undefined ? {} : { pricing: candidate.pricing }),
          settled: true,
          succeeded: true,
          nowMs: now(),
        });
        budgetReservation?.reconcile(usageRec.actualCost);

        health.recordSuccess(scope, {
          latencyMs,
          queueDelayMs: permit.waitMs,
          ...(response.usage?.outputTokens !== undefined && latencyMs > 0
            ? { throughputTps: (response.usage.outputTokens / latencyMs) * 1_000 }
            : {}),
        });
        catalog.recordExecutionOutcome({
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          success: true,
        });
        cache.set(request, cacheCtx, response);

        attempts.push({
          attemptIndex: i,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          succeeded: true,
          latencyMs,
          reason: i === 0 ? "primary" : "fallback_succeeded",
        });

        return {
          response,
          decision: initialDecision,
          attempts,
          fromCache: false,
        };
      } catch (err) {
        lastError = err;
        const latencyMs = Math.max(0, now() - t0);
        budgetReservation?.release();
        const code = err instanceof AelvoSdkError ? err.code : "ERROR";

        if (err instanceof RateLimitError && err.retryAfterMs !== undefined) {
          rateLimiter.notifyRateLimited(scope, err.retryAfterMs);
        }
        health.recordFailure(scope, err, {
          latencyMs,
          ...(err instanceof AelvoSdkError && err.retryAfterMs !== undefined
            ? { retryAfterMs: err.retryAfterMs }
            : {}),
        });
        catalog.recordExecutionOutcome({
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          success: false,
          failureCode: code,
        });

        attempts.push({
          attemptIndex: i,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          succeeded: false,
          latencyMs,
          errorCode: code,
          reason: err instanceof Error ? err.message : String(err),
        });

        if (isNonFallbackError(err)) {
          throw err;
        }
      } finally {
        permit?.release();
      }
    }

    throw lastError ?? new UnsupportedCapabilityError("All routed candidates failed", { stage: "request" });
  };

  const stream = (
    decisionOrReq: RoutingDecision | RoutingTaskRequirements,
    request: InferenceRequest,
  ): InferenceStream => {
    const localAbort = new AbortController();
    let activeInner: InferenceStream | undefined;
    let resolveResponse!: (res: InferenceResponse) => void;
    let rejectResponse!: (err?: unknown) => void;
    const responsePromise = new Promise<InferenceResponse>((res, rej) => {
      resolveResponse = res;
      rejectResponse = rej;
    });
    void responsePromise.catch(() => undefined);

    const streamGen = async function* (): AsyncGenerator<StreamEvent> {
      const decision = isDecision(decisionOrReq)
        ? await revalidate(decisionOrReq)
        : await select(decisionOrReq);
      const candidates = buildAttemptList(decision);
      const requestId = `req_${randomUUID()}`;
      let lastError: unknown;

      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i]!;
        const attemptId = `${requestId}_a${i}`;
        const client = resolveClientForProvider(config.clients, candidate.providerId);
        const scope = {
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          endpointOrigin: candidate.endpointOrigin,
          ...(decision.requirements.workload === undefined
            ? {}
            : { workload: decision.requirements.workload }),
        };

        let permit: Awaited<ReturnType<AdaptiveRateLimiter["acquire"]>> | undefined;
        let hasEmittedOutput = false;
        let firstTokenMs: number | undefined;
        const t0 = now();

        try {
          permit = await rateLimiter.acquire(scope, {
            estimatedTokens: decision.requirements.estimatedInputTokens ?? 512,
            signal: localAbort.signal,
          });
          const cb = circuitBreakers.get({
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            endpointOrigin: candidate.endpointOrigin,
          });
          const { allowed, isProbe } = cb.tryAcquire();
          if (!allowed) {
            throw new InvalidRequestError(
              `Circuit breaker open for ${candidate.providerId}/${candidate.modelId}`,
              { providerId: candidate.providerId, stage: "request" },
            );
          }

          try {
            const inner = client.stream({
              ...request,
              provider: candidate.providerId,
              model: candidate.modelId,
              options: {
                ...request.options,
                signal:
                  request.options?.signal === undefined
                    ? localAbort.signal
                    : AbortSignal.any([request.options.signal, localAbort.signal]),
              },
            });
            activeInner = inner;

            for await (const evt of inner) {
              if (
                evt.type === "text_delta" ||
                evt.type === "thinking_delta" ||
                evt.type === "tool_call_delta" ||
                evt.type === "tool_call_complete"
              ) {
                if (!hasEmittedOutput) {
                  hasEmittedOutput = true;
                  firstTokenMs = Math.max(0, now() - t0);
                }
              }
              yield evt;
            }

            const finalRes = await inner.response;
            cb.recordSuccess(isProbe);
            const latencyMs = Math.max(0, now() - t0);
            health.recordSuccess(scope, {
              latencyMs,
              ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
              queueDelayMs: permit.waitMs,
            });
            usageLedger.recordFromMetadata({
              requestId,
              attemptId,
              providerId: candidate.providerId,
              modelId: candidate.modelId,
              operation: "stream",
              usage: finalRes.usage,
              ...(candidate.pricing === undefined ? {} : { pricing: candidate.pricing }),
              settled: true,
              succeeded: true,
              nowMs: now(),
            });
            resolveResponse(finalRes);
            return;
          } catch (err) {
            cb.recordFailure(err, isProbe);
            throw err;
          }
        } catch (err) {
          lastError = err;
          health.recordFailure(scope, err, { latencyMs: Math.max(0, now() - t0) });
          // Never silently restart a stream after partial output has been emitted
          if (hasEmittedOutput || isNonFallbackError(err)) {
            rejectResponse(err);
            throw err;
          }
        } finally {
          permit?.release();
        }
      }

      rejectResponse(lastError);
      throw lastError ?? new UnsupportedCapabilityError("All routed stream candidates failed", { stage: "request" });
    };

    return {
      [Symbol.asyncIterator]: () => streamGen(),
      response: responsePromise,
      abort: (reason?: string) => {
        localAbort.abort(reason);
        activeInner?.abort(reason);
      },
    };
  };

  const embed = async (
    decisionOrReq: RoutingDecision | RoutingTaskRequirements,
    request: EmbeddingRequest,
  ): Promise<{ readonly response: EmbeddingResponse; readonly decision: RoutingDecision }> => {
    const decision = isDecision(decisionOrReq)
      ? await revalidate(decisionOrReq)
      : await select(decisionOrReq);
    const client = resolveClientForProvider(config.clients, decision.selected.providerId);
    const t0 = now();
    const scope = {
      providerId: decision.selected.providerId,
      modelId: decision.selected.modelId,
      endpointOrigin: decision.selected.endpointOrigin,
      workload: "embedding" as const,
    };
    try {
      const response = await client.embed({
        ...request,
        provider: decision.selected.providerId,
        model: decision.selected.modelId,
      });
      health.recordSuccess(scope, { latencyMs: Math.max(0, now() - t0) });
      return { response, decision };
    } catch (err) {
      health.recordFailure(scope, err, { latencyMs: Math.max(0, now() - t0) });
      throw err;
    }
  };

  const connectRealtime = async (
    decisionOrReq: RoutingDecision | RoutingTaskRequirements,
    rtConfig: Omit<RealtimeSessionConfig, "model"> & { readonly model?: string },
  ): Promise<{ readonly session: RealtimeSessionBoundary; readonly decision: RoutingDecision }> => {
    const decision = isDecision(decisionOrReq)
      ? await revalidate(decisionOrReq)
      : await select(decisionOrReq);

    if (decision.selected.capabilities.realtimeSessions.support !== "supported") {
      throw new UnsupportedCapabilityError(
        `Model "${decision.selected.modelId}" does not support native realtime sessions`,
        { providerId: decision.selected.providerId, stage: "capability" },
      );
    }

    const client = resolveClientForProvider(config.clients, decision.selected.providerId);
    const t0 = now();
    const scope = {
      providerId: decision.selected.providerId,
      modelId: decision.selected.modelId,
      endpointOrigin: decision.selected.endpointOrigin,
      workload: "realtime" as const,
    };
    try {
      const session = await client.connectRealtime({
        ...rtConfig,
        provider: decision.selected.providerId,
        model: rtConfig.model ?? decision.selected.modelId,
      });
      health.recordSuccess(scope, { latencyMs: Math.max(0, now() - t0) });
      return { session, decision };
    } catch (err) {
      health.recordFailure(scope, err, { latencyMs: Math.max(0, now() - t0) });
      throw err;
    }
  };

  return {
    catalog,
    health,
    circuitBreakers,
    rateLimiter,
    usageLedger,
    budget,
    select,
    revalidate,
    generate,
    stream,
    embed,
    connectRealtime,
  };
}
