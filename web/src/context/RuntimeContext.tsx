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

interface RuntimeContextValue {
  readonly status: ConnectionStatus;
  readonly lastError: string | null;
  readonly events: readonly UIEvent[];
  readonly turns: readonly ChatTurn[];
  readonly streamingText: string;
  readonly activeRunId: string | null;
  readonly activeSteps: readonly ActivityStep[];
  readonly pendingApprovals: readonly ApprovalItem[];
  readonly runtimeState: Record<string, unknown> | null;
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
  emergencyStop: () => void;
  resumeEmergencyStop: () => void;
  reconnect: () => void;
}

const RuntimeContext = createContext<RuntimeContextValue | null>(null);
const MAX_TURNS = 200;

export function RuntimeProvider({ children }: { children: ReactNode }) {
  const { status, lastError, events, lastEvent, clearEvents, reconnect, sendMessage: wsSendMessage, sendCommand, resolveApproval: wsResolveApproval } =
    useWebSocket();

  const [turns, setTurns] = useState<ChatTurn[]>([]);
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

  const streamingRef = useRef("");
  const stepsRef = useRef<ActivityStep[]>([]);

  useEffect(() => {
    if (status === "connected") {
      sendCommand("state.get");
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
          setTurns((prev) => [
            ...prev.slice(-(MAX_TURNS - 1)),
            {
              id: `appr-${item.id}`,
              role: "assistant",
              text: `Approval needed before continuing: ${item.summary}`,
              timestamp: Date.now(),
              approval: item,
            },
          ]);
        }
        break;
      }
      case "approval.resolved": {
        const id = typeof data.approvalId === "string" ? data.approvalId : "";
        if (id) {
          setPendingApprovals((prev) => prev.filter((a) => a.id !== id));
        }
        break;
      }
      case "agent_response": {
        const finalOut = (typeof data.output === "string" ? data.output : lastEvent.action) || streamingRef.current;
        const runId = typeof data.runId === "string" ? data.runId : undefined;
        const steps = [...stepsRef.current];
        streamingRef.current = "";
        stepsRef.current = [];
        setStreamingText("");
        setActiveSteps([]);
        setActiveRunId(null);
        setTurns((prev) => [
          ...prev.slice(-(MAX_TURNS - 1)),
          {
            id: `asst-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            role: "assistant",
            text: finalOut,
            timestamp: Date.now(),
            ...(runId ? { runId } : {}),
            ...(steps.length > 0 ? { steps } : {}),
          },
        ]);
        break;
      }
      case "agent_error": {
        const msg = lastEvent.action || "An error occurred.";
        streamingRef.current = "";
        stepsRef.current = [];
        setStreamingText("");
        setActiveSteps([]);
        setActiveRunId(null);
        setTurns((prev) => [
          ...prev.slice(-(MAX_TURNS - 1)),
          {
            id: `err-${Date.now()}`,
            role: "error",
            text: msg,
            timestamp: Date.now(),
          },
        ]);
        break;
      }
      case "run_cancelled": {
        streamingRef.current = "";
        stepsRef.current = [];
        setStreamingText("");
        setActiveSteps([]);
        setActiveRunId(null);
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
    clearEvents();
  }, [clearEvents]);

  const resolveApproval = useCallback(
    (approvalId: string, approved: boolean) => {
      const ok = wsResolveApproval(approvalId, approved);
      if (ok) {
        setPendingApprovals((prev) => prev.filter((a) => a.id !== approvalId));
      }
      return ok;
    },
    [wsResolveApproval],
  );

  const refreshState = useCallback(() => {
    sendCommand("state.get");
    sendCommand("productivity.tasks");
  }, [sendCommand]);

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

  const value = useMemo<RuntimeContextValue>(
    () => ({
      status,
      lastError,
      events,
      turns,
      streamingText,
      activeRunId,
      activeSteps,
      pendingApprovals,
      runtimeState,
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
      emergencyStop,
      resumeEmergencyStop,
      reconnect,
    }),
    [
      status,
      lastError,
      events,
      turns,
      streamingText,
      activeRunId,
      activeSteps,
      pendingApprovals,
      runtimeState,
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
