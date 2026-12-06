import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { useWebSocket } from "../hooks/useWebSocket";
import type { ConnectionStatus, UIEvent } from "../types";

export interface ActivityStep {
  readonly callId: string;
  readonly tool: string;
  readonly status: "running" | "done" | "failed";
  readonly durationMs?: number;
}

export interface ApprovalItem {
  readonly id: string;
  readonly tool: string;
  readonly capability?: string;
  readonly resource?: string;
  readonly summary: string;
  readonly risk?: string;
  readonly arguments?: Record<string, unknown>;
}

export interface ChatTurn {
  readonly id: string;
  readonly role: "user" | "assistant" | "error";
  readonly text: string;
  readonly timestamp: number;
  readonly runId?: string;
  readonly steps?: readonly ActivityStep[];
  readonly approval?: ApprovalItem;
}

export interface PersonalTaskItem {
  readonly id: string;
  readonly title: string;
  readonly notes?: string;
  readonly status: string;
  readonly priority?: number;
  readonly dueAt?: string;
  readonly reminderAt?: string;
}

export interface MemorySearchItem {
  readonly id: string;
  readonly kind?: string;
  readonly subject?: string;
  readonly value?: string;
  readonly text?: string;
  readonly source?: string;
  readonly confidence?: number;
  readonly pinned?: boolean;
}

export interface ProviderSummaryItem {
  readonly providerId: string;
  readonly kind: "cloud" | "local" | "compatible";
  readonly enabled: boolean;
  readonly credentialConfigured: boolean;
  readonly credentialSource: string;
  readonly verificationTier: string;
  readonly verificationNote: string;
  readonly baseUrl?: string;
}

export interface DiscoveredModelItem {
  readonly modelId: string;
  readonly id?: string;
  readonly displayName?: string;
  readonly providerId?: string;
  readonly contextWindowTokens?: number;
  readonly capabilities?: {
    readonly audioInput?: { support?: string };
    readonly audioOutput?: { support?: string };
    readonly vision?: { support?: string };
    readonly toolCalling?: { support?: string };
    readonly embeddings?: { support?: string };
    readonly realtimeLive?: { support?: string };
    readonly localInference?: { support?: string };
  };
}

function normalizeDiscoveredModels(raw: unknown): DiscoveredModelItem[] {
  if (!Array.isArray(raw)) return [];
  const out: DiscoveredModelItem[] = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const modelId =
      typeof rec.modelId === "string"
        ? rec.modelId
        : typeof rec.id === "string"
          ? rec.id
          : "";
    if (!modelId) continue;
    out.push({ ...(rec as unknown as DiscoveredModelItem), modelId });
  }
  return out;
}

export interface RoleBindingItem {
  readonly role: string;
  readonly providerId: string;
  readonly modelId?: string;
}

export interface ProviderTestResult {
  readonly providerId: string;
  readonly status: string;
  readonly detail: string;
  readonly models: readonly DiscoveredModelItem[];
}

export interface ApplicationReadiness {
  readonly runtimeConnected: boolean;
  readonly standardIntelligence: {
    readonly ready: boolean;
    readonly status: string;
    readonly providerId: string;
    readonly modelId: string | null;
  };
  readonly nativeWorker: {
    readonly ready: boolean;
    readonly state: string;
    readonly binaryAvailable: boolean;
  };
  readonly voice: {
    readonly ready: boolean;
    readonly status: string;
    readonly providerId: string;
    readonly liveModelId: string | null;
  };
}

