import { inflateRawSync, inflateSync } from "node:zlib";
import { AelvoError } from "../shared/errors/index.js";
import { sanitizeDocumentText } from "./intelligence.js";

export type DocumentFormat =
  | "text"
  | "markdown"
  | "csv"
  | "tsv"
  | "json"
  | "docx"
  | "xlsx"
  | "pdf"
  | "unsupported";

export interface ExtractDocumentOptions {
  readonly filename: string;
  readonly mimeType?: string;
  readonly bytes: Buffer;
  readonly maxInputBytes?: number;
  readonly maxOutputBytes?: number;
}

export interface ExtractedDocument {
  readonly format: DocumentFormat;
  readonly text: string;
  readonly truncated: boolean;
  readonly limitations: readonly string[];
}

const DEFAULT_MAX_INPUT_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_OUTPUT_BYTES = 64_000;
const MAX_ZIP_ENTRIES = 512;
const MAX_ZIP_UNCOMPRESSED = 32 * 1024 * 1024;
const MAX_ZIP_ENTRY_UNCOMPRESSED = 16 * 1024 * 1024;
const MAX_ZIP_RATIO = 100;

const TEXTUAL_FORMATS: Readonly<Record<string, DocumentFormat>> = {
  ".txt": "text",
  ".log": "text",
  ".md": "markdown",
  ".markdown": "markdown",
  ".csv": "csv",
  ".tsv": "tsv",
  ".json": "json",
  ".docx": "docx",
  ".xlsx": "xlsx",
  ".pdf": "pdf",
};

export function documentFormatMimeType(format: DocumentFormat): string {
  switch (format) {
    case "markdown":
      return "text/markdown";
    case "csv":
      return "text/csv";
    case "tsv":
      return "text/tab-separated-values";
    case "json":
      return "application/json";
    case "docx":
      return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
    case "xlsx":
      return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
    case "pdf":
      return "application/pdf";
    default:
      return "text/plain";
  }
}

export function detectDocumentFormat(filename: string, mimeType?: string): DocumentFormat {
  const lower = filename.toLowerCase();
  const ext = lower.includes(".") ? lower.slice(lower.lastIndexOf(".")) : "";
  if (TEXTUAL_FORMATS[ext]) return TEXTUAL_FORMATS[ext]!;
  switch (mimeType) {
    case "text/markdown":
      return "markdown";
    case "text/csv":
      return "csv";
    case "text/tab-separated-values":
      return "tsv";
    case "application/json":
      return "json";
    case "application/vnd.openxmlformats-officedocument.wordprocessingml.document":
      return "docx";
    case "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet":
      return "xlsx";
    case "application/pdf":
      return "pdf";
    case "text/plain":
      return "text";
    default:
      return "unsupported";
  }
}

function decodeUtf8(bytes: Buffer): string {
  if (bytes.includes(0)) {
    throw new AelvoError("TOOL_INPUT_INVALID", "Binary document cannot be decoded as UTF-8 text");
  }
  return bytes.toString("utf8");
}

function renderDelimited(text: string, delimiter: "," | "\t", maxRows: number, maxColumns: number): string {
  const rows = text.split(/\r?\n/).filter((line) => line.length > 0).slice(0, maxRows);
  return rows
    .map((row) =>
      row
        .split(delimiter)
        .slice(0, maxColumns)
        .map((cell) => cell.trim())
        .join("\t"),
    )
    .join("\n");
}

interface ZipEntry {
  readonly name: string;
  readonly compression: number;
  readonly compressedSize: number;
  readonly uncompressedSize: number;
  readonly localHeaderOffset: number;
}

