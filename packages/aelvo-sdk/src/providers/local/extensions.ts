import { createCapabilities } from "../../capabilities/matrix.js";
import { capability } from "../../capabilities/matrix.js";
import { LocalServerUnavailableError } from "../../errors/sdk-error.js";
import { isLoopbackHostname, validateTrustedEndpoint, type NormalizedEndpoint } from "../../transport/endpoint.js";
import { HttpTransport } from "../../transport/http.js";
import type { LocalModelInfo, LocalServerHealth } from "./types.js";

async function resolveLocalEndpoint(
  baseUrl: string,
  providerId: string,
  options?: { allowInsecureLocalHttp?: boolean; allowPlainHttpForPrivateLan?: boolean; trustKind?: "cloud_https" | "explicit_local_http" | "explicit_trusted_http" },
): Promise<NormalizedEndpoint> {
  const parsed = new URL(baseUrl);
  const isLoopback = parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname);
  return await validateTrustedEndpoint(
    {
      baseUrl,
      ...(options?.trustKind !== undefined
        ? { trustKind: options.trustKind }
        : isLoopback
          ? { trustKind: "explicit_local_http", allowInsecureLocalHttp: true }
          : { trustKind: "cloud_https" }),
      ...(options?.allowInsecureLocalHttp === undefined
        ? {}
        : { allowInsecureLocalHttp: options.allowInsecureLocalHttp }),
      ...(options?.allowPlainHttpForPrivateLan === undefined
        ? {}
        : { allowPlainHttpForPrivateLan: options.allowPlainHttpForPrivateLan }),
    },
    providerId,
  );
}

function stripV1Suffix(baseUrl: string): string {
  return baseUrl.replace(/\/v1\/?$/, "");
}

export interface LocalServerExtensionOptions {
  readonly baseUrl?: string;
  readonly http?: HttpTransport;
  readonly allowInsecureLocalHttp?: boolean;
  readonly allowPlainHttpForPrivateLan?: boolean;
  readonly trustKind?: "cloud_https" | "explicit_local_http" | "explicit_trusted_http";
}

export function createLlamaCppServerClient(options: LocalServerExtensionOptions = {}) {
  const rawBase = stripV1Suffix(options.baseUrl ?? "http://localhost:8080");
  const http = options.http ?? new HttpTransport();

  const getEndpoint = () => resolveLocalEndpoint(rawBase, "llamacpp", options);

  return {
    async health(): Promise<LocalServerHealth> {
      const endpoint = await getEndpoint();
      try {
        const res = await http.requestJson<{ status?: string; slots_idle?: number; slots_processing?: number }>({
          providerId: "llamacpp",
          endpoint,
          method: "GET",
          path: "/health",
        });
        const status = res.data.status ?? "ok";
        return {
          healthy: status === "ok" || status === "no slot available",
          status,
          ...(res.data.slots_idle === undefined ? {} : { slotsIdle: res.data.slots_idle }),
          ...(res.data.slots_idle !== undefined && res.data.slots_processing !== undefined
            ? { slotsTotal: res.data.slots_idle + res.data.slots_processing }
            : {}),
        };
      } catch (err) {
        throw new LocalServerUnavailableError(
          `llama.cpp server unavailable at ${endpoint.origin}`,
          { providerId: "llamacpp", stage: "connect", cause: err },
        );
      }
    },

    async props(): Promise<Record<string, unknown>> {
      const endpoint = await getEndpoint();
      const res = await http.requestJson<Record<string, unknown>>({
        providerId: "llamacpp",
        endpoint,
        method: "GET",
        path: "/props",
      });
      return res.data;
    },

    async tokenize(content: string): Promise<readonly number[]> {
      const endpoint = await getEndpoint();
      const res = await http.requestJson<{ tokens?: readonly number[] }>({
        providerId: "llamacpp",
        endpoint,
        method: "POST",
        path: "/tokenize",
        body: { content },
      });
      return res.data.tokens ?? [];
    },

    async detokenize(tokens: readonly number[]): Promise<string> {
      const endpoint = await getEndpoint();
      const res = await http.requestJson<{ content?: string }>({
        providerId: "llamacpp",
        endpoint,
        method: "POST",
        path: "/detokenize",
        body: { tokens },
      });
      return res.data.content ?? "";
    },
  };
}

