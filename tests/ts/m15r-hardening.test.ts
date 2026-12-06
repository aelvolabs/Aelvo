import { createSign, generateKeyPairSync, type KeyObject } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AelvoApplication } from "../../src/app.js";
import { silentLogger } from "../../src/observability/logger.js";
import { createPkceAuthorizationRequest, OAuthPkceClient } from "../../src/productivity/accounts.js";
import { REMINDER_ACTION } from "../../src/productivity/reminders.js";
import { IdTokenVerifier } from "../../src/productivity/oidc.js";
import {
  oauthAccessCredentialName,
  oauthRefreshCredentialName,
  OAuthTokenStore,
} from "../../src/productivity/token-store.js";
import { MemoryCredentialBackend } from "../../src/security/credentials/backends.js";
import type { CredentialBackend } from "../../src/security/credentials/backends.js";
import { testConfig } from "./helpers.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop()!;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}

// ---------------------------------------------------------------- JWT helpers

function base64Json(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function signJwt(
  payload: Record<string, unknown>,
  key: KeyObject,
  header: Record<string, unknown> = { alg: "RS256", kid: "key-1", typ: "JWT" },
): string {
  const head = base64Json(header);
  const body = base64Json(payload);
  const signer = createSign("RSA-SHA256");
  signer.update(`${head}.${body}`);
  signer.end();
  return `${head}.${body}.${signer.sign(key).toString("base64url")}`;
}

function rsaKey(kid: string): { privateKey: KeyObject; jwk: Record<string, unknown> } {
  const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const jwk = publicKey.export({ format: "jwk" }) as Record<string, unknown>;
  return { privateKey, jwk: { ...jwk, kid, use: "sig", alg: "RS256" } };
}

const ISSUER = "https://accounts.google.com";
const AUDIENCE = "client-abc";

function verifierWith(
  jwk: Record<string, unknown>,
  options: { readonly fetchCount?: { value: number }; readonly jwks?: () => Record<string, unknown> } = {},
): IdTokenVerifier {
  const counter = options.fetchCount ?? { value: 0 };
  return new IdTokenVerifier({
    jwksUrl: "https://jwks.example.test/keys",
    issuers: [ISSUER],
    audience: AUDIENCE,
    clientId: AUDIENCE,
    minRefetchIntervalMs: 0,
    fetchFn: (async () => {
      counter.value += 1;
      const keys = options.jwks === undefined ? { keys: [jwk] } : options.jwks();
      return new Response(JSON.stringify(keys), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as unknown as typeof fetch,
  });
}

function claims(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const now = Math.floor(Date.now() / 1000);
  return {
    iss: ISSUER,
    sub: "subject-123",
    aud: AUDIENCE,
    exp: now + 600,
    iat: now - 10,
    email: "person@example.com",
    email_verified: true,
    ...overrides,
  };
}

describe("M15R-D01 — OIDC id_token verification", () => {
  it("accepts a correctly signed token and returns verified claims", async () => {
    const { privateKey, jwk } = rsaKey("key-1");
    const verifier = verifierWith(jwk);
    const verified = await verifier.verify(signJwt(claims(), privateKey));
    expect(verified.sub).toBe("subject-123");
    expect(verified.aud).toEqual([AUDIENCE]);
    expect(verified.emailVerified).toBe(true);
  });

  it("rejects tampered payloads, wrong issuers, wrong audiences and expired tokens", async () => {
    const { privateKey, jwk } = rsaKey("key-1");
    const verifier = verifierWith(jwk);
    const valid = signJwt(claims(), privateKey);
    const [head, , signature] = valid.split(".");
    const tamperedPayload = base64Json(claims({ sub: "attacker" }));
    await expect(verifier.verify(`${head}.${tamperedPayload}.${signature}`)).rejects.toThrow(
      /signature/i,
    );

    await expect(
      verifier.verify(signJwt(claims({ iss: "https://evil.example" }), privateKey)),
    ).rejects.toThrow(/issuer/i);
    await expect(
      verifier.verify(signJwt(claims({ aud: "other-client" }), privateKey)),
    ).rejects.toThrow(/audience/i);
    await expect(
      verifier.verify(signJwt(claims({ exp: Math.floor(Date.now() / 1000) - 3_600 }), privateKey)),
    ).rejects.toThrow(/expired/i);
    await expect(
      verifier.verify(signJwt(claims({ nbf: Math.floor(Date.now() / 1000) + 3_600 }), privateKey)),
    ).rejects.toThrow(/not valid yet/i);
  });

  it("rejects unapproved algorithms and token-supplied key locations", async () => {
    const { privateKey, jwk } = rsaKey("key-1");
    const verifier = verifierWith(jwk);
    const unsigned = `${base64Json({ alg: "none", kid: "key-1" })}.${base64Json(claims())}.`;
    await expect(verifier.verify(unsigned)).rejects.toThrow(/algorithm|compact/i);

    const withJku = signJwt(claims(), privateKey, {
      alg: "RS256",
      kid: "key-1",
      jku: "https://attacker.example/keys",
    });
    await expect(verifier.verify(withJku)).rejects.toThrow(/jku/i);
  });

  it("enforces nonce binding and rejects missing subjects", async () => {
    const { privateKey, jwk } = rsaKey("key-1");
    const verifier = verifierWith(jwk);
    await expect(
      verifier.verify(signJwt(claims({ nonce: "nonce-a" }), privateKey), { nonce: "nonce-b" }),
    ).rejects.toThrow(/nonce/i);
    await expect(verifier.verify(signJwt(claims({ sub: "" }), privateKey))).rejects.toThrow(
      /subject/i,
    );
  });

  it("refetches once for an unknown kid so normal key rotation works", async () => {
    const first = rsaKey("key-1");
    const rotated = rsaKey("key-2");
    let current: Record<string, unknown> = first.jwk;
    const fetchCount = { value: 0 };
    const verifier = verifierWith(first.jwk, {
      fetchCount,
      jwks: () => ({ keys: [current] }),
    });

    await verifier.verify(signJwt(claims(), first.privateKey));
    expect(fetchCount.value).toBe(1);

    current = rotated.jwk;
    const verified = await verifier.verify(signJwt(claims(), rotated.privateKey, {
      alg: "RS256",
      kid: "key-2",
    }));
    expect(verified.sub).toBe("subject-123");
    expect(fetchCount.value).toBe(2);

    // A completely unknown key still fails closed.
    const unknown = rsaKey("key-3");
    await expect(
      verifier.verify(signJwt(claims(), unknown.privateKey, { alg: "RS256", kid: "key-3" })),
    ).rejects.toThrow(/No trusted JWKS key/i);
  });

  it("rejects oversized tokens and non-HTTPS JWKS configuration", async () => {
    const { jwk } = rsaKey("key-1");
    const verifier = verifierWith(jwk);
    await expect(verifier.verify("a".repeat(20_000))).rejects.toThrow(/size limit/i);
    expect(
      () =>
        new IdTokenVerifier({
          jwksUrl: "http://insecure.example/keys",
          issuers: [ISSUER],
          audience: AUDIENCE,
        }),
    ).toThrow(/HTTPS/i);
  });

  it("M17-D07: rejects ES256 id_token when JWKS key curve is not P-256", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "secp384r1" });
    const p384Jwk = {
      ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>),
      kid: "ec-384",
      use: "sig",
    };
    expect(p384Jwk["crv"]).toBe("P-384");
    const verifier = new IdTokenVerifier({
      jwksUrl: "https://accounts.example/jwks.json",
      issuers: [ISSUER],
      audience: AUDIENCE,
      algorithms: ["ES256"],
      fetchFn: (async () =>
        new Response(JSON.stringify({ keys: [p384Jwk] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })) as typeof fetch,
    });
    const token = signJwt(claims(), privateKey, { alg: "ES256", kid: "ec-384" });
    await expect(verifier.verify(token)).rejects.toThrow(/No trusted JWKS key/i);
  });

  it("fails closed when the token endpoint returns an id_token without a verifier", async () => {
    const { privateKey, jwk } = rsaKey("key-1");
    const pkce = createPkceAuthorizationRequest({
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      clientId: AUDIENCE,
      redirectUri: "http://127.0.0.1:43211/callback",
      scopes: ["openid"],
      expectedIssuer: ISSUER,
      expectedAudience: AUDIENCE,
    });
    const server = createServer((request, response) => {
      if (request.url === "/token") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(
          JSON.stringify({
            access_token: "access-token-123456",
            id_token: signJwt(claims({ nonce: pkce.nonce }), privateKey),
            expires_in: 3600,
          }),
        );
        return;
      }
      response.writeHead(404).end();
    });
    const port = await listen(server);
    const client = new OAuthPkceClient();
    await expect(
      client.exchangeCode({
        pkce,
        returnedState: pkce.state,
        returnedRedirectUri: pkce.redirectUri,
        code: "code-1",
        tokenEndpoint: `http://127.0.0.1:${port}/token`,
        clientId: AUDIENCE,
      }),
    ).rejects.toThrow(/verifier/i);

    // With a verifier the same token is accepted and identity is proven.
    const verifiedClient = new OAuthPkceClient(fetch, { idTokenVerifier: verifierWith(jwk) });
    const result = await verifiedClient.exchangeCode({
      pkce,
      returnedState: pkce.state,
      returnedRedirectUri: pkce.redirectUri,
      code: "code-1",
      tokenEndpoint: `http://127.0.0.1:${port}/token`,
      clientId: AUDIENCE,
    });
    expect(result.idTokenClaims?.sub).toBe("subject-123");
  });
});

