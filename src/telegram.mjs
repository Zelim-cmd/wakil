// Telegram-помощник владельца: личный бот, который
//  • присылает важное (клиент готов бронировать, сообщил об оплате, бот не знает ответа, отчёты) — с кнопками;
//  • даёт ответить клиенту прямо отсюда: ответьте (reply) на уведомление — текст уйдёт клиенту в WhatsApp/Instagram;
//  • присылает черновики сообщений поставщикам и запросы по заявкам — уходят только по кнопке владельца;
//  • учится и настраивается разговором: текстом, голосом, фото прайса, файлами экспорта чатов.
//  • готовит посты об отелях для Telegram-канала: в канал — только по кнопке владельца (src/tgchannel.mjs);
// Работает через «длинный опрос» (getUpdates): не нужен адрес в интернете, всё идёт с этого компьютера.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, patchConfig, paths, log } from './config.mjs';
import { get, all, run, update, kvGet, kvSet, addEvent } from './db.mjs';
import { getContact, recentMessages, openRequest, setStage, contactLabel, STAGE_LABEL, CHANNEL_LABEL } from './store.mjs';
import { aiStatus, aiLimitsShort } from './ai/providers.mjs';
import { pricesIn } from './text.mjs';

// поздние импорты (чтобы не было круговых зависимостей при запуске)
const lazy = { asks: () => import('./asks.mjs'), prices: () => import('./prices.mjs'), behavior: () => import('./behavior.mjs'), calendar: () => import('./calendar.mjs'), care: () => import('./care.mjs'), media: () => import('./media.mjs'), instruction: () => import('./instruction.mjs'), exam: () => import('./exam.mjs'), broker: () => import('./broker.mjs'), documents: () => import('./documents.mjs'), agent: () => import('./agent.mjs'), learning: () => import('./learning.mjs'), analytics: () => import('./analytics.mjs'), study: () => import('./study.mjs'), voice: () => import('./voice.mjs'), hub: () => import('./channels/hub.mjs'), channel: () => import('./tgchannel.mjs') };

let api = null;                 // для проверок можно подменить
let running = false, stopFlag = false, abort = null, offset = 0;
let me = null;
let status = { state: 'off', error: '' };
const pending = new Map();      // голосовой ответ клиенту ждёт подтверждения: key → { contactId, text }

const cfgT = () => config().telegram || {};
export function setTelegramApi(fn) { api = fn; }

async function call(method, params = {}, { form = null, timeoutMs = 30000, signal } = {}) {
  if (api) return api(method, params);
  const token = cfgT().token;
  const r = await fetch(`https://api.telegram.org/bot${token}/${method}`, form
    ? { method: 'POST', body: form, signal: signal || AbortSignal.timeout(timeoutMs) }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params), signal: signal || AbortSignal.timeout(timeoutMs) });
  const j = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
  if (!j.ok) { const e = new Error(j.description || 'Telegram error'); e.code = j.error_code; throw e; }
  return j.result;
}

const owner = () => String(cfgT().ownerChatId || '');
export function telegramReady() { return !!(cfgT().token && owner() && status.state === 'connected'); }
export function telegramStatus() {
  const c = cfgT();
  return { ...status, bot: me?.username || c.botUsername || '', bound: !!c.ownerChatId, ownerName: c.ownerName || '', link: me?.username ? `https://t.me/${me.username}?start=${c.bindCode}` : '' };
}

// ---------- связь «сообщение в Telegram → клиент / вопрос» ----------
function link(msgId, value) {
  const m = kvGet('tg_links', {});
  m[msgId] = value;
  const keys = Object.keys(m);
  if (keys.length > 3000) for (const k of keys.slice(0, keys.length - 3000)) delete m[k];
  kvSet('tg_links', m);
}
const linked = (msgId) => kvGet('tg_links', {})[msgId] || null;

// ---------- отправка ----------
function chunks(text, max = 3900) {
  const out = []; let s = String(text || '').trim() || '—';
  while (s.length > max) { let cut = s.lastIndexOf('\n', max); if (cut < max / 2) cut = max; out.push(s.slice(0, cut)); s = s.slice(cut).trim(); }
  out.push(s); return out;
}
const kb = (rows) => ({ inline_keyboard: rows.filter((r) => r.length) });

export async function send(text, { buttons = null, contactId = null, questionId = null, replyTo = null } = {}) {
  if (!owner() || !cfgT().token) return null;
  let last = null;
  const parts = chunks(text);
  for (let i = 0; i < parts.length; i++) {
    last = await call('sendMessage', { chat_id: owner(), text: parts[i], disable_web_page_preview: true, ...(replyTo && i === 0 ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}), ...(buttons && i === parts.length - 1 ? { reply_markup: kb(buttons) } : {}) });
    if (contactId) link(last.message_id, { c: contactId });
    if (questionId) link(last.message_id, { q: questionId });
  }
  return last;
}
async function sendPhoto(file, caption, { buttons = null, contactId = null } = {}) {
  if (api) return api('sendPhoto', { file, caption, buttons });
  const fd = new FormData();
  fd.append('chat_id', owner());
  fd.append('caption', String(caption).slice(0, 1000));
  if (buttons) fd.append('reply_markup', JSON.stringify(kb(buttons)));
  fd.append('photo', new Blob([fs.readFileSync(file)]), path.basename(file));
  const m = await call('sendPhoto', {}, { form: fd, timeoutMs: 60000 });
  if (contactId) link(m.message_id, { c: contactId });
  return m;
}

/** Файл владельцу: голосовое клиента, чек в PDF. */
async function sendMedia(method, field, file, caption, { buttons = null, contactId = null, fileName = '' } = {}) {
  let m;
  if (api) m = await api(method, { file, caption, buttons, fileName });
  else {
    const fd = new FormData();
    fd.append('chat_id', owner());
    fd.append('caption', String(caption).slice(0, 1000));
    if (buttons) fd.append('reply_markup', JSON.stringify(kb(buttons)));
    fd.append(field, new Blob([fs.readFileSync(file)]), fileName || path.basename(file));
    m = await call(method, {}, { form: fd, timeoutMs: 60000 });
  }
  if (contactId && m?.message_id) link(m.message_id, { c: contactId });
  return m;
}

const contactButtons = (id, extra = []) => [[{ text: '📖 Переписка', callback_data: `c:${id}:open` }, { text: '✋ Отвечу сам', callback_data: `c:${id}:mine` }], [...extra, { text: '✅ Решено', callback_data: `c:${id}:done` }]];
const REPLY_HINT = '\n\n↩️ Ответьте на это сообщение — текст уйдёт клиенту.';
const NOTIFY_EDIT_MIN = 15;     // о том же клиенте чаще — не новым сообщением, а правкой прошлого (без звука)
const hhmm = (t = Date.now()) => new Date(t).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: config().business.timezone || undefined });

/** «Бот не знает ответа» по тому же клиенту чаще раза в 15 минут — правим прошлое уведомление вместо нового. */
async function sendAboutContact(contactId, text, buttons) {
  const map = kvGet('tg_notify_last', {});
  const last = map[contactId];
  const body = text + REPLY_HINT;
  // срочное (🔴) — всегда новым сообщением со звуком
  if (last && !text.startsWith('🔴') && Date.now() - last.at < NOTIFY_EDIT_MIN * 60000 && body.length < 3800) {
    try {
      await call('editMessageText', { chat_id: owner(), message_id: last.msg, text: `${body}\n\n🔄 обновлено ${hhmm()}`, disable_web_page_preview: true, reply_markup: kb(buttons) });
      return;
    } catch { /* сообщение удалено или слишком старое — пришлём новое */ }
  }
  const m = await send(body, { buttons, contactId });
  if (!m) return;
  map[contactId] = { msg: m.message_id, at: Date.now() };
  for (const k of Object.keys(map)) if (Date.now() - map[k].at > 86400000) delete map[k];
  kvSet('tg_notify_last', map);
}

// ---------- черновики клиентам ----------
const clientDraftButtons = (d) => [[{ text: '📤 Отправить', callback_data: `e:${d.id}:ok` }, { text: '✏️ Изменить', callback_data: `e:${d.id}:edit` }, { text: '✖️ Не надо', callback_data: `e:${d.id}:no` }], [{ text: '📖 Переписка', callback_data: `c:${d.contact_id}:open` }]];
/** Показать черновик клиенту; изменился или закрыт — правим то же сообщение; fresh — заново внизу чата. */
export async function showClientDraft(id, { fresh = false } = {}) {
  if (!owner() || !cfgT().token) return null;
  const { getClientDraft, clientDraftCard } = await lazy.care();
  const d = getClientDraft(id);
  if (!d) return null;
  const waits = d.status === 'pending';
  if (d.tg_msg && !fresh) {
    try {
      await call('editMessageText', { chat_id: owner(), message_id: d.tg_msg, text: clientDraftCard(d).slice(0, 4000), disable_web_page_preview: true, reply_markup: kb(waits ? clientDraftButtons(d) : []) });
      return d.tg_msg;
    } catch (e) { if (/not modified/i.test(e.message)) return d.tg_msg; }
  } else if (d.tg_msg) await call('editMessageReplyMarkup', { chat_id: owner(), message_id: d.tg_msg, reply_markup: { inline_keyboard: [] } }).catch(() => {});
  if (!waits) return null;
  const m = await send(clientDraftCard(d).slice(0, 3900), { buttons: clientDraftButtons(d) });
  if (!m) return null;
  update('client_drafts', id, { tg_msg: m.message_id });
  link(m.message_id, { e: id });
  return m.message_id;
}
async function sendDraftToClient(id, text, replyTo) {
  const r = await (await lazy.care()).sendClientDraft(id, text);
  return send(r.ok ? `✅ Отправлено: ${r.name}` : `❌ Не отправилось: ${r.error}`, { replyTo });
}
async function reviseForOwner(id, words, replyTo) {
  await call('sendChatAction', { chat_id: owner(), action: 'typing' }).catch(() => {});
  const r = await (await lazy.care()).reviseClientDraft(id, words);
  if (!r.ok) return send(`Не получилось переписать: ${r.error}`, { replyTo });
  return showClientDraft(id, { fresh: true });
}