interface RuntimeContextValue {
  readonly status: ConnectionStatus;
  readonly lastError: string | null;
  readonly bridgeError: string | null;
  readonly voiceError: string | null;
  readonly events: readonly UIEvent[];
  readonly turns: readonly ChatTurn[];
  readonly streamingText: string;
  readonly activeRunId: string | null;
  readonly activeSteps: readonly ActivityStep[];
  readonly pendingApprovals: readonly ApprovalItem[];
  readonly runtimeState: Record<string, unknown> | null;
  readonly readiness: ApplicationReadiness | null;
  readonly providersList: readonly ProviderSummaryItem[];
  readonly providerRoles: Readonly<Record<string, RoleBindingItem>>;
  readonly activeProviderId: string;
  readonly discoveredModels: Readonly<Record<string, readonly DiscoveredModelItem[]>>;
  readonly providerTestResults: Readonly<Record<string, ProviderTestResult>>;
  readonly voiceState: Record<string, unknown> | null;
  readonly voiceDevices: { inputs: readonly Record<string, unknown>[]; outputs: readonly Record<string, unknown>[] } | null;
  readonly productivityTasks: readonly PersonalTaskItem[];
  readonly memoryResults: readonly MemorySearchItem[];
  readonly emergencyStopActive: boolean;
  sendMessage: (input: string) => boolean;
  cancelActiveRun: () => void;
  newConversation: () => void;
  resolveApproval: (approvalId: string, approved: boolean) => boolean;
  sendCommand: (type: string, payload?: Record<string, unknown>) => boolean;
  refreshState: () => void;
  searchMemory: (query: string, limit?: number) => void;
  configureProvider: (providerId: string, patch: Record<string, unknown>) => void;
  setProviderCredential: (providerId: string, input: Record<string, unknown>) => void;
  removeProviderCredential: (providerId: string) => void;
  testProvider: (providerId: string) => void;
  discoverModels: (providerId: string) => void;
  setRoleBinding: (role: string, providerId: string, modelId?: string) => void;
  ensureNativeWorker: () => void;
  setRuntimePolicies: (patch: { allowNetwork?: boolean; allowAppLaunch?: boolean }) => void;
  clearVoiceError: () => void;
  clearBridgeError: () => void;
  emergencyStop: () => void;
  resumeEmergencyStop: () => void;
  reconnect: () => void;
}

const RuntimeContext = createContext<RuntimeContextValue | null>(null);
const MAX_TURNS = 200;

