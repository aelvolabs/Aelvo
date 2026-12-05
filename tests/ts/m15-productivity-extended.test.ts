import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync, deflateSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { AelvoApplication } from "../../src/app.js";
import { silentLogger } from "../../src/observability/logger.js";
import { OAuthPkceClient } from "../../src/productivity/accounts.js";
import {
  inspectAttachmentContent,
  IsolatedAttachmentStore,
} from "../../src/productivity/attachments.js";
import {
  buildProductivityContext,
  formatProductivityContext,
  recallSchedulingPreference,
  rememberSchedulingPreference,
} from "../../src/productivity/context.js";
import { extractDocumentText } from "../../src/productivity/documents.js";
import { extractMeetingRequest } from "../../src/productivity/workflow.js";
import { GoogleProductivityAdapter, MicrosoftGraphAdapter } from "../../src/productivity/providers.js";
import { deriveProductivityRecommendations } from "../../src/productivity/recommendations.js";
import { ProductivityService } from "../../src/productivity/service.js";
import { SyncCursorStore, SyncCursorExpiredError, runEmailIncrementalSync } from "../../src/productivity/sync.js";
import type { DailyBriefing, EmailMessage, EmailThread } from "../../src/productivity/contracts.js";
import { MemoryCredentialBackend } from "../../src/security/credentials/backends.js";
import { testConfig } from "./helpers.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

