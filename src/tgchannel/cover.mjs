// Обложка поста «Арка» (выбор владельца 29.12.2026): кремовый фон, фото в стрельчатой арке, тёмно-синие буквы, золото для ответа.
// Правило владельца: картинка понятна с первого взгляда. Поэтому на ней законченные фразы сверху вниз («До Харама 7-10 минут пешком»),
// число всегда рядом со своим словом, никаких условных знаков, которые надо разгадывать, и буквы, которые видно в ленте телефона.
// Цвета и шрифт — с листовок Haramain IRS. Рисует ffmpeg (он уже стоит для Студии): фото обрезаем, арку и надписи кладём слоем ASS.
// Картинки отелей ИИ не рисует никогда; нет фото — в арке стоит дорога до Харама.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFf, probe, FONTS_DIR } from '../studio/ffmpeg.mjs';
import { assColor, assText, assTime } from '../studio/text.mjs';

export const W = 1080, H = 1350;          // 4:5 — в ленте телефона крупнее квадрата
const LEFT = 72, WIDTH = W - 2 * LEFT, TOP = 72, END = 1190;   // END — низ надписей, ниже только название канала
export const CREAM = '#F3ECE4', WHITE = '#FFFDF9', SAND = '#E8D9BC', NAVY = '#14233A', GOLD = '#855A14';   // GOLD — ответ: на кремовом и белом читается легко
export const BOLD = 'Montserrat Bold', HEAVY = 'Montserrat ExtraBold', FILES = { [BOLD]: 'Montserrat-Bold.ttf', [HEAVY]: 'Montserrat-ExtraBold.ttf' };
const ASC = 1.109, LINE = 1.562;          // метрики шрифта: размер в ASS = размер букв × LINE, до базовой линии — ASC
const TRACK = -0.02;                      // буквы чуть плотнее, как на образце

// ---------- ширина текста: чтобы длинное название отеля не вылезло за край ----------
const fonts = new Map();
function font(name) {
  if (fonts.has(name)) return fonts.get(name);
  const b = fs.readFileSync(path.join(FONTS_DIR, FILES[name]));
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
  fonts.set(name, f);
  return f;
}
export const textWidth = (s, size, face = BOLD) => [...String(s)].reduce((w, ch) => w + font(face)(ch) + TRACK, 0) * size;
const fit = (s, size, max, face) => Math.min(size, (size * max) / (textWidth(s, size, face) || 1));
/** Разбить текст на ровные строки; не помещается — буквы меньше. */
export function wrap(text, size, maxLines, width = WIDTH, face = BOLD) {
  // не разрываем «10 ночей», «в Рамадан», «можно ли», а тире не начинает строку
  const words = String(text || '').trim().replace(/\s+/g, ' ').replace(/ (?=[-–—] )/g, '\u00a0').replace(/(\d) (?=\p{L})/gu, '$1\u00a0').replace(/ (?=(?:ли|же|бы)(?:[ ,?]|$))/gu, '\u00a0')
    .replace(/(?<=(?:^|[ \u00a0])(?!(?:ли|же|бы) )\p{L}{1,2}) /gu, '\u00a0').split(' ').filter(Boolean);
  const split = (s, max) => {
    const lines = [];
    for (const w of words) {
      const next = lines.length ? `${lines.at(-1)} ${w}` : w;
      if (lines.length && textWidth(next, s, face) <= max) lines[lines.length - 1] = next; else lines.push(w);
    }
    return lines;
  };
  for (let s = size; ; s -= 2) {
    let lines = split(s, width);
    if ((lines.length > maxLines || lines.some((l) => textWidth(l, s, face) > width)) && s > 26) continue;
    // строки примерно одной длины: сужаем колонку, пока число строк не растёт
    for (let max = width * 0.96; max > width * 0.5; max -= width * 0.04) { const t = split(s, max); if (t.length > lines.length || t.some((l) => textWidth(l, s, face) > max)) break; lines = t; }
    // в две строки лучше делить по запятой: «Туда дорога вниз, / обратно в гору»
    const at = lines.length === 2 ? words.findIndex((w) => w.endsWith(',')) + 1 : 0, two = at && [words.slice(0, at).join(' '), words.slice(at).join(' ')];
    if (two && two[1] && two.every((l) => textWidth(l, s, face) <= width) && textWidth(two[0], s, face) > textWidth(two[1], s, face) * 0.5) lines = two;
    return { lines: lines.slice(0, maxLines), size: s, face };
  }
}
/** Название отеля: в одну строку, если буквы остаются крупными, иначе в две. */
const nameLines = (s) => { const one = wrap(s, 128, 1, WIDTH, HEAVY); return one.size >= 100 ? one : wrap(s, 116, 2, WIDTH, HEAVY); };

