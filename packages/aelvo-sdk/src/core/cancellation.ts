import { CancellationError, TimeoutError } from "../errors/sdk-error.js";

export type CancellationStatus =
  | "active"
  | "cancellation_requested"
  | "transport_closed"
  | "stream_stopped"
  | "remote_confirmed"
  | "remote_unknown";

export interface ComposedSignal {
  readonly signal: AbortSignal;
  timedOut(): boolean;
  dispose(): void;
}

export function composeSignals(params: {
  readonly callerSignal?: AbortSignal;
  readonly clientSignal?: AbortSignal;
  readonly timeoutMs?: number;
  readonly providerId?: string;
}): ComposedSignal {
  const internal = new AbortController();
  let didTimeout = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const cleanups: Array<() => void> = [];

  const linkSignal = (src: AbortSignal | undefined, reasonText: string): void => {
    if (src === undefined) return;
    if (src.aborted) {
      internal.abort(
        src.reason ??
          new CancellationError(reasonText, {
            ...(params.providerId === undefined ? {} : { providerId: params.providerId }),
          }),
      );
      return;
    }
    const onAbort = (): void => {
      internal.abort(
        src.reason ??
          new CancellationError(reasonText, {
            ...(params.providerId === undefined ? {} : { providerId: params.providerId }),
          }),
      );
    };
    src.addEventListener("abort", onAbort, { once: true });
    cleanups.push(() => src.removeEventListener("abort", onAbort));
  };

  linkSignal(params.callerSignal, "Request cancelled by caller");
  linkSignal(params.clientSignal, "Client closed");

  if (params.timeoutMs !== undefined && Number.isFinite(params.timeoutMs) && params.timeoutMs > 0) {
    timer = setTimeout(() => {
      if (internal.signal.aborted) return;
      didTimeout = true;
      internal.abort(
        new TimeoutError(`Deadline of ${params.timeoutMs}ms exceeded`, {
          ...(params.providerId === undefined ? {} : { providerId: params.providerId }),
          stage: "request",
        }),
      );
    }, params.timeoutMs);
  }

  return {
    signal: internal.signal,
    timedOut: () => didTimeout,
    dispose: () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      for (const fn of cleanups.splice(0)) fn();
    },
  };
}

/**
 * Tracks truthful cancellation state for an operation without claiming
 * remote server cancellation unless explicitly confirmed by protocol.
 */
export class CancellationTracker {
  private currentStatus: CancellationStatus = "active";
  private requestedAtMs: number | undefined;

  get status(): CancellationStatus {
    return this.currentStatus;
  }

  get latencyMs(): number | undefined {
    return this.requestedAtMs === undefined ? undefined : Math.round(performance.now() - this.requestedAtMs);
  }

  markRequested(): void {
    if (this.currentStatus === "active") {
      this.currentStatus = "cancellation_requested";
      this.requestedAtMs = performance.now();
    }
  }

  markTransportClosed(): void {
    this.currentStatus = "transport_closed";
  }

  markStreamStopped(): void {
    this.currentStatus = "stream_stopped";
  }

  markRemoteConfirmed(): void {
    this.currentStatus = "remote_confirmed";
  }

  markRemoteUnknown(): void {
    if (this.currentStatus !== "remote_confirmed") {
      this.currentStatus = "remote_unknown";
    }
  }
}
