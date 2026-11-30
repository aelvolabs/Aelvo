# @aelvo/sdk

Independent, lightweight, provider-independent AI inference and real-time communication SDK built on standard Node.js `>=24` facilities.

## Current Scope (`SDK-01`)

`@aelvo/sdk` currently implements the foundational SDK core:
- Canonical inference, multimodal message, tool, usage, capability, and realtime boundary contracts (`@aelvo/sdk/contracts`)
- 5-state capability matrix with separate verification evidence (`@aelvo/sdk/capabilities`)
- Typed universal error hierarchy & secret redaction (`@aelvo/sdk/errors`)
- Stateless credential & rotation interfaces (`@aelvo/sdk/auth`)
- Provider registry, lazy initialization, and adapter extension API (`@aelvo/sdk/providers`)
- Trusted endpoint validation, shared HTTP transport with post-decompression size bounds, and WebSocket realtime boundary contracts (`@aelvo/sdk/transport`)
- Stateful UTF-8 incremental SSE & NDJSON parsers and bounded event queues (`@aelvo/sdk/streaming`)
- Cancellation, conservative retry primitives, and `createAIClient` (`@aelvo/sdk/core`)
- Low-overhead optional telemetry hooks (`@aelvo/sdk/observability`)
- Isolated deterministic test adapter (`@aelvo/sdk/testing`)

## Runtime & Dependencies

- **Node.js:** `>=24`
- **Production dependencies:** `0` (uses standard Node.js `fetch`/Undici, `node:crypto`, `TextDecoder`, `AbortSignal`, `ReadableStream`)
- **Trust Boundary:** `@aelvo/sdk` never reads arbitrary environment variables automatically, never accesses OS credential vaults or AELVO's SQLite/memory/tool execution internals, and isolates local inference endpoints behind explicit trusted endpoint configuration.
