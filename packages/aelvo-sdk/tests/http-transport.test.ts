import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { gzipSync } from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  CancellationError,
  ConnectionError,
  HttpTransport,
  ResponseSizeError,
  TimeoutError,
  validateTrustedEndpoint,
  type NormalizedEndpoint,
} from "../src/index.js";

describe("Shared HTTP transport over real local HTTP server", () => {
  let server: ReturnType<typeof createServer>;
  let endpoint: NormalizedEndpoint;

  beforeAll(async () => {
    server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      if (req.url === "/json" && req.method === "POST") {
        const chunks: Buffer[] = [];
        for await (const c of req) chunks.push(c as Buffer);
        const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { echo: string };
        res.writeHead(200, {
          "content-type": "application/json",
          "x-request-id": "req_local_123",
        });
        res.end(JSON.stringify({ ok: true, echo: parsed.echo }));
        return;
      }

      if (req.url === "/redirect") {
        res.writeHead(302, { location: "https://evil.example/steal" });
        res.end();
        return;
      }

      if (req.url === "/slow-headers") {
        setTimeout(() => {
          if (!res.destroyed) {
            res.writeHead(200, { "content-type": "application/json" });
            res.end(JSON.stringify({ late: true }));
          }
        }, 500);
        return;
      }

      if (req.url === "/slow-body") {
        res.writeHead(200, { "content-type": "text/plain" });
        res.write("chunk1");
        setTimeout(() => {
          if (!res.destroyed) res.end("chunk2");
        }, 500);
        return;
      }

      if (req.url === "/gzip-big") {
        // Compressed payload is tiny (<100B), but decompressed is 2048B
        const compressed = gzipSync(Buffer.alloc(2048, "A"));
        res.writeHead(200, {
          "content-type": "application/json",
          "content-encoding": "gzip",
        });
        res.end(compressed);
        return;
      }

      if (req.url === "/stream") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write("data: one\n\n");
        setTimeout(() => {
          if (!res.destroyed) {
            res.write("data: two\n\n");
            res.end();
          }
        }, 30);
        return;
      }

      res.writeHead(404);
      res.end("not found");
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address() as { port: number };
    endpoint = await validateTrustedEndpoint(
      { baseUrl: `http://127.0.0.1:${addr.port}`, allowInsecureLocalHttp: true },
      "local-test",
    );
  });

  afterAll(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("performs JSON POST, normalizes headers, and preserves request-id", async () => {
    const http = new HttpTransport();
    const res = await http.requestJson<{ ok: boolean; echo: string }>({
      providerId: "local-test",
      endpoint,
      method: "POST",
      path: "/json",
      headers: { Authorization: "Bearer secret-tok" },
      body: { echo: "hello" },
    });
    expect(res.status).toBe(200);
    expect(res.requestId).toBe("req_local_123");
    expect(res.data).toEqual({ ok: true, echo: "hello" });
  });

  it("rejects redirects to prevent credential leakage", async () => {
    const http = new HttpTransport();
    await expect(
      http.requestJson({
        providerId: "local-test",
        endpoint,
        method: "GET",
        path: "/redirect",
        headers: { Authorization: "Bearer secret" },
      }),
    ).rejects.toThrowError(ConnectionError);
  });

  it("enforces request header deadlines and body-consumption deadlines", async () => {
    const http = new HttpTransport();
    await expect(
      http.requestJson({
        providerId: "local-test",
        endpoint,
        method: "GET",
        path: "/slow-headers",
        timeoutMs: 80,
      }),
    ).rejects.toThrowError(TimeoutError);

    const streamRes = await http.requestStream({
      providerId: "local-test",
      endpoint,
      method: "GET",
      path: "/slow-body",
      bodyTimeoutMs: 100,
    });
    const readAll = async () => {
      for await (const _chunk of streamRes.stream) {
        // consume
      }
    };
    await expect(readAll()).rejects.toThrowError(TimeoutError);
  });

  it("enforces maxResponseBytes on actual decompressed bytes delivered", async () => {
    const http = new HttpTransport();
    await expect(
      http.requestJson({
        providerId: "local-test",
        endpoint,
        method: "GET",
        path: "/gzip-big",
        maxResponseBytes: 512,
      }),
    ).rejects.toThrowError(ResponseSizeError);
  });

  it("cancels streaming body cleanly via AbortSignal", async () => {
    const http = new HttpTransport();
    const ac = new AbortController();
    const res = await http.requestStream({
      providerId: "local-test",
      endpoint,
      method: "GET",
      path: "/stream",
      signal: ac.signal,
    });
    ac.abort();
    const consume = async () => {
      for await (const _chunk of res.stream) {
        // should abort
      }
    };
    await expect(consume()).rejects.toThrowError(CancellationError);
  });
});
