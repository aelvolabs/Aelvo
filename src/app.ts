import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AelvoConfig } from "./config/index.js";
import { createLogger, type Logger } from "./observability/logger.js";
import { HealthMonitor, RuntimeMetrics } from "./observability/metrics.js";
import { openDatabase, migrate, type Db } from "./storage/db.js";
import { assertSafePath, type PathPolicy } from "./security/paths.js";
import { PolicyService } from "./security/policies/policy.js";
import { ApprovalService } from "./security/approvals/service.js";
import { AuditLog } from "./security/audit/log.js";
import { EmergencyStopController } from "./security/emergency.js";
import { createPlatformBackend, CredentialService } from "./security/credentials/service.js";
import type { CredentialBackend } from "./security/credentials/backends.js";
import {
  GOOGLE_API_KEY_CREDENTIAL,
  resolveGoogleApiKey,
  type ProviderCredentialSource,
} from "./security/credentials/provider.js";
import { SandboxBridge } from "./security/sandbox/index.js";
import { ToolRegistry } from "./tools/registry/registry.js";
import { createFilesystemTools } from "./tools/filesystem/tools.js";
import { createProcessTools } from "./tools/process/tool.js";
import {
  createNetworkTools,
  detectConfiguredProxyEnv,
  GeminiSearchGroundingProvider,
  GovernedHttpClient,
  type DnsResolver,
  type NetworkPolicyRules,
  type NetworkTransport,
  type SearchProvider,
} from "./tools/network/index.js";
import { ToolExecutor } from "./tools/executor/executor.js";
import { NotificationService } from "./autonomy/notifications.js";
import { ObjectiveManager } from "./autonomy/objectives.js";
import { AutonomousSchedulerRuntime } from "./autonomy/scheduler-runtime.js";
import { EventTriggerEngine, ProactiveAdvisor } from "./autonomy/triggers.js";
import { NativeAudioController } from "./native/audio-controller.js";
import { NativeOsService } from "./native/os-service.js";
import { IsolatedBrowserRuntime, resolveInstalledBrowserBinary } from "./perception/browser-runtime.js";
import { PerceptionEngine } from "./perception/engine.js";
import { createOsTools } from "./tools/os/tools.js";
import { createDateTimeTool } from "./tools/os/datetime.js";
import { createPerceptionTools } from "./tools/perception/tools.js";
import { ProductivityService } from "./productivity/service.js";
import type { LocalProductivityAdapter } from "./productivity/providers.js";
import { createProductivityTools } from "./tools/productivity/tools.js";
import { OAuthPkceClient } from "./productivity/accounts.js";
import { AccountConnector, type ConnectionResult } from "./productivity/connect.js";
import {
  googleOAuthConfiguration,
  microsoftOAuthConfiguration,
  type ProviderOAuthConfiguration,
} from "./productivity/oauth-providers.js";
import { ProductivityReminderService } from "./productivity/reminders.js";
import { OAuthTokenStore } from "./productivity/token-store.js";
import {
  createStdioWorkerTransport,
  NativeWorkerBridge,
  resolveNativeWorkerBinary,
} from "./native/bridge.js";
import { MemoryEngine } from "./memory/memory-engine.js";
import { MemoryService } from "./memory/service.js";
import { TaskService } from "./tasks/service.js";
import { Scheduler } from "./scheduler/index.js";
import { EventBus } from "./runtime/events/bus.js";
import { RunStore } from "./runtime/execution/run-store.js";
import { RunVerifier } from "./runtime/verification/verifier.js";
import { ContextBuilder } from "./intelligence/context/context-builder.js";
import { RunCoordinator, type RunHooks, type RunResult } from "./runtime/coordinator/run-coordinator.js";
import { GoogleGateway } from "./intelligence/providers/google/gateway.js";
import { GoogleLiveTransport, type LiveTransport } from "./intelligence/providers/google/live/transport.js";
import { LiveSessionManager } from "./intelligence/providers/google/live/session.js";
import { UnconfiguredGateway } from "./intelligence/providers/unconfigured.js";
import type { ProviderGateway } from "./intelligence/providers/types.js";
import { IntelligenceRuntime } from "./intelligence/runtime/intelligence-runtime.js";
import { McpManager } from "./mcp/manager.js";
import { TaskRunner, type TaskRunOutcome } from "./runtime/tasks/task-runner.js";
import { CheckpointStore } from "./runtime/recovery/checkpoints.js";
import { RecoveryManager } from "./runtime/recovery/manager.js";
import { AgentExecutionController } from "./runtime/agent/agent-executor.js";
import type { RuntimeEvent, RuntimeRequest } from "./shared/contracts/index.js";
import { AelvoError } from "./shared/errors/index.js";
import { VoiceSessionController } from "./voice/session-controller.js";

/** Bound every production provider request so a stalled network cannot hang a CLI/app. */
const PROVIDER_REQUEST_TIMEOUT_MS = 60_000;