/** Reads only the central directory; entries are inflated on demand. */
function readZipDirectory(bytes: Buffer): ZipEntry[] {
  const minEocd = 22;
  if (bytes.length < minEocd) {
    throw new AelvoError("TOOL_INPUT_INVALID", "ZIP container is too small");
  }
  const searchStart = Math.max(0, bytes.length - 65_557);
  let eocd = -1;
  for (let i = bytes.length - minEocd; i >= searchStart; i--) {
    if (bytes.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) {
    throw new AelvoError("TOOL_INPUT_INVALID", "ZIP end-of-central-directory record not found");
  }
  const entryCount = bytes.readUInt16LE(eocd + 10);
  const dirSize = bytes.readUInt32LE(eocd + 12);
  const dirOffset = bytes.readUInt32LE(eocd + 16);
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new AelvoError("TOOL_INPUT_INVALID", `ZIP entry count ${entryCount} exceeds safety limit`);
  }
  if (dirOffset + dirSize > bytes.length) {
    throw new AelvoError("TOOL_INPUT_INVALID", "ZIP central directory extends past the file");
  }

  const entries: ZipEntry[] = [];
  let totalUncompressed = 0;
  let cursor = dirOffset;
  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > bytes.length || bytes.readUInt32LE(cursor) !== 0x02014b50) {
      throw new AelvoError("TOOL_INPUT_INVALID", "Malformed ZIP central directory entry");
    }
    const flags = bytes.readUInt16LE(cursor + 8);
    if ((flags & 0x1) !== 0) {
      throw new AelvoError("TOOL_INPUT_INVALID", "Encrypted ZIP entries are not supported");
    }
    const compression = bytes.readUInt16LE(cursor + 10);
    if (compression !== 0 && compression !== 8) {
      throw new AelvoError("TOOL_INPUT_INVALID", `Unsupported ZIP compression method ${compression}`);
    }
    const compressedSize = bytes.readUInt32LE(cursor + 20);
    const uncompressedSize = bytes.readUInt32LE(cursor + 24);
    if (uncompressedSize > MAX_ZIP_ENTRY_UNCOMPRESSED) {
      throw new AelvoError("TOOL_INPUT_INVALID", "ZIP entry exceeds the uncompressed size limit");
    }
    if (compression === 8 && uncompressedSize > 1_048_576 && compressedSize > 0 && uncompressedSize / compressedSize > MAX_ZIP_RATIO) {
      throw new AelvoError("TOOL_INPUT_INVALID", "ZIP entry exceeds the compression ratio safety limit");
    }
    totalUncompressed += uncompressedSize;
    if (totalUncompressed > MAX_ZIP_UNCOMPRESSED) {
      throw new AelvoError("TOOL_INPUT_INVALID", "ZIP archive exceeds the total uncompressed size limit");
    }
    const nameLen = bytes.readUInt16LE(cursor + 28);
    const extraLen = bytes.readUInt16LE(cursor + 30);
    const commentLen = bytes.readUInt16LE(cursor + 32);
    const localHeaderOffset = bytes.readUInt32LE(cursor + 42);
    const name = bytes.subarray(cursor + 46, cursor + 46 + nameLen).toString("utf8");
    if (name.includes("..") || name.startsWith("/") || name.includes("\\")) {
      throw new AelvoError("TOOL_INPUT_INVALID", "ZIP entry name is not a safe relative path");
    }
    entries.push({ name, compression, compressedSize, uncompressedSize, localHeaderOffset });
    cursor += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}

function readZipEntry(bytes: Buffer, entries: readonly ZipEntry[], name: string): Buffer | undefined {
  const entry = entries.find((e) => e.name === name);
  if (!entry) return undefined;
  const local = entry.localHeaderOffset;
  if (local + 30 > bytes.length || bytes.readUInt32LE(local) !== 0x04034b50) {
    throw new AelvoError("TOOL_INPUT_INVALID", `ZIP local header for '${name}' is malformed`);
  }
  const nameLen = bytes.readUInt16LE(local + 26);
  const extraLen = bytes.readUInt16LE(local + 28);
  const dataStart = local + 30 + nameLen + extraLen;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > bytes.length) {
    throw new AelvoError("TOOL_INPUT_INVALID", `ZIP entry '${name}' extends past the file`);
  }
  const raw = bytes.subarray(dataStart, dataEnd);
  const inflated =
    entry.compression === 8
      ? inflateRawSync(raw, { maxOutputLength: MAX_ZIP_ENTRY_UNCOMPRESSED })
      : Buffer.from(raw);
  if (inflated.length > MAX_ZIP_ENTRY_UNCOMPRESSED) {
    throw new AelvoError("TOOL_INPUT_INVALID", `ZIP entry '${name}' exceeded its declared size`);
  }
  return inflated;
}

function decodeXmlText(value: string): string {
  return value
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, code: string) => String.fromCodePoint(Number(code)))
    .replace(/&amp;/g, "&");
}