// ---------- слой надписей и арок ----------
export const STYLES = [['S', BOLD], ['T', BOLD], ['H', HEAVY]].map(([k, f]) => `Style: ${k},${f},60,&H00FFFFFF,&H00FFFFFF,&H00FFFFFF,&H00000000,0,0,0,0,100,100,0,0,1,0,0,7,0,0,0,1`);
/** Стрельчатая арка: прямые бока, сверху остриё; r — высота закруглённой части. */
const rise = (w) => Math.min(w * 0.5, 330);
export function layer(height = H) {
  const ev = [];
  let span = `${assTime(0)},${assTime(9)}`, fade = '';
  const line = (style, tags, body) => ev.push(`Dialogue: ${ev.length},${span},${style},,0,0,0,,{${tags}${fade}}${body}`);
  const n = (...v) => v.map((x) => Math.round(x * 8)).join(' ');            // \\p4: координаты с точностью до 1/8 точки
  const shape = (d, color) => line('S', `\\an7\\pos(0,0)\\1c${assColor(color)}&\\p4`, d);
  const L = {
    events: ev,
    /** Для ролика: с какой по какую секунду видно то, что нарисуем дальше; плавно появиться и исчезнуть, мс. */
    when(a, b, on = 0, off = 0) { span = `${assTime(a)},${assTime(b)}`; fade = on || off ? `\\fad(${on},${off})` : ''; },
    arch(x, y, w, h, color, r = rise(w)) {
      shape(`m ${n(x, y + h)} l ${n(x, y + r)} b ${n(x, y + r * 0.52, x + w * 0.24, y + r * 0.26, x + w / 2, y)} b ${n(x + w * 0.76, y + r * 0.26, x + w, y + r * 0.52, x + w, y + r)} l ${n(x + w, y + h)}`, color);
    },
    /** Срезать у прямоугольного фото верхние углы так, чтобы получилась арка. */
    mask(x, y, w, color = CREAM, r = rise(w)) {
      const m = 2;                                                            // чуть шире фото, чтобы по краю не осталось полоски
      shape(`m ${n(x - m, y - m)} l ${n(x + w / 2, y - m)} l ${n(x + w / 2, y)} b ${n(x + w * 0.24, y + r * 0.26, x, y + r * 0.52, x, y + r)} l ${n(x - m, y + r)}`, color);
      shape(`m ${n(x + w + m, y - m)} l ${n(x + w / 2, y - m)} l ${n(x + w / 2, y)} b ${n(x + w * 0.76, y + r * 0.26, x + w, y + r * 0.52, x + w, y + r)} l ${n(x + w + m, y + r)}`, color);
    },
    /** Светлая плашка со скруглёнными углами. */
    card(x, y, w, h, color = WHITE, r = 36) {
      const k = r * 0.45, X = x + w, Y = y + h;
      shape(`m ${n(x + r, y)} l ${n(X - r, y)} b ${n(X - k, y, X, y + k, X, y + r)} l ${n(X, Y - r)} b ${n(X, Y - k, X - k, Y, X - r, Y)} l ${n(x + r, Y)} b ${n(x + k, Y, x, Y - k, x, Y - r)} l ${n(x, y + r)} b ${n(x, y + k, x + k, y, x + r, y)}`, color);
    },
    /** base — базовая линия, x — левый край (или середина). */
    text(s, x, base, size, { face = BOLD, color = NAVY, center = false } = {}) {
      line(face === HEAVY ? 'H' : 'T', `\\an${center ? 8 : 7}\\pos(${x.toFixed(1)},${(base - ASC * size).toFixed(1)})\\fs${(size * LINE).toFixed(1)}\\fsp${(size * TRACK).toFixed(2)}\\1c${assColor(color)}&`, assText(s));
    },
    /** Строки сверху вниз от y; вернёт, где они закончились. */
    lines(t, x, y, lead, o = {}) { const step = t.size * lead; t.lines.forEach((l, i) => L.text(l, x, y + i * step + step / 2 + t.size * 0.35, t.size, { face: t.face, ...o })); return y + t.lines.length * step; },
    brand(name, y = 1250, k = 1) { L.arch(LEFT, y, 30 * k, 40 * k, GOLD, 18 * k); L.text(name, LEFT + 46 * k, y + 32 * k, fit(name, 36 * k, WIDTH - 46 * k)); },
    ass() {
      return `[Script Info]\nScriptType: v4.00+\nPlayResX: ${W}\nPlayResY: ${height}\nWrapStyle: 2\n\n[V4+ Styles]\nFormat: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding\n${STYLES.join('\n')}\n\n[Events]\nFormat: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text\n${ev.join('\n')}\n`;
    },
  };
  return L;
}

