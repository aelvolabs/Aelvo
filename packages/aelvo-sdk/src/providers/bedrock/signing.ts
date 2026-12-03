import { createHash, createHmac } from "node:crypto";

export interface AwsSigV4SignParams {
  readonly method: string;
  readonly url: URL;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
  readonly region: string;
  readonly service: string;
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken?: string;
  readonly now?: Date;
}

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Uint8Array, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function formatAmzDate(date: Date): { readonly amzDate: string; readonly dateStamp: string } {
  const iso = date.toISOString().replace(/[:-]|\.\d{3}/g, "");
  return {
    amzDate: iso,
    dateStamp: iso.slice(0, 8),
  };
}

function encodeRfc3986(str: string): string {
  return encodeURIComponent(str).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function buildCanonicalUri(pathname: string, doubleEncode: boolean): string {
  if (pathname === "" || pathname === "/") return "/";
  const segments = pathname.split("/");
  return segments
    .map((seg) => (doubleEncode ? encodeRfc3986(seg) : encodeRfc3986(decodeURIComponent(seg))))
    .join("/");
}

function buildCanonicalQueryString(searchParams: URLSearchParams): string {
  const pairs: Array<[string, string]> = [];
  for (const [k, v] of searchParams.entries()) {
    pairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
  }
  pairs.sort((a, b) => (a[0] === b[0] ? (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) : a[0] < b[0] ? -1 : 1));
  return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

/**
 * Signs an HTTP request using AWS Signature Version 4 (AWS4-HMAC-SHA256).
 * Uses Node.js built-in crypto primitives with zero external dependencies.
 */
export function signAwsSigV4Request(params: AwsSigV4SignParams): Readonly<Record<string, string>> {
  const now = params.now ?? new Date();
  const { amzDate, dateStamp } = formatAmzDate(now);
  const payloadHash = sha256Hex(params.body ?? "");

  const normalizedHeaders: Record<string, string> = {};
  for (const [k, v] of Object.entries(params.headers ?? {})) {
    normalizedHeaders[k.toLowerCase()] = v.trim().replace(/\s+/g, " ");
  }
  normalizedHeaders["host"] = params.url.host;
  normalizedHeaders["x-amz-date"] = amzDate;
  normalizedHeaders["x-amz-content-sha256"] = payloadHash;
  if (params.sessionToken !== undefined && params.sessionToken.length > 0) {
    normalizedHeaders["x-amz-security-token"] = params.sessionToken;
  }

  const headerKeys = Object.keys(normalizedHeaders).sort();
  const canonicalHeaders = headerKeys.map((k) => `${k}:${normalizedHeaders[k]}\n`).join("");
  const signedHeaders = headerKeys.join(";");

  const canonicalUri = buildCanonicalUri(params.url.pathname, params.service !== "s3");
  const canonicalQuery = buildCanonicalQueryString(params.url.searchParams);

  const canonicalRequest = [
    params.method.toUpperCase(),
    canonicalUri,
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const credentialScope = `${dateStamp}/${params.region}/${params.service}/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = hmacSha256(`AWS4${params.secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, params.region);
  const kService = hmacSha256(kRegion, params.service);
  const kSigning = hmacSha256(kService, "aws4_request");
  const signature = createHmac("sha256", kSigning).update(stringToSign, "utf8").digest("hex");

  const authorization =
    `AWS4-HMAC-SHA256 Credential=${params.accessKeyId}/${credentialScope}, ` +
    `SignedHeaders=${signedHeaders}, Signature=${signature}`;

  return {
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
    ...(params.sessionToken !== undefined && params.sessionToken.length > 0
      ? { "x-amz-security-token": params.sessionToken }
      : {}),
    authorization,
  };
}
