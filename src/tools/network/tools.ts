import { z } from "zod";
import type { ToolOutcome, VerificationResult } from "../../shared/contracts/index.js";
import { AelvoError } from "../../shared/errors/index.js";
import { tagUntrustedData } from "../../security/untrusted.js";
import { truncateUtf8Safe } from "../filesystem/tools.js";
import { defineTool, type AnyTool, type ToolContext } from "../registry/types.js";
import type { GovernedHttpClient } from "./client.js";
import { assessSourceCredibility, extractWebContent } from "./extraction.js";
import type { NetworkPolicyRules, SearchProvider, ValidatedUrl } from "./types.js";
import { findSensitiveOutboundSignal, validateNetworkUrl } from "./url-policy.js";

const DEFAULT_FETCH_MAX_BYTES = 24_000;
const HARD_MAX_TOOL_OUTPUT_BYTES = 48_000;
const DEFAULT_INSPECT_HEADERS = [
  "content-type",
  "content-length",
  "cache-control",
  "last-modified",
  "etag",
  "location",
] as const;

export interface NetworkToolsDependencies {
  client: GovernedHttpClient;
  searchProvider: SearchProvider;
  isNetworkEnabled: () => boolean;
  getNetworkRules: () => NetworkPolicyRules;
  getPolicyEpoch: () => number;
  authorizeDestination?: (url: ValidatedUrl, hopIndex: number, context: ToolContext) => void;
}

const FetchUrlInputSchema = z
  .object({
    url: z.string().min(1).max(2048),
    method: z.enum(["GET", "HEAD"]).default("GET"),
    headers: z.record(z.string().min(1).max(64), z.string().max(1024)).optional(),
    maxBytes: z.number().int().min(512).max(HARD_MAX_TOOL_OUTPUT_BYTES).default(DEFAULT_FETCH_MAX_BYTES),
    bypassCache: z.boolean().default(false),
  })
  .strict();

const ReadWebpageInputSchema = z
  .object({
    url: z.string().min(1).max(2048),
    maxBytes: z.number().int().min(512).max(HARD_MAX_TOOL_OUTPUT_BYTES).default(HARD_MAX_TOOL_OUTPUT_BYTES),
    bypassCache: z.boolean().default(false),
  })
  .strict();

const InspectUrlInputSchema = z
  .object({
    url: z.string().min(1).max(2048),
    bypassCache: z.boolean().default(false),
  })
  .strict();

const WebSearchInputSchema = z
  .object({
    query: z.string().min(1).max(500),
    maxResults: z.number().int().min(1).max(10).default(5),
  })
  .strict();

function canonicalResourceUrl(rawUrl: string, rules: NetworkPolicyRules): string {
  try {
    return validateNetworkUrl(rawUrl, rules).normalizedUrl;
  } catch {
    return rawUrl.trim();
  }
}

function buildCacheContext(context: ToolContext, deps: NetworkToolsDependencies) {
  return {
    scope: context.origin ?? (context.userInitiated ? "user" : "agent"),
    sessionId: context.sessionId,
    policyEpoch: deps.getPolicyEpoch(),
  };
}

function selectResponseHeaders(headers: Record<string, string>): Record<string, string> {
  const picked: Record<string, string> = {};
  for (const name of DEFAULT_INSPECT_HEADERS) {
    if (headers[name] !== undefined) {
      picked[name] = headers[name]!;
    }
  }
  return picked;
}

function verifyNetworkOutcome(outcome: ToolOutcome): VerificationResult {
  if (outcome.data === null || typeof outcome.data !== "object") {
    return { ok: false, detail: "Network operation did not produce verifiable response data" };
  }
  const record = outcome.data as Record<string, unknown>;
  if (record.trustLevel !== "untrusted") {
    return { ok: false, detail: "Retrieved external payload lacks untrusted provenance tag" };
  }
  if (typeof record.retrievedAt !== "string" || record.retrievedAt.length === 0) {
    return { ok: false, detail: "Retrieved external payload lacks retrieval timestamp" };
  }
  return { ok: true, detail: "Verified governed network provenance and untrusted data tagging" };
}

