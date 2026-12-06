import { z } from "zod";

/**
 * Shared contracts between the runtime, the local server bridge, the CLI and
 * the frontend. Schemas are the authority: anything crossing the bridge is
 * parsed, never cast.
 */

export const CapabilitySchema = z.enum([
  "fs.read",
  "fs.write",
  "fs.delete",
  "fs.move",
  "process.inspect",
  "process.exec",
  "app.control",
  "clipboard",
  "notification",
  "memory",
  "schedule",
  "screen",
  "microphone",
  "network",
  "integration",
  "credentials",
  "data.sensitive",
  "destructive",
]);
export type Capability = z.infer<typeof CapabilitySchema>;

export const AutonomyLevelSchema = z.enum(["restricted", "balanced", "high"]);
export type AutonomyLevel = z.infer<typeof AutonomyLevelSchema>;

export const RiskLevelSchema = z.enum(["low", "moderate", "high", "critical"]);
export type RiskLevel = z.infer<typeof RiskLevelSchema>;

export const RequestOriginSchema = z.enum([
  "text",
  "live",
  "graph",
  "task",
  "workflow",
  "mcp",
  "bridge",
  "cli",
  "system",
]);
export type RequestOrigin = z.infer<typeof RequestOriginSchema>;

export const ToolEvidenceSchema = z.object({
  kind: z.enum([
    "file_stat",
    "file_hash",
    "directory_listing",
    "search_results",
    "rows_affected",
    "process_exit",
    "provider_response",
    "external_result",
  ]),
  detail: z.record(z.string(), z.unknown()),
});
export type ToolEvidence = z.infer<typeof ToolEvidenceSchema>;

export const ToolOutcomeSchema = z.object({
  summary: z.string().min(1),
  data: z.unknown(),
  evidence: z.array(ToolEvidenceSchema).min(1),
});
export type ToolOutcome = z.infer<typeof ToolOutcomeSchema>;

export const ToolCallSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  arguments: z.record(z.string(), z.unknown()),
});
export type ToolCall = z.infer<typeof ToolCallSchema>;

export const VerificationResultSchema = z.object({
  ok: z.boolean(),
  detail: z.string(),
});
export type VerificationResult = z.infer<typeof VerificationResultSchema>;

export const ToolCategorySchema = z.enum([
  "filesystem",
  "analysis",
  "execution",
  "memory",
  "integration",
  "system",
  "utility",
]);
export type ToolCategory = z.infer<typeof ToolCategorySchema>;

export const ExecutionStrategySchema = z.enum(["direct", "queued", "parallel", "conditional"]);
export type ExecutionStrategy = z.infer<typeof ExecutionStrategySchema>;

export const DetailedToolStatusSchema = z.enum([
  "succeeded",
  "failed",
  "denied",
  "approval_required",
  "cancelled",
  "timed_out",
  "dependency_blocked",
  "unavailable",
  "effect_uncertain",
]);
export type DetailedToolExecutionStatus = z.infer<typeof DetailedToolStatusSchema>;

export const CacheStatusSchema = z.enum(["hit", "miss", "bypassed", "ineligible"]);
export type CacheStatus = z.infer<typeof CacheStatusSchema>;

export const VerificationStatusSchema = z.enum(["verified", "failed", "skipped", "not_applicable"]);
export type VerificationStatus = z.infer<typeof VerificationStatusSchema>;

export const SideEffectCertaintySchema = z.enum(["certain_none", "certain_committed", "uncertain"]);
export type SideEffectCertainty = z.infer<typeof SideEffectCertaintySchema>;

export const CancellationOutcomeSchema = z.enum([
  "none",
  "before_execution",
  "during_execution",
  "already_completed",
]);
export type CancellationOutcome = z.infer<typeof CancellationOutcomeSchema>;

