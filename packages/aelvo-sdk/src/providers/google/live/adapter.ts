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
  UnsupportedCapabilityError,
} from "../../../errors/sdk-error.js";
import {
  ManagedRealtimeSession,
  type RealtimeDecodedMessage,
  type RealtimeProtocolDriver,
} from "../../../realtime/session.js";
import type { RealtimeConnection, RealtimeTransport, RealtimeTransportFrame } from "../../../transport/realtime.js";
import { createWebSocketTransport } from "../../../transport/websocket.js";
import { normalizeThrownGoogleError } from "../errors.js";
import { validateGoogleLiveSessionConfig } from "./capabilities.js";
import {
  buildGeminiLiveSetupMessage,
  buildGeminiLiveWsUrl,
  encodeGeminiActivityEnd,
  encodeGeminiActivityStart,
  encodeGeminiAudioStreamEnd,
  encodeGeminiClientText,
  encodeGeminiRealtimeAudio,
  encodeGeminiRealtimeText,
  encodeGeminiToolResponses,
  GEMINI_LIVE_DEFAULT_WS_ORIGIN,
  normalizeGeminiLiveServerMessage,
} from "./protocol.js";

export interface GoogleLiveConnectParams {
  readonly config: RealtimeSessionConfig;
  readonly credentials?: CredentialResolver;
  readonly baseUrl?: string;
  readonly apiVersion?: "v1beta" | "v1alpha";
  readonly transport?: RealtimeTransport;
  readonly telemetry?: TelemetrySink;
}

class GoogleLiveDriver implements RealtimeProtocolDriver {
  readonly providerId = "google";
  private readonly params: GoogleLiveConnectParams;
  private readonly transport: RealtimeTransport;
  private latestSecrets: readonly string[] = [];

  constructor(params: GoogleLiveConnectParams) {
    this.params = params;
    this.transport = params.transport ?? createWebSocketTransport();
  }

  async connect(connectParams: {
    readonly resumptionHandle?: string;
    readonly signal: AbortSignal;
  }): Promise<RealtimeConnection> {
    const endpointOrigin = this.params.baseUrl ?? GEMINI_LIVE_DEFAULT_WS_ORIGIN;
    const rawCred = await this.params.credentials?.resolve({
      providerId: "google",
      endpointOrigin,
      operation: "stream",
      forceRefresh: false,
    });
    const valid = assertValidCredential(rawCred, "google", true);
    this.latestSecrets = extractCredentialSecrets(valid);

    let url: URL;
    const headers: Record<string, string> = {};
    if (valid.kind === "api_key") {
      url = buildGeminiLiveWsUrl({
        ...(this.params.baseUrl === undefined ? {} : { baseUrl: this.params.baseUrl }),
        ...(this.params.apiVersion === undefined ? {} : { apiVersion: this.params.apiVersion }),
        apiKey: valid.apiKey,
      });
    } else if (valid.kind === "bearer_token") {
      url = buildGeminiLiveWsUrl({
        ...(this.params.baseUrl === undefined ? {} : { baseUrl: this.params.baseUrl }),
        ...(this.params.apiVersion === undefined ? {} : { apiVersion: this.params.apiVersion }),
      });
      headers["authorization"] = `Bearer ${valid.token}`;
    } else if (valid.kind === "oauth_token") {
      url = buildGeminiLiveWsUrl({
        ...(this.params.baseUrl === undefined ? {} : { baseUrl: this.params.baseUrl }),
        ...(this.params.apiVersion === undefined ? {} : { apiVersion: this.params.apiVersion }),
      });
      headers["authorization"] = `${valid.tokenType ?? "Bearer"} ${valid.accessToken}`;
    } else {
      throw new InvalidRequestError(
        `Unsupported credential kind "${valid.kind}" for Gemini Live WebSocket`,
        { providerId: "google", stage: "auth" },
      );
    }

    return await this.transport.connect({
      url,
      ...(Object.keys(headers).length === 0 ? {} : { headers }),
      ...(this.params.config.connectTimeoutMs === undefined
        ? {}
        : { connectTimeoutMs: this.params.config.connectTimeoutMs }),
      ...(this.params.config.maxInboundMessageBytes === undefined
        ? {}
        : { maxInboundMessageBytes: this.params.config.maxInboundMessageBytes }),
      ...(this.params.config.maxSendQueueBytes === undefined
        ? {}
        : { maxSendQueueBytes: this.params.config.maxSendQueueBytes }),
      ...(this.params.config.maxEventQueueItems === undefined
        ? {}
        : { maxEventQueueItems: this.params.config.maxEventQueueItems }),
      extraSecrets: this.latestSecrets,
      signal: connectParams.signal,
    });
  }

