// Файлы в разговоре с клиентом:
//  • что прислал клиент — PDF, Word, Excel: достаём текст (чек, подтверждение брони, список гостей), чтобы бот и владелец знали, что внутри;
//  • фото, видео и карта отелей — владелец присылает их в Telegram с названием отеля в подписи, бот отправляет клиентам сам.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { paths, log } from './config.mjs';
import { get, all, run, insert, update, addEvent } from './db.mjs';
import { findHotel, listHotels, hotelKey } from './knowledge.mjs';
import { pdfText, readDocument } from './documents.mjs';
import { redact } from './study.mjs';

// ---------- файл клиента → текст ----------
const READABLE = /\.(pdf|docx|xlsx|xlsm|txt|csv|rtf|odt|html?)$/i;
const MAX_TEXT = 3000;
/** Текст из файла клиента; '' — не вышло (скан, незнакомый формат, пароль). Файл — чужой: только читаем, не дольше 20 секунд. */
export async function readClientFile(file, name = '') {
  if (!READABLE.test(name || file)) return '';
  try {
    const job = /\.pdf$/i.test(name || file) ? pdfText(fs.readFileSync(file)).then((r) => r.text) : readDocument(file, name || path.basename(file)).then((r) => r.text);
    job.catch(() => {});
    const text = await Promise.race([job, new Promise((r) => setTimeout(() => r(''), 20000).unref())]);
    const t = String(text || '').replace(/^--- страница \d+ ---$/gm, '').replace(/\n{3,}/g, '\n\n').trim();
    return t.replace(/\s/g, '').length < 15 ? '' : redact(t).slice(0, MAX_TEXT);
  } catch (e) { log('Файл клиента не прочитан:', e.message); return ''; }
}

// ---------- фото, видео и карта отелей ----------
export const MAX_PER_HOTEL = 12;
const SEND_AT_ONCE = 4;
const dir = () => path.join(paths.media, 'hotels');
export const hotelMedia = (hotelId) => all('SELECT * FROM hotel_media WHERE hotel_id = ? AND ok = 1 ORDER BY id', hotelId).filter((m) => fs.existsSync(m.path));
/** Фото из прайсов, которые владелец ещё не проверил. */
export const mediaToCheck = () => all('SELECT m.*, h.name hotel FROM hotel_media m JOIN hotels h ON h.id = m.hotel_id WHERE m.ok = 0 ORDER BY h.name, m.id').filter((m) => fs.existsSync(m.path));
export function approveHotelMedia(ids) { for (const id of ids) run('UPDATE hotel_media SET ok = 1 WHERE id = ? AND ok = 0', Number(id)); }
/** Не подошло: файл удаляем, отметку оставляем, чтобы то же фото не предложить снова. */
export function rejectHotelMedia(ids) {
  for (const id of ids) {
    const m = get('SELECT * FROM hotel_media WHERE id = ? AND ok = 0', Number(id));
    if (!m) continue;
    run('UPDATE hotel_media SET ok = -1 WHERE id = ?', m.id);
    if (path.resolve(m.path).startsWith(path.resolve(dir()))) fs.rmSync(m.path, { force: true });
  }
}

/** Сохранить фото или видео отеля. Тот же файл второй раз не добавляем. */
export function addHotelMedia(hotelId, buf, { kind = 'image', ext = kind === 'video' ? '.mp4' : '.jpg', ok = 1 } = {}) {
  const h = get('SELECT * FROM hotels WHERE id = ?', hotelId);
  if (!h) throw new Error('Нет такого отеля');
  const sha = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 32);
  const old = get('SELECT id, ok FROM hotel_media WHERE hotel_id = ? AND sha = ?', h.id, sha);
  if (old && (old.ok === 1 || !ok)) return { id: old.id, duplicate: true };
  if (old) run('DELETE FROM hotel_media WHERE id = ?', old.id);   // владелец сам прислал то, что ждало проверки
  if (hotelMedia(h.id).length >= MAX_PER_HOTEL) throw new Error(`У отеля ${h.name} уже ${MAX_PER_HOTEL} фото — больше не нужно. Лишние можно удалить в панели.`);
  fs.mkdirSync(dir(), { recursive: true });
  const file = path.join(dir(), `h${h.id}-${sha.slice(0, 12)}${ext}`);
  fs.writeFileSync(file, buf);
  const id = insert('hotel_media', { hotel_id: h.id, kind, path: file, sha, ok, created_at: Date.now() });
  addEvent('hotel_media', null, { hotel: h.id });
  return { id };
}
export function deleteHotelMedia(id) {
  const m = get('SELECT * FROM hotel_media WHERE id = ?', id);
  if (!m) return;
  run('DELETE FROM hotel_media WHERE id = ?', id);
  if (path.resolve(m.path).startsWith(path.resolve(dir()))) fs.rmSync(m.path, { force: true });
}
export function setHotelMap(hotelId, url) { update('hotels', hotelId, { map_url: mapLink(url) || '', updated_at: Date.now() }); }