function extractDocx(bytes: Buffer): string {
  const entries = readZipDirectory(bytes);
  if (entries.some((e) => e.name.toLowerCase().endsWith("vbaproject.bin"))) {
    throw new AelvoError("TOOL_DENIED", "Macro-enabled DOCM documents are not supported");
  }
  const xml = readZipEntry(bytes, entries, "word/document.xml");
  if (!xml) {
    throw new AelvoError("TOOL_INPUT_INVALID", "DOCX archive is missing word/document.xml");
  }
  const source = xml.toString("utf8");
  const paragraphs: string[] = [];
  for (const paragraph of source.split(/<\/w:p>/)) {
    const runs: string[] = [];
    const runRegex = /<w:t(?:\s[^>]*)?>([\s\S]*?)<\/w:t>|<w:tab\/>|<w:br\/>/g;
    let match: RegExpExecArray | null;
    while ((match = runRegex.exec(paragraph)) !== null) {
      if (match[1] !== undefined) runs.push(decodeXmlText(match[1]));
      else if (match[0]!.startsWith("<w:tab")) runs.push("\t");
      else runs.push("\n");
    }
    if (runs.length > 0) paragraphs.push(runs.join(""));
  }
  return paragraphs.join("\n");
}

function extractXlsx(bytes: Buffer): string {
  const entries = readZipDirectory(bytes);
  const sharedXml = readZipEntry(bytes, entries, "xl/sharedStrings.xml");
  const shared: string[] = [];
  if (sharedXml) {
    for (const item of sharedXml.toString("utf8").split(/<\/si>/)) {
      const texts: string[] = [];
      const textRegex = /<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g;
      let match: RegExpExecArray | null;
      while ((match = textRegex.exec(item)) !== null) texts.push(decodeXmlText(match[1] ?? ""));
      if (texts.length > 0) shared.push(texts.join(""));
    }
  }
  const sheet =
    readZipEntry(bytes, entries, "xl/worksheets/sheet1.xml") ??
    readZipEntry(bytes, entries, "xl/worksheets/sheet.xml");
  if (!sheet) {
    throw new AelvoError("TOOL_INPUT_INVALID", "XLSX archive has no worksheets/sheet1.xml");
  }
  const rows: string[] = [];
  const cellRegex = /<c\s([^>]*)>([\s\S]*?)<\/c>/g;
  let cellMatch: RegExpExecArray | null;
  while ((cellMatch = cellRegex.exec(sheet.toString("utf8"))) !== null && rows.length < 500) {
    const attrs = cellMatch[1] ?? "";
    const body = cellMatch[2] ?? "";
    const type = /\bt="([^"]+)"/.exec(attrs)?.[1];
    const ref = /\br="([A-Z]+[0-9]+)"/.exec(attrs)?.[1] ?? "?";
    let value = "";
    if (type === "s") {
      const index = Number(/<v>(\d+)<\/v>/.exec(body)?.[1] ?? "-1");
      value = shared[index] ?? "";
    } else if (type === "inlineStr") {
      value = [...body.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)].map((m) => decodeXmlText(m[1] ?? "")).join("");
    } else {
      value = decodeXmlText(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? "");
    }
    if (value.length > 0) rows.push(`${ref}\t${value}`);
  }
  return rows.join("\n");
}

function decodePdfLiteral(raw: string): string {
  return raw
    .replace(/\\([nrtbf()\\])/g, (_, esc: string) => {
      switch (esc) {
        case "n":
          return "\n";
        case "r":
          return "\r";
        case "t":
          return "\t";
        case "b":
          return "\b";
        case "f":
          return "\f";
        case "(":
          return "(";
        case ")":
          return ")";
        default:
          return "\\";
      }
    })
    .replace(/\\([0-7]{1,3})/g, (_, oct: string) => String.fromCharCode(parseInt(oct, 8)));
}

