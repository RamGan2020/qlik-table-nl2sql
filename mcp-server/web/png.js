// Генерация PNG-иллюстраций для презентаций без внешних зависимостей:
// растровый canvas (RGB), простые фигуры/градиенты и PNG-энкодер на zlib.

import { deflateSync } from 'node:zlib';

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function parseColor(color) {
  if (Array.isArray(color)) return color;
  const hex = String(color).replace('#', '');
  return [
    parseInt(hex.slice(0, 2), 16),
    parseInt(hex.slice(2, 4), 16),
    parseInt(hex.slice(4, 6), 16),
  ];
}

function lerp(a, b, t) {
  return a + (b - a) * t;
}

function createCanvas(width, height, color = '#ffffff') {
  const canvas = { width, height, data: Buffer.alloc(width * height * 3) };
  const [r, g, b] = parseColor(color);
  for (let i = 0; i < width * height; i++) {
    canvas.data[i * 3] = r;
    canvas.data[i * 3 + 1] = g;
    canvas.data[i * 3 + 2] = b;
  }
  return canvas;
}

function blendPixel(canvas, x, y, col, alpha = 1) {
  const px = Math.round(x);
  const py = Math.round(y);
  if (px < 0 || py < 0 || px >= canvas.width || py >= canvas.height) return;
  const i = (py * canvas.width + px) * 3;
  if (alpha >= 1) {
    canvas.data[i] = col[0];
    canvas.data[i + 1] = col[1];
    canvas.data[i + 2] = col[2];
  } else {
    canvas.data[i] = Math.round(canvas.data[i] * (1 - alpha) + col[0] * alpha);
    canvas.data[i + 1] = Math.round(canvas.data[i + 1] * (1 - alpha) + col[1] * alpha);
    canvas.data[i + 2] = Math.round(canvas.data[i + 2] * (1 - alpha) + col[2] * alpha);
  }
}

function fillGradient(canvas, c1, c2, c3 = null) {
  const a = parseColor(c1);
  const b = parseColor(c2);
  const c = c3 ? parseColor(c3) : null;
  for (let y = 0; y < canvas.height; y++) {
    for (let x = 0; x < canvas.width; x++) {
      const t = x / Math.max(1, canvas.width - 1);
      let col;
      if (c) {
        if (t < 0.55) {
          const k = t / 0.55;
          col = [lerp(a[0], b[0], k), lerp(a[1], b[1], k), lerp(a[2], b[2], k)];
        } else {
          const k = (t - 0.55) / 0.45;
          col = [lerp(b[0], c[0], k), lerp(b[1], c[1], k), lerp(b[2], c[2], k)];
        }
      } else {
        col = [lerp(a[0], b[0], t), lerp(a[1], b[1], t), lerp(a[2], b[2], t)];
      }
      const i = (y * canvas.width + x) * 3;
      canvas.data[i] = Math.round(col[0]);
      canvas.data[i + 1] = Math.round(col[1]);
      canvas.data[i + 2] = Math.round(col[2]);
    }
  }
}

function fillRect(canvas, x, y, w, h, color, alpha = 1) {
  const col = parseColor(color);
  const x0 = Math.max(0, Math.round(x));
  const y0 = Math.max(0, Math.round(y));
  const x1 = Math.min(canvas.width, Math.round(x + w));
  const y1 = Math.min(canvas.height, Math.round(y + h));
  for (let py = y0; py < y1; py++) {
    for (let px = x0; px < x1; px++) {
      blendPixel(canvas, px, py, col, alpha);
    }
  }
}

function fillCircle(canvas, cx, cy, radius, color, alpha = 1) {
  const col = parseColor(color);
  const r2 = radius * radius;
  const x0 = Math.max(0, Math.floor(cx - radius));
  const x1 = Math.min(canvas.width - 1, Math.ceil(cx + radius));
  const y0 = Math.max(0, Math.floor(cy - radius));
  const y1 = Math.min(canvas.height - 1, Math.ceil(cy + radius));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const dx = x - cx;
      const dy = y - cy;
      if (dx * dx + dy * dy <= r2) blendPixel(canvas, x, y, col, alpha);
    }
  }
}

function fillRing(canvas, cx, cy, radius, thickness, color, alpha = 1) {
  const col = parseColor(color);
  const outer = radius * radius;
  const inner = Math.max(0, radius - thickness) ** 2;
  const x0 = Math.max(0, Math.floor(cx - radius));
  const x1 = Math.min(canvas.width - 1, Math.ceil(cx + radius));
  const y0 = Math.max(0, Math.floor(cy - radius));
  const y1 = Math.min(canvas.height - 1, Math.ceil(cy + radius));
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const d2 = (x - cx) ** 2 + (y - cy) ** 2;
      if (d2 <= outer && d2 >= inner) blendPixel(canvas, x, y, col, alpha);
    }
  }
}

