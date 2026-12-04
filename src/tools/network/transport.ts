import http from "node:http";
import https from "node:https";
import { performance } from "node:perf_hooks";
import { PassThrough, Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { AelvoError } from "../../shared/errors/index.js";
import { classifyIpAddress } from "./address-policy.js";
import type { NetworkTransport, TransportRequest, TransportResponse } from "./types.js";

const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"];

export function detectConfiguredProxyEnv(env: NodeJS.ProcessEnv = process.env): string[] {
  const found: string[] = [];
  for (const key of PROXY_ENV_KEYS) {
    const val = env[key];
    if (typeof val === "string" && val.trim().length > 0) {
      found.push(key);
    }
  }
  return found;
}

function normalizeHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v);
  }
  return out;
}

function createDecompressor(encoding: string): Transform | undefined {
  if (encoding === "" || encoding === "identity") return undefined;
  if (encoding === "gzip" || encoding === "x-gzip") return createGunzip();
  if (encoding === "deflate") return createInflate();
  if (encoding === "br") return createBrotliDecompress();
  throw new AelvoError("TOOL_DENIED", `Unsupported or chained Content-Encoding "${encoding}" rejected`);
}

export interface NodeTransportOptions {
  allowTestTargets?: boolean;
}

/**
 * Authoritative Node.js HTTP/HTTPS transport enforcing:
 *   1. Custom `lookup` pinned exclusively to the pre-validated IP & family (no secondary DNS).
 *   2. Explicit SNI `servername` and strict TLS certificate validation (`rejectUnauthorized: true`, minVersion TLSv1.2).
 *   3. Post-connect `socket.remoteAddress` verification against the pinned IP and SSRF classifier.
 *   4. Zero proxy inheritance (`agent: false`).
 *   5. Incremental wire & post-decompression size caps with streaming cancellation.
 */
export class NodePinnedTransport implements NetworkTransport {
  private readonly allowTestTargets: boolean;

  constructor(options: NodeTransportOptions = {}) {
    this.allowTestTargets = options.allowTestTargets === true;
  }

