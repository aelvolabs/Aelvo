import type { TelemetryEvent, TelemetrySink } from "../contracts/telemetry.js";
import { sanitizeErrorDetails } from "../errors/redaction.js";

/**
 * Wraps a caller-provided TelemetrySink so instrumentation never throws into
 * inference control flow and never leaks secret patterns in event payloads.
 */
export function safeTelemetry(sink: TelemetrySink | undefined): TelemetrySink | undefined {
  if (sink === undefined) return undefined;
  return {
    emit(event: TelemetryEvent): void {
      try {
        const sanitized = sanitizeErrorDetails(event) as TelemetryEvent;
        sink.emit(sanitized);
      } catch {
        // Observability errors must never abort inference requests.
      }
    },
  };
}