function fillRoundedRect(canvas, x, y, w, h, radius, color, alpha = 1) {
  const r = Math.min(radius, w / 2, h / 2);
  fillRect(canvas, x + r, y, w - 2 * r, h, color, alpha);
  fillRect(canvas, x, y + r, w, h - 2 * r, color, alpha);
  fillCircle(canvas, x + r, y + r, r, color, alpha);
  fillCircle(canvas, x + w - r, y + r, r, color, alpha);
  fillCircle(canvas, x + r, y + h - r, r, color, alpha);
  fillCircle(canvas, x + w - r, y + h - r, r, color, alpha);
}

function drawLine(canvas, x0, y0, x1, y1, color, thickness = 2, alpha = 1) {
  const col = parseColor(color);
  const dx = x1 - x0;
  const dy = y1 - y0;
  const steps = Math.max(1, Math.ceil(Math.hypot(dx, dy)));
  const r = Math.max(0.5, thickness / 2);
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    fillCircle(canvas, x0 + dx * t, y0 + dy * t, r, col, alpha);
  }
}

function fillPolygon(canvas, points, color, alpha = 1) {
  const col = parseColor(color);
  const xs = points.map((p) => p[0]);
  const ys = points.map((p) => p[1]);
  const minX = Math.max(0, Math.floor(Math.min(...xs)));
  const maxX = Math.min(canvas.width - 1, Math.ceil(Math.max(...xs)));
  const minY = Math.max(0, Math.floor(Math.min(...ys)));
  const maxY = Math.min(canvas.height - 1, Math.ceil(Math.max(...ys)));
  for (let y = minY; y <= maxY; y++) {
    for (let x = minX; x <= maxX; x++) {
      let inside = false;
      for (let i = 0, j = points.length - 1; i < points.length; j = i++) {
        const xi = points[i][0];
        const yi = points[i][1];
        const xj = points[j][0];
        const yj = points[j][1];
        const intersect = ((yi > y) !== (yj > y)) &&
          (x < ((xj - xi) * (y - yi)) / (yj - yi || 1e-9) + xi);
        if (intersect) inside = !inside;
      }
      if (inside) blendPixel(canvas, x, y, col, alpha);
    }
  }
}

function drawSparkle(canvas, cx, cy, radius, color, alpha = 1) {
  const pts = [];
  const inner = radius * 0.3;
  for (let i = 0; i < 8; i++) {
    const angle = (Math.PI / 4) * i - Math.PI / 2;
    const r = i % 2 === 0 ? radius : inner;
    pts.push([cx + Math.cos(angle) * r, cy + Math.sin(angle) * r]);
  }
  fillPolygon(canvas, pts, color, alpha);
}

