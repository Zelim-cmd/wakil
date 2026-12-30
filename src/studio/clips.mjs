// Склад кадров: что уже снято у каждого отеля. Ролик выйдет, исходники его сотрутся, а кадры останутся здесь и пригодятся ещё раз.
// Сам склад ничего не удаляет: убирает кадр только человек кнопкой.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { paths } from '../config.mjs';
import { all, get, insert, run, update } from '../db.mjs';
import { runFf, probe, toJpeg } from './ffmpeg.mjs';

/** Что снимать у каждого отеля. Порядок — как в ролике: подошли, вошли, поднялись в номер. */
export const SHOTS = { entrance: 'вход', lobby: 'лобби', room: 'номер', view: 'вид из окна', breakfast: 'завтрак', road: 'дорога' };
/** Как ИИ называет место на кадре (watch.mjs). */
export const PLACES = [...Object.keys(SHOTS), 'haram', 'other'];
const LABEL = { ...SHOTS, haram: 'Харам', other: 'другое' };

const GB = 1024 ** 3, SIDE = 1080, PHOTO = 2560, HEAVY = 1.6e6;   // HEAVY — байт в секунду: тяжелее ужимаем
/** total — сколько места можно занять, free — сколько оставить на диске: кончится место, и бот не сможет отвечать клиентам. */
let limits = { total: 10 * GB, free: 3 * GB };
export function setStockLimits(o) { limits = { ...limits, ...o }; }
export const stockLimit = () => limits.total;

const dir = () => path.join(paths.studio, 'clips');
const parse = (s, def) => { try { return JSON.parse(s) ?? def; } catch { return def; } };
const row = (c) => c && { ...c, hasAudio: !!c.has_audio, seen: parse(c.seen, {}), places: parse(c.places, []) };
export const getClip = (id) => row(get('SELECT * FROM studio_clips WHERE id = ?', Number(id))) || null;
/** Кадры на складе, новые первыми. hotelId = null — все. Файла нет (переехали на другой сервер без склада) — и кадра нет. */
export const listClips = (hotelId = null) => (hotelId === null ? all('SELECT * FROM studio_clips ORDER BY id DESC') : all('SELECT * FROM studio_clips WHERE hotel_id = ? ORDER BY id DESC', Number(hotelId))).filter((c) => fs.existsSync(c.file)).map(row);
export const stockSize = () => get('SELECT COALESCE(SUM(bytes), 0) n FROM studio_clips').n;

/** Куски, которые можно показать. */
const goodBits = (seen) => (seen?.moments || []).filter((m) => m.quality !== 'bad');
export const placesOf = (seen) => [...new Set(goodBits(seen).map((m) => m.place || 'other'))].sort((a, b) => PLACES.indexOf(a) - PLACES.indexOf(b));
/** «вход, лобби» — что на кадре, словами. «Другое» пишем, только если больше сказать нечего. */
export const placeNames = (places) => { const list = places.filter((p) => p !== 'other'); return (list.length ? list : ['other']).map((p) => LABEL[p] || LABEL.other).join(', '); };
/** Сколько секунд этого кадра годится для ролика. Фото держим на экране секунды три. */
export const goodSeconds = (c) => (c.kind === 'video' ? goodBits(c.seen).reduce((s, m) => s + m.to - m.from, 0) : 3);
/** Из каких мест у отеля уже есть кадры. */
export const placesAt = (hotelId) => new Set(listClips(hotelId).flatMap((c) => c.places));

// ---------- отпечаток: тот же кадр, даже если Telegram его пережал ----------
/** Три кадра видео или само фото, сжатые до 16×16 серых точек. */
export async function printOf(a) {
  fs.mkdirSync(dir(), { recursive: true });
  const at = a.kind === 'video' ? [0.15, 0.5, 0.85].map((x) => a.duration * x) : [null], raw = path.join(dir(), `print-${crypto.randomBytes(4).toString('hex')}.gray`);
  try {
    await runFf(['-y', ...at.flatMap((t) => [...(t === null ? [] : ['-ss', t.toFixed(2)]), '-i', a.file]), '-filter_complex',
      `${at.map((_, i) => `[${i}:v]scale=16:16:flags=area,format=gray[g${i}]`).join(';')};${at.length > 1 ? `${at.map((_, i) => `[g${i}]`).join('')}vstack=inputs=${at.length}[o]` : '[g0]null[o]'}`, '-map', '[o]', '-frames:v', '1', '-f', 'rawvideo', raw], { timeoutMs: 120000 });
    return fs.readFileSync(raw).toString('hex');
  } finally { fs.rmSync(raw, { force: true }); }
}
/** Насколько картинки похожи: even — совпадает ли рисунок света и тени (1 — полностью), off — на сколько в среднем расходится яркость (из 255). */
export function likeness(x, y) {
  const a = Buffer.from(x, 'hex'), b = Buffer.from(y, 'hex'), n = a.length, mean = (v) => v.reduce((s, k) => s + k, 0) / n, ma = mean(a), mb = mean(b);
  let ab = 0, aa = 0, bb = 0, off = 0;
  for (let i = 0; i < n; i++) { ab += (a[i] - ma) * (b[i] - mb); aa += (a[i] - ma) ** 2; bb += (b[i] - mb) ** 2; off += Math.abs(a[i] - b[i]); }
  return { even: aa && bb ? ab / Math.sqrt(aa * bb) : 0, off: off / n };
}
/** Один и тот же кадр: вид, длина, форма и картинка совпали. Сомневаемся — считаем разными: лишний кадр на складе лучше потерянного. */
export function sameShot(a, b) {
  if (a.kind !== b.kind || !a.print || a.print.length !== b.print?.length || Math.abs(a.duration - b.duration) > 0.6 || Math.abs(a.width / a.height - b.width / b.height) > 0.05) return false;
  const { even, off } = likeness(a.print, b.print);
  return off < 1.5 || (even > 0.985 && off < 8);
}