export const ToolExecutionStatusSchema = z.enum([
  "succeeded",
  "failed",
  "denied",
  "approval_required",
  "cancelled",
]);
export type ToolExecutionStatus = z.infer<typeof ToolExecutionStatusSchema>;

export interface ToolExecutionRecord {
  call: ToolCall;
  status: ToolExecutionStatus;
  resultStatus?: DetailedToolExecutionStatus;
  requestId?: string;
  executionId?: string;
  origin?: RequestOrigin;
  outcome?: ToolOutcome;
  error?: { code: string; message: string };
  approval?: ApprovalRequest;
  durationMs: number;
  queueWaitMs?: number;
  attempts: number;
  cached?: boolean;
  cacheStatus?: CacheStatus;
  verificationStatus?: VerificationStatus;
  sideEffectCertainty?: SideEffectCertainty;
  cancellationOutcome?: CancellationOutcome;
  auditEventId?: string;
}

export const ApprovalRequestSchema = z.object({
  id: z.string().min(1),
  runId: z.string().min(1),
  tool: z.string().min(1),
  capability: CapabilitySchema,
  resource: z.string(),
  digest: z.string().length(64),
  expiresAt: z.string(),
  summary: z.string(),
  sessionId: z.string().min(1).optional(),
  executionId: z.string().min(1).optional(),
  origin: RequestOriginSchema.optional(),
  riskLevel: RiskLevelSchema.optional(),
  scope: z.string().optional(),
  policyEpoch: z.number().int().nonnegative().optional(),
});
export type ApprovalRequest = z.infer<typeof ApprovalRequestSchema>;

export const ApprovalResolutionSchema = z.object({
  approvalId: z.string().min(1),
  approved: z.boolean(),
});
export type ApprovalResolution = z.infer<typeof ApprovalResolutionSchema>;

export const RunStatusSchema = z.enum([
  "running",
  "waiting_for_approval",
  "completed",
  "failed",
  "cancelled",
]);
export type RunStatus = z.infer<typeof RunStatusSchema>;

export const RuntimeRequestSchema = z.object({
  input: z.string().trim().min(1).max(100_000),
  sessionId: z.string().min(1).max(200).optional(),
  /** Request an explicit durable plan instead of the direct conversation loop. */
  plan: z.boolean().default(false),
  /** Continue a run that is blocked on approval. */
  resumeRunId: z.string().min(1).max(200).optional(),
});
export type RuntimeRequest = z.infer<typeof RuntimeRequestSchema>;

/* ------------------------------------------------------------------ events */

