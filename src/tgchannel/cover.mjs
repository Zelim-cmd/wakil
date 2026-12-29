// Обложка поста «Указатель»: сверху настоящее фото, снизу дорожный знак с главным числом. Без фото — знак на всю картинку.
// Рисует ffmpeg (он уже стоит для Студии): фото обрезаем, знак и надписи — слой ASS. Картинки отелей ИИ не рисует никогда.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFf, probe, FONTS_DIR } from '../studio/ffmpeg.mjs';
import { assColor, assText } from '../studio/text.mjs';

const SIZE = 1080, LEFT = 84, RIGHT = 996, WIDTH = RIGHT - LEFT;
const GREEN = '#0A5A3C', WHITE = '#FFFFFF';
const FONT = 'PT Sans Narrow', FILES = { true: 'PTSansNarrow-Bold.ttf', false: 'PTSansNarrow-Regular.ttf' };
const LINE = 1.294;                       // высота строки шрифта: размер в ASS = размер букв × это число
export const MIN_PHOTO = 700;             // уже — на обложке будет мутно

// ---------- ширина текста: чтобы длинное название отеля не вылезло за рамку ----------
const fonts = new Map();
function font(bold) {
  if (fonts.has(bold)) return fonts.get(bold);
  const b = fs.readFileSync(path.join(FONTS_DIR, FILES[bold]));
  const T = {};
  for (let i = 0; i < b.readUInt16BE(4); i++) { const o = 12 + 16 * i; T[b.toString('latin1', o, o + 4)] = b.readUInt32BE(o + 8); }
  const units = b.readUInt16BE(T.head + 18), nH = b.readUInt16BE(T.hhea + 34);
  let sub = 0;
  for (let i = 0; i < b.readUInt16BE(T.cmap + 2); i++) { const o = T.cmap + b.readUInt32BE(T.cmap + 8 + 8 * i); if (b.readUInt16BE(o) === 4) sub = o; }
  const seg = b.readUInt16BE(sub + 6) / 2;
  const glyph = (c) => {
    for (let i = 0; i < seg; i++) {
      if (c > b.readUInt16BE(sub + 14 + 2 * i)) continue;
      const start = b.readUInt16BE(sub + 16 + 2 * seg + 2 * i);
      if (c < start) return 0;
      const delta = b.readUInt16BE(sub + 16 + 4 * seg + 2 * i), ro = sub + 16 + 6 * seg + 2 * i, r = b.readUInt16BE(ro);
      const g = r ? b.readUInt16BE(ro + r + 2 * (c - start)) : c;
      return g ? (g + delta) & 0xffff : 0;
    }
    return 0;
  };
  const f = (ch) => b.readUInt16BE(T.hmtx + 4 * Math.min(glyph(ch.codePointAt(0)), nH - 1)) / units;
  fonts.set(bold, f);
  return f;
}
export const textWidth = (s, size, bold = true) => [...String(s)].reduce((w, ch) => w + font(bold)(ch), 0) * size;
const fit = (s, size, max, bold = true) => Math.min(size, size * max / (textWidth(s, size, bold) || 1));
/** Разбить заголовок на строки; не помещается — буквы меньше. */
function wrap(text, size, maxLines) {
  for (let s = size; ; s -= 4) {
    const lines = [''];
    for (const w of String(text).trim().replace(/\s+/g, ' ').replace(/(\d) (?=\p{L})/gu, '$1\u00a0').split(' ')) {   // «10 ночей» не разрываем
      const next = lines.at(-1) ? `${lines.at(-1)} ${w}` : w;
      if (textWidth(next, s) <= WIDTH || !lines.at(-1)) lines[lines.length - 1] = next; else lines.push(w);
    }
    if ((lines.length <= maxLines && lines.every((l) => textWidth(l, s) <= WIDTH)) || s <= 40) return { lines: lines.slice(0, maxLines), size: s };
  }
}