// ---------- положить на склад ----------
const fail = (message, code) => Object.assign(new Error(message), { code });
/** Хватит ли места. Склад растёт, а диск у сервера один на всех. */
function needRoom(bytes) {
  if (stockSize() + bytes > limits.total) throw fail(`склад кадров заполнен (${Math.round(limits.total / GB)} ГБ). Уберите лишнее на странице «Канал»`, 'full');
  const s = fs.statfsSync(dir());
  if (s.bavail * s.bsize - bytes < limits.free) throw fail('на диске мало места, новые кадры на склад не беру', 'full');
}
/** Второе имя того же файла: места не занимает, а исходник потом можно стереть. */
export function linkFile(from, to) { try { fs.linkSync(from, to); } catch { fs.copyFileSync(from, to); } return to; }
/** Своя копия: видео до 1080p, фото до 2560 точек. Лёгкие файлы не пережимаем. Место съёмки из телефона при сжатии пропадает. */
async function copyIn(a, base) {
  const size = fs.statSync(a.file).size, ext = path.extname(a.file).toLowerCase();
  if (a.kind === 'image') return /\.jpe?g$/.test(ext) && Math.max(a.width, a.height) <= PHOTO && size < 4e6 ? linkFile(a.file, `${base}.jpg`) : toJpeg(a.file, `${base}.jpg`, PHOTO);
  if (Math.min(a.width, a.height) <= SIDE && size / Math.max(1, a.duration) < HEAVY) return linkFile(a.file, base + ext);
  const scale = Math.min(a.width, a.height) > SIDE ? ['-vf', `scale='if(gt(iw,ih),-2,${SIDE})':'if(gt(iw,ih),${SIDE},-2)'`] : [];
  await runFf(['-y', '-i', a.file, ...scale, '-map', '0:v:0', '-map', '0:a:0?', '-map_metadata', '-1', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-maxrate', '8M', '-bufsize', '16M', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k', '-ac', '2', '-movflags', '+faststart', `${base}.mp4`], { timeoutMs: 45 * 60000 });
  return `${base}.mp4`;
}
/** Маленькая картинка для списка: самый понятный миг кадра. */
async function drawThumb(a, out) {
  const m = goodBits(a.seen).sort((x, y) => (y.quality === 'good') - (x.quality === 'good'))[0], at = a.kind === 'video' ? Math.min(m?.best ?? ((m?.from || 0) + (m?.to || a.duration)) / 2, Math.max(0, a.duration - 0.2)) : null;
  await runFf(['-y', ...(at === null ? [] : ['-ss', at.toFixed(2)]), '-i', a.file, '-vf', 'scale=360:360:force_original_aspect_ratio=decrease', '-frames:v', '1', '-q:v', '5', out], { timeoutMs: 60000 });
  return out;
}
const dropFiles = (c) => { for (const f of [c.file, c.thumb]) if (f && path.resolve(f).startsWith(path.resolve(dir()) + path.sep)) fs.rmSync(f, { force: true }); };
/**
 * Положить кадр на склад. a — материал ролика, уже просмотренный (a.seen).
 * → { state: 'new' | 'same' (такой уже есть) | 'bad' (показывать нечего) | 'unseen' (ИИ его не посмотрел), clip }
 */
