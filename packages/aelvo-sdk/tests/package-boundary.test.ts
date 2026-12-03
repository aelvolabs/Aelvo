import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const SDK_ROOT = resolve(import.meta.dirname, "..");

function walkFiles(dir: string, ext: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkFiles(full, ext));
    } else if (entry.name.endsWith(ext)) {
      out.push(full);
    }
  }
  return out;
}

describe("Package boundaries, dependencies, and distribution cleanliness", () => {
  it("declares zero external runtime dependencies and valid public exports", () => {
    const pkg = JSON.parse(readFileSync(join(SDK_ROOT, "package.json"), "utf8")) as {
      name: string;
      type: string;
      dependencies: Record<string, string>;
      exports: Record<string, { types: string; default: string }>;
    };

    expect(pkg.name).toBe("@aelvo/sdk");
    expect(pkg.type).toBe("module");
    // Only `ws` is permitted as a runtime dependency for transport-level maxPayload & perMessageDeflate control
    expect(Object.keys(pkg.dependencies ?? {})).toEqual(["ws"]);

    for (const [subpath, target] of Object.entries(pkg.exports)) {
      expect(existsSync(resolve(SDK_ROOT, target.default)), `Missing built JS for ${subpath}`).toBe(true);
      expect(existsSync(resolve(SDK_ROOT, target.types)), `Missing built d.ts for ${subpath}`).toBe(true);
    }
  });

  it("forbids imports from AELVO application internals, Python archive, LUMAS, or provider vendor SDKs", () => {
    const srcFiles = walkFiles(join(SDK_ROOT, "src"), ".ts");
    expect(srcFiles.length).toBeGreaterThan(10);

    const forbidden = [
      /from\s+["']@google\/genai/,
      /from\s+["']openai(?:\/|["'])/,
      /from\s+["']@anthropic-ai\//,
      /src\/memory/,
      /src\/security/,
      /src\/tools/,
      /src\/storage/,
      /src\/runtime/,
      /sandbox_core/,
      /archive\//,
      /lumas\//,
    ];

    for (const file of srcFiles) {
      const content = readFileSync(file, "utf8");
      const importLines = content
        .split(/\r?\n/)
        .filter((l) => /^\s*import\b|^\s*export\b.*from\s+["']/.test(l));
      for (const line of importLines) {
        for (const pattern of forbidden) {
          expect(line, `Forbidden import in ${file}: ${line}`).not.toMatch(pattern);
        }
      }
    }
  });
});
