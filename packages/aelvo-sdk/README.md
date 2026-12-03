# @aelvo/sdk

Independent, lightweight, provider-independent AI inference and real-time communication SDK built on standard Node.js `>=24` facilities with **zero external runtime dependencies**.

## Implemented Modules (`SDK-01` – `SDK-07`)

- **Core & Contracts (`@aelvo/sdk`, `@aelvo/sdk/contracts`, `@aelvo/sdk/core`)**: Canonical inference, multimodal message, tool, usage, 5-state capability matrix, cancellation, and retry contracts.
- **Optional Intelligence & Routing (`@aelvo/sdk/catalog`, `@aelvo/sdk/routing`, `@aelvo/sdk/resilience`, `@aelvo/sdk/accounting`, `@aelvo/sdk/context`, `@aelvo/sdk/cache`)**: Unified `ModelCatalog` with provenance/TTL and hardware resource profiles, 8-stage hard-constraint + multi-objective `ModelRouter` with safe explicit fallback, workload-scoped `ProviderHealthTracker`, 3-state `CircuitBreakerRegistry`, dual-constraint `AdaptiveRateLimiter` (RPM + TPM + concurrency), `UsageLedger` & concurrency-safe `BudgetManager`, `ContextBudgetEstimator`, and disabled-by-default SHA-256 `ResponseCache` + `RequestCoalescer`.
- **Google Gemini REST, Embeddings & Live (`@aelvo/sdk/providers/google`)**: Direct Gemini REST (`generateContent`, `streamGenerateContent?alt=sse`, `embedContent`, `batchEmbedContents`, `countTokens`, discovery, schema sanitization, function calling + `thoughtSignature`, grounding) and direct Gemini Live bidirectional WebSocket sessions (`gemini-3.8-live`, `gemini-3.8-live-extended-thinking`).
- **Enterprise Cloud (`@aelvo/sdk/providers/vertex`, `@aelvo/sdk/providers/azure`, `@aelvo/sdk/providers/bedrock`)**: Google Cloud Vertex AI (regional/global publisher endpoints + OAuth2 refresh), Azure OpenAI (`deployments` & `v1` modes, `api-key` & Entra ID refresh), and AWS Bedrock Converse/ConverseStream with SigV4 signing & binary EventStream decoding.
- **OpenAI & OpenAI Realtime (`@aelvo/sdk/providers/openai`, `@aelvo/sdk/providers/openai/realtime`)**: Direct OpenAI Chat Completions, Responses API, Embeddings, Models discovery, and native OpenAI Realtime WebSocket protocol (GA `gpt-realtime` & Beta `gpt-4o-realtime-preview`, 24 kHz PCM16 & 8 kHz G.711 u-law/a-law, VAD, response cancellation, audio truncation, item deletion, and interleaved function calling).
- **Anthropic, Cohere & AWS Bedrock (`@aelvo/sdk/providers/anthropic`, `@aelvo/sdk/providers/cohere`, `@aelvo/sdk/providers/bedrock`)**: Native Anthropic Messages, Cohere v2 Chat/Embed/Rerank, and AWS Bedrock Converse/ConverseStream with custom AWS SigV4 signing and binary EventStream decoding.
- **Compatible & Native Local Inference (`@aelvo/sdk/providers/compatible`, `@aelvo/sdk/providers/ollama`, `@aelvo/sdk/providers/local`)**: 18 OpenAI-compatible provider profiles, native Ollama (`/api/chat`, `/api/generate`, `/api/embed`, `/api/tags`, `/api/show`, `/api/ps`, `/api/version`, model load/unload), llama.cpp / LM Studio / vLLM / SGLang extensions, `LocalConcurrencyLimiter` across generate/stream/embed, and `connectLocalRealtimeSession` for explicitly configured local OpenAI-Realtime-compatible WebSocket servers.
- **Errors, Auth, Observability & Testing (`@aelvo/sdk/errors`, `@aelvo/sdk/auth`, `@aelvo/sdk/observability`, `@aelvo/sdk/testing`)**: Typed error hierarchy with secret redaction, stateless credential resolvers, optional telemetry hooks, and deterministic mock adapter.

## Runtime & Dependencies

- **Node.js:** `>=24`
- **Production dependencies:** `0` (uses standard Node.js `fetch`/Undici, `globalThis.WebSocket`, `node:crypto`, `node:zlib` `crc32`, `TextDecoder`, `AbortSignal`, `ReadableStream`)
- **Trust Boundary:** `@aelvo/sdk` never reads arbitrary environment variables automatically, never accesses OS credential vaults or AELVO's SQLite/memory/tool execution internals, and isolates local inference endpoints behind explicit trusted endpoint configuration.
