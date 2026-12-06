import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { AelvoApplication } from "../../src/app.js";
import {
  createStdioWorkerTransport,
  NativeWorkerBridge,
  resolveNativeWorkerBinary,
} from "../../src/native/bridge.js";
import { silentLogger } from "../../src/observability/logger.js";
import { MemoryCredentialBackend } from "../../src/security/credentials/backends.js";
import { PolicyService } from "../../src/security/policies/policy.js";
import { SandboxBridge } from "../../src/security/sandbox/index.js";
import { testConfig } from "./helpers.js";

const tempDirs: string[] = [];
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore Windows WAL lock
    }
  }
});

describe("M17 Integration Fix — NativeWorkerBridge ensureStarted & Intelligence Config Persistence", () => {
  it("deduplicates concurrent NativeWorkerBridge.ensureStarted() calls into a single transport", async () => {
    let spawned = 0;
    const dir = makeTempDir("aelvo-nw-dedupe-");
    const policy = new PolicyService({
      workspaceRoot: dir,
      protectedPaths: [],
      autonomy: "balanced",
      allowProcessExec: false,
      allowNetwork: false,
    });
    const bin = resolveNativeWorkerBinary();
    expect(bin).toBeTruthy();
    const bridge = new NativeWorkerBridge({
      sandbox: new SandboxBridge(dir),
      policy,
      createTransport: async () => {
        spawned += 1;
        return createStdioWorkerTransport(bin!);
      },
    });

    await Promise.all([bridge.ensureStarted(), bridge.ensureStarted(), bridge.ensureStarted()]);
    expect(spawned).toBe(1);
    expect(bridge.getState()).toBe("ready");
    await bridge.stop();
  });

  it("persists provider endpoints, credentials in OS store (never JSON), and model roles across restart", async () => {
    const root = makeTempDir("aelvo-intel-persist-");
    const ws = join(root, "ws");
    const dataDir = join(root, "data");
    const backend = new MemoryCredentialBackend();

    const app1 = await AelvoApplication.create({
      config: testConfig(ws, dataDir),
      logger: silentLogger,
      credentialBackend: backend,
    });
    try {
      await app1.intelligence.configureProvider("ollama", {
        enabled: true,
        baseUrl: "http://127.0.0.1:11434",
        allowInsecureLocalHttp: true,
      });
      await app1.intelligence.setProviderCredential("openai", { apiKey: "sk-test-secret-value-123456" });
      await app1.intelligence.setRoleBinding("voice", {
        providerId: "google",
        modelId: "models/gemini-2.5-flash-native-audio-latest",
      });
      await app1.intelligence.setRoleBinding("local", {
        providerId: "ollama",
        modelId: "qwen2.5:7b",
      });
      await app1.refreshProviderGateway();

      // Verify JSON config does NOT contain any secret
      const cfgPath = join(dataDir, "intelligence-config.json");
      expect(existsSync(cfgPath)).toBe(true);
      const rawCfg = readFileSync(cfgPath, "utf8");
      expect(rawCfg).not.toContain("sk-test-secret-value-123456");

      // Missing Live model error when cleared
      app1.voice.setDefaultModel(undefined);
      await expect(app1.voice.start({ enableNativeAudio: false })).rejects.toThrow(/No native Live voice model/i);
    } finally {
      app1.close();
    }

    // Restart application with same dataDir and credential backend
    const app2 = await AelvoApplication.create({
      config: testConfig(ws, dataDir),
      logger: silentLogger,
      credentialBackend: backend,
    });
    try {
      expect(app2.intelligence.providerConfig.providers.ollama?.enabled).toBe(true);
      expect(app2.intelligence.providerConfig.providers.ollama?.baseUrl).toBe("http://127.0.0.1:11434");
      expect(app2.intelligence.providerConfig.roles.voice.modelId).toBe(
        "models/gemini-2.5-flash-native-audio-latest",
      );
      expect(app2.intelligence.providerConfig.roles.local.modelId).toBe("qwen2.5:7b");
      expect(app2.voice.getDefaultModel()).toBe("models/gemini-2.5-flash-native-audio-latest");

      const summaries = await app2.intelligence.listProviderSummaries();
      const openai = summaries.find((s) => s.providerId === "openai");
      expect(openai?.credentialConfigured).toBe(true);
    } finally {
      app2.close();
    }
  });
});
