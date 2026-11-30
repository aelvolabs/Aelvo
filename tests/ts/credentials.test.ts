import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AelvoApplication } from "../../src/app.js";
import { openDatabase, migrate } from "../../src/storage/db.js";
import { MemoryCredentialBackend, type CredentialBackend } from "../../src/security/credentials/backends.js";
import { CredentialService } from "../../src/security/credentials/service.js";
import {
  GOOGLE_API_KEY_CREDENTIAL,
  resolveGoogleApiKey,
} from "../../src/security/credentials/provider.js";
import { validateCredentialSecret } from "../../src/security/credentials/validation.js";
import { silentLogger } from "../../src/observability/logger.js";
import { testConfig } from "./helpers.js";

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length > 0) await cleanups.pop()?.();
});

const VALID_GOOGLE_KEY = `AIza${"a".repeat(35)}`;
const SECOND_GOOGLE_KEY = `AIza${"b".repeat(35)}`;
const VALID_NEW_GOOGLE_KEY = `AQ.${"c".repeat(50)}`;

function googleKey(character: string): string {
  return `AIza${character.repeat(35)}`;
}

async function credentialService(): Promise<{
  db: ReturnType<typeof openDatabase>;
  service: CredentialService;
  backend: MemoryCredentialBackend;
}> {
  const root = mkdtempSync(join(tmpdir(), "aelvo-credentials-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const db = openDatabase(join(root, "credentials.db"));
  migrate(db);
  cleanups.push(() => db.close());
  const backend = new MemoryCredentialBackend();
  return { db, service: new CredentialService(db, backend), backend };
}

describe("credential validation", () => {
  it("accepts a well-shaped Google key and rejects empty, whitespace, placeholder and malformed keys", () => {
    expect(validateCredentialSecret(VALID_GOOGLE_KEY, GOOGLE_API_KEY_CREDENTIAL).valid).toBe(true);
    expect(validateCredentialSecret("", GOOGLE_API_KEY_CREDENTIAL).valid).toBe(false);
    expect(validateCredentialSecret("has whitespace-key", "service.token").valid).toBe(false);
    expect(validateCredentialSecret("your-api-key-placeholder", "service.token").valid).toBe(false);
    expect(validateCredentialSecret("not-a-google-key-123", GOOGLE_API_KEY_CREDENTIAL).valid).toBe(false);
  });
});

describe("credential lifecycle", () => {
  it("stores, resolves, updates and deletes a credential without exposing the value in metadata", async () => {
    const { service, backend } = await credentialService();
    const created = await service.set(GOOGLE_API_KEY_CREDENTIAL, VALID_GOOGLE_KEY, { label: "Google" });
    expect(created.hint).toBe("****aaaa");
    expect(created.hint).not.toContain(VALID_GOOGLE_KEY);
    expect(created.valid).toBe(true);
    expect(service.list()).toHaveLength(1);

    expect(await service.resolve(GOOGLE_API_KEY_CREDENTIAL)).toBe(VALID_GOOGLE_KEY);
    const used = service.metadata(GOOGLE_API_KEY_CREDENTIAL);
    expect(used?.usageCount).toBe(1);
    expect(used?.lastUsedAt).not.toBeNull();

    const updated = await service.set(GOOGLE_API_KEY_CREDENTIAL, SECOND_GOOGLE_KEY);
    expect(updated.hint).toBe("****bbbb");
    expect(await service.resolve(GOOGLE_API_KEY_CREDENTIAL)).toBe(SECOND_GOOGLE_KEY);

    expect(await service.delete(GOOGLE_API_KEY_CREDENTIAL)).toBe(true);
    expect(service.metadata(GOOGLE_API_KEY_CREDENTIAL)).toBeUndefined();
    expect(await backend.read(GOOGLE_API_KEY_CREDENTIAL)).toBeUndefined();
    expect(service.list()).toEqual([]);
  });

  it("accepts current AQ authentication keys and rejects invalid names/formats", async () => {
    const { service } = await credentialService();
    await expect(service.set("../escape", VALID_GOOGLE_KEY)).rejects.toMatchObject({ code: "CREDENTIAL_INVALID" });
    await expect(service.set(GOOGLE_API_KEY_CREDENTIAL, "short")).rejects.toMatchObject({ code: "CREDENTIAL_INVALID" });
    await expect(service.set(GOOGLE_API_KEY_CREDENTIAL, "your-api-key-123456")).rejects.toMatchObject({ code: "CREDENTIAL_INVALID" });
    const newKey = await service.set(GOOGLE_API_KEY_CREDENTIAL, VALID_NEW_GOOGLE_KEY);
    expect(newKey.valid).toBe(true);
    expect(await service.resolve(GOOGLE_API_KEY_CREDENTIAL)).toBe(VALID_NEW_GOOGLE_KEY);
    await service.delete(GOOGLE_API_KEY_CREDENTIAL);

    const unavailable: CredentialBackend = {
      kind: "memory",
      available: async () => false,
      read: async () => undefined,
      write: async () => undefined,
      remove: async () => undefined,
    };
    const { db } = await credentialService();
    const blocked = new CredentialService(db, unavailable);
    await expect(blocked.set(GOOGLE_API_KEY_CREDENTIAL, VALID_GOOGLE_KEY)).rejects.toMatchObject({
      code: "CREDENTIAL_STORE_UNAVAILABLE",
    });
  });

  it("refuses expired credentials at resolution time and reports them via check", async () => {
    const { db, service } = await credentialService();
    await service.set(GOOGLE_API_KEY_CREDENTIAL, VALID_GOOGLE_KEY, {
      expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    db.run("UPDATE credential_metadata SET expires_at = ? WHERE name = ?", [
      new Date(Date.now() - 1_000).toISOString(),
      GOOGLE_API_KEY_CREDENTIAL,
    ]);
    await expect(service.resolve(GOOGLE_API_KEY_CREDENTIAL)).rejects.toMatchObject({ code: "CREDENTIAL_EXPIRED" });
    await expect(service.check(GOOGLE_API_KEY_CREDENTIAL)).resolves.toMatchObject({
      valid: false,
      reason: "Credential expired",
    });
  });

  it("imports environment credentials only when no stored credential exists", async () => {
    const { service } = await credentialService();
    const first = await service.importEnvironment(
      { GEMINI_API_KEY: VALID_GOOGLE_KEY },
      ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
      GOOGLE_API_KEY_CREDENTIAL,
    );
    expect(first.migrated).toBe(true);
    expect(await service.resolve(GOOGLE_API_KEY_CREDENTIAL)).toBe(VALID_GOOGLE_KEY);

    const second = await service.importEnvironment(
      { GEMINI_API_KEY: SECOND_GOOGLE_KEY },
      ["GEMINI_API_KEY", "GOOGLE_API_KEY"],
      GOOGLE_API_KEY_CREDENTIAL,
    );
    expect(second.migrated).toBe(false);
    expect(await service.resolve(GOOGLE_API_KEY_CREDENTIAL)).toBe(VALID_GOOGLE_KEY);
  });
});

describe("credential schema migration", () => {
  it("upgrades existing v3 metadata without losing the stored metadata row", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-credentials-v3-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const db = openDatabase(join(root, "legacy.db"));
    cleanups.push(() => db.close());
    db.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (3, '2026-01-01');
      CREATE TABLE credential_metadata (
        name TEXT PRIMARY KEY,
        backend TEXT NOT NULL,
        hint TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      INSERT INTO credential_metadata (name, backend, hint, updated_at)
      VALUES ('google.api-key', 'dpapi', '****aaaa', '2026-01-01');
    `);
    migrate(db);
    const service = new CredentialService(db, new MemoryCredentialBackend());
    const metadata = service.metadata(GOOGLE_API_KEY_CREDENTIAL);
    expect(metadata).toMatchObject({
      name: GOOGLE_API_KEY_CREDENTIAL,
      credentialType: "api_key",
      label: "",
      usageCount: 0,
      valid: true,
    });
  });
});

describe("provider credential resolution", () => {
  it("uses an explicit environment key before a stored key", async () => {
    const { service } = await credentialService();
    await service.set(GOOGLE_API_KEY_CREDENTIAL, VALID_GOOGLE_KEY);
    const envKey = googleKey("c");
    await expect(resolveGoogleApiKey(service, envKey)).resolves.toEqual({
      apiKey: envKey,
      source: "environment",
    });
    await expect(resolveGoogleApiKey(service, undefined)).resolves.toEqual({
      apiKey: VALID_GOOGLE_KEY,
      source: "store",
    });
  });

  it("continues unconfigured, with a safe reason, when an environment key is malformed", async () => {
    const { service } = await credentialService();
    const result = await resolveGoogleApiKey(service, "not-a-google-key-123");
    expect(result.source).toBe("none");
    expect(result.detail).toMatch(/invalid/i);
    expect(result.detail).not.toContain("not-a-google-key-123");
  });
});

describe("application startup integration", () => {
  it("constructs the Google gateway from the secure store when no environment key exists", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-credential-app-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const config = testConfig(join(root, "workspace"), join(root, "data"));
    config.model = "gemini-test";
    config.apiKey = undefined;

    const backend = new MemoryCredentialBackend();
    const seedDb = openDatabase(config.dbPath);
    migrate(seedDb);
    const seed = new CredentialService(seedDb, backend);
    await seed.set(GOOGLE_API_KEY_CREDENTIAL, VALID_GOOGLE_KEY);
    seedDb.close();

    const app = await AelvoApplication.create({
      config,
      logger: silentLogger,
      credentialBackend: backend,
      packageRoot: root,
    });
    cleanups.push(() => app.close());
    expect(app.providerCredentialSource).toBe("store");
    expect(app.gateway.name).toBe("google");
    expect(app.gateway.model).toBe("gemini-test");
    expect(app.state().provider).toMatchObject({
      name: "google",
      configured: true,
      credentialSource: "store",
    });
  });

  it("starts unconfigured when neither environment nor stored key exists", async () => {
    const root = mkdtempSync(join(tmpdir(), "aelvo-credential-empty-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const config = testConfig(join(root, "workspace"), join(root, "data"));
    config.model = "gemini-test";
    config.apiKey = undefined;
    const app = await AelvoApplication.create({
      config,
      logger: silentLogger,
      credentialBackend: new MemoryCredentialBackend(),
      packageRoot: root,
    });
    cleanups.push(() => app.close());
    expect(app.providerCredentialSource).toBe("none");
    expect(app.gateway.name).toBe("unconfigured");
    expect(app.state().provider).toMatchObject({ configured: false, credentialSource: "none" });
  });
});