export const RuntimeEventSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("run.started"), runId: z.string(), sessionId: z.string() }),
  z.object({ type: z.literal("run.waiting_for_approval"), runId: z.string(), approval: ApprovalRequestSchema }),
  z.object({ type: z.literal("run.completed"), runId: z.string(), output: z.string() }),
  z.object({
    type: z.literal("run.failed"),
    runId: z.string(),
    error: z.object({ code: z.string(), message: z.string() }),
  }),
  z.object({ type: z.literal("run.cancelled"), runId: z.string() }),
  z.object({ type: z.literal("message.delta"), runId: z.string(), text: z.string() }),
  z.object({ type: z.literal("tool.started"), runId: z.string(), tool: z.string(), callId: z.string() }),
  z.object({
    type: z.literal("tool.finished"),
    runId: z.string(),
    tool: z.string(),
    callId: z.string(),
    status: ToolExecutionStatusSchema,
    durationMs: z.number(),
  }),
  z.object({ type: z.literal("approval.resolved"), approvalId: z.string(), approved: z.boolean() }),
  z.object({ type: z.literal("task.updated"), taskId: z.string(), status: z.string() }),
  z.object({ type: z.literal("provider.usage"), provider: z.string(), model: z.string(), inputTokens: z.number(), outputTokens: z.number() }),
  z.object({
    type: z.literal("live.session.started"),
    liveSessionId: z.string(),
    connectionGeneration: z.number(),
    model: z.string(),
    resumed: z.boolean(),
  }),
  z.object({
    type: z.literal("live.session.state"),
    liveSessionId: z.string(),
    connectionGeneration: z.number(),
    connectionState: z.enum(["IDLE", "CONNECTING", "CONNECTED", "RECONNECTING", "CLOSING", "CLOSED", "FAILED"]),
    activityState: z.enum(["idle", "listening", "user_speaking", "model_responding", "tool_executing", "interrupted"]),
  }),
  z.object({
    type: z.literal("live.session.closed"),
    liveSessionId: z.string(),
    connectionGeneration: z.number(),
    expected: z.boolean(),
  }),
  z.object({
    type: z.literal("live.interrupted"),
    liveSessionId: z.string(),
    connectionGeneration: z.number(),
    generationId: z.string(),
    providerNotified: z.boolean(),
  }),
  z.object({
    type: z.literal("live.approval_required"),
    liveSessionId: z.string(),
    connectionGeneration: z.number(),
    callId: z.string(),
    approval: ApprovalRequestSchema,
  }),
  z.object({
    type: z.literal("live.input"),
    liveSessionId: z.string(),
    connectionGeneration: z.number(),
    modality: z.enum(["TEXT", "AUDIO"]),
  }),
  z.object({
    type: z.literal("live.tool.response_sent"),
    liveSessionId: z.string(),
    connectionGeneration: z.number(),
    count: z.number(),
  }),
  z.object({
    type: z.literal("live.reconnected"),
    liveSessionId: z.string(),
    connectionGeneration: z.number(),
    resumed: z.boolean(),
  }),
  z.object({
    type: z.literal("live.error"),
    liveSessionId: z.string(),
    error: z.object({ code: z.string(), message: z.string(), retryable: z.boolean() }),
  }),
  z.object({ type: z.literal("security.emergency_stop"), active: z.boolean() }),
  z.object({ type: z.literal("system.notice"), level: z.enum(["info", "warn", "error"]), message: z.string() }),
]);
export type RuntimeEvent = z.infer<typeof RuntimeEventSchema>;

/* ------------------------------------------------------------------ server */