  encodeSetup(config: RealtimeSessionConfig, resumptionHandle?: string): string {
    return JSON.stringify(buildGeminiLiveSetupMessage(config, resumptionHandle));
  }

  encodeText(text: string, turnComplete: boolean): string {
    return encodeGeminiClientText(text, turnComplete);
  }

  encodeRealtimeText(text: string): string {
    return encodeGeminiRealtimeText(text);
  }

  encodeAudio(chunk: Uint8Array, mimeType: string): string {
    return encodeGeminiRealtimeAudio(chunk, mimeType);
  }

  encodeActivityStart(): string {
    return encodeGeminiActivityStart();
  }

  encodeActivityEnd(): string {
    return encodeGeminiActivityEnd();
  }

  encodeAudioStreamEnd(): string {
    return encodeGeminiAudioStreamEnd();
  }

  encodeToolResponses(responses: readonly RealtimeToolResponse[]): string {
    return encodeGeminiToolResponses(responses);
  }

  decodeFrame(
    frame: RealtimeTransportFrame,
    context: { readonly generationId: string },
  ): RealtimeDecodedMessage {
    if (frame.type === "text") {
      return normalizeGeminiLiveServerMessage(frame.data, context, this.latestSecrets);
    }
    if (frame.type === "binary") {
      const rawText = Buffer.from(frame.data.buffer, frame.data.byteOffset, frame.data.byteLength).toString(
        "utf8",
      );
      return normalizeGeminiLiveServerMessage(rawText, context, this.latestSecrets);
    }
    throw new InvalidProtocolResponseError(`Unexpected transport frame type "${frame.type}"`, {
      providerId: "google",
      stage: "stream_parse",
    });
  }

  classifyClose(code: number, reason: string): AelvoSdkError {
    const safeReason = redactSecrets(reason, this.latestSecrets);
    if (code === 1008 || /unauth|api key|permission|forbidden/i.test(safeReason)) {
      return new AuthenticationError(
        safeReason ? `Gemini Live authentication failed (${safeReason})` : "Gemini Live rejected authentication",
        { providerId: "google", stage: "auth", details: { code, reason: safeReason } },
      );
    }
    if (code === 1007) {
      if (/modality|modalities|not supported|thinking|unsupported/i.test(safeReason)) {
        return new UnsupportedCapabilityError(
          safeReason || "Gemini Live rejected unsupported modality or capability (1007)",
          { providerId: "google", details: { code, reason: safeReason } },
        );
      }
      return new InvalidRequestError(
        safeReason || "Gemini Live rejected session configuration or payload (1007)",
        { providerId: "google", stage: "validation", details: { code, reason: safeReason } },
      );
    }
    return new ConnectionError(
      safeReason ? `Gemini Live closed unexpectedly (${code}: ${safeReason})` : `Gemini Live closed unexpectedly (${code})`,
      { providerId: "google", stage: "stream_parse", retryable: true, details: { code } },
    );
  }

  classifyError(error: unknown): AelvoSdkError {
    if (error instanceof AelvoSdkError) return error;
    return normalizeThrownGoogleError(error, this.latestSecrets);
  }
}

export async function connectGoogleLiveSession(
  params: GoogleLiveConnectParams,
): Promise<RealtimeSessionBoundary> {
  validateGoogleLiveSessionConfig(params.config);
  const driver = new GoogleLiveDriver(params);
  const session = new ManagedRealtimeSession({
    driver,
    config: params.config,
    ...(params.telemetry === undefined ? {} : { telemetry: params.telemetry }),
  });
  await session.start();
  return session;
}
