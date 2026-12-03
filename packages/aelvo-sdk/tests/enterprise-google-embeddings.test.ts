import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  ExplicitCredentialResolver,
  InvalidConfigError,
  InvalidProtocolResponseError,
  UnsupportedModelError,
  UnsupportedOperationError,
  createAIClient,
} from "../src/index.js";
import { createAzureOpenAIAdapter } from "../src/providers/azure/index.js";
import { createGoogleAdapter } from "../src/providers/google/index.js";
import { createVertexAdapter } from "../src/providers/vertex/index.js";

const servers: Server[] = [];

async function startHttpMock(
  handler: (req: IncomingMessage, body: string, res: ServerResponse) => void,
): Promise<string> {
  const srv = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => handler(req, Buffer.concat(chunks).toString("utf8"), res));
  });
  servers.push(srv);
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  if (!addr || typeof addr === "string") throw new Error("Expected numeric port");
  return `http://127.0.0.1:${addr.port}`;
}

afterEach(async () => {
  for (const s of servers.splice(0)) {
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

describe("Google embeddings, countTokens, Vertex AI, and Azure OpenAI", () => {
  it("executes Google embedContent, batchEmbedContents, countTokens, and validates vectors", async () => {
    const baseUrl = await startHttpMock((req, rawBody, res) => {
      const body = JSON.parse(rawBody) as Record<string, unknown>;
      if (req.url?.includes(":embedContent")) {
        expect(body["taskType"]).toBe("RETRIEVAL_QUERY");
        expect(body["outputDimensionality"]).toBe(3);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ embedding: { values: [0.1, 0.2, 0.3] } }));
        return;
      }
      if (req.url?.includes(":batchEmbedContents")) {
        const reqs = body["requests"] as unknown[];
        expect(reqs).toHaveLength(2);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            embeddings: [{ values: [0.1, 0.2] }, { values: [0.3, 0.4] }],
          }),
        );
        return;
      }
      if (req.url?.includes(":countTokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ totalTokens: 42, cachedContentTokenCount: 10 }));
        return;
      }
      res.writeHead(404).end();
    });

    const client = createAIClient({
      defaultProvider: "google",
      providers: {
        google: {
          adapter: createGoogleAdapter({ baseUrl }),
          baseUrl,
          trustKind: "explicit_local_http",
          allowInsecureLocalHttp: true,
        },
      },
      credentials: new ExplicitCredentialResolver({
        google: { kind: "api_key", apiKey: "goog-test-key" },
      }),
    });

    // Rejects non-embedding Gemini models explicitly
    await expect(
      client.embed({ model: "gemini-2.5-flash", inputs: ["hello"] }),
    ).rejects.toBeInstanceOf(UnsupportedOperationError);

    // Single input embedContent
    const single = await client.embed({
      model: "gemini-embedding-001",
      inputs: ["search query"],
      taskType: "RETRIEVAL_QUERY",
      dimensions: 3,
    });
    expect(single.embeddings).toHaveLength(1);
    expect(single.embeddings[0]?.values).toEqual([0.1, 0.2, 0.3]);

    // Batched batchEmbedContents
    const batch = await client.embed({
      model: "gemini-embedding-001",
      inputs: ["doc 1", "doc 2"],
      dimensions: 2,
    });
    expect(batch.embeddings).toHaveLength(2);

    // Dimension mismatch fails loudly
    await expect(
      client.embed({
        model: "gemini-embedding-001",
        inputs: ["doc 1", "doc 2"],
        dimensions: 99,
      }),
    ).rejects.toBeInstanceOf(InvalidProtocolResponseError);

    // countTokens
    const instance = await client.registry.getInstance("google");
    const counts = await instance.countTokens!({
      model: "gemini-2.5-flash",
      messages: [{ role: "user", content: [{ type: "text", text: "Hello world" }] }],
    });
    expect(counts.totalTokens).toBe(42);
    await client.close();
  });

  it("executes Vertex AI Gemini endpoints with OAuth2 token refresh and rejects Developer API keys", async () => {
    let authAttempts = 0;
    const baseUrl = await startHttpMock((req, _rawBody, res) => {
      expect(req.url).toContain(
        "/v1/projects/my-proj/locations/us-central1/publishers/google/models/gemini-2.5-flash",
      );
      authAttempts += 1;
      if (req.headers["authorization"] === "Bearer stale-token") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: 401, message: "Token expired", status: "UNAUTHENTICATED" } }));
        return;
      }
      expect(req.headers["authorization"]).toBe("Bearer fresh-token");
      if (req.url?.includes(":streamGenerateContent")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(
          `data: ${JSON.stringify({
            candidates: [{ content: { role: "model", parts: [{ text: "Vertex stream" }] }, finishReason: "STOP" }],
          })}\n\n`,
        );
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          candidates: [{ content: { role: "model", parts: [{ text: "Vertex ok" }] }, finishReason: "STOP" }],
          usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3, totalTokenCount: 8 },
        }),
      );
    });

    // Rejects Developer API key
    const apiKeyClient = createAIClient({
      defaultProvider: "vertex",
      providers: {
        vertex: {
          adapter: createVertexAdapter({ projectId: "my-proj", location: "us-central1", baseUrl }),
          baseUrl,
          trustKind: "explicit_local_http",
          allowInsecureLocalHttp: true,
        },
      },
      credentials: new ExplicitCredentialResolver({
        vertex: { kind: "api_key", apiKey: "AIza-developer-key" },
      }),
    });
    await expect(
      apiKeyClient.generate({
        model: "gemini-2.5-flash",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
      }),
    ).rejects.toBeInstanceOf(InvalidConfigError);
    await apiKeyClient.close();

    // OAuth refresh on 401
    let vertexRefreshed = false;
    const vertexClient = createAIClient({
      defaultProvider: "vertex",
      providers: {
        vertex: {
          adapter: createVertexAdapter({ projectId: "my-proj", location: "us-central1", baseUrl }),
          baseUrl,
          trustKind: "explicit_local_http",
          allowInsecureLocalHttp: true,
        },
      },
      credentials: {
        resolve: async ({ forceRefresh }) => {
          if (forceRefresh) vertexRefreshed = true;
          return {
            kind: "oauth_token",
            accessToken: vertexRefreshed ? "fresh-token" : "stale-token",
          };
        },
      },
    });
    const res = await vertexClient.generate({
      model: "gemini-2.5-flash",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    expect(res.text).toBe("Vertex ok");
    expect(res.rawMetadata?.["vertexProjectId"]).toBe("my-proj");
    expect(authAttempts).toBe(2);

    let streamed = "";
    for await (const evt of vertexClient.stream({
      model: "gemini-2.5-flash",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    })) {
      if (evt.type === "text_delta") streamed += evt.delta;
    }
    expect(streamed).toBe("Vertex stream");
    await vertexClient.close();
  });

  it("executes Azure OpenAI deployment-scoped requests, Entra ID refresh, and DeploymentNotFound errors", async () => {
    const baseUrl = await startHttpMock((req, _rawBody, res) => {
      if (req.url?.includes("/openai/deployments/missing-dep/")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { code: "DeploymentNotFound", message: "DeploymentNotFound" } }));
        return;
      }
      expect(req.url).toContain("/openai/deployments/gpt4o-prod/chat/completions?api-version=2024-10-21");
      if (req.headers["authorization"] === "Bearer stale-entra") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "Expired Entra token" } }));
        return;
      }
      expect(req.headers["authorization"]).toBe("Bearer fresh-entra");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "az_1",
          model: "gpt-4o",
          choices: [{ index: 0, message: { role: "assistant", content: "Azure OK" }, finish_reason: "stop" }],
          usage: { prompt_tokens: 4, completion_tokens: 2, total_tokens: 6 },
        }),
      );
    });

    const client = createAIClient({
      defaultProvider: "azure",
      providers: {
        azure: {
          adapter: createAzureOpenAIAdapter({
            baseUrl,
            deployment: "gpt4o-prod",
            apiVersion: "2024-10-21",
          }),
          baseUrl,
          trustKind: "explicit_local_http",
          allowInsecureLocalHttp: true,
        },
      },
      credentials: {
        resolve: async ({ forceRefresh }) => ({
          kind: "oauth_token",
          accessToken: forceRefresh ? "fresh-entra" : "stale-entra",
        }),
      },
    });

    const ok = await client.generate({
      model: "gpt-4o",
      messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    });
    expect(ok.text).toBe("Azure OK");
    expect(ok.rawMetadata?.["azureDeployment"]).toBe("gpt4o-prod");

    await expect(
      client.generate({
        model: "gpt-4o",
        messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
        options: { extensions: { deployment: "missing-dep" } },
      }),
    ).rejects.toBeInstanceOf(UnsupportedModelError);

    await client.close();
  });
});