// ---------------------------------------------------------- rotation helpers

class ToggleFailBackend extends MemoryCredentialBackend implements CredentialBackend {
  failRefreshWrites = false;
  failAccessWrites = false;

  override async write(name: string, secret: string): Promise<void> {
    if (this.failRefreshWrites && name.endsWith(".refresh")) {
      throw new Error("credential store unavailable");
    }
    if (this.failAccessWrites && name.endsWith(".access")) {
      throw new Error("access token write unavailable");
    }
    return super.write(name, secret);
  }
}

async function createApp(backend: CredentialBackend = new MemoryCredentialBackend()): Promise<{
  app: AelvoApplication;
  workspace: string;
  dataDir: string;
  backend: CredentialBackend;
}> {
  const dir = makeTempDir("aelvo-m15r-");
  const workspace = join(dir, "workspace");
  const dataDir = join(dir, "data");
  const app = await AelvoApplication.create({
    config: testConfig(workspace, dataDir),
    logger: silentLogger,
    credentialBackend: backend,
  });
  return { app, workspace, dataDir, backend };
}

function startTokenServer(handler: (body: string, count: number) => Record<string, unknown>): Promise<{
  port: number;
  calls: string[];
}> {
  const calls: string[] = [];
  const server = createServer((request, response) => {
    let body = "";
    request.on("data", (chunk) => (body += String(chunk)));
    request.on("end", () => {
      calls.push(body);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify(handler(body, calls.length)));
    });
  });
  return listen(server).then((port) => ({ port, calls }));
}