export function createNetworkTools(deps: NetworkToolsDependencies): AnyTool[] {
  const availability = () =>
    deps.isNetworkEnabled()
      ? { available: true }
      : { available: false, reason: "Network tools are disabled by configuration (AELVO_ALLOW_NETWORK_TOOLS=0)" };

  const fetchUrlTool = defineTool({
    name: "fetch_url",
    description:
      "Fetch an HTTP(S) URL using GET or HEAD with strict SSRF protection, DNS pinning, redirect validation, byte caps, and untrusted provenance tagging.",
    category: "integration",
    tags: ["network", "http", "web"],
    capability: "network",
    destructive: false,
    idempotent: true,
    supportedStrategies: ["direct", "queued", "parallel", "conditional"],
    resourceLockMode: "none",
    cancellable: true,
    verificationMode: "evidence_only",
    timeoutMs: 20_000,
    inputSchema: FetchUrlInputSchema,
    isAvailable: availability,
    resource: (input) => canonicalResourceUrl(input.url, deps.getNetworkRules()),
    paths: () => [],
    summary: (input) => `${input.method} ${canonicalResourceUrl(input.url, deps.getNetworkRules())}`,
    execute: async (input, context): Promise<ToolOutcome> => {
      const rules = deps.getNetworkRules();
      const response = await deps.client.fetch({
        url: input.url,
        method: input.method,
        ...(input.headers === undefined ? {} : { headers: input.headers }),
        rules,
        signal: context.signal,
        bypassCache: input.bypassCache,
        cacheContext: buildCacheContext(context, deps),
        allowAnyMimeForHead: input.method === "HEAD",
        ...(deps.authorizeDestination === undefined
          ? {}
          : { authorizeDestination: (url, hop) => deps.authorizeDestination!(url, hop, context) }),
      });

      const rawBody = input.method === "HEAD" ? "" : response.bodyBuffer.toString("utf8");
      const bounded = truncateUtf8Safe(rawBody, input.maxBytes);
      const tagged = tagUntrustedData(bounded.text, "web", response.finalUrl);
      const credibility = assessSourceCredibility(response.finalUrl);

      const data = {
        requestedUrl: response.requestedUrl,
        finalUrl: response.finalUrl,
        resolvedAddress: response.connectedIp,
        resolvedFamily: response.connectedFamily,
        method: input.method,
        status: response.statusCode,
        statusText: response.statusMessage,
        contentType: response.contentType,
        headers: selectResponseHeaders(response.headers),
        redirectChain: response.redirectChain,
        wireBytes: response.wireBytes,
        decompressedBytes: response.decompressedBytes,
        contentLength: Buffer.byteLength(bounded.text, "utf8"),
        truncated: bounded.truncated || response.truncated,
        fromCache: response.cached,
        durationMs: response.timings.totalMs,
        timings: response.timings,
        retrievedAt: response.retrievedAt,
        sourceOrigin: new URL(response.finalUrl).origin,
        credibilityTier: credibility.tier,
        credibilityReason: credibility.reason,
        trustLevel: "untrusted" as const,
        flaggedSignals: tagged.provenance.flaggedSignals,
        provenance: tagged.provenance,
        content: bounded.text,
      };

      return {
        summary: `Fetched ${input.method} ${response.finalUrl} (${response.statusCode}, ${response.contentType}, ${data.contentLength} bytes, cache=${String(response.cached)}, trust=untrusted)`,
        data,
        evidence: [
          {
            kind: "external_result",
            detail: {
              finalUrl: response.finalUrl,
              status: response.statusCode,
              resolvedAddress: response.connectedIp,
              wireBytes: response.wireBytes,
              fromCache: response.cached,
              trustLevel: "untrusted",
              retrievedAt: response.retrievedAt,
            },
          },
        ],
      };
    },
    verify: async (_input, outcome) => verifyNetworkOutcome(outcome),
  });

  const readWebpageTool = defineTool({
    name: "read_webpage",
    description:
      "Retrieve a web page and deterministically extract clean readable text, title, metadata, headings, and outbound links without executing scripts or launching a browser.",
    category: "integration",
    tags: ["network", "web", "html", "read"],
    capability: "network",
    destructive: false,
    idempotent: true,
    supportedStrategies: ["direct", "queued", "parallel", "conditional"],
    resourceLockMode: "none",
    cancellable: true,
    verificationMode: "evidence_only",
    timeoutMs: 20_000,
    inputSchema: ReadWebpageInputSchema,
    isAvailable: availability,
    resource: (input) => canonicalResourceUrl(input.url, deps.getNetworkRules()),
    paths: () => [],
    summary: (input) => `Read webpage ${canonicalResourceUrl(input.url, deps.getNetworkRules())}`,
    execute: async (input, context): Promise<ToolOutcome> => {
      const rules = deps.getNetworkRules();
      const response = await deps.client.fetch({
        url: input.url,
        method: "GET",
        headers: {
          accept: "text/html,application/xhtml+xml,text/plain;q=0.9,application/json;q=0.8",
        },
        rules,
        signal: context.signal,
        bypassCache: input.bypassCache,
        cacheContext: buildCacheContext(context, deps),
        ...(deps.authorizeDestination === undefined
          ? {}
          : { authorizeDestination: (url, hop) => deps.authorizeDestination!(url, hop, context) }),
      });

      const extracted = extractWebContent(response, input.maxBytes);
      const tagged = tagUntrustedData(extracted.content, "web", extracted.finalUrl);

      const data = {
        ...extracted,
        provenance: tagged.provenance,
        redirectChain: response.redirectChain,
        resolvedAddress: response.connectedIp,
        resolvedFamily: response.connectedFamily,
        status: response.statusCode,
        wireBytes: response.wireBytes,
        decompressedBytes: response.decompressedBytes,
        fromCache: response.cached,
        durationMs: response.timings.totalMs,
        timings: response.timings,
      };

      return {
        summary: `Read webpage ${extracted.finalUrl} (${extracted.title}, ${extracted.extractionStatus}, tier=${extracted.credibilityTier}, trust=untrusted)`,
        data,
        evidence: [
          {
            kind: "external_result",
            detail: {
              finalUrl: extracted.finalUrl,
              title: extracted.title,
              extractionStatus: extracted.extractionStatus,
              credibilityTier: extracted.credibilityTier,
              resolvedAddress: response.connectedIp,
              trustLevel: "untrusted",
              retrievedAt: extracted.retrievedAt,
            },
          },
        ],
      };
    },
    verify: async (_input, outcome) => verifyNetworkOutcome(outcome),
  });

  const inspectUrlTool = defineTool({
    name: "inspect_url",
    description:
      "Inspect a remote HTTP(S) URL via HEAD request (status, headers, redirect chain, resolved IP metadata, source credibility) without downloading the response body.",
    category: "integration",
    tags: ["network", "head", "inspect"],
    capability: "network",
    destructive: false,
    idempotent: true,
    supportedStrategies: ["direct", "queued", "parallel", "conditional"],
    resourceLockMode: "none",
    cancellable: true,
    verificationMode: "evidence_only",
    timeoutMs: 12_000,
    inputSchema: InspectUrlInputSchema,
    isAvailable: availability,
    resource: (input) => canonicalResourceUrl(input.url, deps.getNetworkRules()),
    paths: () => [],
    summary: (input) => `Inspect URL headers ${canonicalResourceUrl(input.url, deps.getNetworkRules())}`,
    execute: async (input, context): Promise<ToolOutcome> => {
      const rules = deps.getNetworkRules();
      const response = await deps.client.fetch({
        url: input.url,
        method: "HEAD",
        rules,
        signal: context.signal,
        bypassCache: input.bypassCache,
        cacheContext: buildCacheContext(context, deps),
        allowAnyMimeForHead: true,
        ...(deps.authorizeDestination === undefined
          ? {}
          : { authorizeDestination: (url, hop) => deps.authorizeDestination!(url, hop, context) }),
      });

      const credibility = assessSourceCredibility(response.finalUrl);
      const headerSubset = selectResponseHeaders(response.headers);
      const headerSummary = Object.entries(headerSubset)
        .map(([k, v]) => `${k}: ${v}`)
        .join("; ");
      const tagged = tagUntrustedData(headerSummary, "web", response.finalUrl);

      const data = {
        requestedUrl: response.requestedUrl,
        finalUrl: response.finalUrl,
        resolvedAddress: response.connectedIp,
        resolvedFamily: response.connectedFamily,
        status: response.statusCode,
        statusText: response.statusMessage,
        contentType: response.contentType,
        headers: headerSubset,
        redirectChain: response.redirectChain,
        fromCache: response.cached,
        durationMs: response.timings.totalMs,
        timings: response.timings,
        retrievedAt: response.retrievedAt,
        sourceOrigin: new URL(response.finalUrl).origin,
        credibilityTier: credibility.tier,
        credibilityReason: credibility.reason,
        trustLevel: "untrusted" as const,
        flaggedSignals: tagged.provenance.flaggedSignals,
        provenance: tagged.provenance,
      };

      return {
        summary: `HEAD ${response.finalUrl} -> ${response.statusCode} ${response.statusMessage} (${response.contentType || "unknown"}, resolved=${response.connectedIp}, redirects=${response.redirectChain.length})`,
        data,
        evidence: [
          {
            kind: "external_result",
            detail: {
              finalUrl: response.finalUrl,
              status: response.statusCode,
              resolvedAddress: response.connectedIp,
              redirects: response.redirectChain.length,
              trustLevel: "untrusted",
              retrievedAt: response.retrievedAt,
            },
          },
        ],
      };
    },
    verify: async (_input, outcome) => verifyNetworkOutcome(outcome),
  });

  const webSearchTool = defineTool({
    name: "web_search",
    description:
      "Search the public web via configured Google Search Grounding and return attributed result URLs, titles, snippets, and credibility tiers.",
    category: "integration",
    tags: ["network", "search", "web", "grounding"],
    capability: "network",
    destructive: false,
    idempotent: true,
    supportedStrategies: ["direct", "queued", "parallel", "conditional"],
    resourceLockMode: "none",
    cancellable: true,
    verificationMode: "evidence_only",
    timeoutMs: 20_000,
    inputSchema: WebSearchInputSchema,
    isAvailable: () => {
      const net = availability();
      if (!net.available) return net;
      return deps.searchProvider.isAvailable();
    },
    resource: () => `web_search:${deps.searchProvider.name}`,
    paths: () => [],
    summary: (input) => `Web search: ${input.query.slice(0, 80)}`,
    execute: async (input, context): Promise<ToolOutcome> => {
      const signal = findSensitiveOutboundSignal(input.query);
      if (signal !== undefined) {
        throw new AelvoError(
          "TOOL_DENIED",
          `Refused outbound search query due to secret/credential pattern: ${signal}`,
        );
      }

      const result = await deps.searchProvider.search(input.query, {
        maxResults: input.maxResults,
        signal: context.signal,
        ...(context.origin === undefined ? {} : { origin: context.origin }),
      });

      const lines = result.results.map(
        (item, index) => `${index + 1}. [${item.title}](${item.url}) (tier=${item.credibilityTier}) — ${item.snippet}`,
      );
      const rawOutput = [
        result.summary !== undefined ? `Summary:\n${result.summary}` : "",
        lines.length > 0 ? `Sources:\n${lines.join("\n")}` : result.notice,
      ]
        .filter((part) => part.length > 0)
        .join("\n\n");

      const bounded = truncateUtf8Safe(rawOutput, HARD_MAX_TOOL_OUTPUT_BYTES);
      const tagged = tagUntrustedData(bounded.text, "web", `search:${result.provider}`);

      return {
        summary: `Web search via ${result.provider} returned ${result.results.length} attributed source(s) (trust=untrusted)`,
        data: {
          ...result,
          formattedOutput: bounded.text,
          provenance: tagged.provenance,
        },
        evidence: [
          {
            kind: "search_results",
            detail: {
              provider: result.provider,
              resultCount: result.results.length,
              searchQueries: result.searchQueries,
              trustLevel: "untrusted",
              retrievedAt: result.retrievedAt,
            },
          },
        ],
      };
    },
    verify: async (_input, outcome) => verifyNetworkOutcome(outcome),
  });

  return [fetchUrlTool, readWebpageTool, inspectUrlTool, webSearchTool];
}