function extractPdfText(bytes: Buffer): { text: string; foundStreams: number } {
  const source = bytes.toString("latin1");
  if (/\/Encrypt\s+\d+\s+\d+\s+R/.test(source)) {
    throw new AelvoError("TOOL_INPUT_INVALID", "Encrypted PDF documents are not supported");
  }
  const pieces: string[] = [];
  let foundStreams = 0;
  const streamRegex = /<<([\s\S]{0,2000}?)>>\s*stream\r?\n/g;
  let match: RegExpExecArray | null;
  while ((match = streamRegex.exec(source)) !== null) {
    const dict = match[1] ?? "";
    const dataStart = match.index + match[0].length;
    const endIndex = source.indexOf("endstream", dataStart);
    if (endIndex < 0) continue;
    let raw = Buffer.from(source.slice(dataStart, endIndex), "latin1");
    while (raw.length >= 2 && raw[raw.length - 2] === 0x0d && raw[raw.length - 1] === 0x0a) {
      raw = raw.subarray(0, raw.length - 2);
    }
    if (/\/FlateDecode/.test(dict)) {
      try {
        raw = inflateSync(raw, { maxOutputLength: 4 * 1024 * 1024 });
      } catch {
        continue;
      }
    }
    const content = raw.toString("latin1");
    if (!/\bBT\b/.test(content)) continue;
    foundStreams++;
    const textChunks: string[] = [];
    for (const block of content.match(/BT[\s\S]{0,50000}?ET/g) ?? []) {
      const tokenRegex = /\((?:\\.|[^\\)])*\)\s*(?:Tj|TJ|'|")|\[((?:\\.|[^\]])*)\]\s*TJ/g;
      let token: RegExpExecArray | null;
      while ((token = tokenRegex.exec(block)) !== null) {
        const literalSource = token[0] ?? "";
        const literalRegex = /\((?:\\.|[^\\)])*\)/g;
        let literal: RegExpExecArray | null;
        while ((literal = literalRegex.exec(literalSource)) !== null) {
          textChunks.push(decodePdfLiteral(literal[0]!.slice(1, -1)));
        }
        if (/\b(?:T\*|Td|TD|ET)\b/.test(literalSource)) textChunks.push("\n");
      }
      textChunks.push("\n");
    }
    if (textChunks.length > 0) pieces.push(textChunks.join(""));
  }
  return { text: pieces.join("\n"), foundStreams };
}

function finish(format: DocumentFormat, raw: string, maxOutputBytes: number, limitations: string[]): ExtractedDocument {
  const sanitized = sanitizeDocumentText(raw, maxOutputBytes);
  return {
    format,
    text: sanitized.text.trim(),
    truncated: sanitized.truncated,
    limitations,
  };
}

/**
 * Bounded, side-effect-free document text extraction.
 *
 * Limits: input 8 MiB, output 64 KiB, 512 zip entries, 32 MiB uncompressed zip
 * total, 16 MiB per entry, 100:1 compression ratio. Documents are never executed,
 * macros are never run, and encrypted archives/PDFs are rejected. There is no OCR:
 * scanned PDFs yield a limitation instead of fabricated text.
 */
export function extractDocumentText(options: ExtractDocumentOptions): ExtractedDocument {
  const maxInput = options.maxInputBytes ?? DEFAULT_MAX_INPUT_BYTES;
  const maxOutput = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  if (options.bytes.length > maxInput) {
    throw new AelvoError("TOOL_INPUT_INVALID", `Document exceeds the ${maxInput} byte input limit`);
  }
  const format = detectDocumentFormat(options.filename, options.mimeType);
  const limitations: string[] = [];

  switch (format) {
    case "text":
    case "markdown":
      return finish(format, decodeUtf8(options.bytes), maxOutput, limitations);
    case "csv": {
      const decoded = decodeUtf8(options.bytes);
      limitations.push("delimited_quoting_not_interpreted");
      return finish(format, renderDelimited(decoded, ",", 500, 100), maxOutput, limitations);
    }
    case "tsv": {
      const decoded = decodeUtf8(options.bytes);
      limitations.push("delimited_quoting_not_interpreted");
      return finish(format, renderDelimited(decoded, "\t", 500, 100), maxOutput, limitations);
    }
    case "json": {
      const decoded = decodeUtf8(options.bytes);
      try {
        return finish(format, JSON.stringify(JSON.parse(decoded), null, 2), maxOutput, limitations);
      } catch {
        limitations.push("invalid_json_returned_as_text");
        return finish(format, decoded, maxOutput, limitations);
      }
    }
    case "docx":
      limitations.push("formatting_and_tables_not_preserved");
      return finish(format, extractDocx(options.bytes), maxOutput, limitations);
    case "xlsx":
      limitations.push("formulas_not_evaluated");
      return finish(format, extractXlsx(options.bytes), maxOutput, limitations);
    case "pdf": {
      limitations.push("layout_not_preserved");
      const extracted = extractPdfText(options.bytes);
      if (extracted.foundStreams === 0 || extracted.text.trim().length === 0) {
        limitations.push("no_extractable_text_layer_ocr_not_implemented");
        return { format, text: "", truncated: false, limitations };
      }
      return finish(format, extracted.text, maxOutput, limitations);
    }
    default:
      throw new AelvoError("TOOL_UNAVAILABLE", `Unsupported document format for '${options.filename}'`);
  }
}