export async function keepClip(a, { hotelId = 0, author = '', used = false } = {}) {
  if (!a.seen?.moments?.length) return { state: 'unseen', clip: null };
  if (!goodBits(a.seen).length) return { state: 'bad', clip: null };
  fs.mkdirSync(dir(), { recursive: true });
  const print = await printOf(a), old = listClips().find((c) => sameShot({ ...a, print }, c));
  // тот же кадр, но крупнее или со звуком (сначала прислали через Telegram, потом сам файл): меняем файл, остальное помним
  const better = old && (Math.min(a.width, a.height) > Math.min(old.width, old.height) * 1.2 && Math.min(old.width, old.height) < SIDE || (a.hasAudio && !old.hasAudio));
  if (old && !better) {
    if (!old.hotel_id && hotelId) update('studio_clips', old.id, { hotel_id: hotelId });
    return { state: 'same', clip: getClip(old.id) };
  }
  needRoom(Math.min(fs.statSync(a.file).size, a.kind === 'video' ? a.duration * 1.2e6 : 4e6));
  const base = path.join(dir(), `${Date.now()}-${crypto.randomBytes(4).toString('hex')}`);
  let file = '';
  try {
    file = await copyIn(a, base);
    const info = await probe(file), thumb = await drawThumb({ ...a, file }, `${base}-s.jpg`), size = { file, thumb, width: info.width, height: info.height, has_audio: a.hasAudio ? 1 : 0, bytes: fs.statSync(file).size };
    if (old) { dropFiles(old); update('studio_clips', old.id, { ...size, ...(!old.hotel_id && hotelId ? { hotel_id: hotelId } : {}) }); return { state: 'same', clip: getClip(old.id) }; }
    const id = insert('studio_clips', { hotel_id: hotelId, ...size, kind: a.kind, name: a.name || '', duration: a.duration, seen: JSON.stringify(a.seen), places: JSON.stringify(placesOf(a.seen)), print, author, used: used ? 1 : 0, used_at: used ? Date.now() : null, created_at: Date.now() });
    return { state: 'new', clip: getClip(id) };
  } catch (e) { for (const f of [file, `${base}.mp4`, `${base}.jpg`, `${base}-s.jpg`]) if (f) fs.rmSync(f, { force: true }); throw e; }
}
export function setClipHotel(ids, hotelId) { let n = 0; for (const id of ids) n += run('UPDATE studio_clips SET hotel_id = ? WHERE id = ?', Number(hotelId) || 0, Number(id)).changes; return n; }
/** Карточку отеля удалили: кадры остаются, но уже без отеля. Иначе они достались бы новому отелю с тем же номером. */
export const freeHotelClips = (hotelId) => run('UPDATE studio_clips SET hotel_id = 0 WHERE hotel_id = ?', Number(hotelId));
export function dropClip(id) {
  const c = getClip(id);
  if (!c) return { ok: false, error: 'этого кадра на складе уже нет' };
  run('DELETE FROM studio_clips WHERE id = ?', c.id);
  dropFiles(c);
  return { ok: true, clip: c };
}
export const countUse = (ids) => { for (const id of ids) run('UPDATE studio_clips SET used = used + 1, used_at = ? WHERE id = ?', Date.now(), Number(id)); };

// ---------- взять со склада ----------
const ASKED = { entrance: /(?<!\p{L})вход(?!\p{L}|ит\s+в)|фасад|вывеск/iu, lobby: /лобби|холл|ресепш|стойк/iu, room: /(?<!\p{L})номер(?:а|ов|е|у|ом)?(?!\p{L})|комнат|кроват|ванн/iu, view: /(?<!\p{L})вид(?:а|ом)?\s+(?:из|на)|из окна/iu, breakfast: /завтрак|ресторан|буфет|питани|(?<!\p{L})еда(?!\p{L})/iu, road: /дорог|(?<!\p{L})путь|пешком|идти/iu };
/** О каких местах человек говорит в задании: «ролик про номера» → ['room']. */
export const placesAsked = (text) => Object.keys(ASKED).filter((k) => ASKED[k].test(text));
/** «Только из этих кадров», «без склада» — со склада ничего не берём. */
export const onlyNew = (text) => /только\s+(?:из\s+|на\s+)?(?:эт|мо[иё]|присланн|нов|прикрепл)|без\s+(?:кадров\s+(?:со\s+)?)?склад|(?:не\s+бери|не\s+надо|ничего)\s+(?:кадр\p{L}*\s+)?со\s+склада|со\s+склада\s+(?:ничего\s+)?не/iu.test(text);
/**
 * Подходящие кадры этого отеля: сначала места, которых нет в присланном, из них — реже показанные и чёткие.
 * have — что уже есть в ролике, want — о чём просили, skip — эти кадры не предлагать, fresh — отпечатки присланного (то же самое второй раз не нужно).
 */
export function pickClips(hotelId, { have = [], want = [], skip = [], fresh = [], max = 6 } = {}) {
  if (!hotelId || max < 1) return [];
  // просили о дороге — к ней уместны выход из отеля и сам Харам; обо всём остальном — ещё и вход, с него начинают
  const need = want.length ? new Set([...want, 'entrance', ...(want.includes('road') ? ['haram'] : [])]) : new Set([...Object.keys(SHOTS), 'haram']);
  const left = listClips(hotelId).filter((c) => !skip.includes(c.id) && fs.existsSync(c.file) && !fresh.some((f) => sameShot(f, c))), got = new Map(have.map((p) => [p, 9])), out = [];
  const worth = (c) => { const open = c.places.filter((p) => need.has(p) && (got.get(p) || 0) < 2), first = open.filter((p) => !got.get(p)); return open.length ? first.length * 100 + open.filter((p) => want.includes(p)).length * 50 + (goodBits(c.seen).some((m) => m.quality === 'good') ? 10 : 0) - Math.min(9, c.used * 3) : 0; };
  while (out.length < max && left.length) {
    left.sort((a, b) => worth(b) - worth(a) || b.id - a.id);
    if (!worth(left[0])) break;
    const c = left.shift();
    out.push(c);
    for (const p of c.places) got.set(p, (got.get(p) || 0) + 1);
  }
  return out;
}
