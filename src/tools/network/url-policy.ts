import { isIP } from "node:net";
import { AelvoError } from "../../shared/errors/index.js";
import { classifyIpAddress } from "./address-policy.js";
import type { NetworkPolicyRules, ValidatedUrl } from "./types.js";

const DEFAULT_MAX_URL_LENGTH = 2_048;
const HARD_MAX_URL_LENGTH = 4_096;

const RAW_OR_ENCODED_CONTROL_CHARS = /[\u0000-\u001f\u007f]|%(?:0[0-9a-fA-F]|1[0-9a-fA-F]|7[fF])/;

const INTERNAL_HOSTNAMES = new Set([
  "localhost",
  "localhost.localdomain",
  "ip6-localhost",
  "ip6-loopback",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
  "wpad",
]);

const INTERNAL_DOMAIN_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".localdomain",
  ".home.arpa",
  ".intranet",
  ".lan",
  ".corp",
];

const SENSITIVE_OUTBOUND_PATTERNS: Array<{ label: string; pattern: RegExp }> = [
  { label: "Google API key", pattern: /AIza[0-9A-Za-z_-]{30,}/ },
  { label: "Anthropic/OpenAI secret key", pattern: /\bsk-(?:ant-)?[A-Za-z0-9_-]{16,}\b/ },
  { label: "AWS access key", pattern: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: "GitHub token", pattern: /\b(?:gh[pous]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { label: "Bearer/Basic token", pattern: /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/-]{12,}/i },
  { label: "Private key material", pattern: /BEGIN [A-Z0-9 ]*PRIVATE KEY/i },
  {
    label: "URL credential query parameter",
    pattern: /[?&;](?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|password|secret|token)=[^&#\s]{8,}/i,
  },
];

/** Detect whether outbound URL/query text attempts to exfiltrate local secret shapes. */
export function findSensitiveOutboundSignal(text: string): string | undefined {
  for (const item of SENSITIVE_OUTBOUND_PATTERNS) {
    if (item.pattern.test(text)) return item.label;
  }
  return undefined;
}

/** Exact host or subdomain pattern match (`example.com`, `*.example.com`). */
export function matchDomainPattern(hostname: string, pattern: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  const clean = pattern.trim().toLowerCase().replace(/\.+$/, "");
  if (clean.length === 0) return false;
  if (clean.startsWith("*.")) {
    const suffix = clean.slice(1); // `.example.com`
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === clean || host.endsWith(`.${clean}`);
}

/** Extract authority before path/query/fragment from a raw HTTP(S) URL for ambiguous literal checks. */
function extractRawAuthorityHost(raw: string): string {
  const schemeEnd = raw.indexOf("://");
  if (schemeEnd === -1) return "";
  const rest = raw.slice(schemeEnd + 3);
  const authEnd = rest.search(/[/?#]/);
  const authority = authEnd === -1 ? rest : rest.slice(0, authEnd);
  const atIdx = authority.lastIndexOf("@");
  const hostPort = atIdx === -1 ? authority : authority.slice(atIdx + 1);
  if (hostPort.startsWith("[")) {
    const close = hostPort.indexOf("]");
    return close === -1 ? hostPort : hostPort.slice(0, close + 1);
  }
  const colon = hostPort.indexOf(":");
  return colon === -1 ? hostPort : hostPort.slice(0, colon);
}

/** Catch decimal integer, hex (`0x7f000001`), octal (`0177.0.0.1`), and short IPv4 (`127.1`) tricks. */
function isAmbiguousNumericHost(rawHost: string): boolean {
  if (rawHost.length === 0) return false;
  if (/^\d+$/.test(rawHost)) return true; // Decimal integer IP e.g. 2130706433
  if (/^0x[0-9a-fA-F]+$/i.test(rawHost)) return true; // Hex integer IP
  const labels = rawHost.split(".");
  if (labels.length >= 2 && labels.length <= 4 && labels.every((l) => /^(?:0x[0-9a-fA-F]+|0[0-7]+|\d+)$/i.test(l))) {
    if (labels.length < 4) return true; // Shortened IPv4 e.g. 127.1 or 10.0.1
    if (labels.some((l) => (l.length > 1 && l.startsWith("0")) || /^0x/i.test(l))) {
      return true; // Octal or hex octet e.g. 0177.0.0.1
    }
  }
  return false;
}

/** Strictly parse and validate a candidate URL against AELVO network policy rules. */
export function validateNetworkUrl(rawInput: string, rules: NetworkPolicyRules = {}): ValidatedUrl {
  if (typeof rawInput !== "string") {
    throw new AelvoError("TOOL_INPUT_INVALID", "URL must be a string");
  }
  const raw = rawInput.trim();
  const maxLen = Math.min(HARD_MAX_URL_LENGTH, Math.max(128, rules.maxUrlLength ?? DEFAULT_MAX_URL_LENGTH));
  if (raw.length === 0) {
    throw new AelvoError("TOOL_INPUT_INVALID", "URL cannot be empty");
  }
  if (raw.length > maxLen) {
    throw new AelvoError("TOOL_INPUT_INVALID", `URL exceeds maximum allowed length (${maxLen} characters)`);
  }
  if (RAW_OR_ENCODED_CONTROL_CHARS.test(raw)) {
    throw new AelvoError("TOOL_INPUT_INVALID", "URL contains raw or encoded control characters");
  }
  if (/\s/.test(raw)) {
    throw new AelvoError("TOOL_INPUT_INVALID", "URL cannot contain unencoded whitespace characters");
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AelvoError("TOOL_INPUT_INVALID", `Malformed URL: "${rawInput}"`);
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new AelvoError("TOOL_DENIED", `Unsupported URL scheme "${parsed.protocol}"; only HTTPS (or policy-enabled HTTP) is allowed`);
  }
  if (parsed.protocol === "http:" && rules.allowPlainHttp !== true) {
    throw new AelvoError("TOOL_DENIED", "Plain HTTP is disabled by policy; use HTTPS or enable allowPlainHttp explicitly");
  }

  if (parsed.username.length > 0 || parsed.password.length > 0) {
    throw new AelvoError("TOOL_DENIED", "URLs with embedded credentials are not permitted");
  }
  const authorityCheck = raw.slice(parsed.protocol.length + 2).split(/[/?#]/)[0] ?? "";
  if (authorityCheck.includes("@")) {
    throw new AelvoError("TOOL_DENIED", "URL authority may not contain embedded userinfo (@)");
  }

  const rawHost = extractRawAuthorityHost(raw);
  if (rawHost.includes("%") && !rawHost.startsWith("[")) {
    throw new AelvoError("TOOL_INPUT_INVALID", "Percent-encoded hostnames are rejected");
  }
  if (isAmbiguousNumericHost(rawHost)) {
    throw new AelvoError("TOOL_DENIED", `Ambiguous numeric/octal/hex IP representation rejected: "${rawHost}"`);
  }

  const hostname = parsed.hostname.toLowerCase();
  if (hostname.length === 0) {
    throw new AelvoError("TOOL_INPUT_INVALID", "URL must specify a valid hostname");
  }
  if (hostname.endsWith(".")) {
    throw new AelvoError("TOOL_DENIED", "Trailing-dot FQDN notation is rejected");
  }

  const defaultPort = parsed.protocol === "https:" ? 443 : 80;
  const port = parsed.port.length === 0 ? defaultPort : Number(parsed.port);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new AelvoError("TOOL_INPUT_INVALID", `Invalid TCP port in URL: "${parsed.port}"`);
  }

  const allowedPorts = rules.allowedPorts ?? (rules.allowPlainHttp === true ? [443, 80] : [443]);
  if (!allowedPorts.includes(port)) {
    throw new AelvoError("TOOL_DENIED", `Port ${port} is not permitted by network policy (allowed: ${allowedPorts.join(", ")})`);
  }

  if (INTERNAL_HOSTNAMES.has(hostname) || INTERNAL_DOMAIN_SUFFIXES.some((s) => hostname.endsWith(s))) {
    throw new AelvoError("TOOL_DENIED", `Internal or special-use hostname "${hostname}" is denied`);
  }

  const unwrappedHost = hostname.startsWith("[") && hostname.endsWith("]") ? hostname.slice(1, -1) : hostname;
  const isIpLiteral = isIP(unwrappedHost) !== 0;
  if (isIpLiteral) {
    const ipCheck = classifyIpAddress(unwrappedHost);
    if (!ipCheck.allowed && rules.allowTestTargets !== true) {
      throw new AelvoError("TOOL_DENIED", ipCheck.reason ?? `IP destination "${unwrappedHost}" is denied by SSRF policy`);
    }
  }

  if (rules.blockedDomains !== undefined && rules.blockedDomains.some((pat) => matchDomainPattern(hostname, pat))) {
    throw new AelvoError("TOOL_DENIED", `Destination domain "${hostname}" is explicitly blocked by policy`);
  }
  if (
    rules.allowedDomains !== undefined &&
    rules.allowedDomains.length > 0 &&
    !rules.allowedDomains.some((pat) => matchDomainPattern(hostname, pat))
  ) {
    throw new AelvoError("TOOL_DENIED", `Destination domain "${hostname}" is not in allowedDomains policy`);
  }

  // Strip fragment cleanly for canonical request & cache normalization.
  const withoutFragment = new URL(parsed.href);
  withoutFragment.hash = "";
  const normalizedUrl = withoutFragment.href;

  const sensitiveSignal = findSensitiveOutboundSignal(normalizedUrl);
  if (sensitiveSignal !== undefined) {
    throw new AelvoError(
      "TOOL_DENIED",
      `Outbound URL blocked: detected potential sensitive secret leakage (${sensitiveSignal})`,
    );
  }

  return {
    raw: rawInput,
    href: parsed.href,
    normalizedUrl,
    protocol: parsed.protocol,
    hostname: unwrappedHost,
    port,
    origin: parsed.origin,
    pathnameAndSearch: `${parsed.pathname}${parsed.search}`,
    isIpLiteral,
  };
}
