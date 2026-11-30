import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import {
  AuthenticationError,
  ExplicitCredentialResolver,
  InvalidConfigError,
  QuotaExhaustedError,
  RateLimitError,
  assertValidCredential,
  classifyHttpFailure,
  redactSecrets,
  unwrapNestedErrorInfo,
  validateTrustedEndpoint,
} from "../src/index.js";

describe("Errors, redaction, credentials, and trusted endpoints", () => {
  it("unwraps nested retry-wrapper errors without losing HTTP status or provider codes", () => {
    const inner = { status: 429, code: "RESOURCE_EXHAUSTED", message: "Rate limit hit" };
    const wrapper = new Error("Retryable HTTP Error", { cause: inner });
    const unwrapped = unwrapNestedErrorInfo(wrapper);
    expect(unwrapped.status).toBe(429);
    expect(unwrapped.providerErrorCode).toBe("RESOURCE_EXHAUSTED");

    const classified = classifyHttpFailure({
      providerId: "google",
      status: unwrapped.status!,
      message: unwrapped.message,
      providerErrorCode: unwrapped.providerErrorCode,
      retryAfterMs: 2500,
    });
    expect(classified).toBeInstanceOf(RateLimitError);
    expect(classified.retryable).toBe(true);
    expect(classified.retryAfterMs).toBe(2500);
  });

  it("prioritizes QuotaExhaustedError over HTTP 429 rate-limit", () => {
    const err = classifyHttpFailure({
      providerId: "openai",
      status: 429,
      message: "You exceeded your current quota (insufficient_quota)",
    });
    expect(err).toBeInstanceOf(QuotaExhaustedError);
    expect(err.retryable).toBe(false);
  });

  it("redacts secrets in error messages, JSON serialization, causes, and inspect output", () => {
    const fakeKey = "sk-proj-abcdefghijklmnopqrstuvwxyz1234";
    const googleKey = "AIzaSyDummySecretValue1234567890abcdefgh";
    const err = new AuthenticationError(`Failed with ${fakeKey} and ?key=${googleKey}`, {
      providerId: "openai",
      httpStatus: 401,
      stage: "auth",
      details: { authorization: `Bearer ${fakeKey}`, hint: "bad" },
      cause: new Error(`Upstream saw ${fakeKey}`),
      extraSecrets: [fakeKey],
    });

    expect(err.message).not.toContain(fakeKey);
    expect(err.message).not.toContain(googleKey);
    expect(JSON.stringify(err)).not.toContain(fakeKey);
    expect(inspect(err)).not.toContain(fakeKey);
    expect((err.cause as Error).message).not.toContain(fakeKey);
    expect(redactSecrets(`Authorization: Bearer ${fakeKey}`)).not.toContain(fakeKey);
  });

  it("supports credential rotation, expiration, and non-leaking inspection", async () => {
    const resolver = new ExplicitCredentialResolver({
      openai: { kind: "api_key", apiKey: "sk-secret-value-1234567890" },
    });

    const events: string[] = [];
    const unsub = resolver.onRotate((id) => {
      events.push(id);
    });

    expect(JSON.stringify(resolver)).not.toContain("sk-secret-value");
    expect(inspect(resolver)).not.toContain("sk-secret-value");

    await resolver.set("openai", { kind: "api_key", apiKey: "sk-rotated-value-987654321" });
    expect(events).toEqual(["openai"]);

    const resolved = await resolver.resolve({ providerId: "openai", operation: "generate" });
    expect(assertValidCredential(resolved, "openai", true).kind).toBe("api_key");

    await resolver.invalidate("openai");
    expect(await resolver.resolve({ providerId: "openai", operation: "generate" })).toBeUndefined();
    unsub();
  });

  it("enforces trusted cloud HTTPS vs explicit local HTTP endpoints and rejects embedded creds", async () => {
    const cloud = await validateTrustedEndpoint({ baseUrl: "https://api.openai.com/v1/" }, "openai");
    expect(cloud.baseUrl).toBe("https://api.openai.com/v1");
    expect(cloud.trustKind).toBe("cloud_https");

    const local = await validateTrustedEndpoint(
      { baseUrl: "http://127.0.0.1:11434/", allowInsecureLocalHttp: true },
      "ollama",
    );
    expect(local.trustKind).toBe("explicit_local_http");

    // Plain HTTP rejected without explicit opt-in
    await expect(
      validateTrustedEndpoint({ baseUrl: "http://api.openai.com/v1" }, "openai"),
    ).rejects.toThrowError(InvalidConfigError);

    // Embedded credentials rejected
    await expect(
      validateTrustedEndpoint({ baseUrl: "https://user:pass@api.openai.com/v1" }, "openai"),
    ).rejects.toThrowError(InvalidConfigError);
  });
});