export const ServerCommandSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("auth"), token: z.string().min(1).max(512) }),
  z.object({
    type: z.literal("run.start"),
    input: z.string().trim().min(1).max(100_000),
    sessionId: z.string().min(1).max(200).optional(),
  }),
  z.object({ type: z.literal("run.cancel"), runId: z.string().min(1).max(200) }),
  z.object({ type: z.literal("approval.resolve"), approvalId: z.string().min(1).max(200), approved: z.boolean() }),
  z.object({ type: z.literal("memory.search"), query: z.string().min(1).max(500), limit: z.number().int().min(1).max(50).default(10) }),
  z.object({ type: z.literal("state.get") }),
  z.object({ type: z.literal("subscribe"), topics: z.array(z.string().min(1).max(100)).max(50) }),
  z.object({ type: z.literal("emergency.stop"), reason: z.string().max(300).optional() }),
  z.object({ type: z.literal("emergency.resume"), reason: z.string().max(300).optional() }),
  z.object({ type: z.literal("voice.state") }),
  z.object({ type: z.literal("voice.devices") }),
  z.object({
    type: z.literal("voice.start"),
    mode: z.enum(["manual", "push_to_talk", "wake_word", "continuous"]).optional(),
    model: z.string().max(200).optional(),
    voiceName: z.string().max(100).optional(),
    inputDeviceName: z.string().max(300).optional(),
    outputDeviceName: z.string().max(300).optional(),
    enableNativeAudio: z.boolean().optional(),
  }),
  z.object({ type: z.literal("voice.stop"), reason: z.string().max(200).optional() }),
  z.object({ type: z.literal("voice.interrupt"), reason: z.string().max(200).optional() }),
  z.object({ type: z.literal("voice.mute"), muted: z.boolean() }),
  z.object({ type: z.literal("voice.wake_word"), enabled: z.boolean() }),
  z.object({
    type: z.literal("voice.privacy"),
    microphoneAllowed: z.boolean().optional(),
    wakeWordStandbyAllowed: z.boolean().optional(),
    audioTransmissionAllowed: z.boolean().optional(),
    persistTranscriptions: z.boolean().optional(),
    memoryFormationAllowed: z.boolean().optional(),
  }),
  z.object({ type: z.literal("voice.send_text"), text: z.string().trim().min(1).max(20_000) }),
  z.object({ type: z.literal("productivity.tasks") }),
  z.object({
    type: z.literal("productivity.task.create"),
    title: z.string().trim().min(1).max(300),
    notes: z.string().max(4_000).optional(),
    dueAt: z.string().max(40).optional(),
    reminderAt: z.string().max(40).optional(),
  }),
  z.object({ type: z.literal("productivity.task.complete"), taskId: z.string().min(1).max(200) }),
  z.object({ type: z.literal("providers.list") }),
  z.object({
    type: z.literal("providers.configure"),
    providerId: z.string().min(1).max(60),
    enabled: z.boolean().optional(),
    baseUrl: z.string().max(500).optional(),
    allowInsecureLocalHttp: z.boolean().optional(),
    region: z.string().max(100).optional(),
    projectId: z.string().max(200).optional(),
    resourceName: z.string().max(200).optional(),
    deployment: z.string().max(200).optional(),
  }),
  z.object({
    type: z.literal("providers.credential.set"),
    providerId: z.string().min(1).max(60),
    apiKey: z.string().max(2000).optional(),
    accessKeyId: z.string().max(500).optional(),
    secretAccessKey: z.string().max(2000).optional(),
    sessionToken: z.string().max(4000).optional(),
    oauthToken: z.string().max(4000).optional(),
  }),
  z.object({
    type: z.literal("providers.credential.delete"),
    providerId: z.string().min(1).max(60),
  }),
  z.object({
    type: z.literal("providers.test"),
    providerId: z.string().min(1).max(60),
  }),
  z.object({
    type: z.literal("models.discover"),
    providerId: z.string().min(1).max(60),
  }),
  z.object({
    type: z.literal("roles.set"),
    role: z.enum(["primary", "voice", "planning", "reasoning", "fast", "embedding", "local", "structured"]),
    providerId: z.string().min(1).max(60),
    modelId: z.string().max(200).optional(),
  }),
  z.object({ type: z.literal("native.ensure") }),
  z.object({
    type: z.literal("policies.set"),
    allowNetwork: z.boolean().optional(),
    allowAppLaunch: z.boolean().optional(),
  }),
]);
export type ServerCommand = z.infer<typeof ServerCommandSchema>;

export type ServerResponse =
  | { type: "ready"; authRequired: boolean }
  | { type: "authenticated"; sessionId: string }
  | { type: "run.accepted"; runId: string; sessionId: string }
  | { type: "run.state"; runId: string; status: RunStatus; output?: string }
  | { type: "memory.results"; items: unknown[] }
  | { type: "state"; runtime: Record<string, unknown> }
  | { type: "voice.state"; voice: Record<string, unknown> }
  | { type: "voice.devices"; devices: Record<string, unknown> }
  | { type: "productivity.tasks"; tasks: unknown[]; reminders: unknown[] }
  | { type: "providers.state"; providers: unknown[]; roles: Record<string, unknown>; activeProviderId: string }
  | { type: "providers.test"; providerId: string; status: string; detail: string; models: unknown[] }
  | { type: "models.discovered"; providerId: string; models: unknown[] }
  | { type: "native.state"; state: string; capabilities: Record<string, unknown> }
  | { type: "error"; error: { code: string; message: string } }
  | { type: "event"; event: RuntimeEvent };

export const MAX_BRIDGE_MESSAGE_BYTES = 64 * 1024;
