import type { RequestOrigin } from "../../shared/contracts/index.js";

export type NetworkMethod = "GET" | "HEAD";

export type AddressCategory =
  | "public"
  | "loopback"
  | "private"
  | "link_local"
  | "cgnat"
  | "unspecified"
  | "multicast"
  | "reserved"
  | "metadata"
  | "documentation"
  | "benchmark"
  | "ula"
  | "invalid";

export interface AddressClassification {
  input: string;
  canonicalIp: string;
  family: 4 | 6 | 0;
  mappedIpv4?: string;
  allowed: boolean;
  category: AddressCategory;
  reason?: string;
}

export interface ValidatedUrl {
  raw: string;
  href: string;
  normalizedUrl: string;
  protocol: "http:" | "https:";
  hostname: string;
  port: number;
  origin: string;
  pathnameAndSearch: string;
  isIpLiteral: boolean;
}

export interface NetworkPolicyRules {
  allowPlainHttp?: boolean;
  allowedPorts?: readonly number[];
  allowedDomains?: readonly string[];
  blockedDomains?: readonly string[];
  maxUrlLength?: number;
  maxRedirects?: number;
  maxRequestBytes?: number;
  maxResponseBytes?: number;
  maxDecompressedBytes?: number;
  maxHeaderBytes?: number;
  connectTimeoutMs?: number;
  timeoutMs?: number;
  allowTestTargets?: boolean;
}

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
  classification: AddressClassification;
}

export interface DnsResolutionResult {
  hostname: string;
  addresses: ResolvedAddress[];
  durationMs: number;
}

export interface DnsResolver {
  lookupAll(hostname: string, signal?: AbortSignal): Promise<Array<{ address: string; family: 4 | 6 }>>;
}

export interface TransportRequest {
  url: ValidatedUrl;
  method: NetworkMethod | "POST" | "DELETE";
  pinnedAddress: ResolvedAddress;
  headers: Record<string, string>;
  body?: string | Buffer;
  connectTimeoutMs: number;
  timeoutMs: number;
  maxHeaderBytes: number;
  maxResponseBytes: number;
  maxDecompressedBytes: number;
  signal: AbortSignal;
}

export interface TransportResponse {
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string>;
  contentType: string;
  contentEncoding: string;
  connectedIp: string;
  connectedFamily: 4 | 6;
  bodyBuffer: Buffer;
  wireBytes: number;
  decompressedBytes: number;
  truncated: boolean;
  ttfbMs: number;
  totalMs: number;
}

export interface NetworkTransport {
  execute(request: TransportRequest): Promise<TransportResponse>;
}

export interface RedirectHop {
  from: string;
  to: string;
  statusCode: number;
}

export interface HttpResponseData {
  statusCode: number;
  statusMessage: string;
  headers: Record<string, string>;
  requestedUrl: string;
  finalUrl: string;
  redirectChain: RedirectHop[];
  connectedIp: string;
  connectedFamily: 4 | 6;
  contentType: string;
  bodyBuffer: Buffer;
  wireBytes: number;
  decompressedBytes: number;
  truncated: boolean;
  retrievedAt: string;
  timings: {
    dnsMs: number;
    ttfbMs: number;
    totalMs: number;
  };
  cached: boolean;
}

export interface ExtractedLink {
  text: string;
  url: string;
}

export interface ExtractedWebContent {
  url: string;
  finalUrl: string;
  canonicalUrl?: string;
  title: string;
  description: string;
  author?: string;
  publishedAt?: string;
  headings: string[];
  content: string;
  links: ExtractedLink[];
  contentType: string;
  contentLength: number;
  truncated: boolean;
  retrievedAt: string;
  extractionStatus: "extracted" | "plain_text" | "json_text" | "metadata_only" | "unsupported";
  sourceOrigin: string;
  credibilityTier: 1 | 2 | 3 | 4;
  credibilityReason: string;
  trustLevel: "untrusted";
  flaggedSignals: string[];
}

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
  domain: string;
  credibilityTier: 1 | 2 | 3 | 4;
  credibilityReason: string;
  source: "google_search_grounding" | "search_provider";
}

export interface WebSearchResult {
  query: string;
  provider: string;
  available: boolean;
  summary?: string;
  results: SearchResultItem[];
  searchQueries: string[];
  retrievedAt: string;
  trustLevel: "untrusted";
  flaggedSignals: string[];
  notice: string;
}

export interface SearchProviderOptions {
  maxResults: number;
  signal: AbortSignal;
  origin?: RequestOrigin;
}

export interface SearchProvider {
  readonly name: string;
  isAvailable(): { available: boolean; reason?: string };
  search(query: string, options: SearchProviderOptions): Promise<WebSearchResult>;
}