function encodePng(canvas) {
  const { width, height, data } = canvas;
  const rowLength = width * 3 + 1;
  const raw = Buffer.alloc(rowLength * height);
  for (let y = 0; y < height; y++) {
    raw[y * rowLength] = 0; // filter: None
    data.copy(raw, y * rowLength + 1, y * width * 3, (y + 1) * width * 3);
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // color type: truecolor RGB
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

function normalizeSeries(values) {
  const nums = (Array.isArray(values) ? values : [])
    .map((v) => Number(v))
    .filter((v) => Number.isFinite(v) && v >= 0)
    .slice(0, 7);
  if (nums.length < 2) return [0.36, 0.58, 0.44, 0.72, 0.55, 0.86, 0.64];
  const max = Math.max(...nums, 1e-9);
  const norm = nums.map((v) => Math.max(0.14, v / max));
  while (norm.length < 7) norm.push(norm[norm.length % norm.length] * 0.85 + 0.08);
  return norm.slice(0, 7);
}

function drawDashboardMotif(canvas, values, area) {
  const { x, y, w, h } = area;
  fillRoundedRect(canvas, x, y, w, h, 30, '#ffffff', 0.1);
  fillRect(canvas, x + 38, y + 36, 132, 10, '#ffffff', 0.55);
  fillRect(canvas, x + 38, y + 56, 78, 7, '#ffffff', 0.3);

  const plotX = x + 42;
  const plotY = y + 96;
  const plotW = w - 84;
  const plotH = h - 152;
  const baseY = plotY + plotH;
  for (let i = 0; i <= 3; i++) {
    const gy = plotY + (plotH / 3) * i;
    fillRect(canvas, plotX, gy, plotW, 2, '#ffffff', 0.1);
  }

  const series = normalizeSeries(values);
  const n = series.length;
  const slot = plotW / n;
  const barW = slot * 0.46;
  const barColors = ['#8bb8ff', '#7aa7ff', '#6f9bff', '#8f9fff', '#a5a8ff', '#b6b1ff', '#c4c7ff'];
  const linePoints = [];
  for (let i = 0; i < n; i++) {
    const bh = Math.max(8, series[i] * plotH);
    const bx = plotX + slot * i + (slot - barW) / 2;
    const by = baseY - bh;
    fillRoundedRect(canvas, bx, by, barW, bh, Math.min(8, barW / 2), barColors[i % barColors.length], 0.9);
    linePoints.push([plotX + slot * i + slot / 2, by - 4]);
  }
  fillRect(canvas, plotX, baseY, plotW, 2, '#ffffff', 0.25);

  for (let i = 1; i < linePoints.length; i++) {
    drawLine(
      canvas,
      linePoints[i - 1][0], linePoints[i - 1][1],
      linePoints[i][0], linePoints[i][1],
      '#ffffff', 3, 0.7,
    );
  }
  for (const [px, py] of linePoints) {
    fillCircle(canvas, px, py, 7, '#ffffff', 0.22);
    fillCircle(canvas, px, py, 4, '#ffffff', 0.95);
  }
}

export function renderCoverPng(values = [], width = 1280, height = 720) {
  const canvas = createCanvas(width, height, '#0b1b4d');
  fillGradient(canvas, '#071433', '#1e4bb8', '#5a4bdb');

  // Декоративные полупрозрачные окружности и сетка точек
  fillCircle(canvas, width * 0.86, height * 0.16, width * 0.24, '#8db4ff', 0.14);
  fillCircle(canvas, width * 0.68, height * 0.9, width * 0.3, '#6d5efc', 0.18);
  for (let gy = 0; gy < 7; gy++) {
    for (let gx = 0; gx < 9; gx++) {
      const px = width * 0.54 + gx * 44;
      const py = height * 0.12 + gy * 44;
      if (px < width - 30 && py < height - 30) {
        fillCircle(canvas, px, py, 1.7, '#ffffff', 0.12);
      }
    }
  }

  drawDashboardMotif(canvas, values, {
    x: width * 0.57,
    y: height * 0.16,
    w: width * 0.37,
    h: height * 0.68,
  });

  drawSparkle(canvas, width * 0.09, height * 0.82, 16, '#ffffff', 0.6);
  drawSparkle(canvas, width * 0.13, height * 0.1, 10, '#ffffff', 0.35);
  return encodePng(canvas);
}

export function renderClosingPng(width = 960, height = 540) {
  const canvas = createCanvas(width, height, '#071433');
  fillGradient(canvas, '#071433', '#173e9e', '#4d42c8');
  fillCircle(canvas, width * 0.78, height * 0.5, width * 0.3, '#8db4ff', 0.13);
  fillRing(canvas, width * 0.82, height * 0.42, width * 0.17, 10, '#ffffff', 0.16);
  fillRing(canvas, width * 0.82, height * 0.42, width * 0.11, 7, '#ffffff', 0.12);
  fillRing(canvas, width * 0.82, height * 0.42, width * 0.055, 5, '#ffffff', 0.1);
  for (let i = 0; i < 5; i++) {
    const bh = 60 + ((i * 53) % 120);
    fillRoundedRect(
      canvas,
      width * 0.06 + i * 38,
      height - 90 - bh,
      24,
      bh,
      7,
      i % 2 === 0 ? '#7aa7ff' : '#a5a8ff',
      0.55,
    );
  }
  drawSparkle(canvas, width * 0.69, height * 0.72, 14, '#ffffff', 0.5);
  drawSparkle(canvas, width * 0.9, height * 0.18, 9, '#ffffff', 0.35);
  return encodePng(canvas);
}

export function renderLogoPng(size = 180) {
  const canvas = createCanvas(size, size, '#ffffff');
  const pad = Math.round(size * 0.07);
  const w = size - pad * 2;
  // Градиентная скруглённая плитка: рисуем вручную по пикселям
  const c1 = parseColor('#4f8cff');
  const c2 = parseColor('#6d5efc');
  const radius = size * 0.24;
  for (let y = pad; y < size - pad; y++) {
    for (let x = pad; x < size - pad; x++) {
      const dx = Math.max(pad + radius - x, 0, x - (size - pad - radius));
      const dy = Math.max(pad + radius - y, 0, y - (size - pad - radius));
      if (dx * dx + dy * dy > radius * radius) continue;
      const t = (x - pad + y - pad) / (2 * w);
      const col = [lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t)];
      blendPixel(canvas, x, y, col, 1);
    }
  }
  drawSparkle(canvas, size / 2, size / 2, size * 0.24, '#ffffff', 0.98);
  drawSparkle(canvas, size * 0.68, size * 0.32, size * 0.06, '#ffffff', 0.7);
  return encodePng(canvas);
}