describe("M15R-D02 — serialized refresh rotation persistence", () => {
  it("persists a rotated refresh token in secure storage and reuses it", async () => {
    const { app } = await createApp();
    try {
      const tokenServer = await startTokenServer((body, count) => {
        expect(body).toContain(count === 1 ? "refresh-token-0001" : "refresh-token-0002");
        return {
          access_token: `access-token-000${count}`,
          refresh_token: `refresh-token-000${count + 1}`,
          expires_in: 3600,
        };
      });
      app.productivity.accounts.registerAccount({
        accountId: "acct-rotation",
        provider: "google",
        displayName: "Rotation",
        credentialRef: oauthAccessCredentialName("acct-rotation"),
        scopes: ["openid"],
      });
      const store = new OAuthTokenStore(
        app.db,
        app.credentials,
        new OAuthPkceClient(),
        () => ({
          tokenEndpoint: `http://127.0.0.1:${tokenServer.port}/token`,
          clientId: AUDIENCE,
          issuer: ISSUER,
        }),
      );
      await store.save("acct-rotation", {
        accessToken: "access-token-0000",
        refreshToken: "refresh-token-0001",
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });

      const first = await store.refresh("acct-rotation");
      expect(first.rotated).toBe(true);
      expect(await app.credentials.find(oauthRefreshCredentialName("acct-rotation"))).toBe(
        "refresh-token-0002",
      );

      const second = await store.refresh("acct-rotation");
      expect(second.accessToken).toBe("access-token-0002");
      expect(await app.credentials.find(oauthRefreshCredentialName("acct-rotation"))).toBe(
        "refresh-token-0003",
      );
      expect(tokenServer.calls[1]).toContain("refresh-token-0002");
    } finally {
      app.close();
    }
  });

  it("serializes concurrent refreshes so a rotated token is never raced", async () => {
    const { app } = await createApp();
    try {
      let resolveFirst: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        resolveFirst = resolve;
      });
      let count = 0;
      const server = createServer((request, response) => {
        let body = "";
        request.on("data", (chunk) => (body += String(chunk)));
        request.on("end", async () => {
          count += 1;
          if (count === 1) await gate;
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              access_token: `access-token-${count}`,
              refresh_token: `refresh-token-${count + 1}`,
              expires_in: 3600,
            }),
          );
        });
      });
      const port = await listen(server);
      app.productivity.accounts.registerAccount({
        accountId: "acct-race",
        provider: "google",
        displayName: "Race",
        credentialRef: oauthAccessCredentialName("acct-race"),
      });
      const store = new OAuthTokenStore(app.db, app.credentials, new OAuthPkceClient(), () => ({
        tokenEndpoint: `http://127.0.0.1:${port}/token`,
        clientId: AUDIENCE,
        issuer: ISSUER,
      }));
      await store.save("acct-race", {
        accessToken: "access-token-0",
        refreshToken: "refresh-token-1",
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });

      const firstPromise = store.refresh("acct-race");
      const secondPromise = store.refresh("acct-race");
      resolveFirst?.();
      const [first, second] = await Promise.all([firstPromise, secondPromise]);
      expect(first.accessToken).not.toBe(second.accessToken);
      expect(count).toBe(2);
      expect(await app.credentials.find(oauthRefreshCredentialName("acct-race"))).toBe(
        "refresh-token-3",
      );
    } finally {
      app.close();
    }
  });

  it("discards a rotation that completes after the account was revoked", async () => {
    const { app } = await createApp();
    try {
      let release: (() => void) | undefined;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const server = createServer((request, response) => {
        request.resume();
        request.on("end", async () => {
          await gate;
          response.writeHead(200, { "content-type": "application/json" });
          response.end(
            JSON.stringify({
              access_token: "access-after-revoke",
              refresh_token: "refresh-after-revoke",
              expires_in: 3600,
            }),
          );
        });
      });
      const port = await listen(server);
      app.productivity.accounts.registerAccount({
        accountId: "acct-revoke",
        provider: "google",
        displayName: "Revoke",
        credentialRef: oauthAccessCredentialName("acct-revoke"),
      });
      const store = new OAuthTokenStore(app.db, app.credentials, new OAuthPkceClient(), () => ({
        tokenEndpoint: `http://127.0.0.1:${port}/token`,
        clientId: AUDIENCE,
        issuer: ISSUER,
      }));
      await store.save("acct-revoke", {
        accessToken: "access-before-revoke",
        refreshToken: "refresh-before-revoke",
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });

      const pending = store.refresh("acct-revoke");
      await app.productivity.accounts.revokeAccount("acct-revoke");
      release?.();
      await expect(pending).rejects.toThrow(/revoked/i);
      expect(await app.credentials.find(oauthAccessCredentialName("acct-revoke"))).toBeUndefined();
    } finally {
      app.close();
    }
  });

  it("M17-D08: reconciles rotation_generation when access-token write fails after refresh-token rotation", async () => {
    const backend = new ToggleFailBackend();
    const { app } = await createApp(backend);
    try {
      let seq = 0;
      const tokenServer = await startTokenServer(() => {
        seq += 1;
        return {
          access_token: `access-token-gen-${seq}`,
          refresh_token: `refresh-token-gen-${seq}`,
          expires_in: 3600,
        };
      });
      app.productivity.accounts.registerAccount({
        accountId: "acct-access-fail",
        provider: "google",
        displayName: "Access failure",
        credentialRef: oauthAccessCredentialName("acct-access-fail"),
      });
      const store = new OAuthTokenStore(app.db, app.credentials, new OAuthPkceClient(), () => ({
        tokenEndpoint: `http://127.0.0.1:${tokenServer.port}/token`,
        clientId: AUDIENCE,
        issuer: ISSUER,
      }));
      await store.save("acct-access-fail", {
        accessToken: "access-token-initial",
        refreshToken: "refresh-token-initial",
      });

      backend.failAccessWrites = true;
      await expect(store.refresh("acct-access-fail")).rejects.toThrow(/Access token could not be persisted/i);

      // Rotated refresh token is persisted; DB generation matches (2), and no secret is stored in SQLite.
      expect(await app.credentials.find(oauthRefreshCredentialName("acct-access-fail"))).toBe("refresh-token-gen-1");
      const row = app.db.get<{ rotation_generation: number; credential_ref: string }>(
        `SELECT rotation_generation, credential_ref FROM productivity_accounts WHERE account_id = ?`,
        ["acct-access-fail"],
      );
      expect(row?.rotation_generation).toBe(2);
      expect(row?.credential_ref).not.toContain("refresh-token-gen-1");

      // Restart recovery leaves account usable and subsequent refresh uses the rotated refresh token.
      backend.failAccessWrites = false;
      const recovery = store.recoverAfterRestart();
      expect(recovery.requiringReauthorization).toBe(0);
      const next = await store.refresh("acct-access-fail");
      expect(next.generation).toBe(3);
      expect(tokenServer.calls[1]).toContain("refresh-token-gen-1");
    } finally {
      app.close();
    }
  });

  it("requires re-authorization when the rotated token cannot be persisted", async () => {
    const backend = new ToggleFailBackend();
    const { app } = await createApp(backend);
    try {
      const tokenServer = await startTokenServer(() => ({
        access_token: "access-token-rotated",
        refresh_token: "refresh-token-rotated",
        expires_in: 3600,
      }));
      app.productivity.accounts.registerAccount({
        accountId: "acct-store-fail",
        provider: "google",
        displayName: "Store failure",
        credentialRef: oauthAccessCredentialName("acct-store-fail"),
      });
      const store = new OAuthTokenStore(app.db, app.credentials, new OAuthPkceClient(), () => ({
        tokenEndpoint: `http://127.0.0.1:${tokenServer.port}/token`,
        clientId: AUDIENCE,
        issuer: ISSUER,
      }));
      await store.save("acct-store-fail", {
        accessToken: "access-token-original",
        refreshToken: "refresh-token-original",
        accessTokenExpiresAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      backend.failRefreshWrites = true;
      await expect(store.refresh("acct-store-fail")).rejects.toThrow(/re-authorization/i);
      expect(store.inspect("acct-store-fail").rotationRequired).toBe(true);
      // The previous refresh token remains intact rather than being replaced by
      // an unpersisted value.
      expect(await app.credentials.find(oauthRefreshCredentialName("acct-store-fail"))).toBe(
        "refresh-token-original",
      );
      backend.failRefreshWrites = false;
      await expect(store.refresh("acct-store-fail")).rejects.toThrow(/re-authorization/i);
    } finally {
      app.close();
    }
  });

  it("marks unrecoverable accounts expired after a rotation failure across restart", async () => {
    const { app } = await createApp();
    try {
      app.productivity.accounts.registerAccount({
        accountId: "acct-restart",
        provider: "google",
        displayName: "Restart",
        credentialRef: oauthAccessCredentialName("acct-restart"),
        tokenExpiresAt: new Date(Date.now() - 60_000).toISOString(),
      });
      app.db.run(
        `UPDATE productivity_accounts SET rotation_required = 1 WHERE account_id = ?`,
        ["acct-restart"],
      );
      const store = new OAuthTokenStore(app.db, app.credentials, new OAuthPkceClient());
      const recovery = store.recoverAfterRestart();
      expect(recovery.requiringReauthorization).toBe(1);
      expect(app.productivity.accounts.getAccount("acct-restart")?.status).toBe("expired");
    } finally {
      app.close();
    }
  });
});

