import type { CredentialResolver } from "../../contracts/auth.js";
import type { RealtimeSessionBoundary, RealtimeSessionConfig } from "../../contracts/realtime.js";
import type { TelemetrySink } from "../../contracts/telemetry.js";
import { InvalidConfigError } from "../../errors/sdk-error.js";
import { isLoopbackHostname } from "../../transport/endpoint.js";
import type { RealtimeTransport } from "../../transport/realtime.js";
import {
  connectOpenAIRealtimeSession,
  type OpenAIRealtimeProtocolVersion,
} from "../openai/realtime/index.js";

export interface LocalRealtimeConnectParams {
  readonly baseUrl: string;
  readonly path?: string;
  readonly providerId?: string;
  readonly config: RealtimeSessionConfig;
  readonly credentials?: CredentialResolver;
  readonly requireAuth?: boolean;
  readonly protocolVersion?: OpenAIRealtimeProtocolVersion;
  readonly allowInsecureLocalWs?: boolean;
  readonly transport?: RealtimeTransport;
  readonly telemetry?: TelemetrySink;
}

/**
 * Connects to an explicitly configured local or self-hosted OpenAI-Realtime-compatible
 * WebSocket inference server (e.g., loopback `ws://127.0.0.1:<port>/v1/realtime`).
 * Does not fabricate speech-to-speech over text+TTS HTTP endpoints.
 */
export async function connectLocalRealtimeSession(
  params: LocalRealtimeConnectParams,
): Promise<RealtimeSessionBoundary> {
  const parsed = new URL(params.baseUrl);
  const isLoopback = isLoopbackHostname(parsed.hostname);
  if ((parsed.protocol === "http:" || parsed.protocol === "ws:") && !isLoopback && params.allowInsecureLocalWs !== true) {
    throw new InvalidConfigError(
      `Local realtime server "${params.baseUrl}" requires loopback ws:// or explicit allowInsecureLocalWs/wss://`,
      { providerId: params.providerId ?? "local-realtime" },
    );
  }

  return await connectOpenAIRealtimeSession({
    config: params.config,
    providerId: params.providerId ?? "local-realtime",
    baseUrl: params.baseUrl,
    ...(params.path === undefined ? {} : { path: params.path }),
    ...(params.credentials === undefined ? {} : { credentials: params.credentials }),
    requireAuth: params.requireAuth ?? false,
    ...(params.protocolVersion === undefined ? {} : { protocolVersion: params.protocolVersion }),
    allowCustomModel: true,
    allowInsecureLocalWs: params.allowInsecureLocalWs ?? isLoopback,
    ...(params.transport === undefined ? {} : { transport: params.transport }),
    ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
  });
}
