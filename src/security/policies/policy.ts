import type { AutonomyLevel, Capability, RequestOrigin, RiskLevel } from "../../shared/contracts/index.js";
import { CapabilitySchema } from "../../shared/contracts/index.js";
import { AelvoError } from "../../shared/errors/index.js";
import { newId } from "../../shared/ids.js";
import { isWithin, type PathPolicy } from "../paths.js";
import type { NetworkPolicyRules, ValidatedUrl } from "../../tools/network/types.js";
import { findSensitiveOutboundSignal, matchDomainPattern, validateNetworkUrl } from "../../tools/network/url-policy.js";

export interface PolicyRequest {
  capability: Capability;
  resource: string;
  /** Absolute paths the action would touch, already canonicalized by the tool. */
  paths: string[];
  destructive: boolean;
  runId: string;
  actor: "model" | "user" | "system" | "bridge" | "cli";
  /** Set by a trusted in-process caller (CLI user action), never by the model. */
  userInitiated: boolean;
  toolName?: string;
  sessionId?: string;
  taskId?: string;
  origin?: RequestOrigin;
  destination?: string;
}

export type PolicyVerdict = "allow" | "deny" | "approval";

export interface PolicyDecision {
  verdict: PolicyVerdict;
  capability: Capability;
  resource: string;
  reason: string;
  riskLevel: RiskLevel;
  scope: string;
  policyEpoch: number;
}

export interface PermissionGrant {
  id?: string;
  capabilities: Capability[];
  tools?: string[];
  directories?: string[];
  files?: string[];
  integrations?: string[];
  networkDestinations?: string[];
  sessionId?: string;
  taskId?: string;
  expiresAtMs?: number;
  allowDestructive?: boolean;
  reason: string;
}

export interface StoredPermissionGrant extends PermissionGrant {
  id: string;
  createdAtMs: number;
}

export interface PolicyOptions {
  paths: PathPolicy;
  allowProcessExec: boolean;
  allowScreenCapture?: boolean;
  allowAppLaunch?: boolean;
  allowNetwork: boolean;
  networkRules?: NetworkPolicyRules;
  autonomy?: AutonomyLevel;
  availableCapabilities?: Capability[];
}

/**
 * Capabilities implemented cleanly in the active TypeScript runtime.
 * Unimplemented native capabilities (screen, microphone, clipboard, etc.)
 * remain explicitly unavailable and fail closed regardless of autonomy.
 */
export const DEFAULT_AVAILABLE_CAPABILITIES: readonly Capability[] = [
  "fs.read",
  "fs.write",
  "fs.delete",
  "fs.move",
  "process.inspect",
  "process.exec",
  "app.control",
  "clipboard",
  "notification",
  "screen",
  "network",
  "integration",
  "credentials",
  "data.sensitive",
  "destructive",
  "memory",
  "schedule",
];

export const FUTURE_UNAVAILABLE_CAPABILITIES: readonly Capability[] = [
  "microphone",
];

function isAuthorizedActor(actor: string): boolean {
  return actor !== "model";
}

function classifyRisk(request: PolicyRequest, allInsideWorkspace: boolean, touchesProtected: boolean): RiskLevel {
  if (request.capability === "credentials" || touchesProtected) {
    return "critical";
  }
  if (
    request.capability === "process.exec" ||
    request.capability === "fs.delete" ||
    request.capability === "destructive" ||
    request.capability === "data.sensitive" ||
    request.capability === "app.control" ||
    request.capability === "screen" ||
    request.capability === "microphone"
  ) {
    return request.destructive ? "high" : "high";
  }
  if (
    request.capability === "network" ||
    request.capability === "integration" ||
    request.capability === "fs.move" ||
    request.capability === "clipboard" ||
    !allInsideWorkspace
  ) {
    return request.destructive ? "high" : "moderate";
  }
  if (request.capability === "fs.write" || request.capability === "schedule") {
    return request.destructive ? "high" : "moderate";
  }
  if (request.capability === "fs.read" || request.capability === "memory" || request.capability === "notification") {
    return allInsideWorkspace ? "low" : "moderate";
  }
  return "high";
}

/**
 * Authoritative runtime capability and risk policy service.
 *
 * Separates capability availability from authorization, evaluates deterministic
 * risk levels independent of model claims, supports restricted/balanced/high
 * autonomy with explicit scoped grants, and versions every policy mutation via
 * `policyEpoch` so stale approvals and caches invalidate cleanly.
 */
