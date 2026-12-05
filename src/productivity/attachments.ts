import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, extname, join } from "node:path";
import { AelvoError } from "../shared/errors/index.js";
import { validateAttachment } from "./intelligence.js";

const EXECUTABLE_SIGNATURES: readonly { readonly signature: readonly number[]; readonly kind: string }[] = [
  { signature: [0x4d, 0x5a], kind: "windows_pe_executable" },
  { signature: [0x7f, 0x45, 0x4c, 0x46], kind: "elf_executable" },
  { signature: [0x23, 0x21], kind: "script_shebang" },
  { signature: [0xcf, 0xfa, 0xed, 0xfe], kind: "mach_o_executable" },
  { signature: [0xca, 0xfe, 0xba, 0xbe], kind: "mach_o_universal_binary" },
];

const DEFAULT_MAX_ATTACHMENT_BYTES = 10 * 1024 * 1024;

export function sniffAttachmentMime(bytes: Buffer): string | undefined {
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString("latin1") === "%PDF-") return "application/pdf";
  if (bytes.length >= 4 && bytes.readUInt32BE(0) === 0x504b0304) return "application/zip";
  if (bytes.length >= 8 && bytes.readUInt32BE(0) === 0x89504e47) return "image/png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString("latin1") === "GIF87a") return "image/gif";
  if (bytes.length >= 6 && bytes.subarray(0, 6).toString("latin1") === "GIF89a") return "image/gif";
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "image/bmp";
  if (bytes.length === 0) return undefined;
  if (!bytes.includes(0)) return "text/plain";
  return "application/octet-stream";
}

function executableSignature(bytes: Buffer): string | undefined {
  for (const entry of EXECUTABLE_SIGNATURES) {
    if (bytes.length < entry.signature.length) continue;
    if (entry.signature.every((byte, index) => bytes[index] === byte)) return entry.kind;
  }
  return undefined;
}

export interface AttachmentContentCheck {
  readonly safe: boolean;
  readonly reason?: string;
  readonly sniffedMime?: string;
}

/**
 * Content-level attachment checks that metadata alone cannot provide.
 * Executable/script signatures are rejected regardless of the declared filename,
 * and a specific declared MIME type must not contradict the sniffed content.
 */
export function inspectAttachmentContent(input: {
  readonly filename: string;
  readonly mimeType?: string;
  readonly sizeBytes?: number;
  readonly bytes: Buffer;
  readonly maxBytes?: number;
}): AttachmentContentCheck {
  const metaCheck = validateAttachment(
    {
      id: "content-check",
      filename: input.filename,
      mimeType: input.mimeType ?? "application/octet-stream",
      sizeBytes: input.sizeBytes ?? input.bytes.length,
    },
    input.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES,
  );
  if (!metaCheck.safe) {
    return { safe: false, ...(metaCheck.reason ? { reason: metaCheck.reason } : {}) };
  }

  const maxBytes = input.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
  if (input.bytes.length > maxBytes) {
    return { safe: false, reason: `Attachment content exceeds the ${maxBytes} byte limit` };
  }
  const executable = executableSignature(input.bytes);
  if (executable) {
    return { safe: false, reason: `Attachment content is a ${executable}, which is never opened` };
  }
  const sniffedMime = sniffAttachmentMime(input.bytes);
  const declared = input.mimeType?.toLowerCase();
  const specific = declared && declared !== "application/octet-stream" && declared !== "application/zip";
  if (specific && sniffedMime && sniffedMime !== declared) {
    const compatibleZip =
      sniffedMime === "application/zip" &&
      (declared.includes("wordprocessingml") || declared.includes("spreadsheetml"));
    if (!compatibleZip) {
      return {
        safe: false,
        reason: `Declared MIME '${declared}' contradicts sniffed content '${sniffedMime}'`,
      };
    }
  }
  return { safe: true, ...(sniffedMime ? { sniffedMime } : {}) };
}

export interface StoredAttachment {
  readonly path: string;
  readonly filename: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
}

/**
 * Isolated temporary storage for downloaded attachments.
 *
 * Files are 0600, stored under a random temporary directory (never the
 * workspace), never executed, and removed explicitly on cleanup.
 */
export class IsolatedAttachmentStore {
  private directory: string | undefined;
  private readonly maxBytes: number;
  private readonly rootDir: string | undefined;

  constructor(options: { readonly maxBytes?: number; readonly rootDir?: string } = {}) {
    this.maxBytes = options.maxBytes ?? DEFAULT_MAX_ATTACHMENT_BYTES;
    this.rootDir = options.rootDir;
  }

  store(input: {
    readonly filename: string;
    readonly mimeType?: string;
    readonly bytes: Buffer;
  }): StoredAttachment {
    if (input.bytes.length > this.maxBytes) {
      throw new AelvoError("TOOL_INPUT_INVALID", `Attachment exceeds the ${this.maxBytes} byte limit`);
    }
    const check = inspectAttachmentContent({
      filename: input.filename,
      ...(input.mimeType ? { mimeType: input.mimeType } : {}),
      bytes: input.bytes,
      maxBytes: this.maxBytes,
    });
    if (!check.safe) {
      throw new AelvoError("TOOL_DENIED", check.reason ?? "Unsafe attachment");
    }
    if (this.directory === undefined) {
      this.directory = mkdtempSync(join(this.rootDir ?? tmpdir(), "aelvo-attachments-"));
    }
    const safeName = basename(input.filename).replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120) || "attachment";
    const unique = `${Date.now().toString(36)}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
    const extension = extname(safeName);
    const base = extension.length > 0 ? safeName.slice(0, -extension.length) : safeName;
    const path = join(this.directory, `${base}-${unique}${extension}`);
    writeFileSync(path, input.bytes, { mode: 0o600, flag: "wx" });
    try {
      chmodSync(path, 0o600);
    } catch {
      // Windows may not support POSIX modes; the random temp path still isolates the file.
    }
    return {
      path,
      filename: safeName,
      mimeType: input.mimeType ?? check.sniffedMime ?? "application/octet-stream",
      sizeBytes: input.bytes.length,
    };
  }

  cleanup(): void {
    if (this.directory !== undefined) {
      rmSync(this.directory, { recursive: true, force: true });
      this.directory = undefined;
    }
  }
}
