import type { UsageMetadata } from "./inference.js";

export type FailureStage =
  | "config"
  | "validation"
  | "auth"
  | "capability"
  | "connect"
  | "request"
  | "response"
  | "stream_parse"
  | "retry"
  | "cancellation"
  | "close";

export type TelemetryEvent =
  | {
      readonly type: "request_start";
      readonly operation: string;
      readonly providerId: string;
      readonly modelId?: string;
      readonly initDurationMs: number;
    }
  | {
      readonly type: "response_headers";
      readonly providerId: string;
      readonly status: number;
      readonly ttfbMs: number;
      readonly requestId?: string;
    }
  | {
      readonly type: "first_event";
      readonly providerId: string;
      readonly ttfeMs: number;
    }
  | {
      readonly type: "stream_progress";
      readonly providerId: string;
      readonly bytesProcessed: number;
      readonly parseDurationMs: number;
    }
  | {
      readonly type: "request_complete";
      readonly operation: string;
      readonly providerId: string;
      readonly modelId?: string;
      readonly durationMs: number;
      readonly bytesProcessed: number;
      readonly usage?: UsageMetadata;
    }
  | {
      readonly type: "request_error";
      readonly operation: string;
      readonly providerId: string;
      readonly errorCode: string;
      readonly stage: FailureStage;
      readonly durationMs: number;
    }
  | {
      readonly type: "request_cancelled";
      readonly operation: string;
      readonly providerId: string;
      readonly cancellationLatencyMs: number;
    };

export interface TelemetrySink {
  emit(event: TelemetryEvent): void;
}
