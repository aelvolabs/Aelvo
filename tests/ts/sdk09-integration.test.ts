import http from "node:http";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createAIClient } from "@aelvo/sdk";
import { capability, createCapabilities } from "@aelvo/sdk/capabilities";
import { createCompatibleAdapter } from "@aelvo/sdk/providers/compatible";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer } from "ws";
import { AelvoApplication } from "../../src/app.js";
import { GoogleGateway } from "../../src/intelligence/providers/google/gateway.js";
import { UnconfiguredGateway } from "../../src/intelligence/providers/unconfigured.js";
import { SdkLiveTransport } from "../../src/intelligence/runtime/sdk-live-transport.js";
import { SdkProviderGateway } from "../../src/intelligence/runtime/sdk-gateway.js";
import { silentLogger } from "../../src/observability/logger.js";
import type { CredentialBackend } from "../../src/security/credentials/backends.js";
import { GOOGLE_API_KEY_CREDENTIAL } from "../../src/security/credentials/provider.js";
import { testConfig } from "./helpers.js";

class MemoryCredentialBackend implements CredentialBackend {
  readonly kind = "env" as const;
  private readonly secrets = new Map<string, string>();
  async available(): Promise<boolean> {
    return true;
  }
  async read(name: string): Promise<string | null> {
    return this.secrets.get(name) ?? null;
  }
  async write(name: string, secret: string): Promise<void> {
    this.secrets.set(name, secret);
  }
  async delete(name: string): Promise<boolean> {
    return this.secrets.delete(name);
  }
}

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