/** Minimal ZIP writer for DOCX/XLSX fixtures (deflate, no encryption). */
function makeZip(entries: Readonly<Record<string, Buffer | string>>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;
  for (const [name, value] of Object.entries(entries)) {
    const data = typeof value === "string" ? Buffer.from(value, "utf8") : value;
    const compressed = deflateRawSync(data);
    const nameBytes = Buffer.from(name, "utf8");
    const checksum = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(checksum, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(nameBytes.length, 26);
    localParts.push(local, nameBytes, compressed);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(checksum, 16);
    central.writeUInt32LE(compressed.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(nameBytes.length, 28);
    central.writeUInt32LE(offset, 42);
    centralParts.push(central, nameBytes);

    offset += local.length + nameBytes.length + compressed.length;
  }
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(entries).length, 8);
  eocd.writeUInt16LE(Object.keys(entries).length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function makePdf(options: {
  readonly text?: string;
  readonly flate?: boolean;
  readonly encrypted?: boolean;
}): Buffer {
  const content = options.text === undefined
    ? Buffer.from("0 0 m 100 100 l S", "latin1")
    : Buffer.from(`BT /F1 12 Tf 72 720 Td (${options.text}) Tj ET`, "latin1");
  const stream = options.flate === true ? deflateSync(content) : content;
  const dictionary = `<< /Length ${stream.length}${options.flate === true ? " /Filter /FlateDecode" : ""} >>`;
  const objects = [
    "%PDF-1.4\n",
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /Contents 4 0 R >>\nendobj\n",
    `4 0 obj\n${dictionary}\nstream\n`,
    stream,
    "\nendstream\nendobj\n",
    options.encrypted === true ? "trailer\n<< /Encrypt 9 0 R >>\n" : "",
    "%%EOF\n",
  ];
  return Buffer.concat(objects.map((part) => (typeof part === "string" ? Buffer.from(part, "latin1") : part)));
}

function emailMessage(overrides: Partial<EmailMessage> = {}): EmailMessage {
  return {
    id: "m1",
    threadId: "t1",
    accountId: "acct",
    from: "alice@example.com",
    to: ["me@example.com"],
    subject: "Subject",
    snippet: "Snippet",
    receivedAt: "2026-12-07T09:00:00Z",
    unread: true,
    labels: ["INBOX"],
    attachments: [],
    untrusted: true,
    ...overrides,
  };
}

describe("M15 — OAuth refresh, rotation and revocation", () => {
  it("refreshes with rotation, rejects issuer mismatch, and revokes idempotently", async () => {
    const server = createServer((req, res) => {
      if (req.url === "/token") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            access_token: "access-rotated",
            refresh_token: "refresh-rotated",
            expires_in: 3600,
            iss: "https://accounts.google.com",
            aud: "cid-1",
          }),
        );
        return;
      }
      if (req.url === "/token-bad-issuer") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ access_token: "x", iss: "https://evil.example" }));
        return;
      }
      if (req.url === "/token-rejected") {
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_grant" }));
        return;
      }
      if (req.url === "/revoke") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const oauth = new OAuthPkceClient();
      const refreshed = await oauth.refreshAccessToken({
        tokenEndpoint: `http://127.0.0.1:${port}/token`,
        clientId: "cid-1",
        refreshToken: "refresh-original",
        expectedIssuer: "https://accounts.google.com",
        expectedAudience: "cid-1",
      });
      expect(refreshed.accessToken).toBe("access-rotated");
      expect(refreshed.rotatedRefreshToken).toBe("refresh-rotated");
      expect(refreshed.refreshToken).toBe("refresh-rotated");

      await expect(
        oauth.refreshAccessToken({
          tokenEndpoint: `http://127.0.0.1:${port}/token-bad-issuer`,
          clientId: "cid-1",
          refreshToken: "refresh-original",
          expectedIssuer: "https://accounts.google.com",
        }),
      ).rejects.toThrow(/issuer mismatch/i);

      await expect(
        oauth.refreshAccessToken({
          tokenEndpoint: `http://127.0.0.1:${port}/token-rejected`,
          clientId: "cid-1",
          refreshToken: "refresh-original",
        }),
      ).rejects.toThrow(/re-authorization required/i);

      expect(
        await oauth.revokeToken({
          revocationEndpoint: `http://127.0.0.1:${port}/revoke`,
          clientId: "cid-1",
          token: "access-rotated",
        }),
      ).toEqual({ revoked: true });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("M15 — Incremental sync cursors and provider deltas", () => {
  it("pages incrementally, reconciles deletions, and restarts once on an expired cursor", async () => {
    const dir = makeTempDir("aelvo-m15-sync-");
    const dataDir = makeTempDir("aelvo-m15-sync-data-");
    const app = await AelvoApplication.create({
      config: testConfig(dir, dataDir),
      logger: silentLogger,
      credentialBackend: new MemoryCredentialBackend(),
    });
    try {
      app.productivity.accounts.registerAccount({
        accountId: "acct",
        provider: "google",
        displayName: "Sync Account",
        credentialRef: "cred_sync",
      });
      const store = new SyncCursorStore(app.db);
      const applied: string[] = [];
      const deleted: string[] = [];
      let calls = 0;
      let expiring = false;

      const result = await runEmailIncrementalSync({
        accountId: "acct",
        cursorStore: store,
        fetchChanges: async (cursor) => {
          calls++;
          if (expiring && cursor === "c1") throw new SyncCursorExpiredError();
          if (cursor === undefined) {
            return { messages: [emailMessage({ id: "m1" })], nextCursor: "c1", more: true };
          }
          if (cursor === "c1") {
            return {
              messages: [emailMessage({ id: "m2" })],
              deletedIds: ["m0"],
              nextCursor: "c2",
              more: false,
            };
          }
          throw new Error(`unexpected cursor ${cursor}`);
        },
        applyMessages: (messages) => {
          applied.push(...messages.map((m) => m.id));
        },
        applyDeletions: (ids) => {
          deleted.push(...ids);
        },
      });

      expect(result).toMatchObject({ added: 2, deleted: 1, pages: 2, fullResync: false, cursor: "c2" });
      expect(applied).toEqual(["m1", "m2"]);
      expect(deleted).toEqual(["m0"]);
      expect(store.get("acct", "mail")?.cursor).toBe("c2");

      // Expired cursor: the first pass fails, then one clean full restart.
      applied.length = 0;
      deleted.length = 0;
      expiring = true;
      calls = 0;
      const restarted = await runEmailIncrementalSync({
        accountId: "acct",
        cursorStore: store,
        fetchChanges: async (cursor) => {
          calls++;
          if (cursor === "c2") throw new SyncCursorExpiredError("gone");
          return { messages: [emailMessage({ id: "m9" })], nextCursor: "c3", more: false };
        },
        applyMessages: (messages) => applied.push(...messages.map((m) => m.id)),
      });
      expect(restarted.fullResync).toBe(true);
      expect(restarted.added).toBe(1);
      expect(applied).toEqual(["m9"]);
      expect(calls).toBe(2);
      expect(store.get("acct", "mail")?.cursor).toBe("c3");
    } finally {
      app.close();
    }
  });

  it("reads Gmail history deltas and Microsoft Graph delta pages at the wire level", async () => {
    const server = createServer((req, res) => {
      const url = req.url ?? "/";
      if (url.startsWith("/gmail/v1/users/me/profile")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ historyId: "100" }));
        return;
      }
      if (url.startsWith("/gmail/v1/users/me/messages?")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ messages: [{ id: "g1" }] }));
        return;
      }
      if (url === "/gmail/v1/users/me/messages/g1?format=metadata") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "g1",
            threadId: "gt1",
            snippet: "Inbox one",
            labelIds: ["INBOX"],
            payload: {
              headers: [
                { name: "From", value: "alice@example.com" },
                { name: "To", value: "me@example.com" },
                { name: "Subject", value: "Hello" },
                { name: "Date", value: "2026-12-07T09:00:00Z" },
              ],
            },
          }),
        );
        return;
      }
      if (url.startsWith("/gmail/v1/users/me/history")) {
        if (url.includes("startHistoryId=999")) {
          res.writeHead(410, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "gone" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            historyId: "101",
            history: [
              { messagesAdded: [{ message: { id: "g1" } }], messagesDeleted: [{ message: { id: "g0" } }] },
            ],
          }),
        );
        return;
      }
      if (url.startsWith("/v1.0/me/mailFolders('Inbox')/messages/delta")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            value: [
              {
                id: "ms1",
                conversationId: "mt1",
                subject: "Graph mail",
                bodyPreview: "Preview",
                receivedDateTime: "2026-12-07T08:00:00Z",
                isRead: false,
                from: { emailAddress: { address: "bob@contoso.com" } },
                toRecipients: [{ emailAddress: { address: "me@contoso.com" } }],
              },
              { id: "ms0", "@removed": { reason: "deleted" } },
            ],
            "@odata.deltaLink": `http://127.0.0.1:${port}/v1.0/delta-final`,
          }),
        );
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const google = new GoogleProductivityAdapter(fetch, {
        gmail: `http://127.0.0.1:${port}/gmail/v1`,
        calendar: `http://127.0.0.1:${port}/calendar/v3`,
        drive: `http://127.0.0.1:${port}/drive/v3`,
        people: `http://127.0.0.1:${port}/people/v1`,
      });
      const first = await google.listEmailChanges!("g", "token", undefined, 5);
      expect(first.nextCursor).toBe("100");
      expect(first.messages[0]?.subject).toBe("Hello");
      expect(first.messages[0]?.from).toBe("alice@example.com");

      const delta = await google.listEmailChanges!("g", "token", "100", 5);
      expect(delta.nextCursor).toBe("101");
      expect(delta.deletedIds).toEqual(["g0"]);
      expect(delta.messages.map((m) => m.id)).toEqual(["g1"]);
      await expect(google.listEmailChanges!("g", "token", "999", 5)).rejects.toBeInstanceOf(
        SyncCursorExpiredError,
      );

      const graph = new MicrosoftGraphAdapter(fetch, `http://127.0.0.1:${port}/v1.0`);
      const graphPage = await graph.listEmailChanges!("ms", "token", undefined, 5);
      expect(graphPage.messages[0]?.subject).toBe("Graph mail");
      expect(graphPage.deletedIds).toEqual(["ms0"]);
      expect(graphPage.nextCursor).toContain("/v1.0/delta-final");
      await expect(
        graph.listEmailChanges!("ms", "token", "http://evil.example/delta", 5),
      ).rejects.toThrow(/origin mismatch/i);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("M15 — Bounded document processing", () => {
  it("extracts text, CSV, JSON, DOCX, XLSX, PDF and reports honest limitations", () => {
    expect(() =>
      extractDocumentText({ filename: "notes.txt", bytes: Buffer.from("hello\x00world") }),
    ).toThrow(/binary/i);
    expect(extractDocumentText({ filename: "notes.md", bytes: Buffer.from("# Title\nBody") }).text).toBe(
      "# Title\nBody",
    );
    const csv = extractDocumentText({ filename: "data.csv", bytes: Buffer.from("a,b\n1,2\n") });
    expect(csv.text).toBe("a\tb\n1\t2");
    expect(csv.limitations).toContain("delimited_quoting_not_interpreted");
    expect(
      extractDocumentText({ filename: "data.json", bytes: Buffer.from('{"a":1}') }).text,
    ).toBe('{\n  "a": 1\n}');
    const invalidJson = extractDocumentText({ filename: "data.json", bytes: Buffer.from("{oops") });
    expect(invalidJson.limitations).toContain("invalid_json_returned_as_text");

    const docx = makeZip({
      "word/document.xml":
        '<w:document><w:body><w:p><w:r><w:t>Project </w:t></w:r><w:r><w:t>Plan</w:t></w:r></w:p><w:p><w:r><w:t>Next step</w:t></w:r></w:p></w:body></w:document>',
    });
    const docxText = extractDocumentText({ filename: "report.docx", bytes: docx });
    expect(docxText.text).toBe("Project Plan\nNext step");
    expect(docxText.limitations).toContain("formatting_and_tables_not_preserved");

    const xlsx = makeZip({
      "xl/sharedStrings.xml": "<sst><si><t>Alpha</t></si><si><t>Beta</t></si></sst>",
      "xl/worksheets/sheet1.xml":
        '<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1"><v>42</v></c></row><row><c r="A2" t="inlineStr"><is><t>Beta</t></is></c></row></sheetData></worksheet>',
    });
    const xlsxText = extractDocumentText({ filename: "sheet.xlsx", bytes: xlsx });
    expect(xlsxText.text).toContain("A1\tAlpha");
    expect(xlsxText.text).toContain("B1\t42");
    expect(xlsxText.text).toContain("A2\tBeta");
    expect(xlsxText.limitations).toContain("formulas_not_evaluated");

    expect(
      extractDocumentText({ filename: "doc.pdf", bytes: makePdf({ text: "Hello PDF" }) }).text,
    ).toBe("Hello PDF");
    expect(
      extractDocumentText({ filename: "doc.pdf", bytes: makePdf({ text: "Compressed", flate: true }) }).text,
    ).toBe("Compressed");

    const scanned = extractDocumentText({ filename: "scan.pdf", bytes: makePdf({}) });
    expect(scanned.text).toBe("");
    expect(scanned.limitations).toContain("no_extractable_text_layer_ocr_not_implemented");

    expect(() =>
      extractDocumentText({ filename: "secret.pdf", bytes: makePdf({ text: "x", encrypted: true }) }),
    ).toThrow(/Encrypted PDF/i);

    expect(() =>
      extractDocumentText({
        filename: "macro.docx",
        bytes: makeZip({
          "word/document.xml": "<w:document/>",
          "word/vbaProject.bin": Buffer.from("macro"),
        }),
      }),
    ).toThrow(/Macro-enabled/i);
  });

  it("searches and reads Google Drive and Microsoft OneDrive documents", async () => {
    const pdf = makePdf({ text: "Drive document" });
    const server = createServer((req, res) => {
      const url = req.url ?? "/";
      if (url.startsWith("/drive/v3/files?")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            files: [
              {
                id: "doc1",
                name: "roadmap.pdf",
                mimeType: "application/pdf",
                size: pdf.length,
                modifiedTime: "2026-12-07T09:00:00Z",
              },
            ],
          }),
        );
        return;
      }
      if (url === "/drive/v3/files/doc1?fields=id,name,mimeType,size,modifiedTime") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "doc1",
            name: "roadmap.pdf",
            mimeType: "application/pdf",
            size: pdf.length,
            modifiedTime: "2026-12-07T09:00:00Z",
          }),
        );
        return;
      }
      if (url === "/drive/v3/files/doc1?alt=media") {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(pdf);
        return;
      }
      if (url.startsWith("/v1.0/me/drive/root/search")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            value: [
              {
                id: "msdoc",
                name: "onedrive.pdf",
                size: pdf.length,
                lastModifiedDateTime: "2026-12-07T09:00:00Z",
                file: { mimeType: "application/pdf" },
              },
            ],
          }),
        );
        return;
      }
      if (url.startsWith("/v1.0/me/drive/items/msdoc?$select")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "msdoc",
            name: "onedrive.pdf",
            size: pdf.length,
            lastModifiedDateTime: "2026-12-07T09:00:00Z",
            file: { mimeType: "application/pdf" },
          }),
        );
        return;
      }
      if (url === "/v1.0/me/drive/items/msdoc/content") {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(pdf);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    try {
      const google = new GoogleProductivityAdapter(fetch, {
        gmail: `http://127.0.0.1:${port}/gmail/v1`,
        calendar: `http://127.0.0.1:${port}/calendar/v3`,
        drive: `http://127.0.0.1:${port}/drive/v3`,
        people: `http://127.0.0.1:${port}/people/v1`,
      });
      const driveDocs = await google.searchDocuments!("g", "token", "roadmap", 5);
      expect(driveDocs[0]).toMatchObject({ title: "roadmap.pdf", source: "google_drive" });
      const driveDoc = await google.readDocument!("g", "token", "doc1");
      expect(driveDoc.content).toBe("Drive document");

      const graph = new MicrosoftGraphAdapter(fetch, `http://127.0.0.1:${port}/v1.0`);
      const msDocs = await graph.searchDocuments!("ms", "token", "onedrive", 5);
      expect(msDocs[0]).toMatchObject({ title: "onedrive.pdf", source: "onedrive" });
      const msDoc = await graph.readDocument!("ms", "token", "msdoc");
      expect(msDoc.content).toBe("Drive document");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("rejects zip bombs, oversized input, and malformed containers", () => {
    const bomb = makeZip({ "word/document.xml": Buffer.alloc(2 * 1024 * 1024, 0x41) });
    expect(() => extractDocumentText({ filename: "bomb.docx", bytes: bomb })).toThrow(
      /compression ratio/i,
    );
    expect(() =>
      extractDocumentText({
        filename: "large.txt",
        bytes: Buffer.alloc(1024),
        maxInputBytes: 100,
      }),
    ).toThrow(/input limit/i);
    expect(() =>
      extractDocumentText({ filename: "broken.docx", bytes: Buffer.from("PK\x03\x04broken") }),
    ).toThrow(/too small|end-of-central-directory|Malformed|central directory/i);
    expect(() =>
      extractDocumentText({ filename: "image.png", bytes: Buffer.from([0x89, 0x50, 0x4e, 0x47]) }),
    ).toThrow(/Unsupported document format/i);
  });
});