export interface CreateApplicationOptions {
  config: AelvoConfig;
  logger?: Logger;
  /** Injected by tests; production builds choose from configuration. */
  gateway?: ProviderGateway;
  /** Injected by tests; production uses the platform secure backend. */
  credentialBackend?: CredentialBackend;
  /** Injected by deterministic tests; production uses the official Google SDK. */
  liveTransport?: LiveTransport;
  /** Optional network policy restrictions or test transport/DNS doubles. */
  networkRules?: NetworkPolicyRules;
  networkTransport?: NetworkTransport;
  networkResolver?: DnsResolver;
  searchProvider?: SearchProvider;
  packageRoot?: string;
}

/**
 * One composition root. Every production command builds this graph, so there
 * is exactly one coordinator, one executor, one policy service and one store
 * per process.
 */
export class AelvoApplication {
  readonly config: AelvoConfig;
  readonly logger: Logger;
  readonly db: Db;
  readonly paths: PathPolicy;
  readonly policy: PolicyService;
  readonly approvals: ApprovalService;
  readonly audit: AuditLog;
  readonly emergencyStop: EmergencyStopController;
  readonly credentials: CredentialService;
  private _providerCredentialSource: ProviderCredentialSource;
  readonly sandbox: SandboxBridge;
  readonly networkClient: GovernedHttpClient;
  readonly searchProvider: SearchProvider;
  readonly registry: ToolRegistry;
  readonly executor: ToolExecutor;
  readonly memory: MemoryService;
  readonly memoryEngine: MemoryEngine;
  readonly tasks: TaskService;
  readonly scheduler: Scheduler;
  readonly runs: RunStore;
  readonly events: EventBus;
  readonly verifier: RunVerifier;
  readonly context: ContextBuilder;
  readonly coordinator: RunCoordinator;
  private _gateway: ProviderGateway;
  private readonly hasInjectedGateway: boolean;
  readonly intelligence: IntelligenceRuntime;
  readonly live: LiveSessionManager;
  readonly mcp: McpManager;
  readonly taskRunner: TaskRunner;
  readonly checkpoints: CheckpointStore;
  readonly recovery: RecoveryManager;
  readonly agent: AgentExecutionController;
  readonly metrics: RuntimeMetrics;
  readonly health: HealthMonitor;
  readonly objectives: ObjectiveManager;
  readonly triggers: EventTriggerEngine;
  readonly notifications: NotificationService;
  readonly proactive: ProactiveAdvisor;
  readonly autonomy: AutonomousSchedulerRuntime;
  readonly native: NativeWorkerBridge;
  readonly audio: NativeAudioController;
  readonly os: NativeOsService;
  readonly browser: IsolatedBrowserRuntime;
  readonly perception: PerceptionEngine;
  readonly voice: VoiceSessionController;
  readonly productivity: ProductivityService;
  readonly oauthTokens: OAuthTokenStore;
  readonly reminders: ProductivityReminderService;
  readonly accountConnector: AccountConnector;

  get providerCredentialSource(): ProviderCredentialSource {
    return this._providerCredentialSource;
  }

  get gateway(): ProviderGateway {
    return this._gateway;
  }

