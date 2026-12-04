/**
 * Erzeugt die Extension-Icons (16/32/48/128 px) als PNG – ohne externe Abhängigkeiten.
 * Aufruf: node tools/generate-icons.mjs
 */
import { writeFileSync, mkdirSync } from 'node:fs';
import { deflateSync, crc32 } from 'node:zlib';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.resolve(here, '../extension/icons');
mkdirSync(outDir, { recursive: true });

// Schlichtes Design: weiche Akzentfarbe, dunkles Play-Symbol
const FROM = [143, 138, 255]; // #8f8aff
const TO = [169, 165, 255]; // #a9a5ff
const INK = [18, 18, 22]; // #121216
const SUPERSAMPLE = 4;

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const typeAndData = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typeAndData) >>> 0);
  return Buffer.concat([length, typeAndData, crc]);
}

function encodePng(size, rgba) {
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // Bit-Tiefe
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    raw[y * (size * 4 + 1)] = 0;
    rgba.copy(raw, y * (size * 4 + 1) + 1, y * size * 4, (y + 1) * size * 4);
  }
  return Buffer.concat([
    header,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function insideRoundedRect(x, y, size, radius) {
  const rx = Math.min(Math.max(x, radius), size - radius);
  const ry = Math.min(Math.max(y, radius), size - radius);
  return (x - rx) ** 2 + (y - ry) ** 2 <= radius ** 2;
}

function sign(px, py, ax, ay, bx, by) {
  return (px - bx) * (ay - by) - (ax - bx) * (py - by);
}

function insideTriangle(px, py, a, b, c) {
  const d1 = sign(px, py, a[0], a[1], b[0], b[1]);
  const d2 = sign(px, py, b[0], b[1], c[0], c[1]);
  const d3 = sign(px, py, c[0], c[1], a[0], a[1]);
  const hasNeg = d1 < 0 || d2 < 0 || d3 < 0;
  const hasPos = d1 > 0 || d2 > 0 || d3 > 0;
  return !(hasNeg && hasPos);
}

function insideCircle(px, py, cx, cy, r) {
  return (px - cx) ** 2 + (py - cy) ** 2 <= r * r;
}

function render(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const radius = size * 0.24;
  // Play-Dreieck, leicht nach rechts versetzt (optische Mitte)
  const a = [size * 0.38, size * 0.27];
  const b = [size * 0.38, size * 0.73];
  const c = [size * 0.76, size * 0.5];
  // Zwei kleine "Personen"-Punkte unten links
  const dots = [
    [size * 0.22, size * 0.8, size * 0.075],
    [size * 0.36, size * 0.8, size * 0.075],
  ];

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      let bgCoverage = 0;
      let fgCoverage = 0;
      for (let sy = 0; sy < SUPERSAMPLE; sy += 1) {
        for (let sx = 0; sx < SUPERSAMPLE; sx += 1) {
          const px = x + (sx + 0.5) / SUPERSAMPLE;
          const py = y + (sy + 0.5) / SUPERSAMPLE;
          if (!insideRoundedRect(px, py, size, radius)) continue;
          bgCoverage += 1;
          const isForeground =
            insideTriangle(px, py, a, b, c) || dots.some(([cx, cy, r]) => insideCircle(px, py, cx, cy, r));
          if (isForeground) fgCoverage += 1;
        }
      }
      const samples = SUPERSAMPLE * SUPERSAMPLE;
      const alpha = bgCoverage / samples;
      const fg = bgCoverage ? fgCoverage / bgCoverage : 0;
      const t = (x + y) / (2 * size);
      const base = FROM.map((from, i) => from + (TO[i] - from) * t);
      const color = base.map((channel, i) => Math.round(channel * (1 - fg) + INK[i] * fg));
      const offset = (y * size + x) * 4;
      pixels[offset] = color[0];
      pixels[offset + 1] = color[1];
      pixels[offset + 2] = color[2];
      pixels[offset + 3] = Math.round(alpha * 255);
    }
  }
  return pixels;
}

for (const size of [16, 32, 48, 128]) {
  const file = path.join(outDir, `icon${size}.png`);
  writeFileSync(file, encodePng(size, render(size)));
  console.log(`✓ ${path.relative(process.cwd(), file)}`);
}