export function RuntimeProvider({ children }: { children: ReactNode }) {
  const { status, lastError, events, lastEvent, clearEvents, reconnect, sendMessage: wsSendMessage, resetSession, sendCommand, resolveApproval: wsResolveApproval } =
    useWebSocket();

  const [turns, setTurns] = useState<ChatTurn[]>([]);
  const completedRunIdsRef = useRef<Set<string>>(new Set());
  const [streamingText, setStreamingText] = useState("");
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const [activeSteps, setActiveSteps] = useState<ActivityStep[]>([]);
  const [pendingApprovals, setPendingApprovals] = useState<ApprovalItem[]>([]);
  const [runtimeState, setRuntimeState] = useState<Record<string, unknown> | null>(null);
  const [voiceState, setVoiceState] = useState<Record<string, unknown> | null>(null);
  const [voiceDevices, setVoiceDevices] = useState<{
    inputs: readonly Record<string, unknown>[];
    outputs: readonly Record<string, unknown>[];
  } | null>(null);
  const [productivityTasks, setProductivityTasks] = useState<PersonalTaskItem[]>([]);
  const [memoryResults, setMemoryResults] = useState<MemorySearchItem[]>([]);
  const [emergencyStopActive, setEmergencyStopActive] = useState(false);
  const [bridgeError, setBridgeError] = useState<string | null>(null);
  const [voiceError, setVoiceError] = useState<string | null>(null);
  const [providersList, setProvidersList] = useState<ProviderSummaryItem[]>([]);
  const [providerRoles, setProviderRoles] = useState<Record<string, RoleBindingItem>>({});
  const [activeProviderId, setActiveProviderId] = useState("google");
  const [discoveredModels, setDiscoveredModels] = useState<Record<string, readonly DiscoveredModelItem[]>>({});
  const [providerTestResults, setProviderTestResults] = useState<Record<string, ProviderTestResult>>({});

  const streamingRef = useRef("");
  const stepsRef = useRef<ActivityStep[]>([]);

  useEffect(() => {
    if (status === "connected") {
      sendCommand("state.get");
      sendCommand("providers.list");
      sendCommand("voice.state");
      sendCommand("productivity.tasks");
    }
  }, [status, sendCommand]);

  useEffect(() => {
    if (!lastEvent) return;
    const data = lastEvent.data ?? {};

    switch (lastEvent.type) {
      case "run_started": {
        const runId = typeof data.runId === "string" ? data.runId : null;
        setActiveRunId(runId);
        streamingRef.current = "";
        stepsRef.current = [];
        setStreamingText("");
        setActiveSteps([]);
        break;
      }
      case "agent_delta": {
        const chunk = typeof data.text === "string" ? data.text : lastEvent.action;
        streamingRef.current += chunk;
        setStreamingText(streamingRef.current);
        break;
      }
      case "tool_event": {
        const callId = typeof data.callId === "string" ? data.callId : String(Date.now());
        const tool = typeof data.tool === "string" ? data.tool : "tool";
        if (data.type === "tool.started") {
          const next = [...stepsRef.current, { callId, tool, status: "running" as const }];
          stepsRef.current = next;
          setActiveSteps(next);
        } else if (data.type === "tool.finished") {
          const ok = data.status === "succeeded" || data.ok === true;
          const durationMs = typeof data.durationMs === "number" ? data.durationMs : undefined;
          const next = stepsRef.current.map((s) =>
            s.callId === callId ? { ...s, status: ok ? ("done" as const) : ("failed" as const), durationMs } : s,
          );
          stepsRef.current = next;
          setActiveSteps(next);
        }
        break;
      }
      case "approval_required": {
        const raw = (data.approval as Record<string, unknown> | undefined) ?? data;
        const item: ApprovalItem = {
          id: String(raw.id ?? ""),
          tool: String(raw.tool ?? "action"),
          summary: String(raw.summary ?? raw.reason ?? lastEvent.action),
          ...(typeof raw.capability === "string" ? { capability: raw.capability } : {}),
          ...(typeof raw.resource === "string" ? { resource: raw.resource } : {}),
          ...(typeof raw.risk === "string" ? { risk: raw.risk } : {}),
          ...(typeof raw.arguments === "object" && raw.arguments !== null
            ? { arguments: raw.arguments as Record<string, unknown> }
            : {}),
        };
        if (item.id) {
          setPendingApprovals((prev) => (prev.some((a) => a.id === item.id) ? prev : [...prev, item]));
          setTurns((prev) => {
            if (prev.some((t) => t.id === `appr-${item.id}`)) return prev;
            return [
              ...prev.slice(-(MAX_TURNS - 1)),
              {
                id: `appr-${item.id}`,
                role: "assistant",
                text: `Approval needed before continuing: ${item.summary}`,
                timestamp: Date.now(),
                approval: item,
              },
            ];
          });
        }
        break;
      }
      case "approval.resolved": {
        const id = typeof data.approvalId === "string" ? data.approvalId : "";
        const approved = data.approved === true;
        if (id) {
          setPendingApprovals((prev) => prev.filter((a) => a.id !== id));
          setTurns((prev) =>
            prev.map((t) => {
              if (t.approval?.id !== id) return t;
              const { approval: _removed, ...rest } = t;
              return { ...rest, text: `${approved ? "Approved" : "Denied"}: ${t.approval.summary}` };
            }),
          );
        }
        break;
      }
      case "agent_response": {
        const finalOut = (typeof data.output === "string" ? data.output : lastEvent.action) || streamingRef.current;
        const runId = typeof data.runId === "string" ? data.runId : undefined;
        if (runId && completedRunIdsRef.current.has(runId)) {
          break;
        }
        if (runId) {
          completedRunIdsRef.current.add(runId);
        }
        const steps = [...stepsRef.current];
        streamingRef.current = "";
        stepsRef.current = [];
        setStreamingText("");
        setActiveSteps([]);
        setActiveRunId(null);
        setPendingApprovals([]);
        setTurns((prev) => {
          const cleaned = prev.map((t) => {
            if (!t.approval) return t;
            const { approval: _removed, ...rest } = t;
            return rest;
          });
          return [
            ...cleaned.slice(-(MAX_TURNS - 1)),
            {
              id: `asst-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
              role: "assistant",
              text: finalOut,
              timestamp: Date.now(),
              ...(runId ? { runId } : {}),
              ...(steps.length > 0 ? { steps } : {}),
            },
          ];
        });
        break;
      }
      case "agent_error": {
        const msg = lastEvent.action || "An error occurred.";
        if (activeRunId) {
          streamingRef.current = "";
          stepsRef.current = [];
          setStreamingText("");
          setActiveSteps([]);
          setActiveRunId(null);
          setPendingApprovals([]);
          setTurns((prev) => {
            const cleaned = prev.map((t) => {
              if (!t.approval) return t;
              const { approval: _removed, ...rest } = t;
              return rest;
            });
            return [
              ...cleaned.slice(-(MAX_TURNS - 1)),
              {
                id: `err-${Date.now()}`,
                role: "error",
                text: msg,
                timestamp: Date.now(),
              },
            ];
          });
        } else {
          setBridgeError(msg);
          if (
            msg.toLowerCase().includes("voice") ||
            msg.toLowerCase().includes("live") ||
            msg.toLowerCase().includes("native worker") ||
            msg.toLowerCase().includes("microphone")
          ) {
            setVoiceError(msg);
          }
        }
        break;
      }
      case "run_cancelled": {
        streamingRef.current = "";
        stepsRef.current = [];
        setStreamingText("");
        setActiveSteps([]);
        setActiveRunId(null);
        setPendingApprovals([]);
        setTurns((prev) =>
          prev.map((t) => {
            if (!t.approval) return t;
            const { approval: _removed, ...rest } = t;
            return rest;
          }),
        );
        break;
      }
      case "runtime_state": {
        const rt = (data.runtime as Record<string, unknown> | undefined) ?? data;
        setRuntimeState(rt);
        if (typeof rt.emergencyStop === "boolean") {
          setEmergencyStopActive(rt.emergencyStop);
        }
        if (Array.isArray(rt.approvals)) {
          setPendingApprovals(
            rt.approvals.map((a) => {
              const r = a as Record<string, unknown>;
              return {
                id: String(r.id ?? ""),
                tool: String(r.tool ?? "action"),
                summary: String(r.summary ?? r.reason ?? "Approval required"),
                ...(typeof r.capability === "string" ? { capability: r.capability } : {}),
                ...(typeof r.resource === "string" ? { resource: r.resource } : {}),
                ...(typeof r.risk === "string" ? { risk: r.risk } : {}),
              };
            }),
          );
        }
        break;
      }
      case "voice_state": {
        setVoiceState(data);
        if (typeof data.lastError === "string" && data.lastError) {
          setVoiceError(data.lastError);
        }
        break;
      }
      case "live.error": {
        const err = data.error as { message?: string } | undefined;
        if (err?.message) setVoiceError(err.message);
        break;
      }
      case "providers_state": {
        if (Array.isArray(data.providers)) {
          setProvidersList(data.providers as ProviderSummaryItem[]);
        }
        if (data.roles && typeof data.roles === "object") {
          setProviderRoles(data.roles as Record<string, RoleBindingItem>);
        }
        if (typeof data.activeProviderId === "string") {
          setActiveProviderId(data.activeProviderId);
        }
        setBridgeError(null);
        break;
      }
      case "providers_test": {
        const pid = typeof data.providerId === "string" ? data.providerId : "";
        if (pid) {
          const models = normalizeDiscoveredModels(data.models);
          setProviderTestResults((prev) => ({
            ...prev,
            [pid]: {
              providerId: pid,
              status: String(data.status ?? "unknown"),
              detail: String(data.detail ?? ""),
              models,
            },
          }));
          if (models.length > 0) {
            setDiscoveredModels((prev) => ({ ...prev, [pid]: models }));
          }
        }
        break;
      }
      case "models_discovered": {
        const pid = typeof data.providerId === "string" ? data.providerId : "";
        if (pid && Array.isArray(data.models)) {
          const models = normalizeDiscoveredModels(data.models);
          setDiscoveredModels((prev) => ({ ...prev, [pid]: models }));
        }
        break;
      }
      case "voice_devices": {
        setVoiceDevices({
          inputs: Array.isArray(data.inputs) ? (data.inputs as Record<string, unknown>[]) : [],
          outputs: Array.isArray(data.outputs) ? (data.outputs as Record<string, unknown>[]) : [],
        });
        break;
      }
      case "productivity_tasks": {
        if (Array.isArray(data.tasks)) {
          setProductivityTasks(data.tasks as PersonalTaskItem[]);
        }
        break;
      }
      case "memory_results": {
        if (Array.isArray(data.results)) {
          setMemoryResults(data.results as MemorySearchItem[]);
        }
        break;
      }
      case "security.emergency_stop": {
        setEmergencyStopActive(Boolean(data.active));
        break;
      }
    }
  }, [lastEvent]);

  const sendMessage = useCallback(
    (input: string) => {
      const trimmed = input.trim();
      if (!trimmed) return false;
      const sent = wsSendMessage(trimmed);
      if (sent) {
        setTurns((prev) => [
          ...prev.slice(-(MAX_TURNS - 1)),
          {
            id: `usr-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            role: "user",
            text: trimmed,
            timestamp: Date.now(),
          },
        ]);
      }
      return sent;
    },
    [wsSendMessage],
  );

  const cancelActiveRun = useCallback(() => {
    if (activeRunId) {
      sendCommand("run.cancel", { runId: activeRunId });
    }
  }, [activeRunId, sendCommand]);

  const newConversation = useCallback(() => {
    setTurns([]);
    setStreamingText("");
    setActiveSteps([]);
    setActiveRunId(null);
    streamingRef.current = "";
    stepsRef.current = [];
    completedRunIdsRef.current.clear();
    resetSession();
    clearEvents();
  }, [clearEvents, resetSession]);

  const resolveApproval = useCallback(
    (approvalId: string, approved: boolean) => {
      const ok = wsResolveApproval(approvalId, approved);
      if (ok) {
        setPendingApprovals((prev) => prev.filter((a) => a.id !== approvalId));
        setTurns((prev) =>
          prev.map((t) => {
            if (t.approval?.id !== approvalId) return t;
            const { approval: _removed, ...rest } = t;
            return { ...rest, text: `${approved ? "Approved" : "Denied"}: ${t.approval.summary}` };
          }),
        );
      }
      return ok;
    },
    [wsResolveApproval],
  );

  const refreshState = useCallback(() => {
    sendCommand("state.get");
    sendCommand("providers.list");
    sendCommand("productivity.tasks");
  }, [sendCommand]);

  const configureProvider = useCallback(
    (providerId: string, patch: Record<string, unknown>) => {
      setBridgeError(null);
      sendCommand("providers.configure", { providerId, ...patch });
    },
    [sendCommand],
  );

  const setProviderCredential = useCallback(
    (providerId: string, input: Record<string, unknown>) => {
      setBridgeError(null);
      sendCommand("providers.credential.set", { providerId, ...input });
    },
    [sendCommand],
  );

  const removeProviderCredential = useCallback(
    (providerId: string) => {
      setBridgeError(null);
      sendCommand("providers.credential.delete", { providerId });
    },
    [sendCommand],
  );

  const testProvider = useCallback(
    (providerId: string) => {
      setBridgeError(null);
      sendCommand("providers.test", { providerId });
    },
    [sendCommand],
  );

  const discoverModels = useCallback(
    (providerId: string) => {
      setBridgeError(null);
      sendCommand("models.discover", { providerId });
    },
    [sendCommand],
  );

  const setRoleBinding = useCallback(
    (role: string, providerId: string, modelId?: string) => {
      setBridgeError(null);
      sendCommand("roles.set", { role, providerId, ...(modelId ? { modelId } : {}) });
    },
    [sendCommand],
  );

  const ensureNativeWorker = useCallback(() => {
    setVoiceError(null);
    sendCommand("native.ensure");
  }, [sendCommand]);

  const setRuntimePolicies = useCallback(
    (patch: { allowNetwork?: boolean; allowAppLaunch?: boolean }) => {
      setBridgeError(null);
      sendCommand("policies.set", patch);
    },
    [sendCommand],
  );

  const clearVoiceError = useCallback(() => setVoiceError(null), []);
  const clearBridgeError = useCallback(() => setBridgeError(null), []);

  const searchMemory = useCallback(
    (query: string, limit = 20) => {
      if (query.trim()) {
        sendCommand("memory.search", { query: query.trim(), limit });
      }
    },
    [sendCommand],
  );

  const emergencyStop = useCallback(() => {
    sendCommand("emergency.stop", { reason: "user_ui" });
    setEmergencyStopActive(true);
  }, [sendCommand]);

  const resumeEmergencyStop = useCallback(() => {
    sendCommand("emergency.resume", { reason: "user_ui" });
    setEmergencyStopActive(false);
  }, [sendCommand]);

  const readiness = (runtimeState?.readiness as ApplicationReadiness | undefined) ?? null;

  const value = useMemo<RuntimeContextValue>(
    () => ({
      status,
      lastError,
      bridgeError,
      voiceError,
      events,
      turns,
      streamingText,
      activeRunId,
      activeSteps,
      pendingApprovals,
      runtimeState,
      readiness,
      providersList,
      providerRoles,
      activeProviderId,
      discoveredModels,
      providerTestResults,
      voiceState,
      voiceDevices,
      productivityTasks,
      memoryResults,
      emergencyStopActive,
      sendMessage,
      cancelActiveRun,
      newConversation,
      resolveApproval,
      sendCommand,
      refreshState,
      searchMemory,
      configureProvider,
      setProviderCredential,
      removeProviderCredential,
      testProvider,
      discoverModels,
      setRoleBinding,
      ensureNativeWorker,
      setRuntimePolicies,
      clearVoiceError,
      clearBridgeError,
      emergencyStop,
      resumeEmergencyStop,
      reconnect,
    }),
    [
      status,
      lastError,
      bridgeError,
      voiceError,
      events,
      turns,
      streamingText,
      activeRunId,
      activeSteps,
      pendingApprovals,
      runtimeState,
      readiness,
      providersList,
      providerRoles,
      activeProviderId,
      discoveredModels,
      providerTestResults,
      voiceState,
      voiceDevices,
      productivityTasks,
      memoryResults,
      emergencyStopActive,
      sendMessage,
      cancelActiveRun,
      newConversation,
      resolveApproval,
      sendCommand,
      refreshState,
      searchMemory,
      configureProvider,
      setProviderCredential,
      removeProviderCredential,
      testProvider,
      discoverModels,
      setRoleBinding,
      ensureNativeWorker,
      setRuntimePolicies,
      clearVoiceError,
      clearBridgeError,
      emergencyStop,
      resumeEmergencyStop,
      reconnect,
    ],
  );

  return <RuntimeContext.Provider value={value}>{children}</RuntimeContext.Provider>;
}

export function useRuntime(): RuntimeContextValue {
  const ctx = useContext(RuntimeContext);
  if (!ctx) throw new Error("useRuntime must be used inside RuntimeProvider");
  return ctx;
}
