// Draws the Hub's icons into public/icons: the L on the brand square, as PNG and SVG. Run by hand (bun icons.ts) when the mark changes.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

const BRAND = [0x3d, 0x3a, 0x9c];
const WHITE = [0xff, 0xff, 0xff];
const out = join(import.meta.dir, "public", "icons");

// The L on a 100 by 100 grid, as two rectangles: the upright and the foot.
const L = [
  { x: 33, y: 24, w: 13, h: 52 },
  { x: 33, y: 63, w: 36, h: 13 },
];
const RADIUS = 22;

// Is the point inside the rounded square that fills the grid? A maskable icon has no corners: the system cuts its own.
function inSquare(x: number, y: number, maskable: boolean): boolean {
  if (maskable) return true;
  const dx = Math.max(RADIUS - x, x - (100 - RADIUS), 0);
  const dy = Math.max(RADIUS - y, y - (100 - RADIUS), 0);
  return dx * dx + dy * dy <= RADIUS * RADIUS;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length);
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(body));
  return Buffer.concat([head, body, tail]);
}

function png(size: number, maskable: boolean): Buffer {
  const rows = Buffer.alloc(size * (size * 4 + 1)); // each row starts with filter byte 0
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      const x = ((px + 0.5) * 100) / size;
      const y = ((py + 0.5) * 100) / size;
      if (!inSquare(x, y, maskable)) continue;
      const mark = L.some((r) => x >= r.x && x < r.x + r.w && y >= r.y && y < r.y + r.h);
      rows.set([...(mark ? WHITE : BRAND), 255], py * (size * 4 + 1) + 1 + px * 4);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8 bits, RGBA
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND", new Uint8Array(0))]);
}

const hex = (c: number[]) => `#${c.map((n) => n.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="${RADIUS}" fill="${hex(BRAND)}"/>${L.map((r) => `<rect x="${r.x}" y="${r.y}" width="${r.w}" height="${r.h}" fill="${hex(WHITE)}"/>`).join("")}</svg>\n`;

mkdirSync(out, { recursive: true });
writeFileSync(join(out, "icon.svg"), svg);
// iOS rounds the home screen icon itself and draws clear corners black, so the 180 one fills its square.
writeFileSync(join(out, "icon-180.png"), png(180, true));
writeFileSync(join(out, "icon-192.png"), png(192, false));
writeFileSync(join(out, "icon-512.png"), png(512, false));
writeFileSync(join(out, "icon-512-maskable.png"), png(512, true));