export class PolicyService {
  private readonly options: PolicyOptions;
  private readonly availableCapabilities: Set<Capability>;
  private readonly grants = new Map<string, StoredPermissionGrant>();
  private readonly changeListeners = new Set<(epoch: number) => void>();
  private emergencyStopActive = false;
  private autonomyLevel: AutonomyLevel;
  private allowNetwork: boolean;
  private allowAppLaunch: boolean;
  private allowScreenCapture: boolean;
  private epoch = 1;

  constructor(options: PolicyOptions) {
    this.options = options;
    this.autonomyLevel = options.autonomy ?? "balanced";
    this.allowNetwork = options.allowNetwork;
    this.allowAppLaunch = options.allowAppLaunch ?? false;
    this.allowScreenCapture = options.allowScreenCapture ?? false;
    this.availableCapabilities = new Set(options.availableCapabilities ?? DEFAULT_AVAILABLE_CAPABILITIES);
  }

  get policyEpoch(): number {
    return this.epoch;
  }

  get autonomy(): AutonomyLevel {
    return this.autonomyLevel;
  }

  onChange(listener: (epoch: number) => void): () => void {
    this.changeListeners.add(listener);
    return () => {
      this.changeListeners.delete(listener);
    };
  }

  private bumpEpoch(): void {
    this.epoch += 1;
    for (const listener of this.changeListeners) {
      listener(this.epoch);
    }
  }

  setEmergencyStop(active: boolean, actor: "user" | "cli" | "bridge" | "system" | "model" = "user"): void {
    if (!isAuthorizedActor(actor)) {
      throw new AelvoError("TOOL_DENIED", "The model cannot modify emergency stop state");
    }
    if (this.emergencyStopActive !== active) {
      this.emergencyStopActive = active;
      this.bumpEpoch();
    } else {
      // Even redundant stop calls invalidate stale approvals/caches via epoch bump.
      this.bumpEpoch();
    }
  }

  isEmergencyStopActive(): boolean {
    return this.emergencyStopActive;
  }

  setAutonomy(level: AutonomyLevel, actor: "user" | "cli" | "bridge" | "system" | "model" = "user"): void {
    if (!isAuthorizedActor(actor)) {
      throw new AelvoError("TOOL_DENIED", "The model cannot change autonomy level");
    }
    this.autonomyLevel = level;
    this.bumpEpoch();
  }

  grantPermission(
    grant: PermissionGrant,
    actor: "user" | "cli" | "bridge" | "system" | "model" = "user",
  ): StoredPermissionGrant {
    if (!isAuthorizedActor(actor)) {
      throw new AelvoError("TOOL_DENIED", "Untrusted or model actors cannot grant permissions");
    }
    const id = grant.id ?? newId("prm");
    const stored: StoredPermissionGrant = {
      ...grant,
      id,
      createdAtMs: Date.now(),
    };
    this.grants.set(id, stored);
    this.bumpEpoch();
    return stored;
  }

  revokePermission(
    grantId: string,
    actor: "user" | "cli" | "bridge" | "system" | "model" = "user",
  ): boolean {
    if (!isAuthorizedActor(actor)) {
      throw new AelvoError("TOOL_DENIED", "The model cannot revoke security grants");
    }
    const deleted = this.grants.delete(grantId);
    if (deleted) this.bumpEpoch();
    return deleted;
  }

  listGrants(): StoredPermissionGrant[] {
    this.pruneExpiredGrants();
    return [...this.grants.values()];
  }

  private pruneExpiredGrants(): void {
    const now = Date.now();
    let expired = false;
    for (const [id, grant] of this.grants) {
      if (grant.expiresAtMs !== undefined && now > grant.expiresAtMs) {
        this.grants.delete(id);
        expired = true;
      }
    }
    if (expired) {
      this.bumpEpoch();
    }
  }

  isCapabilityAvailable(capability: Capability): boolean {
    return this.availableCapabilities.has(capability);
  }

  isProcessExecEnabled(): boolean {
    return this.options.allowProcessExec;
  }

  isNetworkEnabled(): boolean {
    return this.allowNetwork;
  }

  isAppLaunchEnabled(): boolean {
    return this.allowAppLaunch;
  }

  isScreenCaptureEnabled(): boolean {
    return this.allowScreenCapture;
  }