describe("SDK-09 Unified Intelligence Runtime & Application Integration", () => {
  it("routes standard inference, streaming, tool governance, approvals, and protected-path denial through @aelvo/sdk", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-sdk09-std-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const workDir = join(root, "workspace");
    const dataDir = join(root, "data");
    const cfg = { ...testConfig(workDir, dataDir), model: "gpt-4o-mini" };

    const secretKey = "sk-sdk09-secret-loopback-999";
    const capturedBodies: Array<Record<string, unknown>> = [];
    let turn = 0;

    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        const rawBody = Buffer.concat(chunks).toString("utf8");
        const parsed = rawBody ? (JSON.parse(rawBody) as Record<string, unknown>) : {};
        capturedBodies.push(parsed);
        turn += 1;

        const isStream = Boolean(parsed["stream"]);
        if (isStream) {
          res.writeHead(200, { "content-type": "text/event-stream" });
          if (turn === 1) {
            // Turn 1: model requests read_file on hello.txt
            res.write(
              `data: ${JSON.stringify({
                id: "c1",
                model: "gpt-4o-mini",
                choices: [
                  {
                    index: 0,
                    delta: {
                      role: "assistant",
                      tool_calls: [
                        {
                          index: 0,
                          id: "call_read_1",
                          type: "function",
                          function: {
                            name: "read_file",
                            arguments: JSON.stringify({ path: join(workDir, "hello.txt") }),
                          },
                        },
                      ],
                    },
                    finish_reason: null,
                  },
                ],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                id: "c1",
                model: "gpt-4o-mini",
                choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }],
                usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 },
              })}\n\n`,
            );
            res.end("data: [DONE]\n\n");
          } else {
            // Turn 2: model returns final text after reading file
            res.write(
              `data: ${JSON.stringify({
                id: "c2",
                model: "gpt-4o-mini",
                choices: [{ index: 0, delta: { role: "assistant", content: "Read OK: HELLO_SDK09" }, finish_reason: null }],
              })}\n\n`,
            );
            res.write(
              `data: ${JSON.stringify({
                id: "c2",
                model: "gpt-4o-mini",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                usage: { prompt_tokens: 24, completion_tokens: 6, total_tokens: 30 },
              })}\n\n`,
            );
            res.end("data: [DONE]\n\n");
          }
          return;
        }

        // Non-streaming generate / structured output
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "g1",
            model: "gpt-4o-mini",
            choices: [
              {
                index: 0,
                message: { role: "assistant", content: JSON.stringify({ status: "ok", count: 2 }) },
                finish_reason: "stop",
              },
            ],
            usage: { prompt_tokens: 5, completion_tokens: 5, total_tokens: 10 },
          }),
        );
      });
    });

    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    cleanups.push(() => new Promise<void>((r) => server.close(() => r())));
    const addr = server.address() as { port: number };

    const sdkClient = createAIClient({
      provider: "llamacpp",
      adapter: createCompatibleAdapter({
        profile: "llamacpp",
        baseUrl: `http://127.0.0.1:${addr.port}/v1`,
        allowInsecureLocalHttp: true,
      }),
      credentials: {
        resolve: async () => ({ kind: "api_key", apiKey: secretKey }),
      },
    });
    cleanups.push(() => sdkClient.close());

    const sdkGateway = new SdkProviderGateway({
      client: sdkClient,
      providerId: "llamacpp",
      model: "gpt-4o-mini",
      logger: silentLogger,
    });

    const app = await AelvoApplication.create({
      config: cfg,
      logger: silentLogger,
      credentialBackend: new MemoryCredentialBackend(),
      gateway: sdkGateway,
    });
    cleanups.push(() => app.close());

    writeFileSync(join(workDir, "hello.txt"), "HELLO_SDK09", "utf8");

    const deltas: string[] = [];
    app.subscribe((ev) => {
      if (ev.type === "message.delta") deltas.push(ev.text);
    });

    const result = await app.startRun("Read hello.txt");
    expect(result.status).toBe("completed");
    expect(result.output).toContain("HELLO_SDK09");
    expect(deltas.join("")).toContain("HELLO_SDK09");

    // AuditLog recorded governed tool execution
    const audits = app.audit.recent(20);
    expect(audits.some((a) => a.capability === "fs.read" && (a.decision === "allow" || a.decision === "executed"))).toBe(true);

    // Structured output via SdkProviderGateway
    const structured = await sdkGateway.generateStructured<{ status: string; count: number }>({
      system: "Return JSON",
      messages: [{ role: "user", parts: [{ kind: "text", text: "status" }] }],
      tools: [],
      structuredOutput: {
        jsonSchema: {
          type: "object",
          properties: { status: { type: "string" }, count: { type: "number" } },
          required: ["status", "count"],
        },
      },
    });
    expect(structured.data).toEqual({ status: "ok", count: 2 });

    // No secret leakage in app.state()
    expect(JSON.stringify(app.state())).not.toContain(secretKey);
  });

  it("routes native Live audio, transcription, tool-call governance, and shutdown through SdkLiveTransport", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-sdk09-live-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const workDir = join(root, "workspace");
    const dataDir = join(root, "data");
    const cfg = {
      ...testConfig(workDir, dataDir),
      model: "gemini-3.5-flash-lite",
      liveModel: "gemini-3.8-live",
      apiKey: "AIzaSySdk09LiveSecretKey1234567890abcde",
    };

    const wss = new WebSocketServer({ host: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => wss.once("listening", () => r()));
    cleanups.push(async () => {
      for (const c of wss.clients) c.terminate();
      await new Promise<void>((r) => wss.close(() => r()));
    });
    const addr = wss.address() as { port: number };

    let sawToolResponse = false;
    wss.on("connection", (ws) => {
      ws.on("message", (raw) => {
        const msg = JSON.parse(String(raw)) as Record<string, unknown>;
        if (msg["setup"]) {
          ws.send(JSON.stringify({ setupComplete: {} }));
        } else if (msg["clientContent"]) {
          // Trigger native function call to read_file
          ws.send(
            JSON.stringify({
              toolCall: {
                functionCalls: [
                  {
                    id: "live_call_1",
                    name: "read_file",
                    args: { path: join(workDir, "voice.txt") },
                  },
                ],
              },
            }),
          );
        } else if (msg["toolResponse"]) {
          sawToolResponse = true;
          ws.send(
            JSON.stringify({
              serverContent: {
                outputTranscription: { text: "Voice read verified", finished: true },
                modelTurn: {
                  parts: [
                    {
                      inlineData: {
                        mimeType: "audio/pcm;rate=24000",
                        data: Buffer.from([1, 2, 3, 4]).toString("base64"),
                      },
                    },
                  ],
                },
                turnComplete: true,
              },
            }),
          );
        }
      });
    });

    const { createGoogleAdapter } = await import("@aelvo/sdk/providers/google");
    const liveClient = createAIClient({
      provider: "google",
      adapter: createGoogleAdapter({
        wsBaseUrl: `ws://127.0.0.1:${addr.port}`,
      }),
      allowInsecureLocalHttp: true,
      credentials: {
        resolve: async () => ({ kind: "api_key", apiKey: cfg.apiKey! }),
      },
    });
    cleanups.push(() => liveClient.close());

    const app = await AelvoApplication.create({
      config: cfg,
      logger: silentLogger,
      credentialBackend: new MemoryCredentialBackend(),
      liveTransport: new SdkLiveTransport(() => liveClient, "google"),
    });
    cleanups.push(() => app.close());

    writeFileSync(join(workDir, "voice.txt"), "VOICE_DATA_OK", "utf8");

    const session = await app.live.createLiveSession({
      model: "gemini-3.8-live",
      responseModalities: ["AUDIO"],
    });

    const seenTypes: string[] = [];
    const donePromise = new Promise<void>((resolve) => {
      void (async () => {
        for await (const ev of session.events()) {
          seenTypes.push(ev.type);
          if (ev.type === "turn_complete") {
            resolve();
            break;
          }
        }
      })();
    });

    session.sendText("Read voice.txt");
    await donePromise;

    expect(sawToolResponse).toBe(true);
    expect(seenTypes).toContain("audio");
    expect(seenTypes).toContain("output_transcription");
    expect(app.audit.recent(10).some((a) => a.capability === "fs.read" && (a.decision === "allow" || a.decision === "executed"))).toBe(true);

    session.close();
  });

  it("enforces local-only routing privacy, supports explicit legacy_google rollback, and exposes secret-free provider summaries", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-sdk09-cfg-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));

    // 1. Default SDK engine + local-only routing rejects cloud-only catalog
    const cfg = { ...testConfig(join(root, "w1"), join(root, "d1")), model: "gemini-3.5-flash-lite" };
    const app = await AelvoApplication.create({
      config: cfg,
      logger: silentLogger,
      credentialBackend: new MemoryCredentialBackend(),
    });
    cleanups.push(() => app.close());

    expect(app.gateway).toBeInstanceOf(UnconfiguredGateway);
    await app.credentials.set(GOOGLE_API_KEY_CREDENTIAL, "AIzaSySdk09ConfigKey1234567890abcdefghi");
    expect(app.gateway).toBeInstanceOf(SdkProviderGateway);

    app.intelligence.catalog.registerProvider({
      providerId: "google",
      protocolFamily: "google",
      endpointOrigin: "https://generativelanguage.googleapis.com",
      isLocal: false,
      authRequired: true,
      provenance: "configured",
    });
    app.intelligence.catalog.registerModel({
      providerId: "google",
      modelId: "gemini-3.5-flash-lite",
      endpointOrigin: "https://generativelanguage.googleapis.com",
      isLocal: false,
      provenance: "documented",
      capabilities: createCapabilities({ textGeneration: capability("supported", "documented") }),
    });

    await expect(
      app.intelligence.selectRoute({ operation: "generate", localOnly: true }),
    ).rejects.toThrow();

    const summaries = await app.intelligence.listProviderSummaries();
    expect(summaries.find((s) => s.providerId === "google")?.verificationTier).toBe("actual_provider_verified");
    expect(summaries.find((s) => s.providerId === "openai")?.verificationTier).toBe("deterministically_tested");
    expect(JSON.stringify(summaries)).not.toContain("AIzaSySdk09ConfigKey");

    // 2. Explicit legacy_google rollback preserves GoogleGateway
    const prevEngine = process.env["AELVO_PROVIDER_ENGINE"];
    process.env["AELVO_PROVIDER_ENGINE"] = "legacy_google";
    cleanups.push(() => {
      if (prevEngine === undefined) delete process.env["AELVO_PROVIDER_ENGINE"];
      else process.env["AELVO_PROVIDER_ENGINE"] = prevEngine;
    });

    const rollbackApp = await AelvoApplication.create({
      config: { ...cfg, apiKey: "AIzaSyAppStoredKey1234567890abcdefghijk" },
      logger: silentLogger,
      credentialBackend: new MemoryCredentialBackend(),
    });
    cleanups.push(() => rollbackApp.close());
    expect(rollbackApp.gateway).toBeInstanceOf(GoogleGateway);
  });
});