export function createLMStudioServerClient(options: LocalServerExtensionOptions = {}) {
  const rawBase = stripV1Suffix(options.baseUrl ?? "http://localhost:1234");
  const http = options.http ?? new HttpTransport();

  const getEndpoint = () => resolveLocalEndpoint(rawBase, "lm-studio", options);

  return {
    async listNativeModels(): Promise<readonly LocalModelInfo[]> {
      const endpoint = await getEndpoint();
      const res = await http.requestJson<{
        data?: ReadonlyArray<{
          id: string;
          arch?: string;
          quantization?: string;
          state?: string;
          max_context_length?: number;
          loaded_context_length?: number;
        }>;
      }>({
        providerId: "lm-studio",
        endpoint,
        method: "GET",
        path: "/api/v0/models",
      });

      return (res.data.data ?? []).map((m) => {
        const ctx = m.loaded_context_length ?? m.max_context_length;
        return {
          providerId: "lm-studio",
          endpointOrigin: endpoint.origin,
          modelId: m.id,
          ...(m.arch === undefined ? {} : { family: m.arch }),
          installed: true,
          loaded: m.state === "loaded",
          ...(m.quantization === undefined ? {} : { quantization: m.quantization }),
          ...(ctx === undefined ? {} : { contextLength: ctx }),
          capabilities: createCapabilities(
            {
              textGeneration: capability("supported", "discovered"),
              streaming: capability("supported", "discovered"),
              localInference: capability("supported", "discovered"),
              ...(ctx === undefined ? {} : { limits: { maxContextTokens: ctx } }),
            },
            "unknown",
            "discovered",
          ),
          evidence: "discovered",
          rawMetadata: m as unknown as Record<string, unknown>,
        };
      });
    },
  };
}

export function createVllmServerClient(options: LocalServerExtensionOptions = {}) {
  const rawBase = stripV1Suffix(options.baseUrl ?? "http://localhost:8000");
  const http = options.http ?? new HttpTransport();

  const getEndpoint = () => resolveLocalEndpoint(rawBase, "vllm", options);

  return {
    async health(): Promise<LocalServerHealth> {
      const endpoint = await getEndpoint();
      try {
        await http.requestJson({ providerId: "vllm", endpoint, method: "GET", path: "/health" });
        return { healthy: true, status: "ok" };
      } catch (err) {
        throw new LocalServerUnavailableError(`vLLM server unavailable at ${endpoint.origin}`, {
          providerId: "vllm",
          stage: "connect",
          cause: err,
        });
      }
    },

    async version(): Promise<string | undefined> {
      const endpoint = await getEndpoint();
      const res = await http.requestJson<{ version?: string }>({
        providerId: "vllm",
        endpoint,
        method: "GET",
        path: "/version",
      });
      return res.data.version;
    },

    async tokenize(model: string, prompt: string): Promise<readonly number[]> {
      const endpoint = await getEndpoint();
      const res = await http.requestJson<{ tokens?: readonly number[] }>({
        providerId: "vllm",
        endpoint,
        method: "POST",
        path: "/tokenize",
        body: { model, prompt },
      });
      return res.data.tokens ?? [];
    },
  };
}

export function createSglangServerClient(options: LocalServerExtensionOptions = {}) {
  const rawBase = stripV1Suffix(options.baseUrl ?? "http://localhost:30000");
  const http = options.http ?? new HttpTransport();

  const getEndpoint = () => resolveLocalEndpoint(rawBase, "sglang", options);

  return {
    async health(): Promise<LocalServerHealth> {
      const endpoint = await getEndpoint();
      try {
        await http.requestJson({ providerId: "sglang", endpoint, method: "GET", path: "/health" });
        return { healthy: true, status: "ok" };
      } catch (err) {
        throw new LocalServerUnavailableError(`SGLang server unavailable at ${endpoint.origin}`, {
          providerId: "sglang",
          stage: "connect",
          cause: err,
        });
      }
    },

    async modelInfo(): Promise<Record<string, unknown>> {
      const endpoint = await getEndpoint();
      const res = await http.requestJson<Record<string, unknown>>({
        providerId: "sglang",
        endpoint,
        method: "GET",
        path: "/get_model_info",
      });
      return res.data;
    },
  };
}
