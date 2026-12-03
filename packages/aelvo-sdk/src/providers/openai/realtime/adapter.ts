import { assertValidCredential, extractCredentialSecrets } from "../../../auth/credentials.js";
import type { CredentialResolver } from "../../../contracts/auth.js";
import type {
  RealtimeSessionBoundary,
  RealtimeSessionConfig,
  RealtimeToolResponse,
} from "../../../contracts/realtime.js";
import type { TelemetrySink } from "../../../contracts/telemetry.js";
import { redactSecrets } from "../../../errors/redaction.js";
import {
  AelvoSdkError,
  AuthenticationError,
  ConnectionError,
  InvalidProtocolResponseError,
  InvalidRequestError,
} from "../../../errors/sdk-error.js";
import {
  ManagedRealtimeSession,
  type RealtimeDecodedMessage,
  type RealtimeProtocolDriver,
} from "../../../realtime/session.js";
import type {
  RealtimeConnection,
  RealtimePayload,
  RealtimeTransport,
  RealtimeTransportFrame,
} from "../../../transport/realtime.js";
import { createWebSocketTransport } from "../../../transport/websocket.js";
import { validateOpenAIRealtimeSessionConfig } from "./capabilities.js";
import {
  buildOpenAIRealtimeSessionUpdate,
  buildOpenAIRealtimeWsUrl,
  createOpenAIRealtimeProtocolState,
  encodeOpenAIRealtimeAudioAppend,
  encodeOpenAIRealtimeAudioClear,
  encodeOpenAIRealtimeAudioCommit,
  encodeOpenAIRealtimeDeleteItem,
  encodeOpenAIRealtimeResponseCancel,
  encodeOpenAIRealtimeText,
  encodeOpenAIRealtimeToolResponses,
  encodeOpenAIRealtimeTruncateAudio,
  normalizeOpenAIRealtimeServerMessage,
  OPENAI_REALTIME_DEFAULT_WS_ORIGIN,
  type OpenAIRealtimeProtocolState,
  type OpenAIRealtimeProtocolVersion,
} from "./protocol.js";

export interface OpenAIRealtimeConnectParams {
  readonly config: RealtimeSessionConfig;
  readonly providerId?: string;
  readonly credentials?: CredentialResolver;
  readonly requireAuth?: boolean;
  readonly baseUrl?: string;
  readonly path?: string;
  readonly organization?: string;
  readonly project?: string;
  readonly protocolVersion?: OpenAIRealtimeProtocolVersion;
  readonly allowCustomModel?: boolean;
  readonly allowInsecureLocalWs?: boolean;
  readonly transport?: RealtimeTransport;
  readonly telemetry?: TelemetrySink;
}

class OpenAIRealtimeDriver implements RealtimeProtocolDriver {
  readonly providerId: string;
  private readonly params: OpenAIRealtimeConnectParams;
  private readonly transport: RealtimeTransport;
  private readonly protocolVersion: OpenAIRealtimeProtocolVersion;
  private readonly state: OpenAIRealtimeProtocolState;
  private latestSecrets: readonly string[] = [];

  constructor(params: OpenAIRealtimeConnectParams) {
    this.params = params;
    this.providerId = params.providerId ?? "openai";
    this.transport = params.transport ?? createWebSocketTransport();
    this.protocolVersion =
      params.protocolVersion ??
      (params.config.extensions?.["protocolVersion"] === "beta" ? "beta" : "ga");
    this.state = createOpenAIRealtimeProtocolState(params.config.speech?.outputAudioMimeType);
  }

  async connect(connectParams: {
    readonly resumptionHandle?: string;
    readonly signal: AbortSignal;
  }): Promise<RealtimeConnection> {
    this.state.readyEmitted = false;
    this.state.pendingToolArgs.clear();
    this.state.emittedToolCallIds.clear();

    const requireAuth = this.params.requireAuth ?? true;
    const endpointOrigin = this.params.baseUrl ?? OPENAI_REALTIME_DEFAULT_WS_ORIGIN;
    const rawCred = await this.params.credentials?.resolve({
      providerId: this.providerId,
      endpointOrigin,
      operation: "stream",
      forceRefresh: false,
    });

    const headers: Record<string, string> = {};
    if (this.params.organization !== undefined) {
      headers["openai-organization"] = this.params.organization;
    }
    if (this.params.project !== undefined) {
      headers["openai-project"] = this.params.project;
    }
    if (this.protocolVersion === "beta") {
      headers["openai-beta"] = "realtime=v1";
    }

    if (rawCred !== undefined || requireAuth) {
      const valid = assertValidCredential(rawCred, this.providerId, requireAuth);
      this.latestSecrets = extractCredentialSecrets(valid);
      if (valid.kind === "api_key") {
        headers["authorization"] = `Bearer ${valid.apiKey}`;
      } else if (valid.kind === "bearer_token") {
        headers["authorization"] = `Bearer ${valid.token}`;
      } else if (valid.kind === "oauth_token") {
        headers["authorization"] = `${valid.tokenType ?? "Bearer"} ${valid.accessToken}`;
      } else if (valid.kind === "custom_headers") {
        Object.assign(headers, valid.headers);
      }
    }

    const url = buildOpenAIRealtimeWsUrl({
      ...(this.params.baseUrl === undefined ? {} : { baseUrl: this.params.baseUrl }),
      ...(this.params.path === undefined ? {} : { path: this.params.path }),
      model: this.params.config.model,
      ...(this.params.allowInsecureLocalWs === undefined
        ? {}
        : { allowInsecureLocalWs: this.params.allowInsecureLocalWs }),
      providerId: this.providerId,
    });

    return await this.transport.connect({
      url,
      headers,
      extraSecrets: this.latestSecrets,
      ...(this.params.config.connectTimeoutMs === undefined
        ? {}
        : { connectTimeoutMs: this.params.config.connectTimeoutMs }),
      ...(this.params.config.maxInboundMessageBytes === undefined
        ? {}
        : { maxInboundMessageBytes: this.params.config.maxInboundMessageBytes }),
      ...(this.params.config.maxSendQueueBytes === undefined
        ? {}
        : { maxSendQueueBytes: this.params.config.maxSendQueueBytes }),
      ...(this.params.config.maxSendQueueItems === undefined
        ? {}
        : { maxSendQueueItems: this.params.config.maxSendQueueItems }),
      ...(this.params.config.maxEventQueueItems === undefined
        ? {}
        : { maxEventQueueItems: this.params.config.maxEventQueueItems }),
      signal: connectParams.signal,
    });
  }

