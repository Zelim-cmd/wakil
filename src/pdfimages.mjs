// Картинки внутри PDF: таблицы цен, вставленные картинкой (ИИ прочитает их отдельно), и фото отелей (в карточки — после проверки владельцем).
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { log } from './config.mjs';

const CRC = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  let c = 0xffffffff;
  for (const b of body) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  const out = Buffer.alloc(body.length + 8);
  out.writeUInt32BE(data.length, 0); body.copy(out, 4); out.writeUInt32BE((c ^ 0xffffffff) >>> 0, body.length + 4);
  return out;
}
/** Пиксели → PNG без внешних программ. channels: 1, 3 или 4. */
export function png(data, width, height, channels) {
  const head = Buffer.alloc(13);
  head.writeUInt32BE(width, 0); head.writeUInt32BE(height, 4); head[8] = 8; head[9] = { 1: 0, 3: 2, 4: 6 }[channels];
  const row = width * channels, raw = Buffer.alloc((row + 1) * height), src = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  for (let y = 0; y < height; y++) src.copy(raw, y * (row + 1) + 1, y * row, (y + 1) * row);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', head), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
/** Доля четырёх самых частых цветов: у таблицы почти вся картинка — фон и заливка, у фото цвета разные. */
function flatness(data, n, ch) {
  const count = new Map(), step = Math.max(1, Math.floor(n / 6000));
  let k = 0;
  for (let j = 0; j < n; j += step, k++) {
    const o = j * ch, g = (i) => data[o + (ch >= 3 ? i : 0)] >> 4;
    const c = (g(0) << 8) | (g(1) << 4) | g(2);
    count.set(c, (count.get(c) || 0) + 1);
  }
  return [...count.values()].sort((a, b) => b - a).slice(0, 4).reduce((a, b) => a + b, 0) / k;
}

/**
 * → { pages: число страниц, texts: [текст страниц], tables: [{page, buf}], photos: [{page, buf, width, height}] }
 * Картинки, которые повторяются на трёх и более страницах, — оформление (шапка, логотип): пропускаем.
 */
export async function pdfPictures(file, { maxPages = 60, maxTables = 40, photos: wantPhotos = true } = {}) {
  const none = { pages: 0, texts: [], tables: [], photos: [] };
  let unpdf;
  try { unpdf = await import('unpdf'); } catch { return none; }
  let pdf, texts;
  try {
    pdf = await unpdf.getDocumentProxy(new Uint8Array(fs.readFileSync(file)));
    ({ text: texts } = await unpdf.extractText(pdf, { mergePages: false }));
  } catch (e) { log('Картинки PDF:', e.message); return none; }
  const found = [], seenOn = new Map();
  for (let p = 1; p <= Math.min(pdf.numPages, maxPages); p++) {
    let list = [];
    try { list = await unpdf.extractImages(pdf, p); } catch { continue; }
    const here = new Set();
    for (const im of list) {
      const n = im.width * im.height, ch = Math.round(im.data.length / n);
      if (im.width < 300 || im.height < 120 || ![1, 3, 4].includes(ch)) continue;
      const sha = crypto.createHash('md5').update(im.data).digest('hex');
      if (here.has(sha)) continue;
      here.add(sha);
      seenOn.set(sha, (seenOn.get(sha) || 0) + 1);
      if (seenOn.get(sha) >= 3) continue;
      const flat = flatness(im.data, n, ch);
      if (flat < 0.6 && !wantPhotos) continue;
      found.push({ page: p, sha, table: flat >= 0.6, width: im.width, height: im.height, buf: png(im.data, im.width, im.height, ch) });
    }
  }
  const once = found.filter((x) => seenOn.get(x.sha) < 3);
  return { pages: pdf.numPages, texts: Array.isArray(texts) ? texts : [String(texts || '')], tables: once.filter((x) => x.table).slice(0, maxTables), photos: once.filter((x) => !x.table) };
}
export function writePng(dir, buf) {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `pic-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.png`);
  fs.writeFileSync(f, buf);
  return f;
}