/** Ссылка на Google Maps в тексте (другие адреса клиентам не отправляем). */
export function mapLink(text) {
  return /https:\/\/(?:maps\.app\.goo\.gl\/|goo\.gl\/maps\/|(?:www\.)?google\.[a-z.]{2,6}\/maps|maps\.google\.[a-z.]{2,6}\/)[^\s<>"']*/i.exec(String(text || ''))?.[0] || '';
}
/** О каком отеле подпись «Hilton Suites», «фото Свиссотель, вид». Понимаем и часть названия, если она подходит только одному отелю. */
export function hotelFromText(text) {
  const t = hotelKey(String(text || '').replace(/https?:\/\/\S+/g, ' ').replace(/(?<![\p{L}])(фото(?:графии)?|видео|карта|это|вот|для|отел[ья]|номер[а]?|локация|адрес)(?![\p{L}])/giu, ' '));
  if (t.length < 3) return null;
  const exact = listHotels().find((h) => hotelKey(h.name) === t);
  if (exact) return exact;
  // полное название внутри подписи — самое длинное из подходящих
  const inside = listHotels().filter((h) => hotelKey(h.name).length >= 4 && t.includes(hotelKey(h.name))).sort((a, b) => hotelKey(b.name).length - hotelKey(a.name).length);
  if (inside.length) return inside[0];
  const words = t.split(' ').filter((w) => w.length >= 3);
  const fits = words.length ? listHotels().filter((h) => { const k = ` ${hotelKey(h.name)} `; return words.every((w) => k.includes(` ${w}`)); }) : [];
  return fits.length === 1 ? fits[0] : null;
}
/** Похожие отели — чтобы владелец выбрал кнопкой. */
export function similarHotels(text, max = 6) {
  const words = hotelKey(text).split(' ').filter((w) => w.length >= 3);
  return listHotels().map((h) => ({ h, n: words.filter((w) => hotelKey(h.name).includes(w)).length })).filter((x) => x.n).sort((a, b) => b.n - a.n).slice(0, max).map((x) => x.h);
}

/** Отправить клиенту фото и карту отелей, которые выбрал бот. Уже отправленное не повторяем. deliver — из agent.mjs. */
export async function sendHotelMedia(c, ids, deliver) {
  let sent = 0;
  for (const id of [...new Set((Array.isArray(ids) ? ids : []).map(Number))].slice(0, 2)) {
    const h = get('SELECT * FROM hotels WHERE id = ? AND active = 1', id);
    if (!h) continue;
    const had = new Set(all("SELECT media_path FROM messages WHERE contact_id = ? AND dir = 'out' AND media_path != ''", c.id).map((m) => m.media_path));
    const files = hotelMedia(h.id).filter((m) => !had.has(m.path)).slice(0, SEND_AT_ONCE);
    for (const [i, m] of files.entries()) {
      const r = await deliver(c, i ? '' : h.name, { path: m.path, name: path.basename(m.path), kind: m.kind, caption: i ? '' : h.name });
      if (!r.ok) return sent;
      sent++;
    }
    if (h.map_url && !get("SELECT id FROM messages WHERE contact_id = ? AND dir = 'out' AND instr(text, ?) > 0", c.id, h.map_url)) {
      const r = await deliver(c, `${h.name} на карте: ${h.map_url}`);
      if (!r.ok) return sent;
      sent++;
    }
  }
  if (sent) addEvent('hotel_media_sent', c.id, { hotels: ids, sent });
  return sent;
}
export { findHotel };
