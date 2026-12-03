import { randomUUID } from "node:crypto";
import {
  BudgetManager,
  estimateCostFromPricing,
  UsageLedger,
  type BudgetReservation,
} from "../accounting/usage-budget.js";
import {
  buildResponseCacheKey,
  isCacheEligibleRequest,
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
  ConnectionError,
  InvalidConfigError,
  InvalidRequestError,
  RateLimitError,
  ResourceExhaustedError,
  TimeoutError,
  UnsupportedCapabilityError,
} from "../errors/sdk-error.js";
import { CircuitBreakerRegistry } from "../resilience/circuit-breaker.js";
import { ProviderHealthTracker } from "../resilience/health.js";
import { AdaptiveRateLimiter } from "../resilience/rate-limiter.js";
import { filterEligibleCandidates } from "./constraints.js";
import { scoreEligibleCandidates, selectTopEligibleCandidate } from "./scoring.js";
import type {
  FallbackAttemptRecord,
  RoutingDecision,
  RoutingOperation,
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
  select(
    requirements: RoutingTaskRequirements,
    options?: { readonly topOnly?: boolean },
  ): Promise<RoutingDecision>;
  revalidate(
    decision: RoutingDecision,
    actualRequirements?: RoutingTaskRequirements,
  ): Promise<RoutingDecision>;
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

function isAmbiguousTransmissionError(err: unknown): boolean {
  return (
    err instanceof TimeoutError ||
    err instanceof CancellationError ||
    err instanceof ConnectionError
  );
}

/**
 * Derives actual execution-time requirements from the real request payload so
 * a caller cannot obtain a text-only decision and then substitute audio, tools,
 * structured outputs, or oversized context at execution time.
 */
function deriveActualRequirements(
  base: RoutingTaskRequirements,
  operation: RoutingOperation,
  request?: InferenceRequest,
  tokenizer?: Tokenizer,
  rtConfig?: Omit<RealtimeSessionConfig, "model"> & { readonly model?: string },
): RoutingTaskRequirements {
  const inputMods = new Set(base.requiredInputModalities ?? []);
  const outputMods = new Set(base.requiredOutputModalities ?? []);
  let requireTools = base.requireTools === true;
  let requireStructuredOutput = base.requireStructuredOutput === true;
  let estimatedInputTokens = base.estimatedInputTokens;
  let maxOutputTokens = base.maxOutputTokens;

  if (request !== undefined) {
    for (const msg of request.messages) {
      for (const part of msg.content) {
        if (part.type === "image") inputMods.add("image");
        if (part.type === "audio") inputMods.add("audio");
        if (part.type === "video") inputMods.add("video");
      }
    }
    if (request.tools !== undefined && request.tools.length > 0) {
      requireTools = true;
    }
    if (request.options?.structuredOutput !== undefined) {
      requireStructuredOutput = true;
    }
    if (request.options?.maxOutputTokens !== undefined) {
      maxOutputTokens = Math.max(maxOutputTokens ?? 0, request.options.maxOutputTokens);
    }
    const diag = evaluateContextBudget({
      request,
      ...(tokenizer === undefined ? {} : { tokenizer }),
    });
    estimatedInputTokens = Math.max(estimatedInputTokens ?? 0, diag.estimatedInputTokens);
  }

  if (rtConfig !== undefined) {
    for (const mod of rtConfig.responseModalities ?? []) {
      if (mod.toLowerCase() === "audio") outputMods.add("audio");
    }
    if (rtConfig.tools !== undefined && rtConfig.tools.length > 0) {
      requireTools = true;
    }
  }

  return {
    ...base,
    operation,
    ...(inputMods.size > 0 ? { requiredInputModalities: [...inputMods] } : {}),
    ...(outputMods.size > 0 ? { requiredOutputModalities: [...outputMods] } : {}),
    ...(requireTools ? { requireTools: true } : {}),
    ...(requireStructuredOutput ? { requireStructuredOutput: true } : {}),
    ...(estimatedInputTokens !== undefined ? { estimatedInputTokens } : {}),
    ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}),
  };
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

  const select = async (
    requirements: RoutingTaskRequirements,
    options: { readonly topOnly?: boolean } = {},
  ): Promise<RoutingDecision> => {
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

    if (options.topOnly === true) {
      const top = selectTopEligibleCandidate(eligible, effectiveReq, health, config.policy?.weights)!;
      return {
        selected: top.entry,
        rankedCandidates: [top.entry],
        excludedCandidates: excluded,
        scores: [top.breakdown],
        requirements: effectiveReq,
        decidedAtMs: now(),
        explanation:
          `Selected ${top.entry.providerId}/${top.entry.modelId} ` +
          `(score=${top.breakdown.totalScore}, eligible=${eligible.length}, excluded=${excluded.length}, mode=top_one` +
          `${top.breakdown.uncertain ? ", uncertain=true" : ""})`,
      };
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

  const revalidate = async (
    decision: RoutingDecision,
    actualRequirements?: RoutingTaskRequirements,
  ): Promise<RoutingDecision> => {
    const reqs = actualRequirements ?? decision.requirements;
    // Resolve fresh catalog entry so caller cannot forge/mutate decision.selected
    const freshSelected =
      catalog.getModel(decision.selected.providerId, decision.selected.modelId) ?? decision.selected;
    const { eligible } = filterEligibleCandidates([freshSelected], reqs, {
      catalog,
      health,
      circuitBreakers,
      budget,
    });
    if (eligible.length > 0) {
      // Also revalidate fallback candidates so stale/broken fallbacks are pruned
      const fallbackEntries = decision.rankedCandidates
        .slice(1)
        .map((c) => catalog.getModel(c.providerId, c.modelId) ?? c);
      const validFallbacks =
        fallbackEntries.length > 0
          ? filterEligibleCandidates(fallbackEntries, reqs, { catalog, health, circuitBreakers, budget }).eligible
          : [];
      return {
        ...decision,
        selected: eligible[0]!,
        rankedCandidates: [eligible[0]!, ...validFallbacks],
        requirements: reqs,
      };
    }
    return await select(reqs);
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
          (decision.requirements.requiredCapabilities?.includes("audioInput") ?? false) ||
          (decision.requirements.requiredCapabilities?.includes("audioOutput") ?? false) ||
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
    const baseReqs = isDecision(decisionOrReq) ? decisionOrReq.requirements : decisionOrReq;
    const actualReqs = deriveActualRequirements(baseReqs, "generate", request, config.tokenizer);
    const initialDecision = isDecision(decisionOrReq)
      ? await revalidate(decisionOrReq, actualReqs)
      : await select(actualReqs);

    const candidates = buildAttemptList(initialDecision);
    const requestId = `req_${randomUUID()}`;
    const attempts: FallbackAttemptRecord[] = [];
    let lastError: unknown;

    for (let i = 0; i < candidates.length; i++) {
      const candidate = candidates[i]!;
      const attemptId = `${requestId}_a${i}`;
      const client = resolveClientForProvider(config.clients, candidate.providerId);

      const ctxDiag = evaluateContextBudget({
        request,
        ...(candidate.capabilities.limits.maxContextTokens === undefined
          ? {}
          : { maxContextTokens: candidate.capabilities.limits.maxContextTokens }),
        ...(candidate.capabilities.limits.maxInputTokens === undefined
          ? {}
          : { maxInputTokens: candidate.capabilities.limits.maxInputTokens }),
        ...(candidate.capabilities.limits.maxOutputTokens === undefined
          ? {}
          : { maxOutputTokens: candidate.capabilities.limits.maxOutputTokens }),
        ...(config.tokenizer === undefined ? {} : { tokenizer: config.tokenizer }),
      });
      assertContextFits(ctxDiag, candidate.providerId);

      const cacheCtx: CacheKeyContext = {
        providerId: candidate.providerId,
        endpointOrigin: candidate.endpointOrigin,
        ...(candidate.region === undefined ? {} : { region: candidate.region }),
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

      const scope = {
        providerId: candidate.providerId,
        modelId: candidate.modelId,
        endpointOrigin: candidate.endpointOrigin,
        ...(initialDecision.requirements.credentialScope === undefined
          ? {}
          : { credentialScope: initialDecision.requirements.credentialScope }),
        ...(initialDecision.requirements.tenantScope === undefined
          ? {}
          : { tenantScope: initialDecision.requirements.tenantScope }),
        ...(initialDecision.requirements.workload === undefined
          ? {}
          : { workload: initialDecision.requirements.workload }),
      };

      const executeUpstream = async (sharedSignal?: AbortSignal): Promise<InferenceResponse> => {
        const estCost = estimateCostFromPricing(candidate.pricing, {
          inputTokens: ctxDiag.estimatedInputTokens,
          outputTokens: ctxDiag.reservedOutputTokens,
        });
        const budgetReservation: BudgetReservation | undefined =
          estCost !== undefined ? budget.reserve(estCost.cost, candidate.providerId, estCost.currency) : undefined;

        let permit: Awaited<ReturnType<AdaptiveRateLimiter["acquire"]>> | undefined;
        const t0 = now();
        try {
          permit = await rateLimiter.acquire(scope, {
            estimatedTokens: ctxDiag.totalEstimatedTokens,
            ...(sharedSignal !== undefined
              ? { signal: sharedSignal }
              : request.options?.signal !== undefined
                ? { signal: request.options.signal }
                : {}),
          });

          const cb = circuitBreakers.get({
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            endpointOrigin: candidate.endpointOrigin,
            ...(candidate.region === undefined ? {} : { region: candidate.region }),
            ...(initialDecision.requirements.tenantScope === undefined
              ? {}
              : { tenantScope: initialDecision.requirements.tenantScope }),
            ...(initialDecision.requirements.credentialScope === undefined
              ? {}
              : { credentialScope: initialDecision.requirements.credentialScope }),
          });

          const routedReq: InferenceRequest = {
            ...request,
            provider: candidate.providerId,
            model: candidate.modelId,
            ...(sharedSignal === undefined
              ? {}
              : { options: { ...request.options, signal: sharedSignal } }),
          };
          const response = await cb.execute(() => client.generate(routedReq), routedReq.options?.signal);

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
          return response;
        } catch (err) {
          if (isAmbiguousTransmissionError(err)) {
            // Ambiguous request may have incurred provider charges: reconcile conservatively instead of releasing
            budgetReservation?.reconcile(undefined);
          } else {
            budgetReservation?.release();
          }
          throw err;
        } finally {
          permit?.release();
        }
      };

      const tAttempt = now();
      try {
        const canCoalesce = coalescer !== undefined && isCacheEligibleRequest(request, cacheCtx);
        const response = canCoalesce
          ? await coalescer.execute(
              buildResponseCacheKey(request, cacheCtx),
              (sharedSignal) => executeUpstream(sharedSignal),
              request.options?.signal,
            )
          : await executeUpstream();

        attempts.push({
          attemptIndex: i,
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          succeeded: true,
          latencyMs: Math.max(0, now() - tAttempt),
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
        const latencyMs = Math.max(0, now() - tAttempt);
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
      const baseReqs = isDecision(decisionOrReq) ? decisionOrReq.requirements : decisionOrReq;
      const actualReqs = deriveActualRequirements(baseReqs, "stream", request, config.tokenizer);
      const decision = isDecision(decisionOrReq)
        ? await revalidate(decisionOrReq, actualReqs)
        : await select(actualReqs);
      const candidates = buildAttemptList(decision);
      const requestId = `req_${randomUUID()}`;
      let lastError: unknown;

      for (let i = 0; i < candidates.length; i++) {
        const candidate = candidates[i]!;
        const attemptId = `${requestId}_a${i}`;
        const client = resolveClientForProvider(config.clients, candidate.providerId);

        const ctxDiag = evaluateContextBudget({
          request,
          ...(candidate.capabilities.limits.maxContextTokens === undefined
            ? {}
            : { maxContextTokens: candidate.capabilities.limits.maxContextTokens }),
          ...(candidate.capabilities.limits.maxInputTokens === undefined
            ? {}
            : { maxInputTokens: candidate.capabilities.limits.maxInputTokens }),
          ...(candidate.capabilities.limits.maxOutputTokens === undefined
            ? {}
            : { maxOutputTokens: candidate.capabilities.limits.maxOutputTokens }),
          ...(config.tokenizer === undefined ? {} : { tokenizer: config.tokenizer }),
        });
        assertContextFits(ctxDiag, candidate.providerId);

        const estCost = estimateCostFromPricing(candidate.pricing, {
          inputTokens: ctxDiag.estimatedInputTokens,
          outputTokens: ctxDiag.reservedOutputTokens,
        });
        const budgetReservation: BudgetReservation | undefined =
          estCost !== undefined ? budget.reserve(estCost.cost, candidate.providerId, estCost.currency) : undefined;

        const scope = {
          providerId: candidate.providerId,
          modelId: candidate.modelId,
          endpointOrigin: candidate.endpointOrigin,
          ...(decision.requirements.credentialScope === undefined
            ? {}
            : { credentialScope: decision.requirements.credentialScope }),
          ...(decision.requirements.tenantScope === undefined
            ? {}
            : { tenantScope: decision.requirements.tenantScope }),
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
            estimatedTokens: ctxDiag.totalEstimatedTokens,
            signal: localAbort.signal,
          });
          const cb = circuitBreakers.get({
            providerId: candidate.providerId,
            modelId: candidate.modelId,
            endpointOrigin: candidate.endpointOrigin,
            ...(candidate.region === undefined ? {} : { region: candidate.region }),
            ...(decision.requirements.tenantScope === undefined
              ? {}
              : { tenantScope: decision.requirements.tenantScope }),
            ...(decision.requirements.credentialScope === undefined
              ? {}
              : { credentialScope: decision.requirements.credentialScope }),
          });
          const { allowed, isProbe, epoch } = cb.tryAcquire();
          if (!allowed) {
            throw new ResourceExhaustedError(
              `Circuit breaker open for ${candidate.providerId}/${candidate.modelId}`,
              { providerId: candidate.providerId, stage: "request", retryable: true },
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
            cb.recordSuccess(isProbe, epoch);
            const latencyMs = Math.max(0, now() - t0);
            health.recordSuccess(scope, {
              latencyMs,
              ...(firstTokenMs === undefined ? {} : { firstTokenMs }),
              queueDelayMs: permit.waitMs,
            });
            const usageRec = usageLedger.recordFromMetadata({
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
            budgetReservation?.reconcile(usageRec.actualCost);
            resolveResponse(finalRes);
            return;
          } catch (err) {
            cb.recordFailure(err, isProbe, epoch);
            throw err;
          }
        } catch (err) {
          lastError = err;
          if (hasEmittedOutput || isAmbiguousTransmissionError(err)) {
            budgetReservation?.reconcile(undefined);
          } else {
            budgetReservation?.release();
          }
          health.recordFailure(scope, err, { latencyMs: Math.max(0, now() - t0) });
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
    const baseReqs = isDecision(decisionOrReq) ? decisionOrReq.requirements : decisionOrReq;
    const actualReqs = deriveActualRequirements(baseReqs, "embed", undefined, config.tokenizer);
    const decision = isDecision(decisionOrReq)
      ? await revalidate(decisionOrReq, actualReqs)
      : await select(actualReqs);
    const client = resolveClientForProvider(config.clients, decision.selected.providerId);
    const t0 = now();
    const scope = {
      providerId: decision.selected.providerId,
      modelId: decision.selected.modelId,
      endpointOrigin: decision.selected.endpointOrigin,
      ...(decision.requirements.credentialScope === undefined
        ? {}
        : { credentialScope: decision.requirements.credentialScope }),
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
    const baseReqs = isDecision(decisionOrReq) ? decisionOrReq.requirements : decisionOrReq;
    const actualReqs = deriveActualRequirements(baseReqs, "realtime", undefined, config.tokenizer, rtConfig);
    const decision = isDecision(decisionOrReq)
      ? await revalidate(decisionOrReq, actualReqs)
      : await select(actualReqs);

    if (
      rtConfig.model !== undefined &&
      rtConfig.model !== decision.selected.modelId
    ) {
      throw new InvalidRequestError(
        `Realtime model substitution rejected: routed decision selected "${decision.selected.modelId}", got "${rtConfig.model}"`,
        { providerId: decision.selected.providerId, stage: "validation" },
      );
    }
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
      ...(decision.requirements.credentialScope === undefined
        ? {}
        : { credentialScope: decision.requirements.credentialScope }),
      workload: "realtime" as const,
    };
    try {
      const session = await client.connectRealtime({
        ...rtConfig,
        provider: decision.selected.providerId,
        model: decision.selected.modelId,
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