describe("M15R-D06 — reminders bound to the M08 scheduler", () => {
  it("creates exactly one deterministic objective for a task reminder", async () => {
    const { app } = await createApp();
    try {
      const reminderAt = new Date(Date.now() + 60 * 60_000).toISOString();
      const task = app.productivity.local.createTask({ title: "File the report", reminderAt });
      const result = app.reminders.syncTaskReminder(task.id);
      expect(result.action).toBe("created");

      const objective = app.objectives.requireObjective(result.objectiveId!);
      expect(objective.requirements).toContain("deterministic");
      expect(objective.allowedActions).toEqual([REMINDER_ACTION]);
      expect(objective.requiresApproval).toBe(false);
      expect(objective.trigger.kind).toBe("one_time");
      expect(app.reminders.listBindings()).toHaveLength(1);

      // Re-syncing an unchanged reminder must not create a second objective.
      expect(app.reminders.syncTaskReminder(task.id).action).toBe("unchanged");
      expect(app.objectives.listObjectives({ limit: 100 })).toHaveLength(1);
    } finally {
      app.close();
    }
  });

  it("dispatches a reminder once and never invokes a model", async () => {
    const { app } = await createApp();
    try {
      const due = new Date(Date.now() + 60_000);
      const task = app.productivity.local.createTask({
        title: "Call the dentist",
        reminderAt: due.toISOString(),
      });
      const created = app.reminders.syncTaskReminder(task.id);
      app.autonomy.start();

      const before = await app.autonomy.tick(new Date(due.getTime() - 1_000));
      expect(before.occurrencesExecuted).toBe(0);

      const after = await app.autonomy.tick(new Date(due.getTime() + 1_000));
      expect(after.occurrencesExecuted).toBe(1);

      const objective = app.objectives.requireObjective(created.objectiveId!);
      expect(objective.state).toBe("completed");
      expect(app.objectives.listOccurrences(objective.id)[0]?.state).toBe("completed");

      const notifications = app.notifications.listUnread(20);
      expect(notifications).toHaveLength(1);
      expect(notifications[0]?.category).toBe("reminder");
      expect(notifications[0]?.body).toContain("Call the dentist");

      // A second tick cannot dispatch again.
      const repeat = await app.autonomy.tick(new Date(due.getTime() + 2_000));
      expect(repeat.occurrencesExecuted).toBe(0);
      expect(app.notifications.listUnread(20)).toHaveLength(1);
    } finally {
      app.close();
    }
  });

  it("cancels the schedule when a task is completed or its reminder is removed", async () => {
    const { app } = await createApp();
    try {
      const task = app.productivity.local.createTask({
        title: "Temporary reminder",
        reminderAt: new Date(Date.now() + 3_600_000).toISOString(),
      });
      const created = app.reminders.syncTaskReminder(task.id);
      app.productivity.local.completeTask(task.id);
      expect(app.reminders.syncTaskReminder(task.id).action).toBe("cancelled");
      expect(app.objectives.requireObjective(created.objectiveId!).state).toBe("cancelled");
      expect(app.reminders.listBindings()).toHaveLength(0);
    } finally {
      app.close();
    }
  });

  it("persists reminders across restart and fires a missed occurrence once", async () => {
    const dir = makeTempDir("aelvo-m15r-restart-");
    const workspace = join(dir, "workspace");
    const dataDir = join(dir, "data");
    const config = testConfig(workspace, dataDir);
    const backend = new MemoryCredentialBackend();
    const first = await AelvoApplication.create({ config, logger: silentLogger, credentialBackend: backend });
    const due = new Date(Date.now() + 30 * 60_000);
    const task = first.productivity.local.createTask({
      title: "Restart reminder",
      reminderAt: due.toISOString(),
    });
    first.reminders.syncTaskReminder(task.id);
    first.close();

    const second = await AelvoApplication.create({ config, logger: silentLogger, credentialBackend: backend });
    try {
      second.autonomy.start();
      const early = await second.autonomy.tick(new Date(due.getTime() - 60_000));
      expect(early.occurrencesExecuted).toBe(0);
      expect(second.notifications.listUnread(20)).toHaveLength(0);

      const late = await second.autonomy.tick(new Date(due.getTime() + 60_000));
      expect(late.occurrencesExecuted).toBe(1);
      expect(second.notifications.listUnread(20)).toHaveLength(1);
    } finally {
      second.close();
    }
  });

  it("defers normal-urgency reminders during quiet hours without losing them", async () => {
    const { app } = await createApp();
    try {
      const due = new Date(Date.now() + 60_000);
      const task = app.productivity.local.createTask({
        title: "Quiet reminder",
        reminderAt: due.toISOString(),
      });
      app.reminders.syncTaskReminder(task.id);
      app.notifications.setQuietHours({ startHour: 0, endHour: 24 });
      app.autonomy.start();
      await app.autonomy.tick(new Date(due.getTime() + 1_000));
      const stored = app.notifications.listUnread(20);
      expect(stored).toHaveLength(1);
      expect(stored[0]?.delivered).toBe(false);
    } finally {
      app.close();
    }
  });

  it("keeps unsupported reminder schedules honest", async () => {
    const { app } = await createApp();
    try {
      const past = app.productivity.local.createTask({
        title: "Past reminder",
        reminderAt: new Date(Date.now() - 60_000).toISOString(),
      });
      expect(app.reminders.syncTaskReminder(past.id).action).toBe("skipped");
      expect(app.reminders.listBindings()).toHaveLength(0);
    } finally {
      app.close();
    }
  });
});