  setNetworkEnabled(enabled: boolean, actor: "user" | "cli" | "bridge" | "system" | "model" = "user"): void {
    if (!isAuthorizedActor(actor)) {
      throw new AelvoError("TOOL_DENIED", "The model cannot modify network policy");
    }
    this.allowNetwork = enabled;
    this.bumpEpoch();
  }

  setAppLaunchEnabled(enabled: boolean, actor: "user" | "cli" | "bridge" | "system" | "model" = "user"): void {
    if (!isAuthorizedActor(actor)) {
      throw new AelvoError("TOOL_DENIED", "The model cannot modify app launch policy");
    }
    this.allowAppLaunch = enabled;
    this.bumpEpoch();
  }

  getNetworkRules(): NetworkPolicyRules {
    return {
      allowPlainHttp: false,
      ...(this.options.networkRules ?? {}),
    };
  }

  evaluateNetworkDestination(
    validated: ValidatedUrl,
    context: {
      runId: string;
      sessionId?: string;
      taskId?: string;
      toolName?: string;
      userInitiated: boolean;
      actor: PolicyRequest["actor"];
      origin?: RequestOrigin;
      hopIndex: number;
    },
  ): void {
    if (this.emergencyStopActive) {
      throw new AelvoError("EMERGENCY_STOP", "Emergency stop is active");
    }
    if (!this.options.allowNetwork) {
      throw new AelvoError("TOOL_DENIED", "Network tools are disabled by configuration");
    }

    const rules = this.getNetworkRules();
    try {
      validateNetworkUrl(validated.normalizedUrl, rules);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new AelvoError("TOOL_DENIED", reason, { cause: error });
    }

    // Revalidate active grants on redirects so revoked or host-scoped grants
    // cannot follow redirects onto unauthorized origins.
    if (context.hopIndex > 0) {
      this.pruneExpiredGrants();
      const matchingGrants = [...this.grants.values()].filter((g) => g.capabilities.includes("network"));
      const hasRestrictedNetworkGrant = matchingGrants.some((g) => g.networkDestinations !== undefined);
      if (hasRestrictedNetworkGrant || this.autonomyLevel === "high") {
        const matched = this.matchesGrant({
          capability: "network",
          resource: validated.normalizedUrl,
          destination: validated.normalizedUrl,
          paths: [],
          destructive: false,
          runId: context.runId,
          actor: context.actor,
          userInitiated: context.userInitiated,
          ...(context.sessionId === undefined ? {} : { sessionId: context.sessionId }),
          ...(context.taskId === undefined ? {} : { taskId: context.taskId }),
          ...(context.toolName === undefined ? {} : { toolName: context.toolName }),
          ...(context.origin === undefined ? {} : { origin: context.origin }),
        });
        if (matched === undefined && hasRestrictedNetworkGrant) {
          throw new AelvoError(
            "TOOL_DENIED",
            `Redirect destination host ${validated.hostname} is not authorized by active network grant`,
          );
        }
      }
    }
  }

  private matchesGrant(request: PolicyRequest): StoredPermissionGrant | undefined {
    this.pruneExpiredGrants();
    for (const grant of this.grants.values()) {
      if (!grant.capabilities.includes(request.capability)) continue;
      if (request.destructive && grant.allowDestructive !== true) continue;
      if (grant.sessionId !== undefined && grant.sessionId !== request.sessionId) continue;
      if (grant.taskId !== undefined && grant.taskId !== request.taskId && grant.taskId !== request.runId) {
        continue;
      }
      if (grant.tools !== undefined && (request.toolName === undefined || !grant.tools.includes(request.toolName))) {
        continue;
      }
      if (grant.directories !== undefined || grant.files !== undefined) {
        if (request.paths.length === 0) continue;
        const okPaths = request.paths.every((target) => {
          const inDir = grant.directories?.some((dir) => isWithin(dir, target)) ?? false;
          const exactFile = grant.files?.some((f) => isWithin(f, target) && isWithin(target, f)) ?? false;
          return inDir || exactFile;
        });
        if (!okPaths) continue;
      }
      if (grant.integrations !== undefined) {
        const match = grant.integrations.some(
          (prefix) => request.resource === prefix || request.resource.startsWith(`mcp://${prefix}/`),
        );
        if (!match) continue;
      }
      if (grant.networkDestinations !== undefined) {
        const dest = request.destination ?? request.resource;
        let hostname = dest;
        if (dest.startsWith("web_search:")) {
          const match = grant.networkDestinations.some(
            (pattern) => pattern === "*" || pattern === dest || pattern === "google_search_grounding",
          );
          if (!match) continue;
        } else {
          if (dest.includes("://")) {
            try {
              hostname = new URL(dest).hostname;
            } catch {
              continue;
            }
          }
          const match = grant.networkDestinations.some(
            (pattern) => pattern === "*" || matchDomainPattern(hostname, pattern),
          );
          if (!match) continue;
        }
      }
      return grant;
    }
    return undefined;
  }