// ---------- слой знака ----------
function layer() {
  const ev = [];
  const line = (n, style, tags, body) => ev.push(`Dialogue: ${n},0:00:00.00,0:00:09.00,${style},,0,0,0,,{${tags}}${body}`);
  const shape = (p, color, alpha = 0) => line(ev.length, 'S', `\\an7\\pos(0,0)\\1c${assColor(color)}&\\1a&H${alpha.toString(16).padStart(2, '0').toUpperCase()}&\\p1`, p);
  const rect = (x0, y0, x1, y1, color = WHITE, alpha = 0) => shape(`m ${x0} ${y0} l ${x1} ${y0} ${x1} ${y1} ${x0} ${y1}`, color, alpha);
  const round = (x0, y0, x1, y1, r, color) => { const k = Math.round(r * 0.448); shape(`m ${x0 + r} ${y0} l ${x1 - r} ${y0} b ${x1 - k} ${y0} ${x1} ${y0 + k} ${x1} ${y0 + r} l ${x1} ${y1 - r} b ${x1} ${y1 - k} ${x1 - k} ${y1} ${x1 - r} ${y1} l ${x0 + r} ${y1} b ${x0 + k} ${y1} ${x0} ${y1 - k} ${x0} ${y1 - r} l ${x0} ${y0 + r} b ${x0} ${y0 + k} ${x0 + k} ${y0} ${x0 + r} ${y0}`, color); };
  return {
    rect,
    /** Щит знака с белой рамкой. */
    board(top) { rect(0, top, SIZE, SIZE, GREEN); round(26, top + 26, SIZE - 26, SIZE - 26, 34, WHITE); round(33, top + 33, SIZE - 33, SIZE - 33, 27, GREEN); },
    arrow(x, y, h) { const w = h * 0.73, a = w * 0.32, m = y + h * 0.44; const r = Math.round; shape(`m ${r(x + w / 2)} ${y} l ${r(x + w)} ${r(m)} ${r(x + w - a)} ${r(m)} ${r(x + w - a)} ${y + h} ${r(x + a)} ${y + h} ${r(x + a)} ${r(m)} ${x} ${r(m)}`, WHITE); return x + w; },
    /** y — середина строки. */
    text(s, x, y, size, { bold = true, right = false } = {}) { line(ev.length, 'T', `\\an${right ? 6 : 4}\\pos(${Math.round(x)},${Math.round(y)})\\fs${Math.round(size * LINE)}\\b${bold ? 1 : 0}`, assText(s)); },
    ass() {
      const st = (n) => `Style: ${n},${FONT},60,&H00FFFFFF,&H00FFFFFF,&H00FFFFFF,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1`;
      return `[Script Info]\nScriptType: v4.00+\nPlayResX: ${SIZE}\nPlayResY: ${SIZE}\nWrapStyle: 2\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n${st('S')}\n${st('T')}\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${ev.join('\n')}\n`;
    },
  };
}
function footer(L, { label, brand }) {
  const b = fit(brand, 40, WIDTH * 0.55, false);
  L.text(brand, RIGHT, 985, b, { bold: false, right: true });
  L.text(label, LEFT, 985, fit(label, 40, WIDTH - textWidth(brand, b, false) - 40, false), { bold: false });
}
/** Знак «отель ↑ Харам — 5 мин». */
function signLayer(o, top) {
  const L = layer(), big = !top;
  L.board(top);
  L.text(o.name, LEFT, big ? 190 : top + 105, fit(o.name, big ? 140 : 92, WIDTH));
  const [y, h, place, unit] = big ? [380, 470, 130, 110] : [top + 200, 178, 92, 92];
  const x = L.arrow(LEFT + (big ? 10 : 20), y, h) + (big ? 60 : 36);
  L.text(o.place, x, big ? y + 100 : y + h / 2, place);
  if (o.n) {
    // с фото число справа от слова «Харам», без фото места больше — под ним
    const uw = textWidth(o.unit, unit), from = big ? x : x + textWidth(o.place, place) + 36, mid = big ? y + 330 : y + h / 2;
    const n = fit(o.n, big ? 320 : 210, RIGHT - uw - 18 - from);
    L.text(o.unit, RIGHT, mid + (n - unit) * 0.25, unit, { right: true });
    L.text(o.n, RIGHT - uw - 18, mid, n, { right: true });
  }
  footer(L, o);
  return L.ass();
}
/** Знак-список: заголовок и до четырёх строк «слева — справа». */
function listLayer(o, top) {
  const L = layer(), rows = o.rows.slice(0, 4);
  L.board(top);
  const t = wrap(o.title, top ? 90 : rows.length ? 120 : 170, top ? 2 : rows.length ? 3 : 4), step = t.size * 1.02;
  let y = rows.length || top ? top + (top ? 68 : 92) + step / 2 : 500 - ((t.lines.length - 1) * step) / 2;
  for (const l of t.lines) { L.text(l, LEFT, y, t.size); y += step; }
  if (rows.length) {
    const from = y - step / 2 + 24, h = Math.min(top ? 150 : 190, (948 - from) / rows.length);
    // все строки одним размером: так ровнее
    const size = Math.min(...rows.map((r) => fit(`${r.label}   ${r.value}`, Math.min(h * 0.66, 88), WIDTH)));
    rows.forEach((r, i) => {
      L.rect(LEFT, Math.round(from + i * h), RIGHT, Math.round(from + i * h) + 4, WHITE, 0x73);
      L.text(r.label, LEFT, from + (i + 0.5) * h + 2, size);
      if (r.value) L.text(r.value, RIGHT, from + (i + 0.5) * h + 2, size, { right: true });
    });
  }
  footer(L, o);
  return L.ass();
}

/** Годится ли фото для обложки: '' — да, иначе причина для владельца. */
export async function photoProblem(file) {
  try {
    const p = await probe(file);
    if (p.kind !== 'image') return 'это не фото';
    return Math.min(p.width, p.height * 2) < MIN_PHOTO ? `фото мелкое (${p.width}×${p.height}), на обложке будет мутно` : '';
  } catch { return 'фото не открылось'; }
}

/**
 * Нарисовать обложку 1080×1080 (JPEG).
 * kind 'sign': { name, place, n, unit }; kind 'list': { title, rows: [{ label, value }] }. Везде: label — рубрика, brand — имя канала, photo — файл или ''.
 */
export async function drawCover(o, out) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-cover-'));
  try {
    const top = o.photo ? (o.kind === 'sign' ? 560 : 330) : 0;
    fs.writeFileSync(path.join(dir, 'sign.ass'), (o.kind === 'sign' ? signLayer : listLayer)(o, top));
    fs.mkdirSync(path.join(dir, 'fonts'));
    for (const f of Object.values(FILES)) fs.copyFileSync(path.join(FONTS_DIR, f), path.join(dir, 'fonts', f));
    const draw = 'ass=sign.ass:fontsdir=fonts';
    const input = o.photo ? ['-i', path.resolve(o.photo)] : ['-f', 'lavfi', '-i', `color=c=${GREEN.replace('#', '0x')}:s=${SIZE}x${SIZE}`];
    const vf = o.photo ? `scale=${SIZE}:${top}:force_original_aspect_ratio=increase:flags=lanczos,crop=${SIZE}:${top},setsar=1,pad=${SIZE}:${SIZE}:0:0,format=yuv444p,${draw}` : `format=yuv444p,${draw}`;
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await runFf(['-v', 'error', '-y', ...input, '-vf', vf, '-frames:v', '1', '-q:v', '2', path.resolve(out)], { cwd: dir, timeoutMs: 60000 });
    return out;
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