describe("M15 — Attachment content safety and isolated storage", () => {
  it("rejects executable signatures and MIME mismatches, stores safely, and cleans up", () => {
    const exe = Buffer.from("MZ\x90\x00program", "latin1");
    expect(
      inspectAttachmentContent({ filename: "report.pdf", mimeType: "application/pdf", bytes: exe }),
    ).toMatchObject({ safe: false });
    expect(
      inspectAttachmentContent({
        filename: "report.pdf",
        mimeType: "text/plain",
        bytes: makePdf({ text: "x" }),
      }).safe,
    ).toBe(false);
    expect(
      inspectAttachmentContent({
        filename: "report.pdf",
        mimeType: "application/pdf",
        bytes: makePdf({ text: "x" }),
      }).safe,
    ).toBe(true);

    const root = makeTempDir("aelvo-m15-attach-root-");
    const store = new IsolatedAttachmentStore({ rootDir: root, maxBytes: 1024 });
    expect(() =>
      store.store({
        filename: "../../report.pdf",
        mimeType: "application/pdf",
        bytes: makePdf({ text: "x" }),
      }),
    ).toThrow(/traversal|Invalid/i);
    const stored = store.store({
      filename: "report.pdf",
      mimeType: "application/pdf",
      bytes: makePdf({ text: "x" }),
    });
    expect(existsSync(stored.path)).toBe(true);
    expect(stored.filename).toBe("report.pdf");
    expect(statSync(stored.path).size).toBeGreaterThan(0);
    store.cleanup();
    expect(existsSync(stored.path)).toBe(false);

    expect(() =>
      store.store({
        filename: "tool.exe",
        bytes: Buffer.from("MZ\x90\x00", "latin1"),
      }),
    ).toThrow(/Unsafe attachment|executable/i);
    expect(() =>
      store.store({ filename: "big.pdf", mimeType: "application/pdf", bytes: Buffer.alloc(2048) }),
    ).toThrow(/byte limit/i);
  });

  it("downloads attachment bytes through Microsoft Graph into isolated storage", async () => {
    const pdf = makePdf({ text: "Attachment" });
    const server = createServer((req, res) => {
      if ((req.url ?? "").includes("/attachments/att1/$value")) {
        res.writeHead(200, {
          "content-type": "application/pdf",
          "content-disposition": 'attachment; filename="report.pdf"',
        });
        res.end(pdf);
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const dir = makeTempDir("aelvo-m15-dl-");
    const dataDir = makeTempDir("aelvo-m15-dl-data-");
    const app = await AelvoApplication.create({
      config: testConfig(dir, dataDir),
      logger: silentLogger,
      credentialBackend: new MemoryCredentialBackend(),
    });
    try {
      await app.credentials.set("cred_ms", "ms-token-123456789", { credentialType: "oauth_token" });
      const svc = new ProductivityService(app.db, app.credentials, app.paths, {
        microsoft: new MicrosoftGraphAdapter(fetch, `http://127.0.0.1:${port}/v1.0`),
      });
      svc.accounts.registerAccount({
        accountId: "ms",
        provider: "microsoft",
        displayName: "MS",
        credentialRef: "cred_ms",
      });
      const stored = await svc.downloadAttachment({
        accountId: "ms",
        messageId: "msg1",
        attachmentId: "att1",
      });
      expect(stored.filename).toBe("report.pdf");
      expect(stored.mimeType).toBe("application/pdf");
      expect(stored.sizeBytes).toBe(pdf.length);
      expect(existsSync(stored.path)).toBe(true);
      svc.close();
      expect(existsSync(stored.path)).toBe(false);
    } finally {
      app.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("M15 — Email-to-meeting workflow, verification and uncertainty", () => {
  function threadWith(bodyText: string): EmailThread {
    return {
      id: "thread-1",
      accountId: "g",
      subject: "Project sync",
      untrusted: true,
      messages: [
        emailMessage({
          id: "msg-1",
          threadId: "thread-1",
          from: "alice@example.com",
          to: ["me@example.com"],
          subject: "Project sync",
          bodyText,
        }),
      ],
    };
  }

  it("extracts a single explicit meeting window and flags ambiguity honestly", () => {
    const request = extractMeetingRequest(
      threadWith("Let us meet on 2026-12-08 at 10:00 for 30 minutes."),
      { nowIso: "2026-12-05T09:00:00Z" },
    );
    expect(request.ambiguous).toBe(false);
    expect(request.windows).toHaveLength(1);
    expect(request.windows[0]!.startMs).toBe(Date.parse("2026-12-08T10:00:00Z"));
    expect(request.durationMinutes).toBe(30);
    expect(request.participants).toContain("alice@example.com");

    const unclear = extractMeetingRequest(threadWith("Can we meet sometime next week?"), {
      nowIso: "2026-12-05T09:00:00Z",
    });
    expect(unclear.ambiguous).toBe(true);
    expect(unclear.windows).toHaveLength(0);
    expect(unclear.ambiguityReasons).toContain("no_explicit_meeting_time");

    const multiple = extractMeetingRequest(
      threadWith("Meet 2026-12-08 at 10:00 or 2026-12-09 at 14:00."),
      { nowIso: "2026-12-05T09:00:00Z" },
    );
    expect(multiple.ambiguous).toBe(true);
    expect(multiple.windows.length).toBeGreaterThan(1);
    expect(multiple.ambiguityReasons).toContain("multiple_candidate_times");
  });

  it("prepares, rejects a changed digest, creates and read-back verifies an event", async () => {
    let busy: Array<{ start: string; end: string }> = [];
    let created: Record<string, unknown> | undefined;
    let createFails = false;
    const server = createServer((req, res) => {
      const url = req.url ?? "/";
      if (url === "/gmail/v1/users/me/threads/thread-1") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "thread-1",
            subject: "Project sync",
            messages: [
              {
                id: "msg-1",
                from: "alice@example.com",
                to: ["me@example.com"],
                subject: "Project sync",
                snippet: "Schedule",
                bodyText: "Let us meet on 2026-12-08 at 10:00 for 30 minutes.",
                receivedAt: "2026-12-07T09:00:00Z",
              },
            ],
          }),
        );
        return;
      }
      if (url === "/calendar/v3/freeBusy") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ calendars: { primary: { busy } } }));
        return;
      }
      if (url === "/calendar/v3/calendars/primary/events" && req.method === "POST") {
        if (createFails) {
          created = {
            id: "evt-created",
            summary: "Meeting: Project sync",
            start: { dateTime: "2026-12-08T10:00:00Z" },
            end: { dateTime: "2026-12-08T10:30:00Z" },
          };
          res.writeHead(500, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "timeout_after_dispatch" }));
          return;
        }
        created = {
          id: "evt-created",
          summary: "Meeting: Project sync",
          start: { dateTime: "2026-12-08T10:00:00Z" },
          end: { dateTime: "2026-12-08T10:30:00Z" },
        };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(created));
        return;
      }
      if (url.startsWith("/calendar/v3/calendars/primary/events?")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ items: created ? [created] : [] }));
        return;
      }
      res.writeHead(404).end();
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;

    const dir = makeTempDir("aelvo-m15-wf-");
    const dataDir = makeTempDir("aelvo-m15-wf-data-");
    const app = await AelvoApplication.create({
      config: testConfig(dir, dataDir),
      logger: silentLogger,
      credentialBackend: new MemoryCredentialBackend(),
    });
    try {
      await app.credentials.set("cred_g", "google-token-123456789", { credentialType: "oauth_token" });
      const svc = new ProductivityService(app.db, app.credentials, app.paths, {
        google: new GoogleProductivityAdapter(fetch, {
          gmail: `http://127.0.0.1:${port}/gmail/v1`,
          calendar: `http://127.0.0.1:${port}/calendar/v3`,
          drive: `http://127.0.0.1:${port}/drive/v3`,
          people: `http://127.0.0.1:${port}/people/v1`,
        }),
      });
      svc.accounts.registerAccount({
        accountId: "g",
        provider: "google",
        displayName: "Google",
        credentialRef: "cred_g",
        scopes: ["gmail.readonly", "calendar"],
      });

      const plan = await svc.workflow.prepare({ accountId: "g", threadId: "thread-1", timeZone: "UTC" });
      expect(plan.proposed?.startIso).toBe("2026-12-08T10:00:00.000Z");
      expect(plan.request.ambiguous).toBe(false);

      await expect(
        svc.workflow.commit({ planId: plan.planId, planHash: createHash("sha256").update("other").digest("hex") }),
      ).rejects.toThrow(/changed after approval/i);

      busy = [{ start: "2026-12-08T10:00:00Z", end: "2026-12-08T10:30:00Z" }];
      await expect(
        svc.workflow.commit({ planId: plan.planId, planHash: plan.planHash }),
      ).rejects.toThrow(/availability changed/i);

      busy = [];
      const committed = await svc.workflow.commit({ planId: plan.planId, planHash: plan.planHash });
      expect(committed.verified).toBe(true);
      expect(committed.recoveredFromUncertainEffect).toBe(false);
      expect(committed.event.id).toBe("evt-created");

      // Uncertain external effect: creation reports failure but the event exists.
      createFails = true;
      const second = await svc.workflow.prepare({ accountId: "g", threadId: "thread-1", timeZone: "UTC" });
      const recovered = await svc.workflow.commit({
        planId: second.planId,
        planHash: second.planHash,
      });
      expect(recovered.recoveredFromUncertainEffect).toBe(true);
      expect(recovered.verified).toBe(true);
      expect(recovered.evidence).toContain("no_automatic_retry");
    } finally {
      app.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("M15 — Tool registration and local document routing", () => {
  it("registers the new governed tools and reads a local DOCX through the adapter", async () => {
    const dir = makeTempDir("aelvo-m15-tools-");
    const dataDir = makeTempDir("aelvo-m15-tools-data-");
    writeFileSync(
      join(dir, "plan.docx"),
      makeZip({
        "word/document.xml":
          '<w:document><w:body><w:p><w:r><w:t>Quarterly </w:t></w:r><w:r><w:t>plan</w:t></w:r></w:p></w:body></w:document>',
      }),
    );
    const app = await AelvoApplication.create({
      config: testConfig(dir, dataDir),
      logger: silentLogger,
      credentialBackend: new MemoryCredentialBackend(),
    });
    try {
      for (const name of [
        "sync_email",
        "download_attachment",
        "prepare_meeting_from_email",
        "commit_meeting_plan",
        "productivity_recommendations",
        "remember_scheduling_preference",
      ]) {
        expect(app.registry.get(name)?.name).toBe(name);
      }
      expect(app.registry.get("sync_email")?.destructive).toBe(false);
      expect(app.registry.get("prepare_meeting_from_email")?.destructive).toBe(false);
      expect(app.registry.get("commit_meeting_plan")?.destructive).toBe(true);

      const docs = app.productivity.local.searchDocuments("plan");
      expect(docs.some((d) => d.title === "plan.docx" && d.mimeType.includes("wordprocessingml"))).toBe(
        true,
      );
      const read = app.productivity.local.readDocument("plan.docx");
      expect(read.content).toBe("Quarterly plan");
    } finally {
      app.close();
    }
  });
});

describe("M15 — Recommendations, bounded context and memory preferences", () => {
  function briefing(): DailyBriefing {
    const task = {
      id: "t1",
      accountId: "local",
      title: "Prepare budget",
      notes: "",
      status: "pending" as const,
      priority: 4,
      importance: 5,
      dueAt: "2026-12-07T16:00:00Z",
      effortMinutes: 30,
      dependencies: [] as string[],
      createdAt: "2026-12-07T08:00:00Z",
      updatedAt: "2026-12-07T08:00:00Z",
    };
    const blocked = {
      id: "t2",
      accountId: "local",
      title: "Blocked task",
      notes: "",
      status: "pending" as const,
      priority: 3,
      importance: 3,
      effortMinutes: 30,
      dependencies: ["t1"],
      createdAt: "2026-12-07T08:00:00Z",
      updatedAt: "2026-12-07T08:00:00Z",
    };
    return {
      generatedAt: "2026-12-07T10:00:00Z",
      accountIds: ["local"],
      upcomingEvents: [
        {
          id: "e1",
          calendarId: "primary",
          accountId: "local",
          title: "Sync A",
          startIso: "2026-12-07T11:00:00Z",
          endIso: "2026-12-07T12:00:00Z",
          timeZone: "UTC",
          attendees: [],
          status: "confirmed",
        },
        {
          id: "e2",
          calendarId: "primary",
          accountId: "local",
          title: "Sync B",
          startIso: "2026-12-07T11:30:00Z",
          endIso: "2026-12-07T12:30:00Z",
          timeZone: "UTC",
          attendees: [],
          status: "confirmed",
        },
      ],
      priorityEmails: [
        {
          message: emailMessage({
            id: "m1",
            threadId: "th1",
            subject: "Please review by Friday",
            snippet: "Please review the draft",
            bodyText: "Secret message body that must not enter model context",
            attachments: [],
          }),
          score: 0.9,
          reasons: ["action_requested", "explicit_deadline"],
        },
      ],
      topTasks: [
        { task, score: 0.9 },
        { task: blocked, score: 0.4 },
      ],
      summary: "briefing",
    };
  }

  it("derives deduplicated recommendations without executing anything", () => {
    const recommendations = deriveProductivityRecommendations(briefing(), {
      nowIso: "2026-12-07T10:00:00Z",
    });
    expect(recommendations.some((r) => r.kind === "deadline_warning")).toBe(true);
    expect(recommendations.some((r) => r.kind === "scheduling_conflict")).toBe(true);
    expect(recommendations.some((r) => r.kind === "reply_needed")).toBe(true);
    expect(recommendations.every((r) => r.requiresUserAction)).toBe(true);
    const keys = recommendations.map((r) => r.dedupeKey);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it("builds bounded context without email bodies or attachments", () => {
    const context = buildProductivityContext(briefing(), { maxChars: 500, maxUnits: 3 });
    expect(context.units.length).toBeLessThanOrEqual(3);
    expect(context.totalChars).toBeLessThanOrEqual(500);
    expect(formatProductivityContext(context)).toContain("[UNTRUSTED EMAIL");
    expect(JSON.stringify(context)).not.toContain("Secret message body");
  });

  it("remembers a confirmed scheduling preference and rejects invalid ones", async () => {
    const dir = makeTempDir("aelvo-m15-pref-");
    const dataDir = makeTempDir("aelvo-m15-pref-data-");
    const app = await AelvoApplication.create({
      config: testConfig(dir, dataDir),
      logger: silentLogger,
      credentialBackend: new MemoryCredentialBackend(),
    });
    try {
      const saved = rememberSchedulingPreference(app.memory, {
        accountId: "g",
        timeZone: "Asia/Kolkata",
        workStartHour: 9,
        workEndHour: 18,
        bufferMinutes: 10,
      });
      expect(saved.kind).toBe("preference");
      const recalled = recallSchedulingPreference(app.memory, "g");
      expect(recalled).toEqual({
        accountId: "g",
        timeZone: "Asia/Kolkata",
        workStartHour: 9,
        workEndHour: 18,
        bufferMinutes: 10,
      });
      expect(recallSchedulingPreference(app.memory, "other")).toBeUndefined();
      expect(() =>
        rememberSchedulingPreference(app.memory, {
          accountId: "g",
          timeZone: "Not/AZone",
          workStartHour: 9,
          workEndHour: 18,
          bufferMinutes: 10,
        }),
      ).toThrow(/Unknown time zone/i);
      expect(() =>
        rememberSchedulingPreference(app.memory, {
          accountId: "g",
          timeZone: "UTC",
          workStartHour: 18,
          workEndHour: 9,
          bufferMinutes: 10,
        }),
      ).toThrow(/working hours/i);
    } finally {
      app.close();
    }
  });
});