// ---------- три вида обложки: каждый возвращает фото со своими местами ----------
/** Один отель: фото в арке, под ним «Отель в Мекке», название и одна-две фразы. Без фото в арке: «До Харама / 7-10 / минут пешком». */
function single(L, o) {
  const kick = o.kicker ? wrap(o.kicker, 48, 1) : null, t = o.name ? nameLines(o.title) : wrap(o.title, 88, 3, WIDTH, HEAVY);
  // main — дорога, она золотая; note — что ещё важно знать
  const lines = [o.main && { ...wrap(o.main, 56, 2), color: GOLD }, o.note && { ...wrap(o.note, 50, 2), color: NAVY }].filter(Boolean);
  const high = (x, lead) => x.lines.length * x.size * lead;
  const tall = (kick ? high(kick, 1.2) : 0) + high(t, 1.04) + (lines.length ? 14 : 0) + lines.reduce((a, x) => a + high(x, 1.26), 0), y = END - tall, h = Math.round(y - 34 - TOP);
  if (o.photo) L.mask(LEFT, TOP, WIDTH); else L.arch(LEFT, TOP, WIDTH, h, SAND);
  if (!o.photo && o.road) {
    const size = fit(o.road.n, 270, WIDTH - 220, HEAVY), base = TOP + h * 0.62 + size * 0.36;
    L.text('До Харама', W / 2, base - size * 0.72 - 44, 68, { center: true });
    L.text(o.road.n, W / 2, base, size, { face: HEAVY, center: true });
    L.text(o.road.words, W / 2, base + 92, fit(o.road.words, 68, WIDTH - 160), { center: true });
  }
  let at = kick ? L.lines(kick, LEFT, y, 1.2, { color: NAVY }) : y;
  at = L.lines(t, LEFT, at, 1.04) + 14;
  lines.forEach((x) => { at = L.lines(x, LEFT, at, 1.26, { color: x.color }); });
  L.brand(o.brand);
  return o.photo ? [{ file: o.photo, x: LEFT, y: TOP, w: WIDTH, h }] : [];
}
/** Список, который читают сверху вниз: слева фото отеля в арке, справа название и ответ. Без фото — светлые плашки «когда / что можно». */
function list(L, o) {
  const items = o.items.slice(0, 4), k = items.length, shots = items.every((x) => x.photo), gap = shots ? 34 : 28;
  let top = L.lines(wrap(o.title, 88, 3, WIDTH, HEAVY), LEFT, 60, 1.06);
  if (o.lead) top = L.lines(wrap(o.lead, 52, 2), LEFT, top + 10, 1.24);
  top += 34;
  const h = Math.min(shots ? 420 : 360, (END + 10 - top - gap * (k - 1)) / k), pw = shots ? Math.round(Math.min(300, h * 0.96)) : 0;
  const x0 = shots ? LEFT + pw + 44 : LEFT + 48, w = shots ? W - LEFT - x0 : WIDTH - 96;
  // названия и ответы — одним размером у всех: так ровнее. Не хватает высоты — буквы меньше
  const same = (field, size, rows, face) => { const s = Math.min(...items.map((x) => wrap(x[field], size, rows, w, face).size)); return items.map((x) => wrap(x[field], s, rows, w, face)); };
  let label, value, scale = 1;
  const high = (i) => label[i].lines.length * label[i].size * 1.12 + 8 + value[i].lines.length * value[i].size * 1.14;
  do { label = same('label', 58 * scale, 2, BOLD); value = same('value', 78 * scale, 2, HEAVY); scale -= 0.05; } while (scale > 0.4 && items.some((x, i) => high(i) > h - (shots ? 0 : 44)));
  const photos = [];
  items.forEach((x, i) => {
    const y = Math.round(top + i * (h + gap)), hh = Math.round(h);
    if (shots) { photos.push({ file: x.photo, x: LEFT, y, w: pw, h: hh }); L.mask(LEFT, y, pw); } else L.card(LEFT, y, WIDTH, hh);
    const at = L.lines(label[i], x0, y + (hh - high(i)) / 2 + (shots ? 14 : 0), 1.12);
    L.lines(value[i], x0, at + 8, 1.14, { color: GOLD });
  });
  L.brand(o.brand);
  return photos;
}
/** Одна мысль без фото и чисел: вопрос крупно внутри светлой арки. */
function poster(L, o) {
  L.arch(LEFT, TOP, WIDTH, 1120, SAND);
  const t = wrap(o.title, 104, 6, WIDTH - 140, HEAVY), tall = t.lines.length * t.size * 1.08;
  L.lines(t, LEFT + 70, Math.min(700 - tall / 2 + 40, 1130 - tall), 1.08);
  L.brand(o.brand);
  return [];
}
/** Обложка ролика, во весь экран телефона: кадр в арке, под ним о чём ролик и какой это отель. */
export const REEL_H = 1920;
function reel(L, o) {
  const t = wrap(o.title, 112, 3, WIDTH, HEAVY), sub = o.sub ? wrap(o.sub, 62, 1) : null, top = 130, end = 1650;
  const y = end - t.lines.length * t.size * 1.06 - (sub ? sub.size * 1.5 : 0), h = Math.round(y - 56 - top);
  if (o.photo) L.mask(LEFT, top, WIDTH, CREAM, 380); else L.arch(LEFT, top, WIDTH, h, SAND, 380);
  const at = L.lines(t, LEFT, y, 1.06);
  if (sub) L.lines(sub, LEFT, at + 8, 1.4, { color: GOLD });
  L.brand(o.brand, 1752, 1.25);
  return o.photo ? [{ file: o.photo, x: LEFT, y: top, w: WIDTH, h }] : [];
}
const VIEWS = { single, list, poster, reel };

