// The cockpit's home-screen icon, drawn here and encoded as PNG in memory: no image files in the repo to keep in step.
// An amber disc in a fainter amber orbit on the cockpit's dark ground. Full bleed, so iOS's own corner mask and a
// maskable icon's crop (the centre 80 %) both keep the whole mark. Pure: node:zlib only compresses.
import { deflateSync } from 'node:zlib';

const BG = [0x13, 0x12, 0x10], AMBER = [0xf0, 0xa2, 0x4b];
const DISC = 0.22, ORBIT = 0.34, ORBIT_W = 0.035, ORBIT_ALPHA = 0.45, SAMPLES = 4;

// How much of the pixel at (x, y) the mark covers: the disc fully, the orbit at ORBIT_ALPHA; 4x4 samples per pixel.
function cover(x: number, y: number, size: number): number {
  const c = size / 2;
  let sum = 0;
  for (let i = 0; i < SAMPLES; i++) for (let j = 0; j < SAMPLES; j++) {
    const d = Math.hypot(x + (i + 0.5) / SAMPLES - c, y + (j + 0.5) / SAMPLES - c) / size;
    sum += d <= DISC ? 1 : Math.abs(d - ORBIT) <= ORBIT_W / 2 ? ORBIT_ALPHA : 0;
  }
  return sum / (SAMPLES * SAMPLES);
}

const CRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; }
  return t;
})();
function crc32(b: Buffer): number {
  let c = 0xffffffff;
  for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4), crc = Buffer.alloc(4), body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  len.writeUInt32BE(data.length); crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

// An 8-bit RGB PNG, size x size.
export function iconPng(size: number): Buffer {
  const row = 1 + size * 3, raw = Buffer.alloc(row * size);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const a = cover(x, y, size), o = y * row + 1 + x * 3;
    for (let k = 0; k < 3; k++) raw[o + k] = Math.round(BG[k] + (AMBER[k] - BG[k]) * a);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0); ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; ihdr[9] = 2; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// The sizes the page and the manifest name: Apple's home-screen icon, and the manifest's two (512 also maskable).
export const ICONS: Record<string, number> = { '/apple-touch-icon.png': 180, '/icons/icon-192.png': 192, '/icons/icon-512.png': 512 };