  private constructor(options: CreateApplicationOptions, parts: {
    logger: Logger;
    db: Db;
    metrics: RuntimeMetrics;
    intelligence: IntelligenceRuntime;
    gateway: ProviderGateway;
    hasInjectedGateway: boolean;
    credentials: CredentialService;
    providerCredentialSource: ProviderCredentialSource;
  }) {
    this.config = options.config;
    this.logger = parts.logger;
    this.db = parts.db;
    this.intelligence = parts.intelligence;

    const home = homedir();
    this.paths = {
      workspaceRoot: this.config.workspaceRoot,
      protectedPaths: [
        this.config.dataDir,
        join(home, ".ssh"),
        join(home, ".aws"),
        join(home, ".gnupg"),
        join(home, ".config", "gcloud"),
        join(home, ".kube"),
      ],
    };

    const persistedPolicies = this.loadRuntimePolicies();
    const desktopNetworkDefault =
      process.env.AELVO_DESKTOP === "1" && process.env.AELVO_ALLOW_NETWORK_TOOLS === undefined
        ? true
        : this.config.tools.allowNetwork;
    const effectiveAllowNetwork = persistedPolicies.allowNetwork ?? desktopNetworkDefault;
    const effectiveAllowAppLaunch = persistedPolicies.allowAppLaunch ?? false;

    this.audit = new AuditLog(this.db);
    this.approvals = new ApprovalService(this.config.approvals.ttlSeconds);
    this.policy = new PolicyService({
      paths: this.paths,
      autonomy: this.config.security?.autonomy ?? "balanced",
      allowProcessExec: this.config.tools.allowProcessExec,
      allowAppLaunch: effectiveAllowAppLaunch,
      allowNetwork: effectiveAllowNetwork,
      ...(options.networkRules === undefined ? {} : { networkRules: options.networkRules }),
    });
    this.credentials = parts.credentials;
    this._providerCredentialSource = parts.providerCredentialSource;
    this.hasInjectedGateway = parts.hasInjectedGateway;
    this.sandbox = new SandboxBridge(options.packageRoot ?? process.cwd());
    this.networkClient = new GovernedHttpClient({
      ...(options.networkResolver === undefined ? {} : { resolver: options.networkResolver }),
      ...(options.networkTransport === undefined ? {} : { transport: options.networkTransport }),
      defaultRules: this.policy.getNetworkRules(),
    });
    this.policy.onChange(() => {
      this.networkClient.invalidateCache();
    });
    this._gateway = parts.gateway;
    this.searchProvider =
      options.searchProvider ??
      new GeminiSearchGroundingProvider({
        isNetworkEnabled: () => this.policy.isNetworkEnabled(),
        getGateway: () => (this._gateway.name === "unconfigured" ? undefined : this._gateway),
      });

    this.registry = new ToolRegistry();
    const sandboxStateDir = join(this.config.dataDir, "sandbox-state");
    for (const tool of createFilesystemTools({
      paths: this.paths,
      maxOutputBytes: this.config.tools.maxOutputBytes,
      sandbox: this.sandbox,
      stateDir: sandboxStateDir,
    })) {
      this.registry.register(tool);
    }
    for (const tool of createProcessTools({
      paths: this.paths,
      sandbox: this.sandbox,
      stateDir: sandboxStateDir,
      maxOutputBytes: this.config.tools.maxOutputBytes,
      defaultTimeoutMs: this.config.tools.timeoutMs,
      isPolicyEnabled: () => this.policy.isProcessExecEnabled(),
    })) {
      this.registry.register(tool);
    }
    for (const tool of createNetworkTools({
      client: this.networkClient,
      searchProvider: this.searchProvider,
      isNetworkEnabled: () => this.policy.isNetworkEnabled(),
      getNetworkRules: () => this.policy.getNetworkRules(),
      getPolicyEpoch: () => this.policy.policyEpoch,
      authorizeDestination: (url, hopIndex, ctx) =>
        this.policy.evaluateNetworkDestination(url, {
          runId: ctx.runId,
          sessionId: ctx.sessionId,
          ...(ctx.taskId === undefined ? {} : { taskId: ctx.taskId }),
          userInitiated: ctx.userInitiated,
          actor: "system",
          ...(ctx.origin === undefined ? {} : { origin: ctx.origin }),
          hopIndex,
        }),
    })) {
      this.registry.register(tool);
    }

    this.metrics = parts.metrics;
    this.executor = new ToolExecutor({
      registry: this.registry,
      policy: this.policy,
      approvals: this.approvals,
      audit: this.audit,
      logger: this.logger,
      defaultTimeoutMs: this.config.tools.timeoutMs,
      metrics: this.metrics,
    });

    this.memory = new MemoryService(this.db);
    this.memoryEngine = new MemoryEngine(this.db, this.memory);
    this.events = new EventBus();
    this.tasks = new TaskService(this.db, this.events);
    this.scheduler = new Scheduler(this.db, this.tasks, { policy: this.policy, audit: this.audit });
    this.runs = new RunStore(this.db);
    this.verifier = new RunVerifier();
    this.checkpoints = new CheckpointStore(this.db);
    this.recovery = new RecoveryManager({ checkpoints: this.checkpoints, logger: this.logger });
    this.agent = new AgentExecutionController({
      registry: this.registry,
      executor: this.executor,
      gateway: this._gateway,
      checkpoints: this.checkpoints,
      events: this.events,
      memoryEngine: this.memoryEngine,
    });
    this.context = new ContextBuilder({
      memory: this.memory,
      memoryEngine: this.memoryEngine,
      workspaceRoot: this.config.workspaceRoot,
      getCapabilitySummary: () => this.buildCapabilitySummary(),
    });
    this.coordinator = new RunCoordinator({
      gateway: this._gateway,
      registry: this.registry,
      executor: this.executor,
      memory: this.memory,
      memoryEngine: this.memoryEngine,
      context: this.context,
      approvals: this.approvals,
      policy: this.policy,
      tasks: this.tasks,
      runs: this.runs,
      events: this.events,
      verifier: this.verifier,
      logger: this.logger,
      maxSteps: this.config.runtime.maxRunSteps,
      agent: this.agent,
    });
    this.live = new LiveSessionManager({
      model: this.config.liveModel ?? this.config.model ?? "",
      transport:
        options.liveTransport ??
        (this.intelligence.engineMode === "legacy_google"
          ? new GoogleLiveTransport()
          : this.intelligence.createLiveTransport()),
      resolveApiKey: async () =>
        (await resolveGoogleApiKey(this.credentials, this.config.apiKey)).apiKey,
      tools: () => this.registry.descriptors(),
      toolRuntime: this.coordinator,
      approvals: this.approvals,
      isEmergencyStopActive: () => this.policy.isEmergencyStopActive(),
      memory: this.memory,
      context: this.context,
      metrics: this.metrics,
      logger: this.logger,
      onRuntimeEvent: (event) => this.events.publish(event),
      ...(this.config.liveVoice === undefined ? {} : { defaultVoiceName: this.config.liveVoice }),
    });
    this.emergencyStop = new EmergencyStopController({
      policy: this.policy,
      approvals: this.approvals,
      audit: this.audit,
      cancelAllRuns: () => {
        this.autonomy.setEnabled(false);
        return this.coordinator.cancelAll("Emergency stop activated");
      },
      invalidateLiveSessions: (reason) => this.live.invalidateAll(reason),
      invalidateToolCache: () => this.executor.invalidateCache() + this.networkClient.invalidateCache(),
      abortNativeProcesses: () => this.sandbox.abortAll() + this.native.abortAll(),
      abortNetworkRequests: () => this.networkClient.abortAll("Emergency stop activated"),
      publishEvent: (event) => this.events.publish(event),
    });
    this.mcp = new McpManager({
      registry: this.registry,
      logger: this.logger,
      db: this.db,
      httpClient: this.networkClient,
      credentials: this.credentials,
      policy: this.policy,
      events: this.events,
    });
    this.taskRunner = new TaskRunner({
      tasks: this.tasks,
      coordinator: this.coordinator,
      logger: this.logger,
      recovery: this.recovery,
      policy: this.policy,
      audit: this.audit,
    });
    this.objectives = new ObjectiveManager(this.db);
    this.triggers = new EventTriggerEngine();
    this.notifications = new NotificationService(this.db, this.events);
    this.proactive = new ProactiveAdvisor();
    this.autonomy = new AutonomousSchedulerRuntime({
      objectives: this.objectives,
      triggers: this.triggers,
      notifications: this.notifications,
      scheduler: this.scheduler,
      taskRunner: this.taskRunner,
      coordinator: this.coordinator,
      agent: this.agent,
      registry: this.registry,
      policy: this.policy,
      events: this.events,
      logger: this.logger,
      memoryEngine: this.memoryEngine,
    });
    const workerBin = resolveNativeWorkerBinary(options.packageRoot ?? process.cwd());
    this.native = new NativeWorkerBridge({
      sandbox: this.sandbox,
      policy: this.policy,
      events: this.events,
      logger: this.logger,
      ...(workerBin
        ? { createTransport: async () => createStdioWorkerTransport(workerBin) }
        : {}),
    });
    this.audio = new NativeAudioController(this.native);
    this.os = new NativeOsService(this.native);
    this.browser = new IsolatedBrowserRuntime({
      allowNetwork: this.policy.isNetworkEnabled(),
      allowLoopback: false,
    });
    this.perception = new PerceptionEngine({
      native: this.native,
      browser: this.browser,
    });
    const initialLiveModel = this.intelligence.providerConfig.roles.voice.modelId ?? this.config.liveModel;
    this.voice = new VoiceSessionController({
      live: this.live,
      audio: this.audio,
      policy: this.policy,
      events: this.events,
      ...(initialLiveModel ? { defaultModel: initialLiveModel } : {}),
    });
    this.os.bindVoiceHotkeys(this.voice, () => this.activateEmergencyStop("user", "hotkey"));
    for (const tool of createOsTools({
      os: this.os,
      native: this.native,
      isAvailable: () => process.platform === "win32" && Boolean(workerBin),
    })) {
      this.registry.register(tool);
    }
    this.registry.register(createDateTimeTool());
    const browserBin = resolveInstalledBrowserBinary();
    for (const tool of createPerceptionTools({
      native: this.native,
      perception: this.perception,
      browser: this.browser,
      isNativeAvailable: () => process.platform === "win32" && Boolean(workerBin),
      isBrowserAvailable: () => Boolean(browserBin) && this.policy.isNetworkEnabled(),
      isScreenAvailable: () => this.policy.isScreenCaptureEnabled(),
    })) {
      this.registry.register(tool);
    }
    this.productivity = new ProductivityService(this.db, this.credentials, this.paths);
    const pkceClient = new OAuthPkceClient();
    this.oauthTokens = new OAuthTokenStore(
      this.db,
      this.credentials,
      pkceClient,
      (_accountId, provider) => {
        const configuration = this.oauthConfigurationFor(provider);
        if (configuration === undefined) return undefined;
        return {
          tokenEndpoint: configuration.tokenEndpoint,
          clientId: configuration.clientId,
          issuer: configuration.issuers[0] ?? "",
        };
      },
    );
    this.reminders = new ProductivityReminderService({
      db: this.db,
      objectives: this.objectives,
      notifications: this.notifications,
      local: this.productivity.local,
      buildBriefing: (accountIds) => this.productivity.generateDailyBriefing({ accountIds }),
    });
    this.autonomy.setDeterministicAction((ctx) => this.reminders.handleAction(ctx));
    this.accountConnector = new AccountConnector({
      accounts: this.productivity.accounts,
      tokens: this.oauthTokens,
      oauth: pkceClient,
    });
    for (const tool of createProductivityTools({
      productivity: this.productivity,
      memory: this.memory,
      onTaskChanged: (taskId) => {
        try {
          this.reminders.syncTaskReminder(taskId);
        } catch (error) {
          this.logger.warn({ err: error, taskId }, "Reminder schedule could not be updated");
        }
      },
    })) {
      this.registry.register(tool);
    }
    this.health = new HealthMonitor();
    this.health.register("storage", () => {
      const check = this.db.get<{ quick_check: string }>("PRAGMA quick_check");
      return { healthy: check?.quick_check === "ok", detail: check?.quick_check ?? "unknown" };
    });
    this.health.register("productivity", () => {
      const accounts = this.productivity.accounts.listAccounts();
      return { healthy: true, detail: `${accounts.length} account(s)` };
    });
    this.health.register("sandbox", () => {
      const status = this.sandbox.status();
      return { healthy: status.available || !this.config.tools.allowProcessExec, detail: status.reason };
    });
    this.health.register("provider", () => ({
      healthy: this.gateway.name !== "unconfigured",
      detail:
        this.gateway.name === "unconfigured"
          ? "No provider configured"
          : `${this.gateway.name}/${this.gateway.model} (configured locally; network not probed)`,
    }));

    this.credentials.onChange(async (name) => {
      // Revoked/rotated credentials must never leave an authenticated Live
      // connection or cached SDK client running on stale secret material.
      if (name === GOOGLE_API_KEY_CREDENTIAL || name.endsWith(".api-key") || name.endsWith(".oauth-token")) {
        this.live.invalidateAll("Provider credential changed");
        await this.intelligence.invalidateClients();
        if (!this.hasInjectedGateway) await this.refreshProviderGateway();
      }
    });
  }