/** Годится ли фото для обложки: '' — да, иначе причина для владельца. Растягивать больше чем в 2,35 раза нельзя — мутно. */
export async function photoProblem(file) {
  try {
    const p = await probe(file);
    if (p.kind !== 'image') return 'это не фото';
    // мелкие широкие картинки в прайсах — это карты со спутника, а не отель
    return Math.max(WIDTH / p.width, 800 / p.height) > 2.35 || (p.width < 700 && p.width / p.height > 1.5) ? `фото мелкое (${p.width}×${p.height}), на обложке будет мутно` : '';
  } catch { return 'фото не открылось'; }
}

const lettered = new Map();
/**
 * Картинка из прайса, а не снимок: поверх фото крупно впечатано название (арка разрежет его на куски) или это готовая листовка с ценами.
 * Надпись узнаём так: в средней полосе много чисто белого с резкими краями, а вверху белого нет. Проверено на 56 фото из прайсов.
 */
export async function isLettered(file) {
  const key = `${file}|${fs.statSync(file).mtimeMs}`;
  if (lettered.has(key)) return lettered.get(key);
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-look-')), w = 400, h = 200;
  try {
    const p = await probe(file);
    let yes = p.width === 1080 && [1080, 1350].includes(p.height);                       // размеры макетов для Instagram
    if (!yes) {
      const raw = path.join(tmp, 'p.raw');
      await runFf(['-v', 'error', '-y', '-i', path.resolve(file), '-vf', `scale=${w}:${h},format=rgb24`, '-frames:v', '1', '-f', 'rawvideo', raw], { timeoutMs: 30000 });
      const b = fs.readFileSync(raw), white = (x, y) => { const o = (y * w + x) * 3; return Math.min(b[o], b[o + 1], b[o + 2]) >= 244; };
      const look = (y0, y1) => { let on = 0, edges = 0; for (let y = y0; y < y1; y++) for (let x = 41; x < 360; x++) { on += white(x, y); edges += white(x, y) !== white(x - 1, y); } return { share: on / ((y1 - y0) * 319), edges: edges / (y1 - y0) }; };
      const band = look(85, 130);
      yes = band.share >= 0.1 && band.edges >= 12 && look(5, 60).share < 0.01;
    }
    lettered.set(key, yes);
    return yes;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}

/**
 * Нарисовать обложку 1080×1350 (JPEG). Везде: title, brand.
 * view 'single': { name: true, если title — название отеля, kicker, main: дорога, note: что ещё важно, photo, road: { n, words } — для арки без фото };
 * 'list': { lead, items: [{ label, value, photo }] }; 'poster' — только title.
 */
export async function drawCover(o, out) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-cover-'));
  try {
    const height = o.view === 'reel' ? REEL_H : H, L = layer(height), photos = VIEWS[o.view](L, o);
    fs.writeFileSync(path.join(tmp, 'cover.ass'), L.ass());
    fs.mkdirSync(path.join(tmp, 'fonts'));
    for (const f of Object.values(FILES)) fs.copyFileSync(path.join(FONTS_DIR, f), path.join(tmp, 'fonts', f));
    const chain = [`[0:v]format=yuv444p[b0]`];
    photos.forEach((p, i) => chain.push(`[${i + 1}:v]scale=${p.w}:${p.h}:force_original_aspect_ratio=increase:flags=lanczos,crop=${p.w}:${p.h},setsar=1,format=yuv444p[p${i}]`, `[b${i}][p${i}]overlay=${p.x}:${p.y}:format=yuv444[b${i + 1}]`));
    chain.push(`[b${photos.length}]ass=cover.ass:fontsdir=fonts[out]`);
    fs.mkdirSync(path.dirname(out), { recursive: true });
    await runFf(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=c=${CREAM.replace('#', '0x')}:s=${W}x${height}`, ...photos.flatMap((p) => ['-i', path.resolve(p.file)]), '-filter_complex', chain.join(';'), '-map', '[out]', '-frames:v', '1', '-q:v', '2', path.resolve(out)], { cwd: tmp, timeoutMs: 60000 });
    return out;
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
