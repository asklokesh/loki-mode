// Draws the Hub's icons into public/icons: Autonomi's six dots in violet on the brand paper, as PNG and SVG. Run by hand (bun icons.ts) when the mark changes.
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { crc32, deflateSync } from "node:zlib";

const VIOLET = [0x6d, 0x3a, 0xe8];
const PAPER = [0xf4, 0xf3, 0xf1];
const out = join(import.meta.dir, "public", "icons");

// The six dots of docs/images/autonomi.svg (a 24 box, radius 3) on a 100 by 100 grid. A maskable icon may be cut to a circle of radius 40, so its dots are smaller.
const DOTS = [[12, 4], [8, 12], [16, 12], [4, 20], [12, 20], [20, 20]] as const;
const dots = (maskable: boolean) => DOTS.map(([x, y]) => { const k = maskable ? 2.7 : 3.4; return { x: 50 + (x - 12) * k, y: 50 + (y - 12) * k, r: 3 * k }; });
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

const FINE = 8; // each pixel is read at 8 by 8 points, so an edge is smooth

function png(size: number, maskable: boolean): Buffer {
  const mark = dots(maskable), rows = Buffer.alloc(size * (size * 4 + 1)); // each row starts with filter byte 0
  for (let py = 0; py < size; py++) {
    for (let px = 0; px < size; px++) {
      let square = 0, dot = 0;
      for (let i = 0; i < FINE * FINE; i++) {
        const x = ((px + ((i % FINE) + 0.5) / FINE) * 100) / size, y = ((py + (Math.floor(i / FINE) + 0.5) / FINE) * 100) / size;
        if (!inSquare(x, y, maskable)) continue;
        square++;
        if (mark.some((d) => (x - d.x) ** 2 + (y - d.y) ** 2 <= d.r * d.r)) dot++;
      }
      if (!square) continue;
      const color = PAPER.map((c, i) => Math.round(c + ((VIOLET[i]! - c) * dot) / square));
      rows.set([...color, Math.round((255 * square) / (FINE * FINE))], py * (size * 4 + 1) + 1 + px * 4);
    }
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 6, 0, 0, 0], 8); // 8 bits, RGBA
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(rows, { level: 9 })), chunk("IEND", new Uint8Array(0))]);
}

const hex = (c: number[]) => `#${c.map((n) => n.toString(16).padStart(2, "0")).join("").toUpperCase()}`;
const at = (n: number) => String(Math.round(n * 100) / 100);
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100"><rect width="100" height="100" rx="${RADIUS}" fill="${hex(PAPER)}"/><g fill="${hex(VIOLET)}">${dots(false).map((d) => `<circle cx="${at(d.x)}" cy="${at(d.y)}" r="${at(d.r)}"/>`).join("")}</g></svg>\n`;

mkdirSync(out, { recursive: true });
writeFileSync(join(out, "icon.svg"), svg);
// iOS rounds the home screen icon itself and draws clear corners black, so the 180 one fills its square.
writeFileSync(join(out, "icon-180.png"), png(180, true));
writeFileSync(join(out, "icon-192.png"), png(192, false));
writeFileSync(join(out, "icon-512.png"), png(512, false));
writeFileSync(join(out, "icon-512-maskable.png"), png(512, true));
