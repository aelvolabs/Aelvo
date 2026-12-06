import { mkdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { join } from "node:path";

/**
 * Dependency-free desktop icon generator.
 *
 * Produces the PNG sizes Tauri expects plus a Windows .ico that embeds a
 * 256x256 PNG (supported by Windows Vista and later). Run:
 *   node scripts/gen-desktop-icon.mjs
 */

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let i = 0; i < 8; i += 1) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

function png(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const center = (size - 1) / 2;
  for (let y = 0; y < size; y += 1) {
    const row = y * (size * 4 + 1);
    raw[row] = 0; // filter: none
    for (let x = 0; x < size; x += 1) {
      const dx = (x - center) / center;
      const dy = (y - center) / center;
      const distance = Math.sqrt(dx * dx + dy * dy);
      const offset = row + 1 + x * 4;
      const inCircle = distance <= 0.92;
      const inner = distance <= 0.38;
      if (!inCircle) {
        raw[offset] = 0;
        raw[offset + 1] = 0;
        raw[offset + 2] = 0;
        raw[offset + 3] = 0;
        continue;
      }
      if (inner) {
        raw[offset] = 0x2b;
        raw[offset + 1] = 0x1b;
        raw[offset + 2] = 0x12;
        raw[offset + 3] = 255;
      } else {
        const t = Math.max(0, Math.min(1, (x + y) / (size * 2)));
        raw[offset] = 246 - Math.round(45 * t);
        raw[offset + 1] = 140 + Math.round(30 * (1 - t));
        raw[offset + 2] = 70 + Math.round(90 * (1 - t));
        raw[offset + 3] = 255;
      }
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", ihdr),
    chunk("IDAT", deflateSync(raw, { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

function ico(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);
  const entries = [];
  let offset = 6 + images.length * 16;
  for (const image of images) {
    const entry = Buffer.alloc(16);
    entry[0] = image.size >= 256 ? 0 : image.size;
    entry[1] = image.size >= 256 ? 0 : image.size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(image.data.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += image.data.length;
    entries.push(entry);
  }
  return Buffer.concat([header, ...entries, ...images.map((image) => image.data)]);
}

const outDir = join("src-tauri", "icons");
mkdirSync(outDir, { recursive: true });

const sizes = [32, 128, 256, 512];
const generated = new Map();
for (const size of sizes) {
  const data = png(size);
  generated.set(size, data);
  const name = size === 512 ? "icon.png" : `${size}x${size}.png`;
  writeFileSync(join(outDir, name), data);
}
writeFileSync(
  join(outDir, "icon.ico"),
  ico([
    { size: 32, data: generated.get(32) },
    { size: 128, data: generated.get(128) },
    { size: 256, data: generated.get(256) },
  ]),
);
process.stdout.write(`Wrote desktop icons to ${outDir}\n`);