  evaluate(request: PolicyRequest): PolicyDecision {
    const knownCapability = CapabilitySchema.safeParse(request.capability).success;
    const allAllowedRoots = [this.options.paths.workspaceRoot, ...(this.options.paths.approvedDirectories ?? [])];
    const allInsideWorkspace = request.paths.every((path) =>
      allAllowedRoots.some((root) => isWithin(root, path)),
    );
    const touchesProtected = request.paths.some((path) =>
      this.options.paths.protectedPaths.some((protectedPath) => isWithin(protectedPath, path)),
    );
    const riskLevel = classifyRisk(request, allInsideWorkspace, touchesProtected);
    const scope = allInsideWorkspace ? "workspace" : "external";
    const base = {
      capability: request.capability,
      resource: request.resource,
      riskLevel,
      scope,
      policyEpoch: this.epoch,
    };

    if (!knownCapability) {
      return {
        ...base,
        verdict: "deny",
        riskLevel: "critical",
        reason: `Unknown capability "${String(request.capability)}" denied by default`,
      };
    }

    if (this.emergencyStopActive) {
      return { ...base, verdict: "deny", reason: "Emergency stop is active" };
    }

    if (request.capability === "credentials") {
      return { ...base, verdict: "deny", riskLevel: "critical", reason: "Tools may never read or write credentials" };
    }

    if (touchesProtected) {
      return { ...base, verdict: "deny", riskLevel: "critical", reason: "Resource is protected by policy" };
    }

    if (!this.availableCapabilities.has(request.capability)) {
      return {
        ...base,
        verdict: "deny",
        reason: `Capability "${request.capability}" is not implemented or unavailable on this runtime`,
      };
    }

    if (request.capability === "process.exec" && !this.options.allowProcessExec) {
      return { ...base, verdict: "deny", reason: "Process execution is disabled by configuration" };
    }

    if (request.capability === "network" && !this.allowNetwork) {
      return { ...base, verdict: "deny", reason: "Network tools are disabled by configuration" };
    }

    if (request.capability === "screen" && !this.allowScreenCapture) {
      return { ...base, verdict: "deny", reason: "Screen capture is disabled by configuration" };
    }

    if (request.capability === "network") {
      const dest = request.destination ?? request.resource;
      if (request.destination === undefined && dest.startsWith("web_search:")) {
        const secretSignal = findSensitiveOutboundSignal(dest);
        if (secretSignal !== undefined) {
          return { ...base, verdict: "deny", reason: `Outbound secret signal blocked: ${secretSignal}` };
        }
      } else {
        try {
          validateNetworkUrl(dest, this.getNetworkRules());
        } catch (error) {
          return {
            ...base,
            verdict: "deny",
            reason: error instanceof Error ? error.message : String(error),
          };
        }
      }
    }

    const activeGrant = this.matchesGrant(request);

    switch (request.capability) {
      case "fs.read": {
        if (allInsideWorkspace) {
          return { ...base, verdict: "allow", reason: "Read inside the authorized workspace" };
        }
        if (this.autonomyLevel === "high" && activeGrant !== undefined) {
          return { ...base, scope: `grant:${activeGrant.id}`, verdict: "allow", reason: activeGrant.reason };
        }
        return { ...base, verdict: "approval", reason: "Read outside the authorized workspace requires approval" };
      }

      case "fs.write": {
        if (this.autonomyLevel === "restricted") {
          return { ...base, verdict: "approval", reason: "Restricted autonomy requires approval for writes" };
        }
        if (allInsideWorkspace && !request.destructive) {
          return { ...base, verdict: "allow", reason: "Write inside the authorized workspace" };
        }
        if (allInsideWorkspace && request.destructive && this.autonomyLevel === "balanced") {
          return { ...base, verdict: "allow", reason: "Workspace file update under balanced autonomy" };
        }
        if (this.autonomyLevel === "high" && activeGrant !== undefined) {
          return { ...base, scope: `grant:${activeGrant.id}`, verdict: "allow", reason: activeGrant.reason };
        }
        return { ...base, verdict: "approval", reason: "Write outside the authorized workspace requires approval" };
      }

      case "fs.delete":
      case "fs.move": {
        if (this.autonomyLevel === "high" && activeGrant !== undefined && allInsideWorkspace) {
          return { ...base, scope: `grant:${activeGrant.id}`, verdict: "allow", reason: activeGrant.reason };
        }
        return {
          ...base,
          verdict: "approval",
          reason: `${request.capability === "fs.delete" ? "Deletion" : "Move"} requires explicit approval`,
        };
      }

      case "memory":
      case "schedule": {
        if (this.autonomyLevel === "restricted" && request.destructive) {
          return { ...base, verdict: "approval", reason: "Restricted autonomy requires approval for state mutation" };
        }
        return request.destructive
          ? { ...base, verdict: "approval", reason: "Destructive memory/schedule mutation requires approval" }
          : { ...base, verdict: "allow", reason: "Scoped internal runtime operation allowed" };
      }

      case "process.exec":
        if (this.autonomyLevel === "high" && activeGrant !== undefined) {
          return { ...base, scope: `grant:${activeGrant.id}`, verdict: "allow", reason: activeGrant.reason };
        }
        return { ...base, verdict: "approval", reason: "Process execution requires explicit approval" };

      case "network":
        if (this.autonomyLevel === "high" && activeGrant !== undefined) {
          return { ...base, scope: `grant:${activeGrant.id}`, verdict: "allow", reason: activeGrant.reason };
        }
        return { ...base, verdict: "approval", reason: "Network access requires explicit approval" };

      case "integration":
        if (request.userInitiated && !request.destructive) {
          return { ...base, verdict: "allow", reason: "User-initiated integration call" };
        }
        if (this.autonomyLevel === "high" && activeGrant !== undefined) {
          return { ...base, scope: `grant:${activeGrant.id}`, verdict: "allow", reason: activeGrant.reason };
        }
        return { ...base, verdict: "approval", reason: "Integration call requires explicit approval" };

      case "process.inspect":
        return { ...base, verdict: "allow", reason: "Read-only system and window inspection is permitted" };

      case "notification":
        return { ...base, verdict: "allow", reason: "Desktop notification is permitted" };

      case "clipboard":
        if (request.destructive) {
          if (activeGrant !== undefined) {
            return { ...base, scope: `grant:${activeGrant.id}`, verdict: "allow", reason: activeGrant.reason };
          }
          return { ...base, verdict: "approval", reason: "Writing to the clipboard requires approval" };
        }
        if (activeGrant !== undefined || this.autonomyLevel === "high") {
          return { ...base, verdict: "allow", reason: "Clipboard read is authorized" };
        }
        return { ...base, verdict: "approval", reason: "Reading the clipboard requires approval" };

      case "screen":
        if (activeGrant !== undefined) {
          return { ...base, scope: `grant:${activeGrant.id}`, verdict: "allow", reason: activeGrant.reason };
        }
        return { ...base, verdict: "approval", reason: "Screen capture requires explicit approval" };

      case "app.control":
        if (!request.destructive && activeGrant !== undefined) {
          return { ...base, scope: `grant:${activeGrant.id}`, verdict: "allow", reason: activeGrant.reason };
        }
        if (!request.destructive && this.allowAppLaunch && this.autonomyLevel !== "restricted") {
          return { ...base, verdict: "allow", reason: "Application launching is authorized by policy" };
        }
        return { ...base, verdict: "approval", reason: "Application or window control requires explicit approval" };

      case "destructive":
      case "data.sensitive":
        return { ...base, verdict: "approval", reason: "Privileged operation requires explicit approval" };

      default:
        return { ...base, verdict: "deny", reason: "No policy rule authorizes this capability" };
    }
  }

  assertAllowed(decision: PolicyDecision): void {
    if (decision.verdict === "deny") {
      throw new AelvoError("TOOL_DENIED", decision.reason, {
        details: {
          capability: decision.capability,
          resource: decision.resource,
          riskLevel: decision.riskLevel,
        },
      });
    }
  }
}