  private createGoogleGateway(initialApiKey: string, model: string): GoogleGateway {
    return new GoogleGateway({
      apiKey: initialApiKey,
      credentialResolver: async () => (await resolveGoogleApiKey(this.credentials, this.config.apiKey)).apiKey,
      model,
      metrics: this.metrics,
      logger: this.logger,
      defaultTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
    });
  }

  /** Re-resolve provider credentials cleanly when secrets are added, rotated, or deleted. */
  async refreshProviderGateway(): Promise<void> {
    if (this.hasInjectedGateway) return;

    if (this.intelligence.engineMode === "sdk") {
      const { gateway, credentialStatus } = await this.intelligence.createGatewayForRole("primary");
      this._providerCredentialSource =
        credentialStatus.source === "unauthenticated_local" ? "none" : credentialStatus.source;
      this._gateway = gateway;
      this.coordinator.setGateway(this._gateway);
      this.agent.setGateway(this._gateway);
      this.voice.setDefaultModel(this.intelligence.providerConfig.roles.voice.modelId);
      return;
    }

    const resolved = await resolveGoogleApiKey(this.credentials, this.config.apiKey);
    this._providerCredentialSource = resolved.source;

    if (resolved.apiKey !== undefined && this.config.model !== undefined) {
      if (this._gateway instanceof GoogleGateway) {
        this._gateway.updateApiKey(resolved.apiKey);
      } else {
        this._gateway = this.createGoogleGateway(resolved.apiKey, this.config.model);
        this.coordinator.setGateway(this._gateway);
        this.agent.setGateway(this._gateway);
      }
      return;
    }

    if (this._gateway instanceof GoogleGateway) {
      this._gateway.invalidateClient();
    }
    this._gateway = new UnconfiguredGateway();
    this.coordinator.setGateway(this._gateway);
    this.agent.setGateway(this._gateway);
  }