// ---------- ответ владельца на вопрос бота ----------
async function answerForOwner(id, text, replyTo) {
  await call('sendChatAction', { chat_id: owner(), action: 'typing' }).catch(() => {});
  const r = await (await lazy.asks()).passAnswer(id, text);
  if (!r.ok) {
    if (!r.asIs) return send(`❌ ${r.error}`, { replyTo });
    const key = crypto.randomBytes(4).toString('hex');
    pending.set(key, { ...r.asIs, questionId: id });
    return send(`⚠️ ${r.error}. Отправить клиенту ваш текст как есть?\n\n«${r.asIs.text.slice(0, 1500)}»`, { replyTo, buttons: [[{ text: '✅ Отправить', callback_data: `s:${key}:ok` }, { text: '✖️ Не надо', callback_data: `s:${key}:no` }]] });
  }
  const said = r.sent ? `✅ Передал: ${r.name}\n«${r.sent}»` : r.name ? 'Клиенту это уже не нужно, поэтому не писал.' : '👍';
  return send(`${said}${r.remembered ? `\n\n🧠 Запомнил для всех:\n${r.remembered}` : ''}`, { replyTo, buttons: r.lessonId ? [[{ text: '↩️ Не запоминать', callback_data: `l:${r.lessonId}:no` }]] : null });
}

// ---------- «Понял так»: изменение поведения ждёт «Применить» ----------
export async function showProposal(id) {
  const b = await lazy.behavior();
  const p = b.getProposal(id);
  if (!p || p.status !== 'pending') return send('Это предложение уже неактуально.');
  const m = await send(b.proposalText(p), { buttons: [[{ text: '✅ Применить', callback_data: `a:${p.id}:ok` }, { text: '✖️ Не надо', callback_data: `a:${p.id}:no` }]] });
  if (m) { link(m.message_id, { b: p.id }); update('proposals', p.id, { tg_msg: m.message_id }); }
  return m;
}
async function reviseProposalForOwner(id, words, replyTo) {
  await call('sendChatAction', { chat_id: owner(), action: 'typing' }).catch(() => {});
  const r = await (await lazy.behavior()).reviseProposal(id, words, { notify: true });
  return send(r.id ? `Понял так: ${r.understood}\nГотовлю пример ответа, пришлю сюда.` : `${r.understood}\n\nМенять тут нечего.`, { replyTo });
}

// ---------- «было — стало»: цены и сведения об отелях ждут «Верно» ----------
export async function showUpdates(batch, { each = false } = {}) {
  const pr = await lazy.prices();
  const list = pr.pendingUpdates(batch);
  if (!list.length) return send('По этому прайсу всё уже решено.');
  const good = list.filter((u) => !u.now.fresh);
  if (each || list.length === 1) {
    for (const u of list) await send(pr.updateText(u), { buttons: [[...(u.now.fresh ? [] : [{ text: '✅ Верно', callback_data: `n:${u.id}:ok` }]), { text: u.now.fresh ? 'Понятно' : '✖️ Не менять', callback_data: `n:${u.id}:no` }]] });
    return null;
  }
  return send(`💰 Было — стало. Проверьте: новые цены бот назовёт только после «Верно».\n\n${list.map(pr.updateText).join('\n\n')}`, { buttons: [
    good.length ? [{ text: `✅ Верно, изменить: ${good.length}`, callback_data: `n:b${batch}:ok` }] : [],
    [{ text: '👀 По одному', callback_data: `n:b${batch}:each` }, { text: '✖️ Ничего не менять', callback_data: `n:b${batch}:no` }]] });
}
/** «Номер» без числа мест: спрашиваем про отели по одному, пока не кончатся. */
export async function askRooms() {
  const k = await import('./knowledge.mjs');
  const list = k.listHotels({ activeOnly: true }).filter(k.vagueRoom);
  if (!list.length) return send('Во всех прайсах понятно, на сколько человек номер 👍');
  const h = list[0];
  return send(`🛏 ${h.name}: в прайсе просто «номер». На сколько он человек?\n${list.length > 1 ? `Осталось отелей: ${list.length}. ` : ''}Отвечаете один раз, бот запомнит.\n\n${String(h.prices).split('\n').slice(0, 3).join('\n')}`, { buttons: [
    k.ROOM_SIZES.slice(0, 3).map((x, i) => ({ text: x, callback_data: `n:r${h.id}:${i}` })), k.ROOM_SIZES.slice(3).map((x, i) => ({ text: x, callback_data: `n:r${h.id}:${i + 3}` }))] });
}

// ---------- исправить ответ бота ----------
async function showFix(contactId, before = 1e12) {
  const m = get("SELECT * FROM messages WHERE contact_id = ? AND author = 'bot' AND media_kind = '' AND id < ? ORDER BY id DESC LIMIT 1", contactId, before);
  if (!m) return send(before === 1e12 ? 'В этом чате бот ещё не отвечал.' : 'Раньше бот здесь не отвечал.');
  const sent = await send(`✏️ Бот ответил:\n«${m.text.slice(0, 1500)}»\n\n↩️ Ответьте на это сообщение, как надо было написать, — запомню. Клиенту ничего не уйдёт.`, { buttons: [[{ text: '⬆️ Предыдущий ответ', callback_data: `f:${contactId}:${m.id}` }]] });
  if (sent) link(sent.message_id, { f: m.id });
  return sent;
}

// ---------- единая инструкция ----------
export async function showInstruction() {
  const i = await lazy.instruction();
  const d = i.getInstructionDraft();
  const cur = i.getInstruction();
  if (!d) return send(cur ? `📘 Единая инструкция бота:\n\n${cur.text}\n\nЧтобы поменять, просто напишите мне, что изменить. Править текст целиком удобнее в панели: «Поведение бота» → «Инструкция».` : 'Единой инструкции пока нет. Пришлите мне длинным сообщением, как бот должен работать, — соберу её и покажу вам.');
  return send(`📘 Новый вариант единой инструкции${d.notes ? `\n\n${d.notes}` : ''}\n\n———\n${d.text}\n———\n\nПринять? До этого бот работает по прежней.`, { buttons: [[{ text: '✅ Принять', callback_data: 'i:ok' }, { text: '✖️ Не надо', callback_data: 'i:no' }]] });
}

// ---------- фото, видео и карта отелей ----------
const RECENT_HOTEL_MS = 10 * 60000;
let recentHotel = { id: 0, at: 0 };
const albums = new Map();        // media_group_id → отель
const batches = new Map();       // отель → сколько добавили (одним сообщением на весь альбом)
const mediaAsk = new Map();      // ждём, к какому отелю: ключ → [{ fileId, kind }]
const hotelNow = () => (Date.now() - recentHotel.at < RECENT_HOTEL_MS ? recentHotel.id : 0);

