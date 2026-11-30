import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { access, mkdir, open, opendir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { AelvoError } from "../../shared/errors/index.js";
import { assertInsideWorkspace, assertSafePath, displayPath, isWithin, type PathPolicy } from "../../security/paths.js";
import type { SandboxBridge } from "../../security/sandbox/index.js";
import type { ToolOutcome } from "../../shared/contracts/index.js";
import { defineTool, type AnyTool } from "../registry/types.js";

const SKIP_DIRECTORIES = new Set([".git", "node_modules", ".venv", "__pycache__", "dist", ".pytest_cache", "target"]);
const MAX_TEXT_FILE_BYTES = 10 * 1024 * 1024;
const BINARY_SAMPLE_BYTES = 8_192;

export interface FilesystemToolOptions {
  paths: PathPolicy;
  maxOutputBytes: number;
  sandbox?: SandboxBridge;
  stateDir?: string;
}

function hashBuffer(buffer: Buffer | string): string {
  return createHash("sha256").update(buffer).digest("hex");
}

async function hashFile(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(path);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

async function fileStat(path: string): Promise<{ size: number; mtimeMs: number; mode: number }> {
  const info = await stat(path);
  return { size: info.size, mtimeMs: info.mtimeMs, mode: info.mode };
}

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/** Slice UTF-8 safely on character boundaries so multi-byte text never ends with U+FFFD. */
export function truncateUtf8Safe(text: string, maxBytes: number): { text: string; truncated: boolean } {
  const buffer = Buffer.from(text, "utf8");
  if (buffer.byteLength <= maxBytes) return { text, truncated: false };
  let end = Math.max(0, maxBytes);
  // Step back over UTF-8 continuation bytes (10xxxxxx) before checking leading byte.
  while (end > 0 && (buffer[end]! & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  const truncatedStr = buffer.subarray(0, end).toString("utf8");
  // Trim trailing replacement character if a multi-byte sequence started right before `end`.
  const cleaned = truncatedStr.endsWith("\uFFFD") ? truncatedStr.slice(0, -1) : truncatedStr;
  return { text: cleaned, truncated: true };
}

function isBinaryBuffer(sample: Buffer): boolean {
  if (sample.length === 0) return false;
  let nonPrintable = 0;
  for (let i = 0; i < sample.length; i += 1) {
    const b = sample[i]!;
    if (b === 0) return true;
    // Allow common UTF-8 lead/continuation bytes and printable ASCII + \t \n \r
    if (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d) {
      nonPrintable += 1;
    }
  }
  return nonPrintable / sample.length > 0.15;
}

async function readUtf8TextChecked(absolute: string): Promise<string> {
  const info = await stat(absolute);
  if (info.isDirectory()) {
    throw new AelvoError("PATH_INVALID", `Path is a directory, not a file: ${absolute}`);
  }
  if (!info.isFile()) {
    throw new AelvoError("PATH_INVALID", `Path is not a regular file: ${absolute}`);
  }
  if (info.size > MAX_TEXT_FILE_BYTES) {
    throw new AelvoError(
      "EXECUTION_FAILED",
      `File exceeds ${MAX_TEXT_FILE_BYTES} byte limit (${info.size} bytes); pass a smaller file or line range`,
    );
  }
  const fh = await open(absolute, "r");
  try {
    const sampleSize = Math.min(BINARY_SAMPLE_BYTES, info.size);
    if (sampleSize > 0) {
      const sample = Buffer.allocUnsafe(sampleSize);
      const { bytesRead } = await fh.read(sample, 0, sampleSize, 0);
      if (isBinaryBuffer(sample.subarray(0, bytesRead))) {
        throw new AelvoError("PATH_INVALID", "Refusing to read binary content as UTF-8 text");
      }
    }
  } finally {
    await fh.close();
  }
  return readFile(absolute, "utf8");
}

function buildCompactDiff(findText: string, replaceText: string): string {
  const oldLines = findText.split(/\r?\n/).slice(0, 20).map((l) => `- ${l}`);
  const newLines = replaceText.split(/\r?\n/).slice(0, 20).map((l) => `+ ${l}`);
  return [...oldLines, ...newLines].join("\n").slice(0, 2_000);
}

function globToRegExp(pattern: string): RegExp {
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, "\\$&")
    .replaceAll("*", ".*")
    .replaceAll("?", ".");
  return new RegExp(`^${escaped}$`, process.platform === "win32" ? "i" : "");
}

async function atomicWrite(path: string, content: string): Promise<void> {
  const temporary = join(dirname(path), `.aelvo-tmp-${randomUUID()}`);
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(temporary, content, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, path);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw new AelvoError("EXECUTION_FAILED", "Atomic write failed", { cause: error });
  }
}

const ReadFileInput = z
  .object({
    path: z.string().min(1).max(4_096),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
  })
  .refine(
    (value) => value.startLine === undefined || value.endLine === undefined || value.endLine >= value.startLine,
    { message: "endLine must be greater than or equal to startLine" },
  );

const ReadFileOutput = z.object({
  path: z.string(),
  content: z.string(),
  totalLines: z.number().int().nonnegative(),
  startLine: z.number().int().positive(),
  endLine: z.number().int().nonnegative(),
  truncated: z.boolean(),
});

const ListInput = z.object({
  path: z.string().min(1).max(4_096).default("."),
  depth: z.number().int().min(1).max(4).default(1),
});

const SearchInput = z.object({
  query: z.string().min(1).max(200),
  path: z.string().min(1).max(4_096).default("."),
  maxResults: z.number().int().min(1).max(200).default(50),
});

const FindFilesInput = z.object({
  pattern: z.string().min(1).max(200),
  path: z.string().min(1).max(4_096).default("."),
  maxResults: z.number().int().min(1).max(200).default(100),
});

const WriteInput = z.object({
  path: z.string().min(1).max(4_096),
  content: z.string().max(1_000_000),
  overwrite: z.boolean().default(false),
});

const EditInput = z.object({
  path: z.string().min(1).max(4_096),
  find: z.string().min(1).max(100_000),
  replace: z.string().max(1_000_000),
  replaceAll: z.boolean().default(false),
});

const MkdirInput = z.object({
  path: z.string().min(1).max(4_096),
});

const MoveInput = z.object({
  source: z.string().min(1).max(4_096),
  destination: z.string().min(1).max(4_096),
  overwrite: z.boolean().default(false),
});

const DeleteInput = z.object({
  path: z.string().min(1).max(4_096),
  recursive: z.boolean().default(false),
});

export function createFilesystemTools(options: FilesystemToolOptions): AnyTool[] {
  const { paths, maxOutputBytes, sandbox, stateDir } = options;
  const nativeMediationActive = (): boolean => sandbox?.status().available === true;

  const readTool = defineTool({
    name: "read_file",
    description: "Read a UTF-8 text file from the workspace, optionally a line range.",
    category: "filesystem",
    tags: ["read", "text"],
    capability: "fs.read",
    destructive: false,
    idempotent: true,
    resourceLockMode: "read",
    verificationMode: "read_back",
    cacheTtlMs: 2_000,
    inputSchema: ReadFileInput,
    outputSchema: ReadFileOutput,
    resource: (input) => displayPath(paths.workspaceRoot, assertSafePath(input.path, paths)),
    paths: (input) => [assertSafePath(input.path, paths)],
    summary: (input) => `Read ${input.path}`,
    async execute(input, context): Promise<ToolOutcome> {
      const absolute = assertSafePath(input.path, paths);
      const infoPre = await stat(absolute);
      if (infoPre.isDirectory()) {
        throw new AelvoError("PATH_INVALID", `Path is a directory, not a file: ${displayPath(paths.workspaceRoot, absolute)}`);
      }
      let raw: string;
      let sandboxMediated = false;
      let handleVerified = false;
      if (nativeMediationActive() && sandbox !== undefined) {
        const resp = await sandbox.dispatch(
          {
            action: "read_file",
            workspace_root: paths.workspaceRoot,
            approved_directories: paths.approvedDirectories ?? [],
            ...(stateDir === undefined ? {} : { state_dir: stateDir }),
            execution_id: context.runId,
            write_mode: false,
            params: { path: input.path },
          },
          { signal: context.signal },
        );
        const data = (resp.data ?? {}) as Record<string, unknown>;
        raw = typeof data["content"] === "string" ? data["content"] : "";
        sandboxMediated = resp.enforcement.filesystem_mediated;
        handleVerified = resp.enforcement.handle_validated;
      } else {
        raw = await readUtf8TextChecked(absolute);
      }
      const lines = raw.split(/\r?\n/);
      const startLine = input.startLine ?? 1;
      const endLine = Math.min(lines.length, input.endLine ?? lines.length);
      const selected =
        input.startLine !== undefined || input.endLine !== undefined
          ? lines.slice(startLine - 1, endLine).join("\n")
          : raw;
      const { text, truncated } = truncateUtf8Safe(selected, maxOutputBytes);
      return {
        summary: `Read ${displayPath(paths.workspaceRoot, absolute)} (${lines.length} lines)`,
        data: {
          path: displayPath(paths.workspaceRoot, absolute),
          content: text,
          totalLines: lines.length,
          startLine,
          endLine,
          truncated,
        },
        evidence: [
          {
            kind: "file_stat",
            detail: { path: absolute, ...(await fileStat(absolute)), sandboxMediated, handleVerified },
          },
          { kind: "file_hash", detail: { path: absolute, sha256: hashBuffer(raw), fullContent: !truncated } },
        ],
      };
    },
    async verify(input, outcome) {
      const absolute = assertSafePath(input.path, paths);
      const hash = await hashFile(absolute);
      const recorded = outcome.evidence.find((item) => item.kind === "file_hash")?.detail["sha256"];
      return {
        ok: hash === recorded,
        detail: hash === recorded ? "content hash matches" : "file changed during read",
      };
    },
  });

  const listTool = defineTool({
    name: "list_directory",
    description: "List directory entries up to a bounded depth.",
    category: "filesystem",
    tags: ["read", "directory"],
    capability: "fs.read",
    destructive: false,
    idempotent: true,
    resourceLockMode: "read",
    cacheTtlMs: 2_000,
    inputSchema: ListInput,
    resource: (input) => displayPath(paths.workspaceRoot, assertSafePath(input.path, paths)),
    paths: (input) => [assertSafePath(input.path, paths)],
    summary: (input) => `List ${input.path}`,
    async execute(input): Promise<ToolOutcome> {
      const absolute = assertSafePath(input.path, paths);
      const entries: Array<{ path: string; type: "file" | "directory" | "other"; size: number }> = [];
      const walk = async (directory: string, depth: number): Promise<void> => {
        const handle = await opendir(directory);
        for await (const entry of handle) {
          if (entry.name.startsWith(".aelvo-tmp-")) continue;
          const child = join(directory, entry.name);
          const isDirectory = entry.isDirectory();
          const info = await stat(child);
          entries.push({
            path: displayPath(paths.workspaceRoot, child),
            type: isDirectory ? "directory" : entry.isFile() ? "file" : "other",
            size: info.size,
          });
          if (isDirectory && depth > 1 && !SKIP_DIRECTORIES.has(entry.name)) {
            await walk(child, depth - 1);
          }
        }
      };
      await walk(absolute, input.depth);
      entries.sort((a, b) => a.path.localeCompare(b.path));
      return {
        summary: `Listed ${entries.length} entries in ${displayPath(paths.workspaceRoot, absolute)}`,
        data: { path: displayPath(paths.workspaceRoot, absolute), entries },
        evidence: [{ kind: "directory_listing", detail: { path: absolute, count: entries.length } }],
      };
    },
  });

  const searchTool = defineTool({
    name: "search_files",
    description: "Search file contents for a literal string within a bounded directory walk.",
    category: "analysis",
    tags: ["read", "search"],
    capability: "fs.read",
    destructive: false,
    idempotent: true,
    resourceLockMode: "read",
    cacheTtlMs: 2_000,
    inputSchema: SearchInput,
    resource: (input) => displayPath(paths.workspaceRoot, assertSafePath(input.path, paths)),
    paths: (input) => [assertSafePath(input.path, paths)],
    summary: (input) => `Search for "${input.query}" in ${input.path}`,
    async execute(input, context): Promise<ToolOutcome> {
      const root = assertSafePath(input.path, paths);
      const matches: Array<{ path: string; line: number; text: string }> = [];
      let scanned = 0;
      const walk = async (directory: string, depth: number): Promise<void> => {
        if (matches.length >= input.maxResults || context.signal.aborted) return;
        const handle = await opendir(directory);
        for await (const entry of handle) {
          if (matches.length >= input.maxResults || context.signal.aborted) break;
          if (entry.name.startsWith(".aelvo-tmp-")) continue;
          const child = join(directory, entry.name);
          if (entry.isDirectory()) {
            if (depth < 12 && !SKIP_DIRECTORIES.has(entry.name)) await walk(child, depth + 1);
            continue;
          }
          if (!entry.isFile()) continue;
          const info = await stat(child);
          if (info.size > 512 * 1024) continue;
          const content = await readFile(child, "utf8").catch(() => undefined);
          if (content === undefined || content.includes("\0")) continue;
          scanned += 1;
          const lines = content.split(/\r?\n/);
          for (let index = 0; index < lines.length; index += 1) {
            const line = lines[index] ?? "";
            if (line.includes(input.query)) {
              matches.push({
                path: displayPath(paths.workspaceRoot, child),
                line: index + 1,
                text: truncateUtf8Safe(line, 500).text,
              });
              if (matches.length >= input.maxResults) break;
            }
          }
        }
      };
      await walk(root, 0);
      return {
        summary: `Found ${matches.length} matches in ${scanned} files`,
        data: { query: input.query, matches, filesScanned: scanned, limited: matches.length >= input.maxResults },
        evidence: [{ kind: "search_results", detail: { root, filesScanned: scanned, matches: matches.length } }],
      };
    },
  });

  const findFilesTool = defineTool({
    name: "find_files",
    description: "Find workspace files matching a filename glob pattern.",
    category: "filesystem",
    tags: ["read", "glob"],
    capability: "fs.read",
    destructive: false,
    idempotent: true,
    resourceLockMode: "read",
    cacheTtlMs: 2_000,
    inputSchema: FindFilesInput,
    resource: (input) => displayPath(paths.workspaceRoot, assertSafePath(input.path, paths)),
    paths: (input) => [assertSafePath(input.path, paths)],
    summary: (input) => `Find files matching "${input.pattern}" in ${input.path}`,
    async execute(input, context): Promise<ToolOutcome> {
      const root = assertSafePath(input.path, paths);
      const normalizedPattern = input.pattern.includes("*") || input.pattern.includes("?")
        ? input.pattern
        : `*${input.pattern}*`;
      const matcher = globToRegExp(normalizedPattern);
      const files: string[] = [];
      const walk = async (directory: string, depth: number): Promise<void> => {
        if (files.length >= input.maxResults || context.signal.aborted) return;
        const handle = await opendir(directory);
        for await (const entry of handle) {
          if (files.length >= input.maxResults || context.signal.aborted) break;
          if (entry.name.startsWith(".aelvo-tmp-")) continue;
          const child = join(directory, entry.name);
          if (entry.isDirectory()) {
            if (depth < 12 && !SKIP_DIRECTORIES.has(entry.name)) await walk(child, depth + 1);
            continue;
          }
          if (entry.isFile() && matcher.test(entry.name)) {
            files.push(displayPath(paths.workspaceRoot, child));
          }
        }
      };
      await walk(root, 0);
      files.sort();
      return {
        summary: `Found ${files.length} file(s) matching "${input.pattern}"`,
        data: { pattern: input.pattern, files, limited: files.length >= input.maxResults },
        evidence: [{ kind: "directory_listing", detail: { root, count: files.length, pattern: input.pattern } }],
      };
    },
  });

  const writeTool = defineTool({
    name: "write_file",
    description: "Create or overwrite a UTF-8 text file in the workspace.",
    category: "filesystem",
    tags: ["write", "text"],
    capability: "fs.write",
    destructive: false,
    idempotent: false,
    resourceLockMode: "write",
    verificationMode: "read_back",
    inputSchema: WriteInput,
    resource: (input) => displayPath(paths.workspaceRoot, assertSafePath(input.path, paths)),
    paths: (input) => [assertSafePath(input.path, paths)],
    summary: (input) => `${input.overwrite ? "Overwrite" : "Create"} ${input.path}`,
    async execute(input, context): Promise<ToolOutcome> {
      const absolute = assertSafePath(input.path, paths);
      if (!input.overwrite && (await exists(absolute))) {
        throw new AelvoError("EXECUTION_FAILED", "File already exists; pass overwrite=true to replace it");
      }
      let sandboxMediated = false;
      if (nativeMediationActive() && sandbox !== undefined) {
        const resp = await sandbox.dispatch(
          {
            action: "write_atomic",
            workspace_root: paths.workspaceRoot,
            approved_directories: paths.approvedDirectories ?? [],
            ...(stateDir === undefined ? {} : { state_dir: stateDir }),
            execution_id: context.runId,
            write_mode: true,
            params: { path: input.path, content: input.content, overwrite: input.overwrite },
          },
          { signal: context.signal },
        );
        sandboxMediated = resp.enforcement.filesystem_mediated;
      } else {
        await atomicWrite(absolute, input.content);
      }
      const info = await fileStat(absolute);
      return {
        summary: `Wrote ${Buffer.byteLength(input.content)} bytes to ${displayPath(paths.workspaceRoot, absolute)}`,
        data: { path: displayPath(paths.workspaceRoot, absolute), bytes: info.size },
        evidence: [
          { kind: "file_stat", detail: { path: absolute, ...info, sandboxMediated } },
          { kind: "file_hash", detail: { path: absolute, sha256: hashBuffer(input.content) } },
        ],
      };
    },
    async verify(input, outcome) {
      const absolute = assertSafePath(input.path, paths);
      const hash = await hashFile(absolute);
      const recorded = outcome.evidence.find((item) => item.kind === "file_hash")?.detail["sha256"];
      if (hash !== recorded) return { ok: false, detail: "written content does not match intended content" };
      const readBack = await readFile(absolute, "utf8");
      return {
        ok: readBack === input.content,
        detail: readBack === input.content ? "read-back content matches" : "read-back content differs",
      };
    },
  });

  const editTool = defineTool({
    name: "edit_file",
    description: "Replace an exact string in a file. Fails unless the match is unambiguous.",
    category: "filesystem",
    tags: ["write", "edit"],
    capability: "fs.write",
    destructive: false,
    idempotent: false,
    resourceLockMode: "write",
    verificationMode: "read_back",
    inputSchema: EditInput,
    resource: (input) => displayPath(paths.workspaceRoot, assertSafePath(input.path, paths)),
    paths: (input) => [assertSafePath(input.path, paths)],
    summary: (input) => `Edit ${input.path}`,
    async execute(input, context): Promise<ToolOutcome> {
      const absolute = assertSafePath(input.path, paths);
      const useSandbox = nativeMediationActive() && sandbox !== undefined;
      let original: string;
      if (useSandbox) {
        const readResp = await sandbox.dispatch(
          {
            action: "read_file",
            workspace_root: paths.workspaceRoot,
            approved_directories: paths.approvedDirectories ?? [],
            ...(stateDir === undefined ? {} : { state_dir: stateDir }),
            execution_id: context.runId,
            write_mode: false,
            params: { path: input.path },
          },
          { signal: context.signal },
        );
        const readData = (readResp.data ?? {}) as Record<string, unknown>;
        original = typeof readData["content"] === "string" ? readData["content"] : "";
      } else {
        original = await readUtf8TextChecked(absolute);
      }
      const occurrences = original.split(input.find).length - 1;
      if (occurrences === 0) {
        throw new AelvoError("EXECUTION_FAILED", "Search text not found in file");
      }
      if (occurrences > 1 && !input.replaceAll) {
        throw new AelvoError("EXECUTION_FAILED", `Search text matches ${occurrences} times; set replaceAll=true`);
      }
      const updated = input.replaceAll
        ? original.split(input.find).join(input.replace)
        : original.replace(input.find, input.replace);
      let sandboxMediated = false;
      if (useSandbox) {
        const writeResp = await sandbox.dispatch(
          {
            action: "write_atomic",
            workspace_root: paths.workspaceRoot,
            approved_directories: paths.approvedDirectories ?? [],
            ...(stateDir === undefined ? {} : { state_dir: stateDir }),
            execution_id: context.runId,
            write_mode: true,
            params: { path: input.path, content: updated, overwrite: true },
          },
          { signal: context.signal },
        );
        sandboxMediated = writeResp.enforcement.filesystem_mediated;
      } else {
        await atomicWrite(absolute, updated);
      }
      const info = await fileStat(absolute);
      const diffPreview = buildCompactDiff(input.find, input.replace);
      return {
        summary: `Replaced ${occurrences} occurrence(s) in ${displayPath(paths.workspaceRoot, absolute)}`,
        data: { path: displayPath(paths.workspaceRoot, absolute), replacements: occurrences, diffPreview },
        evidence: [
          { kind: "file_stat", detail: { path: absolute, ...info, sandboxMediated } },
          { kind: "file_hash", detail: { path: absolute, sha256: hashBuffer(updated), diffLength: diffPreview.length } },
        ],
      };
    },
    async verify(input, outcome) {
      const absolute = assertSafePath(input.path, paths);
      const hash = await hashFile(absolute);
      const recorded = outcome.evidence.find((item) => item.kind === "file_hash")?.detail["sha256"];
      if (hash !== recorded) return { ok: false, detail: "edited file hash mismatch" };
      const content = await readFile(absolute, "utf8");
      return {
        ok: content.includes(input.replace),
        detail: content.includes(input.replace) ? "replacement present" : "replacement missing after write",
      };
    },
  });

  const mkdirTool = defineTool({
    name: "create_directory",
    description: "Create a directory (and parents) inside the workspace.",
    category: "filesystem",
    tags: ["write", "directory"],
    capability: "fs.write",
    destructive: false,
    idempotent: true,
    resourceLockMode: "write",
    verificationMode: "postcondition",
    inputSchema: MkdirInput,
    resource: (input) => displayPath(paths.workspaceRoot, assertSafePath(input.path, paths)),
    paths: (input) => [assertSafePath(input.path, paths)],
    summary: (input) => `Create directory ${input.path}`,
    async execute(input): Promise<ToolOutcome> {
      const absolute = assertSafePath(input.path, paths);
      await mkdir(absolute, { recursive: true });
      const info = await stat(absolute);
      return {
        summary: `Created ${displayPath(paths.workspaceRoot, absolute)}`,
        data: { path: displayPath(paths.workspaceRoot, absolute) },
        evidence: [{ kind: "file_stat", detail: { path: absolute, size: info.size, isDirectory: info.isDirectory() } }],
      };
    },
    async verify(input) {
      const absolute = assertSafePath(input.path, paths);
      const info = await stat(absolute).catch(() => undefined);
      return { ok: info?.isDirectory() === true, detail: info?.isDirectory() === true ? "directory exists" : "missing" };
    },
  });

  const moveTool = defineTool({
    name: "move_path",
    description: "Move or rename a file or directory within the authorized workspace. Requires explicit approval.",
    category: "filesystem",
    tags: ["write", "move"],
    capability: "fs.move",
    destructive: true,
    idempotent: false,
    resourceLockMode: "write",
    verificationMode: "postcondition",
    inputSchema: MoveInput,
    resource: (input) =>
      `${displayPath(paths.workspaceRoot, assertInsideWorkspace(input.source, paths))} -> ${displayPath(paths.workspaceRoot, assertInsideWorkspace(input.destination, paths))}`,
    paths: (input) => [
      assertInsideWorkspace(input.source, paths),
      assertInsideWorkspace(input.destination, paths),
    ],
    summary: (input) => `Move ${input.source} to ${input.destination}`,
    async execute(input): Promise<ToolOutcome> {
      const src = assertInsideWorkspace(input.source, paths);
      const dst = assertInsideWorkspace(input.destination, paths);
      if (src === paths.workspaceRoot) {
        throw new AelvoError("PATH_PROTECTED", "Refusing to move the workspace root");
      }
      if (isWithin(src, dst) && src !== dst) {
        throw new AelvoError("PATH_INVALID", "Cannot move a directory into its own subdirectory");
      }
      const srcStat = await stat(src);
      const preHash = srcStat.isFile() ? await hashFile(src) : undefined;
      if (!input.overwrite && (await exists(dst))) {
        throw new AelvoError("EXECUTION_FAILED", "Destination already exists; pass overwrite=true to replace it");
      }
      await mkdir(dirname(dst), { recursive: true });
      await rename(src, dst);
      const dstStat = await stat(dst);
      return {
        summary: `Moved ${displayPath(paths.workspaceRoot, src)} to ${displayPath(paths.workspaceRoot, dst)}`,
        data: {
          source: displayPath(paths.workspaceRoot, src),
          destination: displayPath(paths.workspaceRoot, dst),
          isDirectory: dstStat.isDirectory(),
          size: dstStat.size,
        },
        evidence: [
          {
            kind: "file_stat",
            detail: { source: src, destination: dst, size: dstStat.size, isDirectory: dstStat.isDirectory() },
          },
          ...(preHash === undefined ? [] : [{ kind: "file_hash" as const, detail: { path: dst, sha256: preHash } }]),
        ],
      };
    },
    async verify(input, outcome) {
      const src = assertInsideWorkspace(input.source, paths);
      const dst = assertInsideWorkspace(input.destination, paths);
      if (src !== dst && (await exists(src))) {
        return { ok: false, detail: "source path still exists after move" };
      }
      const dstExists = await exists(dst);
      if (!dstExists) return { ok: false, detail: "destination path missing after move" };
      const expectedHash = outcome.evidence.find((e) => e.kind === "file_hash")?.detail["sha256"];
      if (typeof expectedHash === "string") {
        const actualHash = await hashFile(dst);
        if (actualHash !== expectedHash) return { ok: false, detail: "moved file hash mismatch" };
      }
      return { ok: true, detail: "move postconditions verified" };
    },
  });

  const deleteTool = defineTool({
    name: "delete_path",
    description: "Delete a file or directory. Always requires explicit approval.",
    category: "filesystem",
    tags: ["delete"],
    capability: "fs.delete",
    destructive: true,
    idempotent: false,
    resourceLockMode: "write",
    verificationMode: "postcondition",
    inputSchema: DeleteInput,
    resource: (input) => displayPath(paths.workspaceRoot, assertSafePath(input.path, paths)),
    paths: (input) => [assertSafePath(input.path, paths)],
    summary: (input) => `Delete ${input.path}`,
    async execute(input, context): Promise<ToolOutcome> {
      const absolute = assertSafePath(input.path, paths);
      if (absolute === paths.workspaceRoot) {
        throw new AelvoError("PATH_PROTECTED", "Refusing to delete the workspace root");
      }
      const before = await stat(absolute);
      let sandboxMediated = false;
      if (nativeMediationActive() && sandbox !== undefined) {
        const resp = await sandbox.dispatch(
          {
            action: "delete_file",
            workspace_root: paths.workspaceRoot,
            approved_directories: paths.approvedDirectories ?? [],
            ...(stateDir === undefined ? {} : { state_dir: stateDir }),
            execution_id: context.runId,
            write_mode: true,
            params: { path: input.path, recursive: input.recursive },
          },
          { signal: context.signal },
        );
        sandboxMediated = resp.enforcement.filesystem_mediated;
      } else {
        await rm(absolute, { recursive: input.recursive, force: false });
      }
      return {
        summary: `Deleted ${displayPath(paths.workspaceRoot, absolute)}`,
        data: { path: displayPath(paths.workspaceRoot, absolute), wasDirectory: before.isDirectory() },
        evidence: [
          {
            kind: "file_stat",
            detail: { path: absolute, existed: true, wasDirectory: before.isDirectory(), sandboxMediated },
          },
        ],
      };
    },
    async verify(input) {
      const absolute = assertSafePath(input.path, paths);
      const present = await exists(absolute);
      return { ok: !present, detail: present ? "path still exists" : "path removed" };
    },
  });

  const infoTool = defineTool({
    name: "file_info",
    description: "Return metadata for a path in the workspace.",
    category: "filesystem",
    tags: ["read", "metadata"],
    capability: "fs.read",
    destructive: false,
    idempotent: true,
    resourceLockMode: "read",
    cacheTtlMs: 2_000,
    inputSchema: MkdirInput,
    resource: (input) => displayPath(paths.workspaceRoot, assertSafePath(input.path, paths)),
    paths: (input) => [assertSafePath(input.path, paths)],
    summary: (input) => `Inspect ${input.path}`,
    async execute(input): Promise<ToolOutcome> {
      const absolute = assertSafePath(input.path, paths);
      const info = await stat(absolute);
      return {
        summary: `Inspected ${displayPath(paths.workspaceRoot, absolute)}`,
        data: {
          path: displayPath(paths.workspaceRoot, absolute),
          type: info.isDirectory() ? "directory" : info.isFile() ? "file" : "other",
          size: info.size,
          mtime: info.mtime.toISOString(),
        },
        evidence: [{ kind: "file_stat", detail: { path: absolute, size: info.size, mode: info.mode } }],
      };
    },
  });

  return [readTool, listTool, searchTool, findFilesTool, writeTool, editTool, mkdirTool, moveTool, deleteTool, infoTool];
}