  static async create(options: CreateApplicationOptions): Promise<AelvoApplication> {
    const logger = options.logger ?? createLogger(options.config.logLevel);
    const metrics = new RuntimeMetrics();
    mkdirSync(options.config.dataDir, { recursive: true });
    mkdirSync(options.config.workspaceRoot, { recursive: true });
    const db = openDatabase(options.config.dbPath);
    try {
      migrate(db);
    } catch (error) {
      db.close();
      throw new AelvoError("STORAGE_FAILED", "Database migration failed", { cause: error });
    }

    const credentials = new CredentialService(
      db,
      options.credentialBackend ?? createPlatformBackend(options.config.dataDir),
    );

    const intelligence = new IntelligenceRuntime({
      config: options.config,
      credentials,
      logger,
      metrics,
    });

    let gateway: ProviderGateway;
    let providerCredentialSource: ProviderCredentialSource;
    const hasInjectedGateway = options.gateway !== undefined;
    if (options.gateway !== undefined) {
      gateway = options.gateway;
      providerCredentialSource = "injected";
    } else if (intelligence.engineMode === "legacy_google") {
      const resolved = await resolveGoogleApiKey(credentials, options.config.apiKey);
      providerCredentialSource = resolved.source;
      if (resolved.detail !== undefined) {
        logger.warn({ detail: resolved.detail }, "Provider credential unavailable; continuing unconfigured");
      }
      gateway =
        resolved.apiKey !== undefined && options.config.model !== undefined
          ? new GoogleGateway({
              apiKey: resolved.apiKey,
              credentialResolver: async () => (await resolveGoogleApiKey(credentials, options.config.apiKey)).apiKey,
              model: options.config.model,
              metrics,
              logger,
              defaultTimeoutMs: PROVIDER_REQUEST_TIMEOUT_MS,
            })
          : new UnconfiguredGateway();
    } else {
      const created = await intelligence.createGatewayForRole("primary");
      gateway = created.gateway;
      providerCredentialSource =
        created.credentialStatus.source === "unauthenticated_local"
          ? "none"
          : created.credentialStatus.source;
      if (created.credentialStatus.detail !== undefined) {
        logger.warn({ detail: created.credentialStatus.detail }, "Provider credential unavailable; continuing unconfigured");
      }
    }

    const app = new AelvoApplication(options, {
      logger,
      db,
      metrics,
      intelligence,
      gateway,
      hasInjectedGateway,
      credentials,
      providerCredentialSource,
    });
    const recovery = app.tasks.recover();
    const objRecovery = app.objectives.recoverInterruptedOccurrences();
    const tokenRecovery = app.oauthTokens.recoverAfterRestart();
    if (tokenRecovery.requiringReauthorization > 0) {
      logger.warn(tokenRecovery, "Productivity accounts require re-authorization after a rotation failure");
    }
    if (
      recovery.interrupted > 0 ||
      recovery.needingReconciliation > 0 ||
      objRecovery.blockedUncertain > 0 ||
      objRecovery.requeuedSafe > 0
    ) {
      logger.warn({ ...recovery, ...objRecovery }, "Recovered interrupted task/objective state from a previous process");
    }
    return app;
  }