async function saveHotelFile(hotelId, { fileId, kind }, replyTo) {
  const media = await lazy.media();
  const file = await download(fileId, kind === 'video' ? '.mp4' : '.jpg');
  let r, error = '';
  try { r = media.addHotelMedia(hotelId, fs.readFileSync(file), { kind }); } catch (e) { error = e.message; } finally { fs.rm(file, { force: true }, () => {}); }
  const b = batches.get(hotelId) || { ids: [], dup: 0, error: '', replyTo };
  if (r?.duplicate) b.dup++; else if (r) b.ids.push(r.id);
  b.error = b.error || error;
  clearTimeout(b.timer);
  b.timer = setTimeout(() => { batches.delete(hotelId); reportHotelFiles(hotelId, b, media).catch((e) => log('Telegram:', e.message)); }, api ? 0 : 2500);
  batches.set(hotelId, b);
}
async function reportHotelFiles(hotelId, b, media) {
  const h = get('SELECT * FROM hotels WHERE id = ?', hotelId);
  const total = media.hotelMedia(hotelId).length;
  const what = b.ids.length ? `🖼 Добавил к «${h.name}»: ${b.ids.length}. Всего фото и видео: ${total}.${h.map_url ? '' : ' Карты ещё нет — пришлите ссылку Google Maps и название отеля.'}` : b.dup ? `Эти фото у «${h.name}» уже есть.` : '';
  await send([what, b.error].filter(Boolean).join('\n'), { replyTo: b.replyTo, buttons: b.ids.length ? [[{ text: '↩️ Это не фото отеля, убрать', callback_data: `x:${b.ids.slice(0, 12).join('.')}:del` }]] : null });
}
/** Фото или видео отеля от владельца. false — это не оно (прайс, чек): пусть разбирает помощник. */
async function hotelPhoto(m, caption) {
  const video = m.video || (m.document && /^video\//.test(m.document.mime_type || '') ? m.document : null);
  const media = await lazy.media();
  const item = { fileId: video ? video.file_id : m.photo?.[m.photo.length - 1]?.file_id || m.document?.file_id, kind: video ? 'video' : 'image' };
  const other = pricesIn(caption).length || /прайс|цен[аы]|чек|оплат|перевод|запомни/i.test(caption) || caption.length > 120;
  let hotelId = 0;
  if (caption && !other) hotelId = media.hotelFromText(caption)?.id || 0;
  else if (!caption) hotelId = albums.get(m.media_group_id) || hotelNow();
  if (hotelId) {
    if (video && (video.file_size || 0) > 20 * 1024 * 1024) { await send('Видео больше 20 МБ — Telegram не даёт боту его скачать. Пришлите короче или в меньшем качестве.', { replyTo: m.message_id }); return true; }
    recentHotel = { id: hotelId, at: Date.now() };
    if (m.media_group_id) { albums.set(m.media_group_id, hotelId); if (albums.size > 50) albums.delete(albums.keys().next().value); }
    await saveHotelFile(hotelId, item, m.message_id);
    return true;
  }
  // подписано как фото отеля, но отель не узнали — спросим кнопками
  if (video || (caption && !other && /фото|видео|отел/i.test(caption))) {
    const like = media.similarHotels(caption);
    const key = crypto.randomBytes(4).toString('hex');
    mediaAsk.set(key, item);
    if (mediaAsk.size > 50) mediaAsk.delete(mediaAsk.keys().next().value);
    await send(`К какому отелю это ${video ? 'видео' : 'фото'}? ${like.length ? 'Выберите или пришлите' : 'Пришлите'} ещё раз с точным названием из списка отелей в подписи.`, { replyTo: m.message_id, buttons: like.map((h) => [{ text: h.name.slice(0, 60), callback_data: `v:${key}:${h.id}` }]) });
    return true;
  }
  return false;
}
/** «Hilton Suites https://maps.app.goo.gl/…» → карта отеля. */
async function hotelMapFromText(text, replyTo) {
  const media = await lazy.media();
  const url = media.mapLink(text);
  if (!url || text.length > 400) return false;
  const h = media.hotelFromText(text.replace(url, ' ')) || (text.replace(url, '').trim() ? null : hotelNow() && get('SELECT * FROM hotels WHERE id = ?', hotelNow()));
  if (!h) { await send('Вижу ссылку на карту, но не понял, какой это отель. Пришлите одним сообщением: название отеля и ссылку.', { replyTo }); return true; }
  media.setHotelMap(h.id, url);
  recentHotel = { id: h.id, at: Date.now() };
  await send(`📍 Карта «${h.name}» сохранена — бот будет отправлять её клиентам.`, { replyTo });
  return true;
}

// ---------- черновики поставщикам ----------
const draftButtons = (id) => [[{ text: '📤 Отправить', callback_data: `w:${id}:ok` }, { text: '✏️ Изменить', callback_data: `w:${id}:edit` }, { text: '✖️ Не надо', callback_data: `w:${id}:no` }]];

/** Показать черновик: новый — сообщением с кнопками; изменился — правим то же сообщение; fresh — заново внизу чата. */
export async function showDraft(id, { fresh = false } = {}) {
  if (!owner() || !cfgT().token) return null;
  const { getDraft, draftCard } = await lazy.broker();
  const d = getDraft(id);
  if (!d) return null;
  const pendingNow = d.status === 'pending';
  const text = draftCard(d);
  if (d.tg_msg && !fresh) {
    try {
      await call('editMessageText', { chat_id: owner(), message_id: d.tg_msg, text, disable_web_page_preview: true, reply_markup: kb(pendingNow ? draftButtons(id) : []) });
      return d.tg_msg;
    } catch (e) {
      if (/not modified/i.test(e.message)) return d.tg_msg;
      if (!pendingNow) return null;
    }
  } else if (d.tg_msg && fresh) {
    await call('editMessageReplyMarkup', { chat_id: owner(), message_id: d.tg_msg, reply_markup: { inline_keyboard: [] } }).catch(() => {});
  }
  if (!pendingNow) return null;
  const m = await send(text, { buttons: draftButtons(id) });
  if (!m) return null;
  update('supplier_drafts', id, { tg_msg: m.message_id });
  link(m.message_id, { w: id });
  return m.message_id;
}

// ---------- посты для канала ----------
/** Отправить пост в канал (зовёт tgchannel.mjs, только после кнопки владельца). */
export async function postToChannel(chatId, { text, file = '' }) {
  if (!file) return call('sendMessage', { chat_id: chatId, text, disable_web_page_preview: true });
  if (api) return api('sendPhoto', { chat_id: chatId, file, caption: text });
  const fd = new FormData();
  fd.append('chat_id', String(chatId));
  fd.append('caption', text);
  fd.append('photo', new Blob([fs.readFileSync(file)]), path.basename(file));
  return call('sendPhoto', {}, { form: fd, timeoutMs: 60000 });
}
/** Черновик поста: сначала пояснение владельцу, ниже — пост ровно таким, каким его увидят в канале, с кнопками. */
async function showPost(id) {
  const ch = await lazy.channel();
  const p = ch.getPost(id);
  if (!p || p.status !== 'pending') return null;
  await dropButtons(p.tg_msg);
  const { text, blocked } = ch.postNotes(p);
  await send(text);
  const buttons = [[...(blocked ? [] : [{ text: '📣 Опубликовать', callback_data: `z:${id}:ok` }]), { text: '✏️ Изменить', callback_data: `z:${id}:edit` }, { text: '✖️ Не надо', callback_data: `z:${id}:no` }], ch.photoCount(p) > 1 || (!ch.postPhoto(p) && ch.photoCount(p)) ? [{ text: '🖼 Другое фото', callback_data: `z:${id}:photo` }] : []];
  const photo = ch.postPhoto(p);
  const m = photo && p.text.length <= ch.PHOTO_LIMIT ? await sendPhoto(photo.path, p.text, { buttons }) : await send(p.text, { buttons });
  if (!m) return null;
  update('channel_posts', id, { tg_msg: m.message_id });
  link(m.message_id, { z: id });
  return m;
}
const dropButtons = (msgId) => (msgId ? call('editMessageReplyMarkup', { chat_id: owner(), message_id: msgId, reply_markup: { inline_keyboard: [] } }).catch(() => {}) : null);
/** Подготовить пост об отеле и прислать владельцу. */
export async function makePost(hotelId, { words = [], replyTo } = {}) {
  const ch = await lazy.channel();
  const h = get('SELECT name FROM hotels WHERE id = ?', Number(hotelId));
  await send(`✍️ Пишу пост${h ? ` про «${h.name}»` : ''}. Пришлю сюда через минуту-две.`, { replyTo });
  const r = await ch.draftPost(hotelId, { words });
  if (!r.ok) return send(`Не получилось: ${r.error}.`, { replyTo });
  for (const id of r.replaced) await dropButtons(id);
  return showPost(r.id);
}
async function revisePostForOwner(id, words, replyTo) {
  await call('sendChatAction', { chat_id: owner(), action: 'typing' }).catch(() => {});
  const r = await (await lazy.channel()).revisePost(id, words);
  return r.ok ? showPost(id) : send(`Не получилось изменить: ${r.error}.`, { replyTo });
}
/** «/post», «/post Hilton», «сделай пост про Hilton». Без отеля — предложить, о ком ещё не писали. */
async function cmdPost(arg, replyTo) {
  const name = String(arg || '').replace(/^\s*(?:в|для)\s+канала?(?!\p{L})/iu, '').replace(/^\s*(?:про|об?|для)(?!\p{L})/iu, '').trim();
  const media = await lazy.media();
  const h = name ? media.hotelFromText(name) : null;
  if (h) return makePost(h.id, { replyTo });
  const like = name ? media.similarHotels(name) : [];
  const list = like.length ? like.map((x) => ({ id: x.id, name: x.name })) : (await lazy.channel()).suggestHotels();
  if (!list.length) return send('Карточек отелей пока нет, писать не о чем.', { replyTo });
  return send(`${name ? `Не понял, какой это отель: «${name.slice(0, 80)}». ` : ''}О каком отеле пост?${like.length ? '' : '\n\nСначала те, о ком в канале ещё не было. 🖼 есть фото, 💰 цена действует. Другой отель: /post и название.'}`, { replyTo, buttons: list.map((x) => [{ text: `${x.name.slice(0, 50)}${x.photos ? ' 🖼' : ''}${x.price ? ' 💰' : ''}`, callback_data: `z:h${x.id}:new` }]) });
}

/** Есть ли у бота право публиковать. */
const canPost = (st) => st?.status === 'creator' || (st?.status === 'administrator' && !!st.can_post_messages);
const NO_RIGHT = 'нет права публиковать. В канале: «Управление каналом» → «Администраторы» → мой бот → включите «Публикация сообщений»';
/** Проверить и подключить канал по адресу (@имя, ссылка t.me) или номеру. */
export async function connectChannel(input) {
  const raw = String(input || '').trim();
  const name = /^(?:https?:\/\/)?t\.me\/([A-Za-z]\w{3,})\/?$/.exec(raw)?.[1] || /^@?([A-Za-z]\w{3,})$/.exec(raw)?.[1];
  const id = /^-100\d{5,}$/.test(raw) ? raw : name ? `@${name}` : '';
  if (!id) return { ok: false, error: 'Нужен адрес канала: @имя или t.me/имя. Закрытый канал подключается сам, когда вы добавите бота администратором' };
  let chat, st;
  try {
    chat = await call('getChat', { chat_id: id });
    if (chat.type !== 'channel') return { ok: false, error: 'Это не канал' };
    me = me || await call('getMe');
    st = await call('getChatMember', { chat_id: chat.id, user_id: me.id });
  } catch (e) { return { ok: false, error: /chat not found|member list is inaccessible|not a member|kicked/i.test(e.message) ? 'Не вижу такого канала. Сначала добавьте туда бота администратором' : e.message }; }
  if (!canPost(st)) return { ok: false, error: `Канал «${chat.title}» нашёл, но у меня ${NO_RIGHT}` };
  patchConfig({ tgChannel: { chatId: String(chat.id), title: chat.title || '', username: chat.username || '' } });
  addEvent('channel_connected', null, { title: chat.title || '' });
  return { ok: true, title: chat.title || '' };
}
/** Бота добавили в канал или поменяли ему права. Подключаем только то, что добавил сам владелец, и только после его «да». */
async function onMyChat(u) {
  const chat = u.chat, st = u.new_chat_member;
  if (chat?.type !== 'channel' || !owner()) return null;
  const cur = config().tgChannel || {};
  if (String(chat.id) === cur.chatId) return canPost(st) ? null : send(`⚠️ В канале «${cur.title || chat.title}» у меня больше ${NO_RIGHT}.`);
  if (String(u.from?.id) !== owner() || st?.status !== 'administrator') return null;
  if (!canPost(st)) return send(`Вы добавили меня в канал «${chat.title}», но у меня ${NO_RIGHT}.`);
  return send(`Вы добавили меня в канал «${chat.title}». Готовить посты об отелях для него?${cur.chatId ? ` Сейчас подключён «${cur.title}», он отключится.` : ''}\n\nСам я ничего не публикую: каждый пост сначала покажу вам.`, { buttons: [[{ text: '✅ Да, подключить', callback_data: `z:ch:${chat.id}` }, { text: '✖️ Не надо', callback_data: 'z:chno' }]] });
}

const ARABIC = /[\u0600-\u06FF]/g;
const isArabic = (t) => (String(t).match(ARABIC) || []).length >= Math.max(3, String(t).replace(/\s/g, '').length * 0.4);

/** Владелец ответил на черновик: по-арабски — это его текст поставщику, по-русски — просьба переписать. */
async function replyToDraft(id, text, { voice = false, replyTo } = {}) {
  const broker = await lazy.broker();
  if (isArabic(text)) {
    if (voice) {           // голосом могли понять неточно — сначала показать
      const r = broker.setDraftText(id, text);
      if (!r.ok) return send(r.error, { replyTo });
      return showDraft(id, { fresh: true });
    }
    const r = await broker.sendDraft(id, text);
    return send(r.ok ? `✅ Отправил ваш текст: ${r.name}` : `❌ Не отправилось: ${r.error}`, { replyTo });
  }
  await call('sendChatAction', { chat_id: owner(), action: 'typing' }).catch(() => {});
  const r = await broker.reviseDraft(id, text);
  if (!r.ok) return send(`Не получилось переписать: ${r.error}`, { replyTo });
  return showDraft(id, { fresh: true });
}

async function showSourcingDraft(s) {
  const { sourcingDraftText } = await lazy.broker();
  return send(sourcingDraftText(s), { buttons: [[{ text: '📤 Отправить в группу', callback_data: `r:${s.id}:ok` }, { text: '✖️ Не надо', callback_data: `r:${s.id}:no` }], [{ text: '📖 Переписка с клиентом', callback_data: `c:${s.contact_id}:open` }]] });
}

/** Уведомление владельцу (зовёт notify.mjs). */
export async function notify(type, text, contactId = null, extra = {}) {
  if (!telegramReady()) return false;
  try {
    if (type === 'payment' && extra.paymentId) {
      const buttons = [[{ text: '✅ Деньги пришли', callback_data: `p:${extra.paymentId}:ok` }, { text: '❌ Не пришли', callback_data: `p:${extra.paymentId}:no` }], [{ text: '📖 Переписка', callback_data: `c:${contactId}:open` }]];
      if (extra.isFile && extra.photo && fs.existsSync(extra.photo)) await sendMedia('sendDocument', 'document', extra.photo, text, { buttons, contactId, fileName: extra.fileName });
      else if (extra.photo && fs.existsSync(extra.photo)) await sendPhoto(extra.photo, text, { buttons, contactId });
      else await send(text + REPLY_HINT, { buttons, contactId });
    } else if (type === 'sourcing' && contactId) {
      // сводка предложений по заявке: ответ на неё уходит клиенту (итоговую цену называет владелец)
      await send(text, { buttons: contactButtons(contactId), contactId });
    } else if (type === 'sourcing_draft' && extra.sourcingId) {
      // заявка клиента собрана — запрос поставщикам ждёт «да» владельца
      const s = get('SELECT * FROM sourcings WHERE id = ?', extra.sourcingId);
      if (s) await showSourcingDraft(s); else await send(text);
    } else if (type === 'draft' && extra.draftId) {
      await showDraft(extra.draftId);
    } else if (type === 'deal_digest') {
      const ids = Array.isArray(extra.offerIds) ? extra.offerIds : [];
      await send(text, { buttons: ids.map((oid, i) => [{ text: `✍️ Уточнить ${i + 1}`, callback_data: `g:${oid}:ask` }, { text: `📣 В статус ${i + 1}`, callback_data: `g:${oid}:st` }]) });
    } else if (type === 'supplier_hold' && extra.supplierId) {
      await send(text, { buttons: [[{ text: '🤖 Вернуть бота в этот чат', callback_data: `h:${extra.supplierId}:off` }]] });
    } else if (type === 'deal' && extra.offerId) {
      const m = await send(`${text}\n\n↩️ Подходит? Ответьте на это сообщение итоговой ценой для клиента — подготовлю текст для статуса.`, { buttons: [[{ text: '❌ Не подходит', callback_data: `d:${extra.offerId}:no` }]] });
      if (m) link(m.message_id, { d: extra.offerId });
    } else if (type === 'voice' && contactId) {
      // голосовое, которое бот не разобрал: владелец слушает прямо здесь
      const buttons = [[{ text: '📖 Переписка', callback_data: `c:${contactId}:open` }, { text: '✋ Отвечу сам', callback_data: `c:${contactId}:mine` }]];
      if (extra.audio && fs.existsSync(extra.audio)) await sendMedia('sendVoice', 'voice', extra.audio, text + REPLY_HINT, { buttons, contactId, fileName: 'voice.ogg' });
      else await send(text + REPLY_HINT, { buttons, contactId });
    } else if (type === 'personal' && contactId) {
      await send(text, { buttons: [[{ text: '👋 Личный', callback_data: `k:${contactId}:p` }, { text: '👤 Клиент', callback_data: `k:${contactId}:c` }], [{ text: '📖 Переписка', callback_data: `c:${contactId}:open` }]], contactId });
    } else if (type === 'remind' && contactId) {
      await send(text + REPLY_HINT, { buttons: contactButtons(contactId), contactId });
    } else if (type === 'question' && extra.questionId) {
      await send(text, { questionId: extra.questionId, buttons: [
        extra.topic === 'discount' ? [{ text: '🚫 Скидки нет', callback_data: `q:${extra.questionId}:nodisc` }] : [],
        [{ text: '📖 Переписка', callback_data: `c:${contactId}:open` }, { text: '✋ Отвечу сам', callback_data: `c:${contactId}:mine` }, { text: 'Не важно', callback_data: `q:${extra.questionId}:no` }]] });
    } else if (type === 'alert' && contactId) {
      await send(text, { contactId, buttons: [[{ text: '📖 Переписка', callback_data: `c:${contactId}:open` }, { text: '✋ Отвечу сам', callback_data: `c:${contactId}:mine` }]] });
    } else if (type === 'requisites' && contactId) {
      await send(text, { contactId, buttons: [...(extra.requisites || []).slice(0, 6).map((r) => [{ text: `💳 Отправить реквизиты: ${r.name}`.slice(0, 60), callback_data: `t:${contactId}:${r.i}` }]), [{ text: '📖 Переписка', callback_data: `c:${contactId}:open` }]] });
    } else if (type === 'proposal' && extra.proposalId) {
      await showProposal(extra.proposalId);
    } else if (type === 'prices' && extra.batch) {
      await showUpdates(extra.batch);
    } else if (type === 'rates') {
      const m = await send(text);
      if (m) link(m.message_id, { r: 1 });
    } else if (type === 'waiting') {
      await send(text, { buttons: (extra.contactIds || []).map((cid, i) => { const c = getContact(cid); return c ? [{ text: `📖 ${i + 1}. ${contactLabel(c)}`.slice(0, 60), callback_data: `c:${cid}:open` }] : []; }) });
    } else if (type === 'instruction') {
      await showInstruction();
    } else if (type === 'counterpart' && contactId) {
      // ИИ думает, что пишет поставщик: владелец решает кнопкой
      await send(text, { buttons: [[{ text: '🤝 Поставщик', callback_data: `k:${contactId}:s` }, { text: '👤 Клиент', callback_data: `k:${contactId}:c` }], [{ text: '📖 Переписка', callback_data: `c:${contactId}:open` }]], contactId });
    } else if (contactId && (type === 'handoff' || type === 'ai_error')) {
      await sendAboutContact(contactId, text, contactButtons(contactId));
    } else if (type === 'review' || type === 'study') {
      const n = get("SELECT COUNT(*) n FROM lessons WHERE status = 'proposed'").n;
      await send(text, { buttons: n ? [[{ text: `💡 Посмотреть уроки (${n})`, callback_data: 'l:list' }]] : null });
    } else {
      await send(text, contactId ? { contactId } : {});
    }
    return true;
  } catch (e) { log('Telegram: не отправилось уведомление —', e.message); return false; }
}

// ---------- переписка клиента в Telegram ----------
async function showChat(id) {
  const c = getContact(id);
  if (!c) return send('Такого клиента уже нет.');
  const msgs = recentMessages(id, 14);
  const r = openRequest(id, false) || {};
  const who = { client: '👤', bot: '🤖', owner: '🧑‍💼', auto: '📱', system: '⚙️' };
  const facts = [r.city && `город: ${{ makkah: 'Мекка', madinah: 'Медина', both: 'Мекка и Медина' }[r.city] || r.city}`, r.check_in && `даты: ${r.check_in} — ${r.check_out || '?'}`, r.guests && `гостей: ${r.guests}`, r.budget && `бюджет: ${r.budget} ${r.currency || ''}`].filter(Boolean).join(', ');
  const paused = c.mode === 'owner' || c.paused_until > Date.now();
  const text = `${contactLabel(c)} · ${CHANNEL_LABEL[c.channel] || c.channel}${c.phone ? ` · +${c.phone}` : ''}\nСтадия: ${STAGE_LABEL[c.stage] || c.stage}${facts ? `\n${facts}` : ''}${c.summary ? `\n${c.summary}` : ''}${c.attention ? `\n🔔 ${c.attention_reason}` : ''}\n${c.mode === 'draft' ? '✍️ Бот готовит ответы вам, сам не пишет\n' : paused ? '✋ Бот в этом чате молчит\n' : ''}\n` +
    msgs.map((m) => `${who[m.author] || ''} ${m.media_kind === 'audio' ? '🎤 ' : m.media_kind === 'image' ? '🖼 ' : m.media_kind === 'document' ? '📎 ' : ''}${m.text || (m.unclear ? '[не разобрал]' : m.file_name || (m.media_kind ? '[вложение]' : ''))}`).join('\n') + REPLY_HINT;
  const extra = paused ? [{ text: '🤖 Вернуть бота', callback_data: `c:${id}:bot` }] : [{ text: '🤖 Пусть бот ответит', callback_data: `c:${id}:think` }];
  return send(text, { buttons: [[{ text: '✋ Отвечу сам', callback_data: `c:${id}:mine` }, ...extra], [{ text: '✏️ Исправить ответ', callback_data: `c:${id}:fix` }, { text: '✅ Решено', callback_data: `c:${id}:done` }], modeRow(c)], contactId: id });
}
/** Кто отвечает в этом чате: бот сам, черновик владельцу или бот молчит. */
const MODES = { bot: '🤖 Сам', draft: '✍️ Черновик мне', owner: '🔇 Молчит' };
const modeRow = (c) => Object.entries(MODES).map(([k, v]) => ({ text: `${(c.mode || 'bot') === k ? '✓ ' : ''}${v}`, callback_data: `m:${c.id}:${k}` }));

async function sendToClient(contactId, text, replyTo) {
  const { sendAsOwner } = await lazy.agent();
  const r = await sendAsOwner(contactId, text);
  const c = getContact(contactId);
  return send(r.ok ? `✅ Отправлено ${c ? contactLabel(c) : 'клиенту'}. Напишет ещё, а вы заняты — через ${config().care?.draftAfterMin ?? 15} мин отвечу сам.` : `❌ Не отправилось: ${r.error}`, { replyTo });
}

// ---------- команды ----------
const HELP = `Я ваш помощник Вакиль. Что я умею:
• присылаю важное: клиент готов бронировать, сообщил об оплате, я не знаю ответа, отчёты;
• ответьте (reply) на моё сообщение о клиенте — текст уйдёт клиенту;
• чего не знаю — спрошу вас: ответьте текстом или голосом, клиенту передам сам и запомню;
• вы вели чат сами и замолчали, а клиент ждёт — через 15 минут отвечу сам; нажали «Отвечу сам» — пришлю черновик;
• в «📖 Переписка» выбираете для каждого чата: бот отвечает сам, готовит черновик вам или молчит; там же «Исправить ответ»;
• фото или видео отеля с его названием в подписи — сохраню и буду отправлять клиентам; ссылку Google Maps — вместе с названием отеля;
• пишите или говорите голосом: «в Рамадан минимум 5 ночей», «сколько броней за неделю?», «выключи бота». Новое правило покажу на примере, работать начнёт после «Применить»;
• пришлите фото или текст прайса — покажу «было — стало», цены поменяются после «Верно»;
• пришлите документ (PDF, Word, Excel, текст) — прайс, условия, описание отелей, инструкцию: цены покажу на проверку, остальное запомню. Подпись к файлу тоже прочитаю: «цены до 31 марта»;
• пришлите файлы «Экспорт чата» из WhatsApp — изучу, как вы отвечаете клиентам;
• /post — напишу пост об отеле для вашего Telegram-канала и покажу вам; в канал он уйдёт только по кнопке «Опубликовать»;
• поставщикам сам не пишу: присылаю черновик — «Отправить», «Изменить» или «Не надо». Ответьте на черновик по-арабски — отправлю ваш текст, по-русски — перепишу.

Команды:
/status — как дела у бота
/chats — кто ждёт вашего ответа
/suppliers — поставщики: черновики, стоп, кого ведёте сами
/learn — предложения бота и вопросы, на которые нужен ваш ответ
/rooms — на сколько человек номер, если в прайсе не сказано
/instruction — единая инструкция бота
/exam — экзамен: как бот отвечает типичным клиентам
/post — пост об отеле для канала (можно сразу с названием: /post Hilton)
/report — сводка за 7 дней
/pause — бот не отвечает клиентам · /resume — снова отвечает
/study — изучить вашу переписку заново`;

const COMMANDS = [
  ['status', 'Как дела у бота'], ['chats', 'Кто ждёт вашего ответа'], ['suppliers', 'Поставщики: черновики и стоп'], ['learn', 'Предложения и вопросы'], ['rooms', 'На сколько человек номер'], ['instruction', 'Единая инструкция бота'], ['exam', 'Экзамен бота'], ['post', 'Пост об отеле для канала'],
  ['report', 'Сводка за 7 дней'], ['pause', 'Не отвечать клиентам'], ['resume', 'Снова отвечать клиентам'], ['study', 'Изучить мою переписку'], ['help', 'Что я умею'],
];

async function cmdStatus() {
  const hub = await lazy.hub();
  const { voiceStatus } = await lazy.voice();
  const { studyStatus } = await lazy.study();
  const cfg = config();
  const st = hub.statuses();
  const ch = (s) => (s?.state === 'connected' ? '✅' : s?.state === 'qr' ? '⏳ ждёт QR-код' : s?.state === 'connecting' ? '⏳ подключается' : '—');
  const wa = st.waqr?.state === 'connected' ? st.waqr : st.wacloud;
  const v = voiceStatus();
  const s = studyStatus();
  const att = get("SELECT COUNT(*) n FROM contacts WHERE attention = 1 AND channel != 'test' AND imported = 0").n;
  const claimed = get("SELECT COUNT(*) n FROM payments WHERE status = 'claimed'").n;
  const limits = await aiLimitsShort().catch(() => []);
  const sup = (await lazy.broker()).supplierState();
  const supLine = !sup.enabled ? 'выключены' : `${sup.paused ? '⏸ стоп' : sup.mode === 'auto' ? 'бот пишет сам' : 'только по вашей кнопке'}${sup.drafts ? ` · черновиков ждёт: ${sup.drafts}` : ''}${sup.requests ? ` · заявок ждёт: ${sup.requests}` : ''}`;
  return send(`${cfg.behavior.botEnabled ? '🟢 Бот отвечает клиентам' : '⏸ Бот не отвечает клиентам'}
Поставщики: ${supLine}
WhatsApp: ${ch(wa)} · Instagram: ${ch(st.instagram)} · Telegram: ${ch(st.tguser)}
ИИ: ${aiLine()}${limits.length ? '\nЛимиты: ' + limits.join('; ') : ''}
Голосовые: ${v.engine === 'off' ? 'выключены' : v.ready ? 'понимаю ✅' : v.loading ? 'загружаю модель…' : v.error ? '⚠️ ' + v.error : '—'}
Стиль: ${s.running ? `изучаю переписку… ${s.done}/${s.total}` : s.last && !s.last.empty ? `изучено ${new Date(s.last.at).toLocaleDateString('ru-RU')}` : 'ещё не изучал вашу переписку'}
Ждут вас: ${att} · оплат на проверку: ${claimed}`, { buttons: [[cfg.behavior.botEnabled ? { text: '⏸ Не отвечать клиентам', callback_data: 'b:off' } : { text: '▶️ Отвечать клиентам', callback_data: 'b:on' }], [{ text: '🤝 Поставщики', callback_data: 'sup' }, ...(att ? [{ text: `🔔 Ждут вас (${att})`, callback_data: 'chats' }] : [])]] });
}

/** «Codex → Gemini (⏸ лимит до 14:30)» — ИИ по порядку и кто на паузе. */
function aiLine() {
  const tz = config().business.timezone || undefined;
  const l = aiStatus().filter((x) => x.enabled);
  if (!l.length) return 'не подключён ⚠️';
  return l.map((x) => x.name + (x.pausedUntil ? ` (⏸ ${x.reason === 'limit' ? 'лимит' : 'нет входа'} до ${new Date(x.pausedUntil).toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit', timeZone: tz })})` : '')).join(' → ');
}

async function cmdSuppliers() {
  const b = await lazy.broker();
  const st = b.supplierState();
  const rows = [
    [st.paused ? { text: '▶️ Снова предлагать черновики', callback_data: 'u:on' } : { text: '⏸ Стоп для поставщиков', callback_data: 'u:off' }],
    st.drafts ? [{ text: `✍️ Показать черновики (${st.drafts})`, callback_data: 'u:drafts' }] : [],
    st.requests ? [{ text: `📝 Заявки ждут «да» (${st.requests})`, callback_data: 'u:requests' }] : [],
    ...st.held.slice(0, 10).map((h) => [{ text: `🤖 Вернуть бота: ${h.name || h.chat_id}`.slice(0, 60), callback_data: `h:${h.id}:rel` }]),
  ];
  return send(`🤝 Поставщики\n${b.supplierStateText(st)}`, { buttons: rows });
}

async function cmdChats() {
  const rows = all("SELECT * FROM contacts WHERE attention = 1 AND channel != 'test' AND imported = 0 ORDER BY last_at DESC LIMIT 15");
  if (!rows.length) return send('Никто не ждёт — бот справляется 🤍');
  return send(`🔔 Ждут вашего ответа: ${rows.length}\n\n` + rows.map((c, i) => `${i + 1}. ${contactLabel(c)} — ${c.attention_reason}`).join('\n'),
    { buttons: rows.map((c, i) => [{ text: `📖 ${i + 1}. ${contactLabel(c)}`.slice(0, 60), callback_data: `c:${c.id}:open` }]) });
}

async function cmdLearn() {
  const props = all("SELECT * FROM lessons WHERE status = 'proposed' ORDER BY id LIMIT 20");
  const wait = all("SELECT id FROM proposals WHERE status = 'pending' ORDER BY id LIMIT 10");
  const batches = all("SELECT DISTINCT batch FROM hotel_updates WHERE status = 'pending' ORDER BY id LIMIT 5");
  for (const p of wait) await showProposal(p.id);
  for (const b of batches) await showUpdates(b.batch);
  const qs = all("SELECT * FROM questions WHERE status = 'open' ORDER BY id DESC LIMIT 10");
  if (!props.length && !qs.length) return wait.length || batches.length ? null : send('Новых предложений и вопросов нет 👍');
  if (props.length) {
    await send(`💡 Предлагаю запомнить (${props.length}). Проверьте цены и сроки — могли устареть.`, { buttons: props.length > 1 ? [[{ text: '✅ Одобрить все', callback_data: 'l:all' }]] : null });
    for (const l of props) await send(`• ${l.text}${l.why ? `\n(${l.why})` : ''}`, { buttons: [[{ text: '✅ Да', callback_data: `l:${l.id}:ok` }, { text: '❌ Нет', callback_data: `l:${l.id}:no` }]] });
  }
  for (const q of qs) await send(`❓ Клиент спросил, а я не знал ответа:\n«${q.text}»\n\n↩️ Ответьте на это сообщение — ${q.live ? 'передам клиенту и запомню' : 'запомню ответ'}.`, { questionId: q.id, buttons: [[{ text: 'Не важно', callback_data: `q:${q.id}:skip` }]] });
}

async function cmdReport() {
  const { summaryText } = await lazy.analytics();
  return send(`📊 Последние 7 дней\n${summaryText(7)}`);
}

// ---------- входящие от владельца ----------
async function download(fileId, ext) {
  const f = await call('getFile', { file_id: fileId });
  const r = await fetch(`https://api.telegram.org/file/bot${cfgT().token}/${f.file_path}`, { signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error('не скачалось');
  fs.mkdirSync(paths.media, { recursive: true });
  const file = path.join(paths.media, `tg-${Date.now()}-${crypto.randomBytes(3).toString('hex')}${ext || path.extname(f.file_path) || ''}`);
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  return file;
}

async function ownerText(text, { images = [], replyTo } = {}) {
  const { ownerChat } = await lazy.learning();
  await call('sendChatAction', { chat_id: owner(), action: 'typing' }).catch(() => {});
  const r = await ownerChat(text, { via: 'telegram', images });
  if (r.instruction) { await send(r.reply, { replyTo }); return showInstruction(); }
  // что сделано на самом деле — отдельной строкой, чтобы слова помощника не расходились с делом
  await send(`${r.reply || 'Готово.'}${r.done?.length ? `\n\n✔️ Сделал: ${r.done.join('; ')}` : ''}${r.proposal ? '\n\nГотовлю пример ответа: пришлю с кнопкой «Применить».' : ''}`, { replyTo });
  for (const q of r.pass || []) {   // ответ на вопрос клиента, который ждёт: уходит только после «Передать»
    const key = crypto.randomBytes(4).toString('hex');
    pending.set(key, { questionId: q.id, text: q.answer });
    await send(`Клиент спрашивал: «${q.question}»\nПередать ему: «${q.answer}»?`, { buttons: [[{ text: '✅ Передать', callback_data: `s:${key}:ok` }, { text: '✖️ Не надо', callback_data: `s:${key}:no` }]] });
  }
  if (r.batch) await showUpdates(r.batch);
  return null;
}

export async function handleUpdate(u) {
  if (u.callback_query) return onCallback(u.callback_query);
  if (u.my_chat_member) return onMyChat(u.my_chat_member);
  const m = u.message;
  if (!m || !m.chat) return;
  const chatId = String(m.chat.id);
  const c = cfgT();
  // привязка владельца: /start <код из панели>
  if (!owner()) {
    const code = /^\/start\s+(\S+)/.exec(m.text || '')?.[1];
    if (code && code === c.bindCode && m.chat.type === 'private') {
      patchConfig({ telegram: { ownerChatId: chatId, ownerName: [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') } });
      addEvent('telegram_bound', null, { name: m.from?.first_name || '' });
      await send(`Ассаламу алейкум${m.from?.first_name ? ', ' + m.from.first_name : ''}! Готово — теперь я пишу вам сюда.\n\n${HELP}`);
      return;
    }
    if (/^\/start/.test(m.text || '')) await call('sendMessage', { chat_id: chatId, text: 'Чтобы подключиться, откройте ссылку из панели Вакиля (Подключения → Telegram).' }).catch(() => {});
    return;
  }
  if (chatId !== owner()) {
    if (/^\/start/.test(m.text || '')) await call('sendMessage', { chat_id: chatId, text: 'Это личный помощник компании. Доступ есть только у владельца.' }).catch(() => {});
    return;
  }
  const replyLink = m.reply_to_message ? linked(m.reply_to_message.message_id) : null;
  try {
    // голосовое → текст
    let text = m.text || m.caption || '';
    if (m.voice || m.audio || m.video_note) {
      const { transcribeAny } = await lazy.voice();
      await call('sendChatAction', { chat_id: owner(), action: 'typing' }).catch(() => {});
      const fileId = (m.voice || m.audio || m.video_note).file_id;
      const file = await download(fileId, m.voice ? '.ogg' : '');
      const t = await transcribeAny(file, (m.voice || m.audio)?.mime_type || '');
      if (!t.ok || !t.text) return send(`🎤 Не смог разобрать голосовое${t.error ? ` (${t.error})` : ''}. Напишите, пожалуйста, текстом.`, { replyTo: m.message_id });
      text = t.text;
      // голосовой ответ на черновик поставщику — сначала покажем, что поняли
      if (replyLink?.w) return replyToDraft(replyLink.w, text, { voice: true, replyTo: m.message_id });
      if (replyLink?.ee) return reviseForOwner(replyLink.ee, text, m.message_id);
      if (replyLink?.z) return revisePostForOwner(replyLink.z, text, m.message_id);
      if (replyLink?.e) {
        const key = crypto.randomBytes(4).toString('hex');
        pending.set(key, { draftId: replyLink.e, text });
        return send(`🎤 Понял так:\n«${text}»\n\nОтправить клиенту?`, { replyTo: m.message_id, buttons: [[{ text: '✅ Отправить', callback_data: `s:${key}:ok` }, { text: '✖️ Отмена', callback_data: `s:${key}:no` }]] });
      }
      if (replyLink?.q) {
        const key = crypto.randomBytes(4).toString('hex');
        pending.set(key, { questionId: replyLink.q, text });
        return send(`🎤 Понял так:\n«${text}»\n\nПередать клиенту?`, { replyTo: m.message_id, buttons: [[{ text: '✅ Передать', callback_data: `s:${key}:ok` }, { text: '✖️ Отмена', callback_data: `s:${key}:no` }]] });
      }
      // голосовой ответ клиенту — сначала покажем, что поняли
      if (replyLink?.c) {
        const key = crypto.randomBytes(4).toString('hex');
        pending.set(key, { contactId: replyLink.c, text });
        return send(`🎤 Понял так:\n«${text}»\n\nОтправить клиенту?`, { replyTo: m.message_id, buttons: [[{ text: '✅ Отправить', callback_data: `s:${key}:ok` }, { text: '✖️ Отмена', callback_data: `s:${key}:no` }]] });
      }
      await send(`🎤 «${text}»`, { replyTo: m.message_id });
    }
    // ответ на уведомление о клиенте → клиенту
    if (replyLink?.c && text && !m.photo && !m.document) return sendToClient(replyLink.c, text, m.message_id);
    if (text && !m.photo && !m.document) {
      if (replyLink?.e) return sendDraftToClient(replyLink.e, text, m.message_id);
      if (replyLink?.ee) return reviseForOwner(replyLink.ee, text, m.message_id);
      if (replyLink?.z) return revisePostForOwner(replyLink.z, text, m.message_id);
      if (replyLink?.b) return reviseProposalForOwner(replyLink.b, text, m.message_id);
      if (replyLink?.f) {
        await call('sendChatAction', { chat_id: owner(), action: 'typing' }).catch(() => {});
        const r = await (await lazy.behavior()).teachFromMessage(replyLink.f, text, { source: 'telegram', notify: true });
        return send(r.id ? `Понял так: ${r.understood}\nГотовлю пример ответа, пришлю сюда.` : r.understood, { replyTo: m.message_id });
      }
    }
    // ответ на черновик поставщику → свой текст или «перепиши так»
    if (replyLink?.w && text && !m.photo && !m.document) return replyToDraft(replyLink.w, text, { replyTo: m.message_id });
    // ответ на акцию → итоговая цена → текст для статуса
    if (replyLink?.d && text) {
      const { dealStatusText } = await lazy.broker();
      await call('sendChatAction', { chat_id: owner(), action: 'typing' }).catch(() => {});
      const r = await dealStatusText(replyLink.d, text);
      return send(r.ok ? `Текст для статуса WhatsApp:\n\n${r.text}` : r.text, { replyTo: m.message_id });
    }
    // ответ на вопрос бота → бот передаёт клиенту и запоминает
    if (replyLink?.q && text && !m.photo && !m.document) return answerForOwner(replyLink.q, text, m.message_id);
    // новый курс
    if (replyLink?.r && text) {
      const cal = await lazy.calendar();
      const n = cal.parseRates(text);
      if (n.rub === undefined && n.usdt === undefined) return send('Не понял число. Напишите, например: 22,5', { replyTo: m.message_id });
      cal.setRates(n);
      return send(`💱 Записал: ${cal.ratesHuman()}. Бот уже считает по нему.`, { replyTo: m.message_id });
    }
    // команды
    const cmd = /^\/(\w+)/.exec(text || '')?.[1];
    if (cmd) {
      if (cmd === 'start' || cmd === 'help') return send(HELP);
      if (cmd === 'status') return cmdStatus();
      if (cmd === 'chats') return cmdChats();
      if (cmd === 'learn') return cmdLearn();
      if (cmd === 'report') return cmdReport();
      if (cmd === 'instruction') return showInstruction();
      if (cmd === 'exam') return cmdExam();
      if (cmd === 'suppliers') return cmdSuppliers();
      if (cmd === 'rooms') return askRooms();
      if (cmd === 'post') return cmdPost(text.replace(/^\/\w+(?:@\w+)?/, ''), m.message_id);
      if (cmd === 'pause') { patchConfig({ behavior: { botEnabled: false } }); return send(`⏸ Бот не отвечает клиентам — отвечаете вы. Включить: /resume\n\nПоставщикам бот и так сам не пишет — только черновики вам. Остановить и черновики: /suppliers`); }
      if (cmd === 'resume') { patchConfig({ behavior: { botEnabled: true } }); return send('▶️ Бот снова отвечает клиентам.'); }
      if (cmd === 'study') {
        const { runStudy } = await lazy.study();
        runStudy({ mode: 'full' }).catch(() => {});
        return send('📚 Начал изучать вашу переписку — пришлю итог, когда закончу.');
      }
      return send('Не знаю такой команды. /help — что я умею.');
    }
    // «сделай пост про Hilton» → черновик для канала
    const post = m.photo || m.document ? null : /^\s*(?:пожалуйста,?\s+)?(?:сделай|подготовь|напиши|давай)\s+(?:мне\s+)?(?:новый\s+)?пост(?!\p{L})([\s\S]{0,120})$/iu.exec(text || '');
    if (post) return cmdPost(post[1], m.message_id);
    // фото и видео отеля (название в подписи) и ссылка на карту
    if ((m.photo || m.video || (m.document && /^(image|video)\//.test(m.document.mime_type || ''))) && await hotelPhoto(m, text)) return;
    if (text && !m.photo && !m.document && /https:\/\/\S*(maps|goo\.gl)/i.test(text) && await hotelMapFromText(text, m.message_id)) return;
    // фото (прайс, чек) → ассистенту с картинкой
    if (m.photo || (m.document && /^image\//.test(m.document.mime_type || '') && !/heic|heif/i.test(m.document.mime_type || ''))) {
      const id = m.photo ? m.photo[m.photo.length - 1].file_id : m.document.file_id;
      const file = await download(id, '.jpg');
      return ownerText(text || 'Посмотри на фото: если это прайс — разнеси цены по отелям; если что-то другое — скажи, что видишь.', { images: [{ path: file, mime: 'image/jpeg' }], replyTo: m.message_id });
    }
    if (m.document) {
      const name = m.document.file_name || 'документ';
      if ((m.document.file_size || 0) > 20 * 1024 * 1024) return send('Файл больше 20 МБ — Telegram не даёт боту его скачать. Загрузите его в панели: «Отели и знания» → «Документы».', { replyTo: m.message_id });
      const isChat = /\.(zip|json)$/i.test(name);
      const docs = await lazy.documents();
      if (!isChat && !/\.txt$/i.test(name)) { const problem = docs.docProblem(name); if (problem) return send(problem, { replyTo: m.message_id }); }
      const file = await download(m.document.file_id, path.extname(name));
      const buf = fs.readFileSync(file);
      fs.rm(file, { force: true }, () => {});
      // экспорт чата (.txt из WhatsApp, .zip, .json из Instagram) → изучение стиля; остальное — документ
      if (isChat || docs.looksLikeChat(name, buf)) return studyExport(name, buf);
      return learnDocument(name, buf, text, m.message_id);
    }
    if (text) return ownerText(text, { replyTo: m.message_id });
  } catch (e) {
    log('Telegram: ошибка обработки —', e.message);
    await send(`⚠️ Не получилось: ${e.message}`).catch(() => {});
  }
}

async function cmdExam() {
  const exam = await lazy.exam();
  if (exam.examRunning()) return send('Экзамен уже идёт — пришлю итог, когда закончу.');
  exam.runExam().then((r) => send(exam.examText(r))).catch((e) => send(`⚠️ Экзамен не получился: ${e.message}`)).catch(() => {});
  return send(`🎓 Начал экзамен: ${exam.SCENARIOS.length} типичных клиентов. Это займёт несколько минут, клиентам ничего не уходит. Пришлю итог сюда.`);
}

async function learnDocument(name, buf, note, replyTo) {
  const docs = await lazy.documents();
  let r;
  try { r = docs.addDocument({ name, buf, via: 'telegram', note }); } catch (e) { return send(`⚠️ ${e.message}`, { replyTo }); }
  if (r.duplicate) return send(`Этот документ я уже читал:\n\n${docs.resultText(await r.done)}`, { replyTo });
  await send(`📄 Читаю «${name}»… Обычно это 1–3 минуты.`, { replyTo });
  const typing = setInterval(() => call('sendChatAction', { chat_id: owner(), action: 'typing' }).catch(() => {}), 5000);
  let d;
  try { d = await r.done; } finally { clearInterval(typing); }
  await send(docs.resultText(d), { replyTo });
  if (d?.result?.batch) await showUpdates(d.result.batch);
}

async function studyExport(name, buf) {
  const study = await lazy.study();
  const batch = 'tg' + Date.now();
  study.stageUpload(batch, name, buf);
  const r = study.finishUpload(batch);
  if (r.needOwner) return send(`В чате несколько авторов: ${r.authors.join(', ')}. Какое имя ваше? Напишите его в панели («Отели и знания» → «Как вы пишете клиентам») — или пришлите сразу несколько чатов, я пойму сам.`);
  if (!r.ok) return send(r.error);
  if (!r.chats) return send(r.tooOld ? `Переписка старше ${r.months} мес. — не беру (срок меняется в настройках).` : 'Этот чат уже был загружен.');
  study.runStudy({ mode: 'full' }).catch(() => {});
  return send(`📚 Принял: чатов ${r.chats}, сообщений ${r.messages}. Изучаю, как вы отвечаете, — пришлю итог.`);
}

async function onCallback(q) {
  if (String(q.message?.chat?.id || q.from?.id) !== owner()) return call('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
  const [kind, id, action] = String(q.data || '').split(':');
  let note = '', close = false;
  try {
    if (kind === 'c') {
      const cid = Number(id);
      const c = getContact(cid);
      if (!c) note = 'Клиента уже нет';
      else if (action === 'open') await showChat(cid);
      else if (action === 'fix') await showFix(cid);
      else if (action === 'mine') { const until = Date.now() + Number(config().behavior.ownerPauseHours || 12) * 3600000; update('contacts', cid, { paused_until: until, hold_until: until, attention: 0 }); (await lazy.asks()).closeQuestions(cid, 'вы отвечаете сами'); note = `Хорошо, бот молчит ${config().behavior.ownerPauseHours} ч. Клиент будет ждать — пришлю вам черновик`; }
      else if (action === 'bot') { update('contacts', cid, { paused_until: 0, hold_until: 0, mode: 'bot' }); note = 'Бот снова отвечает этому клиенту'; }
      else if (action === 'done') { update('contacts', cid, { attention: 0, attention_reason: '' }); note = 'Отмечено: решено'; }
      else if (action === 'think') { update('contacts', cid, { paused_until: 0, hold_until: 0 }); (await lazy.agent()).think(cid).catch(() => {}); note = 'Бот думает над ответом'; }
    } else if (kind === 'p') {
      const p = get('SELECT * FROM payments WHERE id = ?', Number(id));
      if (!p) note = 'Оплата не найдена';
      else if (action === 'ok') {
        const bk = p.booking_id ? null : get("SELECT id FROM bookings WHERE contact_id = ? AND status != 'cancelled' ORDER BY id DESC LIMIT 1", p.contact_id);
        update('payments', p.id, { status: 'confirmed', ...(bk ? { booking_id: bk.id } : {}) });
        if (p.contact_id) { setStage(p.contact_id, 'paid'); update('contacts', p.contact_id, { attention: 0, attention_reason: '' }); }
        note = `Оплата подтверждена${p.amount ? `: ${p.amount} ${p.currency}` : ''}`;
      } else { update('payments', p.id, { status: 'rejected' }); note = 'Отмечено: деньги не пришли'; }
    } else if (kind === 'l') {
      if (id === 'list') await cmdLearn();
      else if (id === 'all') { const n = run("UPDATE lessons SET status = 'active' WHERE status = 'proposed'").changes; note = `Одобрено уроков: ${n}`; }
      else { run('UPDATE lessons SET status = ? WHERE id = ?', action === 'ok' ? 'active' : 'rejected', Number(id)); note = action === 'ok' ? 'Запомнил' : 'Не буду'; }
    } else if (kind === 'q') {
      if (action === 'nodisc') await answerForOwner(Number(id), 'Скидки нет, это окончательная цена', q.message?.message_id);
      else { (await lazy.asks()).ignoreQuestion(Number(id)); note = 'Хорошо, пропускаю'; }
    } else if (kind === 't') {
      const r = await (await lazy.asks()).sendRequisites(Number(id), action);
      note = r.ok ? `Реквизиты «${r.name}» отправлены: ${r.to}` : `Не отправилось: ${r.error}`;
    } else if (kind === 'a') {
      const b = await lazy.behavior();
      const p = b.getProposal(Number(id));
      if (action === 'ok') {
        const r = b.applyProposal(Number(id));
        if (r.ok) await send(`✅ Применил:\n${b.changeLines(b.getProposal(Number(id))).map((x) => `• ${x}`).join('\n')}`, { buttons: [[{ text: '↩️ Отменить', callback_data: `a:${id}:undo` }]] });
        else note = r.error;
      } else if (action === 'undo') { const r = b.undoProposal(Number(id)); note = r.ok ? 'Вернул, как было' : r.error; }
      else { if (p) b.skipProposal(p.id); note = 'Хорошо, не меняю'; }
    } else if (kind === 'n') {
      const pr = await lazy.prices();
      if (id[0] === 'r') {
        const k = await import('./knowledge.mjs');
        k.saveHotel({ id: Number(id.slice(1)), room_size: k.ROOM_SIZES[Number(action)] || '' });
        note = `Запомнил: ${k.ROOM_SIZES[Number(action)]}`;
        setTimeout(() => askRooms().catch(() => {}), 300).unref?.();
      } else if (id[0] === 'b') {
        const batch = id.slice(1);
        if (action === 'each') await showUpdates(batch, { each: true });
        else if (action === 'ok') { const r = pr.applyBatch(batch); note = `Изменил: ${r.done.length}${r.done.length ? '. Бот уже называет новые цены' : ''}${r.failed.length ? `\nНе изменил:\n${r.failed.join('\n')}` : ''}`; }
        else { pr.skipBatch(batch); note = 'Хорошо, всё оставил как было'; }
      } else if (action === 'ok') { const r = pr.applyUpdate(Number(id)); note = r.ok ? `${r.isNew ? 'Добавил' : 'Изменил'}: ${r.name}` : r.error; }
      else { pr.skipUpdate(Number(id)); note = 'Не меняю'; }
    } else if (kind === 's') {
      const pnd = pending.get(id);
      pending.delete(id);
      if (!pnd) note = 'Уже неактуально';
      else if (action === 'ok' && pnd.draftId) await sendDraftToClient(pnd.draftId, pnd.text, q.message?.message_id);
      else if (action === 'ok' && pnd.questionId && !pnd.contactId) await answerForOwner(pnd.questionId, pnd.text, q.message?.message_id);
      else if (action === 'ok') { if (pnd.questionId) (await lazy.asks()).ignoreQuestion(pnd.questionId); await sendToClient(pnd.contactId, pnd.text, q.message?.message_id); }
      else note = 'Не отправляю';
    } else if (kind === 'd') {
      (await lazy.broker()).rejectOffer(Number(id)); note = 'Хорошо, пропускаю это предложение';
    } else if (kind === 'w') {
      // черновик поставщику: карточка сама покажет итог (правкой сообщения)
      const b = await lazy.broker();
      if (action === 'ok') {
        const r = await b.sendDraft(Number(id));
        note = r.ok ? `Отправлено: ${r.name}` : r.error;
        if (!r.ok) await send(`❌ Не отправилось: ${r.error}`, { replyTo: q.message?.message_id }).catch(() => {});
      } else if (action === 'no') { const r = b.skipDraft(Number(id)); note = r.ok ? 'Не отправляю' : r.error; }
      else if (action === 'edit') {
        const d = b.getDraft(Number(id));
        if (!d || d.status !== 'pending') note = 'Черновик уже неактуален';
        else {
          const m = await send('✏️ Ответьте на это сообщение:\n• по-арабски — отправлю ваш текст как есть;\n• по-русски — перепишу по вашим словам («спроси только цену», «короче») и покажу снова.', { replyTo: q.message?.message_id });
          if (m) link(m.message_id, { w: d.id });
        }
      }
    } else if (kind === 'r') {
      const b = await lazy.broker();
      if (action === 'ok') {
        const r = await b.sendSourcing(Number(id));
        note = r.ok ? `Запрос ушёл: ${r.sent.join(', ')}${r.failed.length ? `. Не ушло: ${r.failed.join('; ')}` : ''}. Сводку предложений пришлю через ${config().broker?.summaryMinutes ?? 60} мин.` : r.error;
      } else { b.dropSourcing(Number(id)); note = 'Хорошо, поставщикам не отправляю'; }
    } else if (kind === 'g') {
      const b = await lazy.broker();
      if (action === 'ask') { const r = b.askAboutDeal(Number(id)); note = r.ok ? 'Черновик — ниже' : r.error; }
      else if (action === 'st') {
        const line = b.dealLine(Number(id));
        if (!line) note = 'Это предложение уже удалено';
        else {
          const m = await send(`📣 ${line}\n\n↩️ Ответьте на это сообщение итоговой ценой для клиента — подготовлю текст для статуса.`, { buttons: [[{ text: '❌ Не подходит', callback_data: `d:${id}:no` }]] });
          if (m) link(m.message_id, { d: Number(id) });
        }
      }
    } else if (kind === 'h') {
      const b = await lazy.broker();
      const sup = b.getSupplier(Number(id));
      if (!sup) note = 'Такого поставщика уже нет';
      else if (action === 'off' || action === 'rel') { b.releaseSupplier(sup.id); note = `Бот снова помогает в чате «${sup.name || sup.chat_id}»: будет предлагать черновики`; }
      else { b.holdSupplier(sup.id); note = `Бот не вмешивается в чат «${sup.name || sup.chat_id}»`; }
    } else if (kind === 'u') {
      const b = await lazy.broker();
      if (id === 'off') { b.setSuppliersPaused(true); note = 'Стоп для поставщиков: черновиков не будет, предложения собираю'; }
      else if (id === 'on') { b.setSuppliersPaused(false); note = 'Снова предлагаю черновики поставщикам'; }
      else if (id === 'drafts') { for (const d of all("SELECT id FROM supplier_drafts WHERE status = 'pending' ORDER BY id LIMIT 10")) await showDraft(d.id, { fresh: true }); }
      else if (id === 'requests') { for (const s of all("SELECT * FROM sourcings WHERE status = 'draft' ORDER BY id LIMIT 10")) await showSourcingDraft(s); }
    } else if (kind === 'k') {
      const r = await (await lazy.agent()).setCounterpart(Number(id), { s: 'supplier', p: 'personal' }[action] || 'client');
      note = r.note;
    } else if (kind === 'e') {
      // черновик клиенту: карточка сама покажет итог
      const care = await lazy.care();
      const d = care.getClientDraft(Number(id));
      if (!d || d.status !== 'pending') note = 'Черновик уже неактуален';
      else if (action === 'ok') { const r = await care.sendClientDraft(d.id); note = r.ok ? `Отправлено: ${r.name}` : r.error; if (!r.ok) await send(`❌ Не отправилось: ${r.error}`, { replyTo: q.message?.message_id }).catch(() => {}); }
      else if (action === 'no') { care.skipClientDraft(d.id); note = 'Не отправляю'; }
      else {
        const m = await send('✏️ Ответьте на это сообщение, что поправить: «короче», «спроси про даты», «скажи, что цена 900». Перепишу и покажу снова.', { replyTo: q.message?.message_id });
        if (m) link(m.message_id, { ee: d.id });
      }
    } else if (kind === 'z') {
      // пост для канала
      const ch = await lazy.channel();
      const pid = Number(id);
      if (id === 'chno') { note = 'Хорошо, не подключаю'; close = true; }
      else if (id === 'ch') { const r = await connectChannel(action); note = r.ok ? `Канал «${r.title}» подключён. Первый пост: /post` : r.error; close = r.ok; if (!r.ok) await send(`Не подключил: ${r.error}.`); }
      else if (id[0] === 'h') { makePost(Number(id.slice(1))).catch((e) => log('Telegram:', e.message)); note = 'Пишу пост'; }
      else if (action === 'ok') {
        const r = await ch.publishPost(pid);
        close = r.ok;
        note = r.ok ? `Опубликовано: ${r.link}` : r.error;
        if (!r.ok) await send(`❌ Не опубликовал: ${r.error}.`, { replyTo: q.message?.message_id }).catch(() => {});
      } else if (action === 'no') { const r = ch.skipPost(pid); close = r.ok; note = r.ok ? 'Не публикую' : r.error; }
      else if (action === 'photo') { const r = ch.nextPhoto(pid); if (r.ok) await showPost(pid); else note = r.error; }
      else if (ch.getPost(pid)?.status !== 'pending') note = 'Черновик уже неактуален';
      else {
        const m = await send('✏️ Ответьте на это сообщение, что поправить: «короче», «убери цену», «добавь, что завтрак включён». Перепишу и покажу снова.\n\nЕсть свой готовый текст? Начните ответ со слова «Текст:», поставлю как есть.', { replyTo: q.message?.message_id });
        if (m) link(m.message_id, { z: pid });
      }
    } else if (kind === 'm') {
      const a = await lazy.agent();
      const r = a.setChatMode(Number(id), action);
      note = r.note;
    } else if (kind === 'f') {
      await showFix(Number(id), Number(action));
    } else if (kind === 'i') {
      const ins = await lazy.instruction();
      const r = id === 'ok' ? ins.approveInstruction() : ins.dropInstructionDraft();
      note = !r.ok ? r.error : id === 'ok' ? 'Инструкция принята — бот работает по ней' : 'Хорошо, оставил прежнюю';
    } else if (kind === 'v') {
      const it = mediaAsk.get(id);
      mediaAsk.delete(id);
      if (!it) note = 'Пришлите файл ещё раз';
      else { recentHotel = { id: Number(action), at: Date.now() }; await saveHotelFile(Number(action), it, q.message?.message_id); }
    } else if (kind === 'x') {
      const media = await lazy.media();
      for (const mid of id.split('.')) media.deleteHotelMedia(Number(mid));
      recentHotel = { id: 0, at: 0 };
      note = 'Убрал';
    } else if (kind === 'b') {
      patchConfig({ behavior: { botEnabled: id === 'on' } }); note = id === 'on' ? 'Бот снова отвечает клиентам' : 'Бот не отвечает клиентам';
    } else if (kind === 'chats') await cmdChats();
    else if (kind === 'sup') await cmdSuppliers();
  } catch (e) { note = 'Ошибка: ' + e.message; }
  await call('answerCallbackQuery', { callback_query_id: q.id, text: note.slice(0, 190) }).catch(() => {});
  // у сообщений с решением (оплата, урок, отправка) убираем кнопки и дописываем итог; остальное — короткой подсказкой
  const final = ['p', 's', 'q', 'd', 'k', 'r', 'i', 'v', 'x', 't', 'n', 'a'].includes(kind) || close || (kind === 'h' && action === 'off') || (kind === 'l' && id !== 'list');
  if (final && q.message) {
    await call('editMessageReplyMarkup', { chat_id: owner(), message_id: q.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
    if (note) await send(`✔️ ${note}`, { replyTo: q.message.message_id }).catch(() => {});
  }
}

// ---------- опрос Telegram ----------
async function loop() {
  let backoff = 2000;
  while (!stopFlag) {
    try {
      abort = new AbortController();
      const ups = await call('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query', 'my_chat_member'] }, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(65000)]) });
      backoff = 2000;
      status = { state: 'connected', error: '' };
      for (const u of ups) {
        offset = u.update_id + 1;
        handleUpdate(u).catch((e) => log('Telegram:', e.message));
      }
    } catch (e) {
      if (stopFlag) break;
      if (e.code === 401) { status = { state: 'error', error: 'Неверный токен бота' }; break; }
      if (e.code === 409) status = { state: 'error', error: 'Этот бот уже запущен в другом месте (другой компьютер или программа)' };
      else if (e.name !== 'TimeoutError') status = { state: 'connecting', error: e.message };
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(60000, backoff * 2);
    }
  }
  running = false;
}

let startedToken = '';
export async function syncTelegram() {
  const c = cfgT();
  if (!c.token) { stopTelegram(); status = { state: 'off', error: '' }; return; }
  if (running && startedToken === c.token) return;
  stopTelegram();
  startedToken = c.token;
  try {
    me = await call('getMe');
    if (me.username && me.username !== c.botUsername) patchConfig({ telegram: { botUsername: me.username } });
    await call('setMyCommands', { commands: COMMANDS.map(([command, description]) => ({ command, description })) }).catch(() => {});
    await call('deleteWebhook', {}).catch(() => {});
  } catch (e) {
    status = { state: 'error', error: e.code === 401 || e.code === 404 ? 'Неверный токен бота' : e.message };
    log('Telegram:', status.error);
    return;
  }
  stopFlag = false; running = true; status = { state: 'connected', error: '' };
  log('Telegram-помощник подключён: @' + me.username);
  loop();
}
export function stopTelegram() {
  stopFlag = true;
  try { abort?.abort(); } catch {}
  running = false;
}
export function unbindTelegram() {
  patchConfig({ telegram: { ownerChatId: '', ownerName: '', bindCode: crypto.randomBytes(5).toString('hex') } });
}