  async execute(request: TransportRequest): Promise<TransportResponse> {
    if (request.signal.aborted) {
      throw new AelvoError("EXECUTION_ABORTED", "Network request cancelled prior to socket creation");
    }
    const started = performance.now();
    const isHttps = request.url.protocol === "https:";
    const pinned = request.pinnedAddress;
    const expectedCanonical = pinned.classification.canonicalIp;

    return new Promise<TransportResponse>((resolvePromise, rejectPromise) => {
      let settled = false;
      let ttfbMs = 0;
      let connectTimer: ReturnType<typeof setTimeout> | undefined;
      let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
      let req: http.ClientRequest | undefined;
      let responseStream: Readable | undefined;

      const cleanup = (): void => {
        if (connectTimer !== undefined) clearTimeout(connectTimer);
        if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
        request.signal.removeEventListener("abort", onAbort);
      };

      const fail = (err: unknown): void => {
        if (settled) return;
        settled = true;
        cleanup();
        try {
          responseStream?.destroy();
        } catch {
          // Ignore cleanup errors.
        }
        try {
          req?.destroy();
        } catch {
          // Ignore cleanup errors.
        }
        if (err instanceof AelvoError) {
          rejectPromise(err);
        } else {
          const msg = err instanceof Error ? err.message : String(err);
          const transient = /ECONNRESET|ETIMEDOUT|EAI_AGAIN|socket hang up/i.test(msg);
          rejectPromise(new AelvoError("EXECUTION_FAILED", `Network transport failed: ${msg}`, { cause: err, retryable: transient }));
        }
      };

      const onAbort = (): void => {
        fail(new AelvoError("EXECUTION_ABORTED", "Network request cancelled"));
      };
      request.signal.addEventListener("abort", onAbort, { once: true });

      deadlineTimer = setTimeout(() => {
        fail(new AelvoError("EXECUTION_TIMEOUT", `Request exceeded ${request.timeoutMs}ms overall deadline`, { retryable: true }));
      }, request.timeoutMs);

      const pinnedLookup: http.RequestOptions["lookup"] = (_hostname, opts, cb) => {
        const callback = typeof opts === "function" ? opts : cb;
        const optionsObj = typeof opts === "object" && opts !== null ? opts : undefined;
        if (optionsObj?.all === true) {
          (callback as (err: NodeJS.ErrnoException | null, addresses: Array<{ address: string; family: number }>) => void)(
            null,
            [{ address: pinned.address, family: pinned.family }],
          );
          return;
        }
        (callback as (err: NodeJS.ErrnoException | null, address: string, family: number) => void)(
          null,
          pinned.address,
          pinned.family,
        );
      };

      const baseOpts: http.RequestOptions & https.RequestOptions = {
        protocol: request.url.protocol,
        hostname: request.url.hostname,
        port: request.url.port,
        path: request.url.pathnameAndSearch,
        method: request.method,
        headers: request.headers,
        agent: false,
        lookup: pinnedLookup,
        maxHeaderSize: request.maxHeaderBytes,
        ...(isHttps
          ? {
              servername: request.url.isIpLiteral ? undefined : request.url.hostname,
              rejectUnauthorized: true,
              minVersion: "TLSv1.2" as const,
            }
          : {}),
      };

      req = isHttps ? https.request(baseOpts) : http.request(baseOpts);

      let connectedIp = pinned.address;
      let connectedFamily: 4 | 6 = pinned.family;

      req.on("socket", (socket) => {
        let connected = false;
        connectTimer = setTimeout(() => {
          if (!connected) {
            socket.destroy(new AelvoError("EXECUTION_TIMEOUT", `TCP connect exceeded ${request.connectTimeoutMs}ms`, { retryable: true }));
          }
        }, request.connectTimeoutMs);

        const verifyPeer = (): void => {
          connected = true;
          if (connectTimer !== undefined) {
            clearTimeout(connectTimer);
            connectTimer = undefined;
          }
          const remoteAddr = socket.remoteAddress;
          if (remoteAddr === undefined || remoteAddr.length === 0) {
            socket.destroy(new AelvoError("TOOL_DENIED", "Connected socket lacked verifiable remoteAddress"));
            return;
          }
          const peerClass = classifyIpAddress(remoteAddr);
          if (!peerClass.allowed && !this.allowTestTargets) {
            socket.destroy(
              new AelvoError(
                "TOOL_DENIED",
                `Connected peer ${remoteAddr} denied by SSRF policy (${peerClass.category})`,
              ),
            );
            return;
          }
          const peerMatchesPinned =
            peerClass.canonicalIp === expectedCanonical ||
            (peerClass.mappedIpv4 !== undefined && peerClass.mappedIpv4 === expectedCanonical);
          if (!peerMatchesPinned && !this.allowTestTargets) {
            socket.destroy(
              new AelvoError(
                "TOOL_DENIED",
                `Connected peer IP (${peerClass.canonicalIp}) did not match validated address (${expectedCanonical})`,
              ),
            );
            return;
          }
          connectedIp = remoteAddr;
          connectedFamily = socket.remoteFamily === "IPv6" ? 6 : 4;
        };

        if (isHttps) {
          socket.once("secureConnect", verifyPeer);
        } else {
          socket.once("connect", verifyPeer);
        }
      });

      req.on("response", (res) => {
        ttfbMs = Number((performance.now() - started).toFixed(3));
        const headers = normalizeHeaders(res.headers);
        const contentType = (headers["content-type"] ?? "application/octet-stream").split(";")[0]!.trim().toLowerCase();
        const contentEncoding = (headers["content-encoding"] ?? "").trim().toLowerCase();

        // Reject excessively large declared Content-Length early before streaming body.
        const rawLenHeader = headers["content-length"];
        if (rawLenHeader !== undefined && request.method !== "HEAD") {
          const declaredLen = Number(rawLenHeader);
          if (Number.isFinite(declaredLen) && declaredLen > request.maxResponseBytes) {
            res.destroy();
            fail(
              new AelvoError(
                "EXECUTION_FAILED",
                `Declared Content-Length (${declaredLen} bytes) exceeds ${request.maxResponseBytes} byte limit`,
              ),
            );
            return;
          }
        }

        if (request.method === "HEAD" || (res.statusCode !== undefined && res.statusCode >= 300 && res.statusCode < 400)) {
          res.resume();
          settled = true;
          cleanup();
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            statusMessage: res.statusMessage ?? "",
            headers,
            contentType,
            contentEncoding,
            connectedIp,
            connectedFamily,
            bodyBuffer: Buffer.alloc(0),
            wireBytes: 0,
            decompressedBytes: 0,
            truncated: false,
            ttfbMs,
            totalMs: Number((performance.now() - started).toFixed(3)),
          });
          return;
        }

        let decompressor: Transform | undefined;
        try {
          decompressor = createDecompressor(contentEncoding);
        } catch (err) {
          res.destroy();
          fail(err);
          return;
        }

        let wireBytes = 0;
        let decompressedBytes = 0;
        const chunks: Buffer[] = [];

        const wireLimiter = new Transform({
          transform(chunk: Buffer, _enc, cb) {
            wireBytes += chunk.length;
            if (wireBytes > request.maxResponseBytes) {
              cb(
                new AelvoError(
                  "EXECUTION_FAILED",
                  `Response wire size exceeded ${request.maxResponseBytes} byte limit`,
                ),
              );
              return;
            }
            cb(null, chunk);
          },
        });

        const outputSink = new PassThrough();
        outputSink.on("data", (chunk: Buffer) => {
          decompressedBytes += chunk.length;
          if (decompressedBytes > request.maxDecompressedBytes) {
            const limitErr = new AelvoError(
              "EXECUTION_FAILED",
              `Decompressed response exceeded ${request.maxDecompressedBytes} byte limit`,
            );
            outputSink.destroy(limitErr);
            res.destroy(limitErr);
            return;
          }
          chunks.push(chunk);
        });

        responseStream = res;
        const streamChain = decompressor !== undefined
          ? pipeline(res, wireLimiter, decompressor, outputSink)
          : pipeline(res, wireLimiter, outputSink);

        streamChain.then(
          () => {
            if (settled) return;
            settled = true;
            cleanup();
            resolvePromise({
              statusCode: res.statusCode ?? 0,
              statusMessage: res.statusMessage ?? "",
              headers,
              contentType,
              contentEncoding,
              connectedIp,
              connectedFamily,
              bodyBuffer: Buffer.concat(chunks, decompressedBytes),
              wireBytes,
              decompressedBytes,
              truncated: false,
              ttfbMs,
              totalMs: Number((performance.now() - started).toFixed(3)),
            });
          },
          (err: unknown) => fail(err),
        );
      });

      req.on("error", fail);
      if (request.body !== undefined) {
        req.end(request.body);
      } else {
        req.end();
      }
    });
  }
}