  encodeSetup(config: RealtimeSessionConfig): RealtimePayload {
    return JSON.stringify(buildOpenAIRealtimeSessionUpdate(config, this.protocolVersion, this.providerId));
  }

  encodeText(text: string, turnComplete: boolean): RealtimePayload | readonly RealtimePayload[] {
    return encodeOpenAIRealtimeText(text, turnComplete);
  }

  encodeRealtimeText(text: string): RealtimePayload | readonly RealtimePayload[] {
    return encodeOpenAIRealtimeText(text, true);
  }

  encodeAudio(chunk: Uint8Array, _mimeType: string): RealtimePayload {
    return encodeOpenAIRealtimeAudioAppend(chunk);
  }

  encodeActivityStart(): RealtimePayload {
    return encodeOpenAIRealtimeAudioClear();
  }

  encodeActivityEnd(): RealtimePayload {
    return encodeOpenAIRealtimeAudioCommit();
  }

  encodeAudioStreamEnd(): RealtimePayload {
    return encodeOpenAIRealtimeAudioCommit();
  }

  encodeToolResponses(responses: readonly RealtimeToolResponse[]): readonly RealtimePayload[] {
    return encodeOpenAIRealtimeToolResponses(responses);
  }

  encodeInterrupt(): RealtimePayload {
    return encodeOpenAIRealtimeResponseCancel();
  }

  encodeCancelResponse(responseId?: string): RealtimePayload {
    return encodeOpenAIRealtimeResponseCancel(responseId);
  }

  encodeTruncateAudio(itemId: string, contentIndex: number, audioEndMs: number): RealtimePayload {
    return encodeOpenAIRealtimeTruncateAudio(itemId, contentIndex, audioEndMs);
  }

  encodeDeleteItem(itemId: string): RealtimePayload {
    return encodeOpenAIRealtimeDeleteItem(itemId);
  }

  encodeSessionUpdate(patch: Partial<RealtimeSessionConfig>): RealtimePayload {
    return JSON.stringify(buildOpenAIRealtimeSessionUpdate(patch, this.protocolVersion, this.providerId));
  }

  decodeFrame(
    frame: RealtimeTransportFrame,
    context: { readonly generationId: string },
  ): RealtimeDecodedMessage {
    if (frame.type !== "text" && frame.type !== "binary") return { events: [] };
    const text =
      frame.type === "text"
        ? frame.data
        : Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength).toString("utf8");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch (cause) {
      throw new InvalidProtocolResponseError("OpenAI Realtime WebSocket frame is not valid JSON", {
        providerId: this.providerId,
        stage: "stream_parse",
        cause,
      });
    }
    return {
      events: normalizeOpenAIRealtimeServerMessage(parsed, {
        generationId: context.generationId,
        providerId: this.providerId,
        state: this.state,
      }),
    };
  }

  classifyClose(code: number, reason: string): AelvoSdkError {
    const cleanReason = redactSecrets(reason, this.latestSecrets);
    if (code === 1008 || code === 4001 || code === 4003) {
      return new AuthenticationError(
        `OpenAI Realtime WebSocket rejected (${code}): ${cleanReason || "Authentication failed"}`,
        { providerId: this.providerId, stage: "connect" },
      );
    }
    if (code === 1007 || code === 1003 || code === 4000) {
      return new InvalidRequestError(
        `OpenAI Realtime WebSocket invalid payload (${code}): ${cleanReason || "Bad request"}`,
        { providerId: this.providerId, stage: "stream_parse" },
      );
    }
    return new ConnectionError(
      `OpenAI Realtime WebSocket closed unexpectedly (${code}): ${cleanReason || "Connection closed"}`,
      { providerId: this.providerId, stage: "stream_parse", retryable: true },
    );
  }

  classifyError(error: unknown): AelvoSdkError {
    if (error instanceof AelvoSdkError) {
      const code = typeof error.details["code"] === "number" ? error.details["code"] : undefined;
      if (code === 1008 || code === 4001 || code === 4003) {
        return this.classifyClose(code, String(error.details["reason"] ?? error.message));
      }
      return error;
    }
    const message = error instanceof Error ? error.message : String(error);
    return new ConnectionError(redactSecrets(message, this.latestSecrets), {
      providerId: this.providerId,
      stage: "stream_parse",
      retryable: true,
      cause: error,
    });
  }
}

export async function connectOpenAIRealtimeSession(
  params: OpenAIRealtimeConnectParams,
): Promise<RealtimeSessionBoundary> {
  validateOpenAIRealtimeSessionConfig(params.config, {
    ...(params.providerId === undefined ? {} : { providerId: params.providerId }),
    ...(params.allowCustomModel === undefined ? {} : { allowCustomModel: params.allowCustomModel }),
  });

  const driver = new OpenAIRealtimeDriver(params);
  const session = new ManagedRealtimeSession({
    driver,
    config: params.config,
    ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
  });
  await session.start();
  return session;
}
