import { lookup } from "node:dns/promises";
import { performance } from "node:perf_hooks";
import { AelvoError } from "../../shared/errors/index.js";
import { classifyIpAddress } from "./address-policy.js";
import type { DnsResolutionResult, DnsResolver, ResolvedAddress } from "./types.js";

export const SystemDnsResolver: DnsResolver = {
  async lookupAll(hostname: string, signal?: AbortSignal): Promise<Array<{ address: string; family: 4 | 6 }>> {
    if (signal?.aborted) {
      throw new AelvoError("EXECUTION_ABORTED", "DNS resolution cancelled");
    }
    const records = await lookup(hostname, { all: true, verbatim: true });
    return records.map((r) => ({
      address: r.address,
      family: r.family === 6 ? 6 : 4,
    }));
  },
};

export interface ResolveValidatedOptions {
  resolver?: DnsResolver;
  allowTestTargets?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
}

/**
 * Resolve destination hostname and validate EVERY returned A/AAAA record.
 *
 * Conservative mixed-record rule: if ANY resolved address is private,
 * loopback, CGNAT, link-local, metadata, or reserved, the entire resolution is
 * rejected rather than attempting round-robin fallback.
 */
export async function resolveAndValidateDestination(
  hostname: string,
  options: ResolveValidatedOptions = {},
): Promise<DnsResolutionResult> {
  const started = performance.now();
  const resolver = options.resolver ?? SystemDnsResolver;
  const timeoutMs = Math.max(100, options.timeoutMs ?? 5_000);

  // If hostname is already an IP literal, validate directly without DNS lookup.
  const direct = classifyIpAddress(hostname);
  if (direct.family === 4 || direct.family === 6) {
    if (!direct.allowed && options.allowTestTargets !== true) {
      throw new AelvoError("TOOL_DENIED", direct.reason ?? `IP destination "${hostname}" rejected by SSRF policy`);
    }
    return {
      hostname,
      addresses: [
        {
          address: direct.canonicalIp,
          family: direct.family,
          classification: direct,
        },
      ],
      durationMs: Number((performance.now() - started).toFixed(3)),
    };
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  let records: Array<{ address: string; family: 4 | 6 }>;
  try {
    records = await new Promise<Array<{ address: string; family: 4 | 6 }>>((resolvePromise, rejectPromise) => {
      let settled = false;
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        rejectPromise(new AelvoError("EXECUTION_ABORTED", "DNS resolution aborted"));
      };
      if (options.signal?.aborted) {
        onAbort();
        return;
      }
      options.signal?.addEventListener("abort", onAbort, { once: true });
      timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        options.signal?.removeEventListener("abort", onAbort);
        rejectPromise(new AelvoError("EXECUTION_TIMEOUT", `DNS lookup for "${hostname}" exceeded ${timeoutMs}ms`));
      }, timeoutMs);

      resolver.lookupAll(hostname, options.signal).then(
        (res) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          resolvePromise(res);
        },
        (err: unknown) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          options.signal?.removeEventListener("abort", onAbort);
          rejectPromise(err);
        },
      );
    });
  } catch (error) {
    if (error instanceof AelvoError) throw error;
    throw new AelvoError(
      "EXECUTION_FAILED",
      `DNS lookup failed for "${hostname}": ${error instanceof Error ? error.message : String(error)}`,
      { cause: error, retryable: true },
    );
  }

  if (records.length === 0) {
    throw new AelvoError("EXECUTION_FAILED", `DNS returned no records for "${hostname}"`);
  }

  const seen = new Set<string>();
  const validated: ResolvedAddress[] = [];
  for (const record of records) {
    const classification = classifyIpAddress(record.address);
    if (!classification.allowed && options.allowTestTargets !== true) {
      throw new AelvoError(
        "TOOL_DENIED",
        `DNS for "${hostname}" resolved to disallowed ${classification.category} address (${record.address}): ${classification.reason ?? "blocked by SSRF policy"}`,
      );
    }
    const key = `${record.family}:${classification.canonicalIp}`;
    if (seen.has(key)) continue;
    seen.add(key);
    validated.push({
      address: record.address,
      family: record.family,
      classification,
    });
  }

  return {
    hostname,
    addresses: validated,
    durationMs: Number((performance.now() - started).toFixed(3)),
  };
}