  /**
   * Configured OAuth endpoints for a provider, or undefined when the operator
   * has not supplied a client id. Connection is never attempted without one.
   */
  oauthConfigurationFor(provider: string): ProviderOAuthConfiguration | undefined {
    try {
      if (provider === "google") {
        const clientId = this.config.oauth?.googleClientId;
        return clientId === undefined ? undefined : googleOAuthConfiguration({ clientId });
      }
      if (provider === "microsoft") {
        const clientId = this.config.oauth?.microsoftClientId;
        const tenantId = this.config.oauth?.microsoftTenantId;
        return clientId === undefined || tenantId === undefined
          ? undefined
          : microsoftOAuthConfiguration({ clientId, tenantId });
      }
      return undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Begin an authorization-code + PKCE connection. The authorization URL is
   * returned before the loopback callback resolves so a caller can display it.
   * No account is registered until identity has been verified.
   */
  async beginAccountConnection(
    provider: "google" | "microsoft",
    options: {
      readonly onAuthorizationUrl?: (url: string) => void;
      readonly launchBrowser?: boolean;
      readonly signal?: AbortSignal;
    } = {},
  ): Promise<{ readonly authorizationUrl: string; readonly completed: Promise<ConnectionResult> }> {
    const configuration = this.oauthConfigurationFor(provider);
    if (configuration === undefined) {
      throw new AelvoError(
        "CONFIG_INVALID",
        provider === "google"
          ? "Google account connection requires AELVO_GOOGLE_OAUTH_CLIENT_ID"
          : "Microsoft account connection requires AELVO_MS_OAUTH_CLIENT_ID and AELVO_MS_TENANT_ID",
      );
    }
    let resolveUrl: ((url: string) => void) | undefined;
    const urlPromise = new Promise<string>((resolve) => {
      resolveUrl = resolve;
    });
    const completed = this.accountConnector.connect(configuration, {
      onAuthorizationUrl: (url) => {
        resolveUrl?.(url);
        options.onAuthorizationUrl?.(url);
      },
      ...(options.launchBrowser === undefined ? {} : { launchBrowser: options.launchBrowser }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    const authorizationUrl = await Promise.race([
      urlPromise,
      completed.then(() => {
        throw new AelvoError("PROVIDER_AUTH", "Authorization finished before a URL was produced");
      }),
    ]);
    return { authorizationUrl, completed };
  }

  async refreshAccountToken(accountId: string): Promise<{ readonly expiresAt?: string; readonly rotated: boolean }> {
    const result = await this.oauthTokens.refresh(accountId);
    this.productivity.accounts.invalidateAccountCache(accountId);
    return {
      rotated: result.rotated,
      ...(result.accessTokenExpiresAt === undefined
        ? {}
        : { expiresAt: result.accessTokenExpiresAt }),
    };
  }

  async disconnectAccount(accountId: string): Promise<{ readonly revokedRemotely: boolean }> {
    const account = this.productivity.accounts.getAccount(accountId);
    if (account === undefined) {
      throw new AelvoError("TOOL_NOT_FOUND", `Unknown productivity account '${accountId}'`);
    }
    const configuration = this.oauthConfigurationFor(account.provider);
    return this.accountConnector.disconnect(accountId, {
      ...(configuration === undefined ? {} : { revocationEndpoint: configuration.revocationEndpoint }),
      ...(configuration === undefined ? {} : { clientId: configuration.clientId }),
    });
  }

  async startRun(input: string, hooks: RunHooks = {}, sessionId?: string): Promise<RunResult> {
    if (input.trim().length === 0) {
      throw new AelvoError("TASK_INVALID", "Request text must not be empty");
    }
    const request: RuntimeRequest = { input, plan: false, ...(sessionId === undefined ? {} : { sessionId }) };
    return this.coordinator.run(request, hooks);
  }

  cancel(runId: string): void {
    this.coordinator.cancel(runId);
  }

  async resolveApproval(
    approvalId: string,
    approved: boolean,
    decidedBy: "user" | "cli" | "bridge" | "system" | "model" = "user",
  ): Promise<RunResult | undefined> {
    if (decidedBy === "model") {
      throw new AelvoError("APPROVAL_INVALID", "Model output cannot approve or deny actions");
    }
    const activeVoice = this.voice.getActiveLiveSession();
    if (activeVoice) {
      const snap = this.voice.snapshot();
      if (snap.pendingApprovalId === approvalId) {
        await activeVoice.resolveApproval(approvalId, approved);
        return undefined;
      }
    }
    return await this.coordinator.resolveApproval(approvalId, approved);
  }

  activateEmergencyStop(actor: "user" | "cli" | "bridge" | "system" | "model" = "user", reason?: string) {
    void this.voice.emergencyStop();
    return this.emergencyStop.activate(actor, reason);
  }

  resumeEmergencyStop(actor: "user" | "cli" | "bridge" | "system" | "model" = "user", reason?: string) {
    return this.emergencyStop.resume(actor, reason);
  }

  searchMemory(query: string, limit = 10): ReturnType<MemoryService["search"]> {
    return this.memory.search(query, limit);
  }

  /** Local productivity state for the desktop UI. No external account is read. */
  productivityTasks(): {
    tasks: ReturnType<LocalProductivityAdapter["listTasks"]>;
    reminders: ReturnType<ProductivityReminderService["listBindings"]>;
  } {
    return {
      tasks: this.productivity.local.listTasks("local"),
      reminders: this.reminders.listBindings(),
    };
  }

  /** Create a local task and immediately bind any reminder to the M08 scheduler. */
  createProductivityTask(input: {
    readonly title: string;
    readonly notes?: string;
    readonly dueAt?: string;
    readonly reminderAt?: string;
  }): ReturnType<LocalProductivityAdapter["createTask"]> {
    const task = this.productivity.local.createTask(input);
    if (task.reminderAt !== undefined) {
      this.reminders.syncTaskRecord(task);
    }
    return task;
  }

  completeProductivityTask(taskId: string): ReturnType<LocalProductivityAdapter["completeTask"]> {
    const task = this.productivity.local.completeTask(taskId);
    this.reminders.syncTaskRecord(task);
    return task;
  }

  subscribe(listener: (event: RuntimeEvent) => void): () => void {
    return this.events.subscribe(listener);
  }

  state(): Record<string, unknown> {
    const provider = this.gateway;
    const primaryRole = this.intelligence.providerConfig.roles.primary;
    const voiceRole = this.intelligence.providerConfig.roles.voice;
    const nativeState = this.native.getState();
    const nativeCaps = this.native.capabilities();
    const intelReady = provider.name !== "unconfigured";
    const nativeReady = nativeState === "ready";
    const voiceReady = Boolean(voiceRole.modelId) && nativeCaps.nativeWorkerVerified;

    return {
      workspaceRoot: this.config.workspaceRoot,
      readiness: {
        runtimeConnected: true,
        standardIntelligence: {
          ready: intelReady,
          status: intelReady ? "ready" : "provider_not_configured",
          providerId: primaryRole.providerId,
          modelId: primaryRole.modelId ?? null,
        },
        nativeWorker: {
          ready: nativeReady,
          state: nativeState,
          binaryAvailable: nativeCaps.nativeWorkerVerified,
        },
        voice: {
          ready: voiceReady,
          status: !voiceRole.modelId
            ? "live_model_required"
            : !nativeCaps.nativeWorkerVerified
              ? "native_worker_unavailable"
              : "ready",
          providerId: voiceRole.providerId,
          liveModelId: voiceRole.modelId ?? null,
        },
      },
      provider: {
        name: provider.name,
        model: provider.model,
        engineMode: this.intelligence.engineMode,
        configured: provider.name !== "unconfigured",
        credentialSource: this.providerCredentialSource,
        capabilities: provider.capabilities(),
        roles: this.intelligence.providerConfig.roles,
        routing: this.intelligence.providerConfig.routing,
        availableProviders: Object.values(this.intelligence.providerConfig.providers).map((p) => ({
          providerId: p.providerId,
          kind: p.kind,
          enabled: p.enabled,
          verificationTier: p.verificationTier,
        })),
      },
      runs: this.runs.recent(10),
      tasks: {
        pending: this.tasks.list({ limit: 200 }).filter((task) => task.status !== "completed" && task.status !== "cancelled").length,
        recent: this.tasks.list({ limit: 10 }),
      },
      schedules: this.scheduler.list(),
      objectives: this.objectives.listObjectives({ limit: 25 }),
      notifications: this.notifications.listUnread(20),
      autonomyRuntime: {
        enabled: this.autonomy.isEnabled(),
        resources: this.autonomy.observeResources(),
        suggestions: this.proactive.suggest(this.objectives),
      },
      memory: this.memory.counts(),
      approvals: this.approvals.listPending(),
      policies: {
        allowNetwork: this.policy.isNetworkEnabled(),
        allowAppLaunch: this.policy.isAppLaunchEnabled(),
      },
      mcp: this.mcp.status(),
      mcpServers: this.mcp.serverRegistry?.listServers() ?? [],
      sandbox: this.sandbox.status(),
      native: {
        capabilities: this.native.capabilities(),
        resources: this.native.observeSystemResources(),
      },
      network: {
        allowNetwork: this.policy.isNetworkEnabled(),
        allowPlainHttp: this.policy.getNetworkRules().allowPlainHttp === true,
        cacheEntries: this.networkClient.cacheSize(),
        searchAvailable: this.searchProvider.isAvailable().available,
        configuredProxies: detectConfiguredProxyEnv(),
      },
      autonomy: this.policy.autonomy,
      emergencyStop: this.policy.isEmergencyStopActive(),
      activeRuns: this.coordinator.activeRuns(),
      liveSessions: this.live.activeSessions(),
      voice: this.voice.snapshot(),
      productivity: {
        accounts: this.productivity.accounts.listAccounts().map((a) => ({
          accountId: a.accountId,
          provider: a.provider,
          displayName: a.displayName,
          status: a.status,
          scopes: a.scopes,
          capabilities: a.capabilities,
          ...(a.tokenExpiresAt === undefined ? {} : { tokenExpiresAt: a.tokenExpiresAt }),
          ...(a.lastVerifiedAt === undefined ? {} : { lastVerifiedAt: a.lastVerifiedAt }),
        })),
        pendingPersonalTasks: this.productivity.local.listTasks("local", "pending").length,
        tasks: this.productivity.local.listTasks("local").slice(0, 100),
        reminders: this.reminders.listBindings(),
        oauthConfigured: {
          google: this.config.oauth?.googleClientId !== undefined,
          microsoft:
            this.config.oauth?.microsoftClientId !== undefined &&
            this.config.oauth?.microsoftTenantId !== undefined,
        },
      },
      toolExecution: this.executor.stats(),
      recovery: this.recovery.stats(),
      metrics: this.metrics.summary(),
      health: { status: this.health.status(), checks: this.health.run() },
    };
  }

  /** Resolve a user path through the same policy tools use. */
  resolveWorkspacePath(path: string): string {
    return assertSafePath(path, this.paths);
  }

  runDueTasks(limit = 1): Promise<TaskRunOutcome[]> {
    return this.taskRunner.runDue(limit);
  }

  private runtimePoliciesPath(): string {
    return join(this.config.dataDir, "runtime-policies.json");
  }

  private loadRuntimePolicies(): { allowNetwork?: boolean; allowAppLaunch?: boolean } {
    try {
      const p = this.runtimePoliciesPath();
      if (!existsSync(p)) return {};
      const parsed = JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
      return {
        ...(typeof parsed.allowNetwork === "boolean" ? { allowNetwork: parsed.allowNetwork } : {}),
        ...(typeof parsed.allowAppLaunch === "boolean" ? { allowAppLaunch: parsed.allowAppLaunch } : {}),
      };
    } catch {
      return {};
    }
  }

  setRuntimePolicies(patch: { readonly allowNetwork?: boolean; readonly allowAppLaunch?: boolean }): {
    allowNetwork: boolean;
    allowAppLaunch: boolean;
  } {
    if (patch.allowNetwork !== undefined) {
      this.policy.setNetworkEnabled(patch.allowNetwork, "user");
    }
    if (patch.allowAppLaunch !== undefined) {
      this.policy.setAppLaunchEnabled(patch.allowAppLaunch, "user");
    }
    const next = {
      allowNetwork: this.policy.isNetworkEnabled(),
      allowAppLaunch: this.policy.isAppLaunchEnabled(),
    };
    try {
      writeFileSync(this.runtimePoliciesPath(), `${JSON.stringify(next, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
    } catch {
      // Non-fatal if dataDir is read-only in a test harness
    }
    return next;
  }

  buildCapabilitySummary(): string {
    const netEnabled = this.policy.isNetworkEnabled();
    const searchReady = this.searchProvider.isAvailable().available;
    const browserBinReady = Boolean(resolveInstalledBrowserBinary());
    const nativeReady = process.platform === "win32" && Boolean(resolveNativeWorkerBinary());
    const appLaunchDirect = this.policy.isAppLaunchEnabled();
    return [
      `- System clock & timezone: available now via get_current_datetime.`,
      `- Workspace filesystem: read/list/write inside ${this.config.workspaceRoot} is allowed; outside-workspace read/write (e.g. D:\\) requires user approval via ApprovalCard.`,
      `- Native desktop observation (${nativeReady ? "available" : "unavailable"}): list_applications, list_running_applications, list_windows, get_active_application, get_system_resources.`,
      `- Native app & window control (${nativeReady ? (appLaunchDirect ? "available without prompt" : "available with user approval") : "unavailable"}): open_application, focus_application, manage_window, arrange_windows.`,
      `- Web search & URL fetch (${netEnabled && searchReady ? "available with user approval" : netEnabled ? "URL fetch available with approval; web_search requires Gemini Search Grounding" : "disabled by policy"}): web_search, fetch_url, read_webpage, inspect_url.`,
      `- Isolated browser automation (${netEnabled && browserBinReady ? "available with user approval (isolated profile, never personal Chrome)" : "disabled or browser binary unavailable"}): navigate_browser, inspect_browser_page, interact_browser_element.`,
      `- Process execution: ${this.policy.isProcessExecEnabled() ? "requires approval" : "disabled by policy"}; Screen capture: ${this.policy.isScreenCaptureEnabled() ? "requires approval" : "disabled by policy"}.`,
      `- Never claim an operation succeeded without a verified tool result; if approval is required, let the approval prompt pause and wait for the user.`,
    ].join("\n");
  }

  close(): void {
    this.productivity.close();
    void this.voice.stop("app_close");
    void this.browser.close();
    void this.audio.stopAll();
    void this.native.stop();
    this.autonomy.stop();
    this.live.close();
    void this.intelligence.close();
    void this.mcp.disconnectAll();
    this.db.close();
  }
}

export { planFromRequest, materializePlan, validatePlan } from "./planning/planner.js";
