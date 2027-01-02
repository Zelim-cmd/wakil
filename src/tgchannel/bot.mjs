// Бот Telegram-канала (отдельный от помощника и от Студии): раз в неделю присылает владельцу пачку постов,
// владелец одобряет, правит словами или голосом, меняет пост или фото. Он же публикует одобренное в канал.
// Читателям бот не отвечает и первым никому не пишет.
// Кроме владельца с ботом работают люди, которых он пригласил. Права у всех одни (решение владельца от 29.12.2026):
// все видят все посты, правят, выпускают, останавливают канал и приглашают. Самого владельца убрать из бота нельзя.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { config, patchConfig, DATA, log } from '../config.mjs';
import { kvGet, kvSet, run } from '../db.mjs';
import { hotelFromText, similarHotels } from '../media.mjs';
import { plural } from '../calendar.mjs';
import * as ch from './posts.mjs';
import { TG_DOWNLOAD, materialFile, kindOfFile, itemLabel, dropFiles, fixHaram } from './material.mjs';
import { docProblem } from '../documents.mjs';
import * as reels from './reels.mjs';
import * as stock from './stock.mjs';
import { SHOTS, listClips, getClip, dropClip, setClipHotel, pickClips, placeNames, placesAsked } from '../studio/clips.mjs';
import { onStudioEvent } from '../studio/index.mjs';
import { parseBrief } from '../studio/channelplan.mjs';
import { voiceSamples, makeVoiceSamples, geminiVoiceLabel } from '../studio/tts.mjs';
import { listLessons, keepLesson, dropLesson } from '../studio/lessons.mjs';

let api = null;
let running = false, abort = null, offset = 0, me = null, startedToken = '';
/** Номер подключения: старый опрос видит, что он уже не нынешний, и уходит. connecting — подключаемся прямо сейчас. */
let session = 0, connecting = null;
let retryMs = 2000;             // через сколько пробовать снова, если Telegram не ответил на подключение
let status = { state: 'off', error: '' };
const cfg = () => ch.channelCfg();
const owner = () => String(cfg().ownerChatId || '');
// ---------- с кем сейчас разговор ----------
const talk = new AsyncLocalStorage();
/** Кому отвечаем. Вне разговора (расписание, панель) — владельцу. */
const chat = () => talk.getStore() || owner();
const as = (id, fn) => talk.run(String(id), fn);
export const channelPeople = () => cfg().people || [];
const person = (id) => channelPeople().find((p) => p.id === String(id)) || null;
/** Все, кто работает с ботом: владелец и приглашённые. */
const everyone = () => (owner() ? [...new Set([owner(), ...channelPeople().map((p) => p.id)])] : []);
export const personName = (id) => { if (String(id) === owner()) return cfg().ownerName || 'Владелец'; const p = person(id); return p ? `${p.name || 'без имени'}${p.username ? ` (@${p.username})` : ''}` : 'доступ уже закрыт'; };
const myName = () => personName(chat());
/** Сказать нескольким людям: кто-то закрыл бота — остальные всё равно получат. */
const tell = async (ids, fn) => { for (const id of ids) await as(id, fn).catch((e) => log('Канал (Telegram):', e.message)); };
const tellOthers = (text, buttons = null) => tell(everyone().filter((id) => id !== chat()), () => send(text, { buttons }));
/** Для проверок: подменить Telegram. ('download', {file_path}) должен вернуть Buffer. */
export function setChannelTelegramApi(fn) { api = fn; }

async function call(method, params = {}, { form = null, timeoutMs = 30000, signal } = {}) {
  if (api) return api(method, params);
  const r = await fetch(`https://api.telegram.org/bot${cfg().token}/${method}`, form
    ? { method: 'POST', body: form, signal: signal || AbortSignal.timeout(timeoutMs) }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params), signal: signal || AbortSignal.timeout(timeoutMs) });
  const j = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
  if (!j.ok) { const e = new Error(j.description || 'Telegram error'); e.code = j.error_code || r.status; throw e; }
  return j.result;
}
const kb = (rows) => ({ inline_keyboard: rows.filter((r) => r && r.length) });
async function send(text, { buttons = null, replyTo = null } = {}) {
  if (!chat()) return null;
  return call('sendMessage', { chat_id: chat(), text: String(text).slice(0, 4000), link_preview_options: { is_disabled: true }, ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}), ...(buttons ? { reply_markup: kb(buttons) } : {}) });
}
/** Отправить с файлами: { имя: { file, type } }. Имя — под каким файл указан в самом сообщении. */
async function upload(method, params, files) {
  const list = Object.entries(files);
  if (api) return api(method, { ...params, ...Object.fromEntries(list.map(([k, f]) => [k, f.file])) });
  if (!list.length) return call(method, params, { timeoutMs: 90000 });
  const form = new FormData();
  for (const [k, v] of Object.entries(params)) form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  const KIND = { video: ['video/mp4', 'post.mp4'], audio: ['audio/mpeg', 'voice.mp3'], photo: ['image/jpeg', 'post.jpg'] };
  for (const [k, f] of list) form.append(k, new Blob([fs.readFileSync(f.file)], { type: KIND[f.type][0] }), KIND[f.type][1]);
  return call(method, {}, { form, timeoutMs: list.some(([, f]) => f.type === 'video') ? 300000 : 90000 });
}
/** Пост целиком одним богатым сообщением: обложка или видео, заголовок, таблица, списки, вывод, остальные фото и кнопки. Telegram его не принял — фото или видео с подписью. */
async function sendPost(chatId, p, buttons) {
  const to = { chat_id: chatId, ...(buttons?.length ? { reply_markup: kb(buttons) } : {}) };
  const video = ch.leadVideo(p), files = {};
  // видео, присланное в Telegram, отправляем по его номеру: так проходят и большие
  const media = (id, i) => { const type = i.kind === 'video' ? 'video' : 'photo'; if (!i.fileId) files[id] = { file: i.file, type };
    // обложка ролика: её видно, пока видео не запустили. С неё же начинается сам ролик, так что вид один, даже если Telegram её не взял
    const poster = type === 'video' && !i.fileId && i.cover && fs.existsSync(i.cover) ? `${id}_cover` : ''; if (poster) files[poster] = { file: i.cover, type: 'photo' };
    return { type, media: i.fileId || `attach://${id}`, ...(poster ? { cover: `attach://${poster}` } : {}), ...(type === 'video' ? { ...(i.width ? { width: i.width, height: i.height } : {}), ...(i.seconds ? { duration: i.seconds } : {}), supports_streaming: true } : {}) }; };
  const lead = video || { kind: 'photo', file: p.cover };
  if (ch.richOn()) {
    const all = [['cover', lead], ...ch.extraMedia(p).map((x, i) => [`m${i}`, x])].map(([id, x]) => ({ id, media: media(id, x) }));
    const tags = all.map(({ id, media: m }) => (m.type === 'video' ? `<video src="tg://video?id=${id}"></video>` : `<img src="tg://photo?id=${id}"/>`)), rest = tags.slice(1);
    const rich = { html: `${tags[0]}${ch.postRich(p)}${rest.length > 1 ? `<tg-collage>${rest.join('')}</tg-collage>` : rest.join('')}`, media: all, skip_entity_detection: true };
    // 400 — сообщение точно не вышло, можно отправить иначе; остальные ошибки разбирает publishPost
    try { return await upload('sendRichMessage', { ...to, rich_message: rich }, files); } catch (e) { if (e.code !== 400) throw e; log('Канал: новый вид поста не принят, отправляю обычным —', e.message); }
  }
  const { text: caption, entities } = ch.postCaption(p), params = { ...to, caption, caption_entities: entities };
  if (!video) return upload('sendPhoto', params, { photo: { file: p.cover, type: 'photo' } });
  const { type, media: ref, ...size } = media('video', video);
  return video.fileId ? upload('sendVideo', { ...params, ...size, video: ref }, {}) : upload('sendVideo', { ...params, ...size }, { video: { file: video.file, type }, ...(size.cover ? { video_cover: files.video_cover } : {}) });
}
ch.setPublisher(async (p) => (await sendPost(cfg().chatId, p, [ch.readerButtons(p)])).message_id);

// ---------- состояние: какое сообщение о каком посте, чего бот ждёт ----------
// last — свой пост, который человек видел последним: правки к нему можно писать без ответа на сообщение
// seen — какой вариант поста человек видел: другой мог его с тех пор поправить
// draft — материал, который ещё собираем: { items, words, target, at }
const stKey = (id = chat()) => (id === owner() ? 'channel_tg' : `channel_tg:${id}`);
const st = () => kvGet(stKey(), { links: {}, await: null, offer: null, last: null, lastAt: 0, draft: null });
function setSt(fn) { const s = st(); fn(s); const keys = Object.keys(s.links); for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete s.links[k]; const old = Object.keys(s.seen || {}); for (const k of old.slice(0, Math.max(0, old.length - 100))) delete s.seen[k]; kvSet(stKey(), s); }
const link = (m, id) => { if (m?.message_id) setSt((s) => { s.links[m.message_id] = id; }); return m; };

export function channelBotStatus() {
  const c = cfg(), bot = me?.username || c.botUsername || '';
  return { ...status, bot, bound: !!c.ownerChatId, ownerName: c.ownerName || '', link: bot ? `https://t.me/${bot}?start=${c.bindCode}` : '' };
}

const HELP = `📣 Я веду ваш канал об отелях.

Раз в неделю присылаю пачку постов. Под каждым кнопки:
✅ Одобрить - пост выйдет в свой день
📣 Опубликовать сейчас - пост выйдет сразу
✏️ Изменить - скажите словами или голосом, что поправить
🔁 Другой пост - та же рубрика, другой отель или тема
🖼 Другое фото - следующее фото или обложка без фото
✖️ Не надо

Без вашей кнопки в канал не уходит ничего.

📣 Выложить пост сразу можно в любой момент: кнопкой под постом, командой /now или словами «выложи», «опубликуй». Одобренный пост тоже: ждать его дня не нужно.

📎 Пост из вашего материала. Пришлите текст, фото, видео, PDF, Word или голосовое и скажите, какой пост хотите. Я покажу готовый пост, поправлю по вашим словам и выпущу, когда нажмёте «Опубликовать сейчас».
Готовый текст начните со слова «Текст:», первая строка станет заголовком, слова я не поменяю.

🎬 Ролик. Пришлите видео и фото, напишите «Смонтируй ролик» и о чём он. Я сам соберу его, озвучу и поставлю в пост.
Есть свой текст для диктора - начните его со слова «Озвучка:», прочитаю слово в слово. Есть сценарий - начните со слова «Сценарий:».
Готовый ролик я сначала проверяю сам. Поправите его словами - спрошу, запомнить ли это на будущее.
Видео больше 20 МБ загрузите в панели, на странице «Канал»: Telegram мне их не отдаёт.

📦 Склад кадров. Кадры из роликов я храню по отелям и беру их в новые ролики. Чтобы просто сохранить съёмку, пришлите её и напишите «На склад» и название отеля.
Раз в неделю предлагаю одну-две идеи ролика из этих кадров. Без кнопки «Сделай» ничего не собираю.

/week - собрать пачку сейчас
/post - один пост на выбор
/now - выложить пост сейчас
/queue - что и когда выйдет
/shots - чего не снято у отелей
/ideas - идеи роликов
/voice - голос для роликов
/lessons - чему вы меня научили
/people - кто работает с ботом
/stop - остановить канал
/go - включить снова`;
const COMMANDS = [['week', 'Собрать пачку на неделю'], ['post', 'Один пост на выбор'], ['now', 'Выложить пост сейчас'], ['queue', 'Что и когда выйдет'], ['shots', 'Чего не снято у отелей'], ['ideas', 'Идеи роликов'], ['voice', 'Голос для роликов'], ['lessons', 'Уроки для роликов'], ['people', 'Кто работает с ботом'], ['stop', 'Остановить канал'], ['go', 'Включить канал снова'], ['help', 'Что я умею']];

// ---------- черновик владельцу ----------
const outButton = (p) => ({ text: '📣 Опубликовать сейчас', callback_data: `P:${p.id}:${ch.versionOf(p)}` });
/** Пост одобрен и ждёт своего дня: можно не ждать. */
const queuedButtons = (p) => [[outButton(p)], [{ text: '↩️ Снять', callback_data: `u:${p.id}` }]];
/** Ручной редактор живёт в панели, а вход в неё только у владельца. Telegram берёт лишь настоящий адрес https. */
const editorButton = (reel) => { const base = String(config().panel.publicUrl || '').trim().replace(/\/+$/, ''); return chat() === owner() && /^https:\/\//.test(base) ? [{ text: '✂️ Править ролик руками', url: `${base}/#reel/${reel.reel}` }] : null; };
const ownButtons = (p, blocked) => { const v = ch.versionOf(p), day = ch.freeSlots(1)[0], reel = ch.reelOf(p), sound = reel && reels.otherSound(p); return [
  blocked ? null : [outButton(p)],
  blocked || !day ? null : [{ text: `📅 Поставить на ${ch.whenText(day).replace(/^среда/, 'среду').replace(/^пятница/, 'пятницу').replace(/^суббота/, 'субботу')}`, callback_data: `a:${p.id}:${v}` }],
  ...(reel ? [[{ text: '✏️ Ролик', callback_data: `er:${p.id}` }, { text: '✏️ Текст поста', callback_data: `e:${p.id}` }], editorButton(reel), sound ? [{ text: sound === 'place' ? '🔊 Живой звук вместо диктора' : '🎙 Озвучить диктором', callback_data: `S:${p.id}:${sound}` }] : null, reels.spareVoice(p) ? [{ text: '🎙 Вернуть голос канала', callback_data: `Rv:${reel.reel}` }] : null]
    : [[{ text: '✏️ Изменить', callback_data: `e:${p.id}` }, { text: '🔁 Другой вариант', callback_data: `n:${p.id}` }]]),
  [reel ? { text: '🔁 Другой текст', callback_data: `n:${p.id}` } : ch.leadVideo(p) ? null : { text: '🖼 Другая обложка', callback_data: `f:${p.id}` }, ch.extraMedia(p).length ? { text: '➖ Без остальных фото', callback_data: `g:${p.id}` } : p.material.extras === false ? { text: '➕ Вернуть фото', callback_data: `g:${p.id}` } : null, { text: '✖️ Не надо', callback_data: `x:${p.id}` }].filter(Boolean),
]; };
const postButtons = (p, blocked) => (p.rubric === ch.OWN ? ownButtons(p, blocked) : [
  blocked ? null : [{ text: `✅ Одобрить${p.slot ? ` (${ch.whenText(p.slot).split(',')[0]})` : ''}`, callback_data: `a:${p.id}:${ch.versionOf(p)}` }],
  blocked ? null : [outButton(p)],
  [{ text: '✏️ Изменить', callback_data: `e:${p.id}` }, { text: '🔁 Другой пост', callback_data: `n:${p.id}` }],
  [{ text: '🖼 Другое фото', callback_data: `f:${p.id}` }, { text: '✖️ Не надо', callback_data: `x:${p.id}` }],
]);
/** Кто готовил пост, если это не тот, с кем говорим. */
const byOther = (p) => { const by = p.author || owner(); return p.rubric === ch.OWN && by !== chat() ? personName(by) : ''; };
/** Показать пост ровно так, как он выйдет, и отдельным сообщением — заметки и кнопки. focus: false — пост пришёл сам, следующие слова владельца не о нём. */
async function showPost(id, head = '', { focus = true } = {}) {
  const p = ch.getPost(id);
  if (!p || !chat()) return;
  const note = ch.postNotes(p), own = p.rubric === ch.OWN;
  setSt((s) => { (s.seen ||= {})[id] = ch.versionOf(p); if (focus) { s.last = own ? id : null; s.shown = id; s.lastAt = Date.now(); } });
  if (ch.leadVideo(p) || (p.cover && fs.existsSync(p.cover))) link(await sendPost(chat(), p, [ch.readerButtons(p)]), id);
  else link(await send(ch.fullText(p)), id);
  const when = p.slot ? `📅 ${ch.whenText(p.slot)} (Москва)` : own ? `Выйдет, только когда вы подтвердите.\n${focus ? `✏️ Что поправить${ch.reelOf(p) ? ' в ролике или в тексте' : ''}? Просто напишите или скажите голосом.` : '✏️ Поправить: кнопка «Изменить» или ответ на это сообщение.'}` : '📅 День выхода не выбран';
  link(await send([`${head}${byOther(p) ? `Готовит: ${byOther(p)}` : ch.rubricLabel(p.rubric)}\n${when}`, note.text, p.error && `ℹ️ ${p.error}`].filter(Boolean).join('\n\n'), { buttons: postButtons(p, note.blocked) }), id);
}
/** Открыть пост: ждёт решения — со всеми кнопками, одобрен — «Опубликовать сейчас» и «Снять». */
async function openPost(id) {
  const p = ch.getPost(id);
  if (!p || p.status === 'skipped') return send('Этого поста уже нет.');
  if (p.status === 'pending') return showPost(id);
  link(await sendPost(chat(), p, [ch.readerButtons(p)]), id);
  if (p.status !== 'approved') return null;
  setSt((s) => { (s.seen ||= {})[id] = ch.versionOf(p); s.last = p.rubric === ch.OWN ? id : null; s.shown = id; s.lastAt = Date.now(); });
  return link(await send(`✅ Выйдет: ${ch.whenText(p.slot)}`, { buttons: queuedButtons(p) }), id);
}
const rubricButtons = () => Object.entries(ch.RUBRICS).map(([k, r]) => [{ text: r.label, callback_data: `r:${k}` }]);
/** /now: какой пост выложить. Сначала показываем его целиком, выходит он по кнопке под ним. */
async function sendReady() {
  const list = ch.comingPosts().filter((p) => p.status !== 'publishing');
  if (!list.length) return send('Готовых постов пока нет. Выберите, какой написать, или пришлите свой материал: текст, фото, видео.', { buttons: rubricButtons() });
  if (list.length === 1) return openPost(list[0].id);
  return send('Какой пост выложить сейчас? Нажмите, я покажу его целиком.', { buttons: [...list.slice(0, 10).map((p) => [{ text: p.title.slice(0, 60), callback_data: `s:${p.id}` }]), [{ text: '✍️ Написать новый', callback_data: 'N:post' }]] });
}
/** «Выложи», «опубликуй»: называем пост и ждём одного нажатия, чтобы не ошибиться постом. Пост с тех пор изменился — показываем заново. */
async function offerOut(id) {
  const p = ch.getPost(id || 0);
  if (!p || !['pending', 'approved'].includes(p.status)) return sendReady();
  if (st().seen?.[id] !== ch.versionOf(p) || (p.status === 'pending' && ch.postNotes(p).blocked)) return openPost(id);
  const more = ch.comingPosts().some((x) => x.id !== p.id && x.status !== 'publishing');
  return send(`Выложить в канал сейчас?\n\n«${p.title}»`, { buttons: [[outButton(p)], more && [{ text: 'Другой пост', callback_data: 'N:list' }]] });
}
/** Посты из пачки, которые ждут решения. Посты из материала владельца подтверждаются только по одному. */
const waiting = () => ch.comingPosts().filter((p) => p.status === 'pending' && p.rubric !== ch.OWN);

let batching = false;
/** Пачка на неделю. По расписанию и из панели — всем, кто работает с ботом; по команде — тому, кто попросил, остальным одной строкой. */
export async function sendBatch({ auto = false } = {}) {
  if (batching) return { ok: false, error: 'пачка уже собирается' };
  const asked = !!talk.getStore(), to = asked ? [chat()] : everyone(), say = (text, o) => tell(to, () => send(text, o));
  if (auto && waiting().length) { await say(`🗓 Пора собирать новую пачку, но ${waiting().length} ${plural(waiting().length, 'пост ещё ждёт', 'поста ещё ждут', 'постов ещё ждут')} вашего решения. Новые не делаю, чтобы не копилось. /queue - посмотреть, /week - собрать всё равно.`); await sendIdeas(to); return { ok: true, ids: [] }; }
  batching = true;
  try {
    await say('🗓 Собираю посты на неделю. Присылаю по одному, на каждый уходит минута-две.');
    const r = await ch.makeBatch({ onPost: (id, i, n) => tell(to, () => showPost(id, `${i} из ${n}. `)) });
    if (r.problems.length) await say(`${r.ids.length ? 'Не всё получилось' : 'Новых постов нет'}:\n${r.problems.map((p) => `• ${p}`).join('\n')}`);
    const good = r.ids.filter((id) => !ch.postNotes(ch.getPost(id)).blocked);
    if (good.length > 1) await say(`Готово: ${r.ids.length}. Можно одобрить все сразу или разобрать по одному.`, { buttons: [[{ text: `✅ Одобрить все (${good.length})`, callback_data: `A:${r.ids[0]}-${r.ids.at(-1)}` }]] });
    const n = await sendIdeas(to);
    if (asked && (r.ids.length || n)) await tellOthers(`🗓 ${myName()}: ${[r.ids.length && `собрана пачка, новых постов: ${r.ids.length}. /queue - посмотреть`, n && `Новых идей для роликов: ${n}. /ideas - посмотреть`].filter(Boolean).join('\n')}`);
    return { ok: true, ids: r.ids, problems: r.problems };
  } finally { batching = false; }
}
// ---------- идеи роликов ----------
const showIdea = (i) => send(stock.ideaText(i), { buttons: [[{ text: '🎬 Сделай', callback_data: `I:${i.id}` }, { text: '✖️ Не надо', callback_data: `In:${i.id}` }]] });
/** Раз в неделю вместе с пачкой. → сколько новых идей. */
async function sendIdeas(to) {
  try {
    const r = await stock.makeIdeas(), list = stock.listIdeas().filter((i) => r.ids.includes(i.id));
    await tell(to, async () => { for (const i of list) await showIdea(i); if (r.note) await send(`💡 ${r.note}`); });
    return list.length;
  } catch (e) { log('Канал: идеи роликов —', e.message); return 0; }
}
async function sendWaitingIdeas() {
  const list = stock.listIdeas();
  if (!list.length) return send('💡 Сейчас идей нет. Придумываю одну-две в неделю вместе с пачкой постов, если на складе есть кадры. /shots - что снять');
  for (const i of list) await showIdea(i);
}
async function makeIdeaReel(id) {
  const i = stock.getIdea(id), r = await withProgress((onStart) => stock.doIdea(id, { author: chat() === owner() ? '' : chat(), onStart: async (reel) => { await tellOthers(`🎬 ${myName()}: собираю ролик по идее «${i.title}», отель ${i.hotel.name}`); await onStart(reel); } }));
  return r.gone ? send(`💡 ${r.error[0].toUpperCase()}${r.error.slice(1)}.`) : reelDone(r);
}

// ---------- склад кадров ----------
const PAGE = 8;
/** Отели и чего у них не снято. */
function sendShots(from = 0) {
  const all = stock.shotHotels(), list = all.slice(from, from + PAGE), total = Object.keys(SHOTS).length, lost = listClips(0).length;
  if (!list.length) return send('Карточек отелей Мекки пока нет.');
  return send(`🎥 Чего не снято у отелей. Нажмите на отель, и я дам готовое сообщение для того, кто снимает.${lost && !from ? `\n\nНа складе есть кадры без отеля: ${lost}. Выберите им отель в панели, на странице «Канал».` : ''}`,
    { buttons: [...list.map((h) => [{ text: `${h.lack.length ? '' : '✅ '}${h.name}: ${h.lack.length === total ? 'не снят' : h.lack.length ? `нет ${h.lack.length} из ${total}` : 'всё снято'}`.slice(0, 60), callback_data: `H:${h.id}` }]), all.length > from + PAGE && [{ text: 'Ещё отели', callback_data: `h:${from + PAGE}` }]].filter(Boolean) });
}
async function sendHotelShots(id) {
  const h = ch.channelHotels().find((x) => x.id === id);
  if (!h) return send('Этого отеля в карточках уже нет.');
  const { have, lack } = stock.shotsOf(id), names = (l) => l.map((k) => SHOTS[k]).join(', '), n = listClips(id).length, text = stock.shotText(h);
  await send(`🏨 ${h.name}\n\n${[have.length && `✅ Снято: ${names(have)}`, lack.length && `▫️ Не снято: ${names(lack)}`].filter(Boolean).join('\n')}${text ? `\n\nПерешлите следующее сообщение тому, кто снимает. Готовые видео пришлите мне и напишите: «На склад, ${h.name}».` : '\n\nВсё, что нужно для роликов, уже есть.'}`, n ? { buttons: [[{ text: `🎞 Показать кадры (${n})`, callback_data: `Hc:${id}` }]] } : {});
  return text ? send(text) : undefined;
}
const clipText = (c) => `${placeNames(c.places).replace(/^./, (x) => x.toUpperCase())}. ${c.kind === 'video' ? `Видео ${Math.round(c.duration)} с` : 'Фото'}, прислано ${new Date(c.created_at).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long' })}. ${c.used ? `Был в роликах: ${c.used}` : 'В роликах ещё не был'}.`;
async function sendClips(id) {
  const list = listClips(id), some = list.slice(0, 10);
  if (!list.length) return send('Кадров этого отеля на складе нет.');
  for (const c of some) await upload('sendPhoto', { chat_id: chat(), caption: clipText(c), reply_markup: kb([[{ text: '🗑 Убрать со склада', callback_data: `Hx:${c.id}` }]]) }, { photo: { file: c.thumb, type: 'photo' } }).catch((e) => log('Канал: кадр склада —', e.message));
  return list.length > some.length ? send(`Это последние ${some.length} из ${list.length}. Все кадры видны в панели, на странице «Канал».`) : undefined;
}
const COUNT = (n) => `${n} ${plural(n, 'кадр', 'кадра', 'кадров')}`;
/** Съёмку положили на склад: что легло, чего ещё не хватает. Отель не назван — спрашиваем. */
async function storeDone(r) {
  if (!r.ok) return reelDone(r);
  const lost = r.stored.clips.filter((c) => !c.hotel_id);
  await send(stock.storedText(r.stored));
  if (!lost.length) return undefined;
  setSt((s) => { s.await = { clips: lost.map((c) => c.id) }; });
  return send(`Какой это отель? Не понял про ${COUNT(lost.length)}. Напишите название отеля.`);
}
/** Ответили, какой это отель. → true — разобрались, false — это были слова не об этом. */
async function nameClips(ids, said) {
  const list = hotelsNamed(said), near = list.length ? [] : similarHotels(said, 5);
  if (list.length === 1) { setClipHotel(ids, list[0].id); await send(`📦 Записал: ${list[0].name}.`); return true; }
  if (said.length > 60 || (ABOUT_POST.test(said) && !near.length)) return false;
  setSt((s) => { s.await = { clips: ids }; });
  await send(list.length ? 'Здесь названо несколько отелей. Напишите один.' : near.length ? 'Такого названия в карточках нет. Может быть, один из этих?' : 'Такого отеля в карточках нет. Напишите название, как в карточке, или выберите отель в панели, на странице «Канал».', near.length ? { buttons: near.map((h) => [{ text: h.name.slice(0, 60), callback_data: `Hn:${h.id}` }]) } : {});
  return true;
}
const hotelsNamed = (text) => ch.hotelsIn([text]);
/** Отель, о котором просят ролик без файлов, и его кадры на складе. */
function stockFor(words) { const [h, more] = hotelsNamed(words); return h && !more ? { h, clips: pickClips(h.id, { want: placesAsked(words), max: 8 }) } : { h: null, clips: [] }; }

/** Сделать пост и показать. */
async function newPost(o) {
  await call('sendChatAction', { chat_id: chat(), action: 'typing' }).catch(() => {});
  const r = await ch.makePost(o);
  if (!r.ok) return send(`⚠️ Пост не получился: ${r.error}`);
  return showPost(r.id);
}
async function revise(id, words, hello = '✏️ Переписываю.') {
  await send(hello);
  const r = await ch.revisePost(id, words);
  if (!r.ok) return send(`⚠️ Не получилось: ${r.error}`);
  return showPost(id);
}

// ---------- входящие ----------
async function download(fileId, size) {
  if ((size || 0) > TG_DOWNLOAD) throw new Error('файл больше 20 МБ, такой Telegram боту не отдаёт');
  const f = await call('getFile', { file_id: fileId });
  if (api) return { buf: await api('download', { file_path: f.file_path }), ext: path.extname(f.file_path || '') };
  const r = await fetch(`https://api.telegram.org/file/bot${cfg().token}/${f.file_path}`, { signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error('файл не скачался');
  return { buf: Buffer.from(await r.arrayBuffer()), ext: path.extname(f.file_path || '') };
}
async function heard(m) {
  const v = m.voice || m.audio;
  const { transcribeAny, voiceTrouble } = await import('../voice.mjs');
  const { buf } = await download(v.file_id, v.file_size);
  const file = path.join(DATA, 'channel', `voice-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.ogg`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  try {
    const t = await transcribeAny(file, v.mime_type || 'audio/ogg');
    const trouble = voiceTrouble(t);
    if (trouble) { await send(trouble, { replyTo: m.message_id }); return ''; }
    const words = fixHaram(t.text);
    await send(`🎤 «${words}»`, { replyTo: m.message_id });
    return words;
  } finally { fs.rmSync(file, { force: true }); }
}

// ---------- пост из материала владельца ----------
const HOUR = 3600000;
let settleMs = 1500;
/** Что ещё идёт в этом разговоре: gate — ждём остальные файлы, loading — сколько качается, album — какой альбом уже взяли. У каждого человека своё. */
const boxes = new Map();
const box = () => { const id = chat(); if (!boxes.has(id)) boxes.set(id, { gate: null, loading: 0, album: '' }); return boxes.get(id); };
/** Для проверок: сколько ждать остальные файлы альбома и слова к ним. */
export function setIntakeDelay(ms) { settleMs = ms; }
const NEW_POST = /^\s*(?:новый пост|новый ролик|(?:смонтируй|собери|сделай)(?:те)?\s+(?:мне\s+)?(?:(?:новый|другой|ещ[её] один)\s+(?:видео)?ролик|(?:видео)?ролик\s+(?:про|о|об|из|для|на тему|по)(?!\p{L}))|(?:сделай|напиши|составь|собери)(?:те)?\s+(?:мне\s+)?(?:(?:новый|другой|ещ[её] один)\s+пост|пост\s+(?:про|о|об|из|для|на тему|по)(?!\p{L})))/iu;
const WAITS_FILE = /(?:из|по|в)\s+(?:эт(?:ого|ому|их|им|ом)\s+)?(?:файл|видео|ролик|фото|снимк|pdf|пдф|документ|материал)/iu;
/** «Да», «публикуй», «выложи сразу»: выпускаем только кнопкой, чтобы не ошибиться постом. OUT — просят именно выложить. */
const OUT_WORDS = '(?:о)?публик(?:уй(?:те)?|овать)|выложи(?:те|ть)?|выкладывай(?:те)?|выпускай(?:те)?|выпусти(?:те|ть)?|запости(?:те|ть)?|размести(?:те|ть)?|отправ(?:ь|ьте|ить) в канал';
const OUT = new RegExp(`(?<!\\p{L})(?:${OUT_WORDS})(?!\\p{L})`, 'iu');
const YES = new RegExp(`^\\s*(?:(?:да|ок(?:ей)?|хорошо|отлично|супер|спасибо|класс|подходит|годится|можно|давай(?:те)?|пожалуйста|пост|ролик|видео|его|этот|это|мой|в канал|на канал|прямо|уже|сразу|сейчас|${OUT_WORDS}|подтверждаю|одобряю|👍)(?!\\p{L})[\\s,!.?-]*)+$`, 'iu');
const ABOUT_POST = /пост|ролик|монтир|озвуч|сценари|напиши|сделай|составь|расскаж|(?<!\p{L})(?:про|об|о)\s/iu;
/** Файл из сообщения → часть материала. null — в сообщении нет файла. */
async function itemOf(m) {
  const d = m.document, f = m.photo?.at(-1) || m.video || m.animation || m.video_note || d;
  if (!f) return null;
  const name = d?.file_name || (m.photo ? 'фото.jpg' : m.video ? 'видео.mp4' : m.animation || m.video_note ? 'видео.mp4' : 'файл'), kind = m.photo ? 'photo' : d && !m.animation ? kindOfFile(name, d.mime_type) : 'video';
  if (kind === 'doc') { const bad = docProblem(name); if (bad) throw new Error(bad); }
  const item = { kind, name, file: '', seconds: f.duration || 0, width: f.width || 0, height: f.height || 0, ...(m.video ? { fileId: f.file_id } : {}) };
  if ((f.file_size || 0) > TG_DOWNLOAD) {
    if (m.video) return item;                                    // посмотреть не сможем, а опубликовать — да
    throw new Error(kind === 'video' ? 'видео прислано файлом и больше 20 МБ. Пришлите его обычным видео, не файлом' : 'файл больше 20 МБ, такой Telegram боту не отдаёт. Загрузите его на странице «Канал» в панели');
  }
  const { buf, ext } = await download(f.file_id, f.file_size);
  item.file = materialFile(path.extname(name) || ext);
  fs.writeFileSync(item.file, buf);
  return item;
}
/** Положить в черновик. Старый черновик, о котором забыли, выбрасываем. */
function toDraft({ item = null, words = '', target = 0 }) {
  setSt((s) => {
    if (s.draft && Date.now() - s.draft.at > 6 * HOUR) { dropFiles(s.draft.items); s.draft = null; }
    s.draft ||= { items: [], words: [], target: 0 };
    if (item) s.draft.items.push(item);
    if (words) s.draft.words.push(words);
    if (target) s.draft.target = target;
    s.draft.at = Date.now();
  });
  return settleSoon();
}
const takeDraft = () => { const d = st().draft; setSt((s) => { s.draft = null; }); return d; };
/** Альбом и пересланное с комментарием приходят несколькими сообщениями: ждём, пока придут все, и только потом решаем. */
function settleSoon() {
  const b = box();
  if (!b.gate) { let done; const wait = new Promise((r) => { done = r; }); b.gate = { wait, done }; }
  const g = b.gate;
  clearTimeout(g.timer);
  g.timer = setTimeout(async () => {
    if (b.loading) return;                                       // ещё качается: он и продолжит
    b.gate = null;
    try { await settle(); } catch (e) { log('Канал (Telegram):', e.message); await send(`⚠️ Не получилось: ${e.message}`).catch(() => {}); } finally { g.done(); }
  }, settleMs);
  return g.wait;
}
const DRAFT_KB = [[{ text: '✍️ Реши сам', callback_data: 'd:go' }, { text: '🗑 Убрать', callback_data: 'd:no' }]];
async function settle() {
  const d = st().draft;
  if (!d || !(d.items.length || d.words.length)) return;
  if (d.target) {                                                // добавляют к готовому посту
    takeDraft();
    if (ch.reelOf(ch.getPost(d.target))) return fixReel(d.target, { words: d.words.join('\n'), items: d.items });
    if (d.items.length) { await send('📎 Добавляю к посту.'); const r = await ch.addMaterial(d.target, d.items); if (!r.ok) { dropFiles(d.items); return send(`⚠️ ${r.error}`); } }
    return d.words.length ? revise(d.target, d.words.join('\n')) : showPost(d.target);
  }
  const words = d.words.join('\n');
  if (!d.items.length) {
    if (WAITS_FILE.test(words) && words.length < 300) return send('📎 Понял. Теперь пришлите сам материал: файл, фото, видео или текст.');
    if (/https?:\/\/\S+/.test(words) && words.replace(/https?:\/\/\S+/g, '').trim().length < 40) { takeDraft(); return send('Ссылки я не открываю. Пришлите сам текст, фото, видео или файл и скажите, какой пост хотите.'); }
  }
  const way = d.way || wayOf(words, d.items);
  if (way === 'files') { const { h, clips } = stockFor(words); return send(clips.length > 1 ? `📎 Понял. Пришлите видео и фото для ролика.\n\nИли соберу из того, что есть на складе. Отель ${h.name}: ${placeNames([...new Set(clips.flatMap((c) => c.places))])}.` : '📎 Понял. Теперь пришлите видео и фото для ролика.', clips.length > 1 ? { buttons: [[{ text: '📦 Собрать из кадров со склада', callback_data: 'm:stock' }]] } : {}); }
  if (way === 'shelf') return send('📎 Понял. Теперь пришлите видео и фото для склада.');
  if (way === 'reel') return makeReelFromDraft();
  if (way === 'store') return storeFromDraft();
  const cut = d.items.some(reels.canCut), got = `📎 Принял: ${d.items.map(itemLabel).join(', ')}.`;
  if (d.items.length && !d.words.length && !d.way) return send(cut ? `${got}\n\nЧто из этого сделать? Напишите или скажите голосом: о чём, для кого, на что сделать упор. Можно прислать ещё файлы, свой текст («Озвучка: …») или сценарий («Сценарий: …»).` : `${got}\n\nКакой пост сделать? Напишите или скажите голосом: о чём, для кого, на что сделать упор. Можно прислать ещё файлы.`, { buttons: cut ? WAY_KB : DRAFT_KB });
  if (way === 'ask') return send(`${got}\n\nСмонтировать из этого ролик или поставить в пост как есть?`, { buttons: WAY_KB });
  return makeFromDraft();
}
const WAY_KB = [[{ text: '🎬 Смонтировать ролик', callback_data: 'm:reel' }], [{ text: '📝 Пост как есть', callback_data: 'm:post' }, { text: '📦 Только на склад', callback_data: 'm:store' }], [{ text: '🗑 Убрать', callback_data: 'd:no' }]];
const TO_STORE = /(?<!\p{L})на\s+склад(?!\p{L})/iu;
const AS_IS = /без монтажа|не монтируй|как есть/iu, CUT = /монтир|монтаж|озвуч|сценари|закадров|рилс|(?<!\p{L})reels?(?!\p{L})/iu, MAKE_REEL = /(?:сделай|собери|создай|подготовь|нужен|хочу|новый)(?:те)?\s+(?:\p{L}+\s+){0,3}(?:видео)?ролик/iu, SAYS_POST = /(?<!\p{L})пост(?:а|у|ом|ы|ик)?(?!\p{L})/iu;
/** Ролик или пост: слова владельца решают сами. Спрашиваем, только если есть видео: фото с подписью — обычный пост. */
function wayOf(words, items) {
  if (TO_STORE.test(words)) return items.some(reels.canCut) ? 'store' : items.length ? 'ask' : 'shelf';
  const reel = !AS_IS.test(words) && (CUT.test(words) || MAKE_REEL.test(words));
  if (reel) return items.some((i) => i.kind === 'video' || i.kind === 'photo') ? 'reel' : 'files';
  if (!items.length) return 'post';
  return AS_IS.test(words) || SAYS_POST.test(words) || OUT.test(words) || !items.some((i) => i.kind === 'video' && reels.canCut(i)) ? 'post' : 'ask';
}

// ---------- ролик ----------
const LONG = 250;
/** Текст, про который непонятно, что это: читать его диктору, монтировать по нему или просто учесть. */
function unknownText(d) {
  const known = d.known || [];
  for (const [i, w] of d.words.entries()) {
    const b = parseBrief([w]);
    if (!known.includes(`w${i}`) && (ch.READY.test(w) || (!b.speech && !b.script && w.length > LONG))) return { key: `w${i}`, text: w.replace(/^\s*текст\s*:\s*/i, ''), mine: true };
  }
  for (const [i, x] of d.items.entries()) if (!known.includes(`i${i}`) && !x.role && ((x.kind === 'text' && x.text.length > 60) || x.kind === 'doc')) return { key: `i${i}`, text: x.kind === 'text' ? x.text : '', name: x.name };
  return null;
}
async function storeFromDraft() {
  const d = takeDraft();
  if (!d) return send('Материала уже нет, пришлите его ещё раз.');
  const r = await withProgress((onStart) => reels.storeShots({ items: d.items, words: d.words, author: chat() === owner() ? '' : chat(), onStart }), 'store');
  if (!r.ok && !r.reel && r.items?.length) dropFiles(r.items);
  return storeDone(r);
}
async function makeReelFromDraft(fromStock = false) {
  setSt((s) => { if (s.draft) s.draft.way = fromStock ? 'stock' : 'reel'; });
  const d = st().draft;
  if (!d) return send('Материала уже нет, пришлите его ещё раз.');
  const q = unknownText(d);
  if (q) return send(`${q.text ? `Текст «${q.text.replace(/\s+/g, ' ').slice(0, 90)}${q.text.length > 90 ? '…' : ''}»` : `Файл «${q.name}»`}: что это для ролика?`, { buttons: [[{ text: '🎙 Прочитать слово в слово', callback_data: `t:speech:${q.key}` }], [{ text: '🎬 Сценарий ролика', callback_data: `t:script:${q.key}` }], [q.mine && { text: '📝 Текст поста', callback_data: `t:post:${q.key}` }, { text: q.mine ? '💬 Просто пожелание' : '📄 Просто факты', callback_data: `t:wish:${q.key}` }].filter(Boolean)] });
  takeDraft();
  const r = await withProgress((onStart) => reels.makeReel({ items: d.items, clips: d.way === 'stock' ? stockFor(d.words.join('\n')).clips : [], words: d.words, author: chat() === owner() ? '' : chat(), onStart }));
  if (!r.ok && !r.reel && r.items?.length) {                     // до монтажа не дошло: материал возвращаем в черновик
    setSt((s) => { s.draft ||= { ...d, items: r.items, at: Date.now() }; });
    return send(`⚠️ Ролик не получился: ${r.error}.`, { buttons: [[{ text: '🔁 Попробовать ещё раз', callback_data: 'm:reel' }, { text: '🗑 Убрать', callback_data: 'd:no' }]] });
  }
  return reelDone(r);
}
/** Владелец ответил, что это за текст: помечаем и идём дальше. */
function nameText(what, key) {
  setSt((s) => {
    const d = s.draft, i = Number(String(key).slice(1));
    if (!d) return;
    if (key[0] === 'w' && d.words[i] !== undefined) d.words[i] = `${{ speech: 'Озвучка', script: 'Сценарий', post: 'Текст', wish: 'Пожелание' }[what]}: ${d.words[i].replace(/^\s*текст\s*:\s*/i, '')}`;
    else if (key[0] === 'i' && d.items[i]) d.items[i].role = what;
    (d.known ||= []).push(key);
    d.at = Date.now();
  });
  return makeReelFromDraft(st().draft?.way === 'stock');
}
// ход сборки — одно сообщение, которое меняется
const watching = new Map();
const DOING = { reel: ['🎬 Делаю ролик', '🎬 Ролик готов.', '🎬 Ролик не собрался.'], store: ['📦 Смотрю кадры для склада', '📦 Кадры посмотрел.', '📦 Кадры на склад не легли.'] };
const stepText = (s, what = 'reel') => `${DOING[what][0]}. Обычно это несколько минут, можно закрыть чат.\n\nСейчас: ${String(s || 'начинаю').replace(/^монтирую: /, 'монтирую, ')}`;
async function withProgress(job, what = 'reel') {
  let id = 0;
  const r = await job(async (pid) => { id = pid; const text = stepText('', what), m = await send(text); watching.set(pid, { chat: chat(), msg: m?.message_id, text, what, at: 0 }); });
  const w = watching.get(id);
  watching.delete(id);
  if (w?.msg) { clearTimeout(w.timer); await editText(w, DOING[what][r.ok ? 1 : 2]); }
  return r;
}
const editText = (w, text) => as(w.chat, () => call('editMessageText', { chat_id: w.chat, message_id: w.msg, text })).catch(() => {});
onStudioEvent(({ type, project: p }) => {
  const w = watching.get(p?.id);
  if (!w?.msg || !['progress', 'ready'].includes(type)) return;
  const text = stepText(type === 'ready' ? 'пишу текст поста' : p.step, w.what);
  clearTimeout(w.timer);
  // Telegram не любит частых правок: не чаще раза в две с половиной секунды, последний шаг не теряем
  const go = () => { if (watching.get(p.id) !== w || w.text === text) return; w.text = text; w.at = Date.now(); editText(w, text); };
  const left = 2500 - (Date.now() - w.at);
  if (left <= 0) go(); else { w.timer = setTimeout(go, left); w.timer.unref?.(); }
});
const reelButtons = (id, code = '') => { const w = reels.reelWays(id, code); return [w.retry && [{ text: '🔁 Собрать ещё раз', callback_data: `R:${id}` }], w.system && [{ text: '🤖 Голосом компьютера', callback_data: `Rs:${id}` }], w.place && [{ text: '🔊 С живым звуком, без диктора', callback_data: `Rp:${id}` }], w.drop && [{ text: '🗑 Убрать', callback_data: `Rx:${id}` }]].filter(Boolean); };
async function reelDone(r) {
  if (r.ok && r.stored) return storeDone(r);
  if (r.ok) { await showPost(r.id); return r.lesson ? askLesson(r.lesson) : undefined; }
  if (r.busy) return send('⏳ Этот ролик сейчас собирается. Дождитесь его, потом поправим.');
  return send(`⚠️ ${r.post ? 'Новая версия ролика не собралась' : 'Не получилось'}: ${r.error}.${r.post ? ' Прежняя осталась.' : r.reel ? ' Материал цел.' : ''}`, r.reel ? { buttons: reelButtons(r.reel, r.code) } : {});
}
/** Урок из правки. Запоминаем только по кнопке: сам ИИ ничего не решает. */
const askLesson = (l) => send(`🧠 Запомнить это для следующих роликов?\n\n«${l.text}»${l.instead ? `\n\nТогда забуду прежний урок: «${l.instead}»` : ''}`, { buttons: [[{ text: '✅ Запомнить', callback_data: `L:${l.id}` }], [{ text: 'Только для этого ролика', callback_data: `Ln:${l.id}` }]] });
function sendLessons() {
  const list = listLessons();
  if (!list.length) return send('🧠 Уроков пока нет. Поправьте готовый ролик словами, и я спрошу, запомнить ли это на будущее.');
  const no = list.map((l, i) => ({ text: `🗑 ${i + 1}`, callback_data: `Ld:${l.id}` }));
  return send(`🧠 Так я делаю все ролики:\n\n${list.map((l, i) => `${i + 1}. ${l.text}`).join('\n')}\n\nЧтобы убрать урок, нажмите его номер.`, { buttons: Array.from({ length: Math.ceil(no.length / 5) }, (_, i) => no.slice(i * 5, i * 5 + 5)) });
}
const rebuild = async (id, o = {}) => reelDone(await withProgress(async (onStart) => { await onStart(id); return reels.buildReel(id, o); }, reels.isStoring(id) ? 'store' : 'reel'));
async function fixReel(id, o) {
  const r = await withProgress((onStart) => reels.reviseReel(id, { ...o, author: chat() === owner() ? '' : chat(), onStart }));
  if (!r.ok && !r.reel && r.items?.length) dropFiles(r.items);
  return reelDone(r);
}
const REEL_FIX = /ролик|видео|кадр|сцен|монтаж|голос|диктор|озвуч|субтитр|надпис|звук|музык|секунд|быстрее|медленнее|начни с|в начале покаж|сначала покаж|покажи|вставь|сценари/iu, TEXT_FIX = /текст|пост|заголов|абзац|строк|списк|список|таблиц|под роликом|под видео/iu;
/** Правка к посту. У поста с роликом сначала понимаем, о чём она: о ролике или о тексте под ним. */
async function fix(id, said, part = '', hello) {
  if (!ch.reelOf(ch.getPost(id))) return revise(id, said, hello);
  const b = parseBrief([said]), way = part || (ch.READY.test(said) ? 'text' : b.speech || b.script ? 'reel' : REEL_FIX.test(said) === TEXT_FIX.test(said) ? '' : REEL_FIX.test(said) ? 'reel' : 'text');
  if (way === 'text') return revise(id, said, '✏️ Переписываю текст поста, ролик не трогаю.');
  if (way === 'reel') return fixReel(id, { words: said });
  setSt((s) => { s.doubt = { id, words: said }; });
  return send('Это поправить в ролике или в тексте под ним?', { buttons: [[{ text: '🎬 В ролике', callback_data: `w:reel:${id}` }, { text: '📝 В тексте', callback_data: `w:text:${id}` }]] });
}
/** Пробы голосов: слушают и выбирают один на все ролики. */
async function sendVoices() {
  const now = reels.voiceChosen() ? `Сейчас ролики читает: ${reels.voiceName()}.` : 'Голос для роликов ещё не выбран.', list = voiceSamples(), n = list.filter((v) => !v.file).length;
  await send(`🎙 ${now}\n\n${n ? `Записываю ${list.length} ${plural(list.length, 'голос', 'голоса', 'голосов')}, это минута-две.` : 'Послушайте и выберите.'} Все читают один и тот же текст. Выбранный будет читать все новые ролики.`);
  try {
    await makeVoiceSamples((v) => upload('sendAudio', { chat_id: chat(), title: v.id, performer: v.about, reply_markup: kb([[{ text: '✅ Сделать голосом канала', callback_data: `V:${v.id}` }]]) }, { audio: { file: v.file, type: 'audio' } }));
  } catch (e) { return send(`⚠️ Голоса записать не вышло: ${e.message}.`, { buttons: [[{ text: '🔁 Попробовать ещё раз', callback_data: 'V:' }]] }); }
}
async function makeFromDraft() {
  const d = takeDraft();
  if (!d || !(d.items.length || d.words.length)) return send('Материала нет, пришлите его ещё раз.');
  await send(`✍️ Делаю пост${d.items.length ? ` из материала: ${d.items.map(itemLabel).join(', ')}` : ''}. Это минута-две.`);
  await call('sendChatAction', { chat_id: chat(), action: 'typing' }).catch(() => {});
  const r = await ch.makeOwn({ items: d.items, words: d.words, author: chat() === owner() ? '' : chat() });
  if (r.ok) return showPost(r.id);
  // материал не теряем: можно повторить одной кнопкой
  if (r.items?.length || d.words.length) setSt((s) => { s.draft ||= { items: r.items || [], words: d.words, target: 0, at: Date.now() }; });
  return send(`⚠️ Пост не получился: ${r.error}`, { buttons: [[{ text: '🔁 Попробовать ещё раз', callback_data: 'd:go' }, { text: '🗑 Убрать', callback_data: 'd:no' }]] });
}

// ---------- люди, которым доступен бот ----------
const INVITE_DAYS = 3;
const invites = () => kvGet('channel_invites', []).filter((i) => i.until > Date.now());
/** Ссылка-приглашение: на одного человека, на три дня. by — кто пригласил. */
export function invitePerson() {
  const bot = me?.username || cfg().botUsername;
  if (!bot || !owner()) return { ok: false, error: 'сначала подключите бота (панель → Канал)' };
  const code = `p-${crypto.randomBytes(9).toString('hex')}`;
  kvSet('channel_invites', [...invites(), { code, until: Date.now() + INVITE_DAYS * 24 * HOUR, by: chat() }].slice(-20));
  return { ok: true, link: `https://t.me/${bot}?start=${code}`, days: INVITE_DAYS };
}
function joinByInvite(code, from) {
  const list = invites(), id = String(from.id);
  const mine = list.find((i) => i.code === code);
  if (!mine) return null;
  kvSet('channel_invites', list.filter((i) => i.code !== code));          // второй раз ссылка не сработает
  patchConfig({ tgChannel: { people: [...channelPeople().filter((p) => p.id !== id), { id, name: [from.first_name, from.last_name].filter(Boolean).join(' ').slice(0, 60), username: from.username || '' }] } });
  return { by: String(mine.by || owner()) };
}
/** Закрыть доступ. Готовые посты человека остаются в очереди, недособранный материал удаляется. */
export function removePerson(id) {
  if (!person(id)) return { ok: false, error: 'доступ этого человека уже закрыт' };
  patchConfig({ tgChannel: { people: channelPeople().filter((p) => p.id !== String(id)) } });
  const key = `channel_tg:${id}`, d = kvGet(key, null)?.draft;
  if (d) dropFiles(d.items);
  run('DELETE FROM kv WHERE key = ?', key);
  setMenu(String(id));
  return { ok: true };
}
/** Остальным — что решили с постом: права у всех одни, и двое не должны делать одно и то же. Отказ — только тому, кто готовил. */
export async function postNews(id, what, extra = '') {
  const p = ch.getPost(id), who = myName();
  if (!p) return;
  const see = { text: 'Посмотреть', callback_data: `s:${id}` };
  if (what === 'published') return tellOthers(`📣 ${who}: вышел пост «${p.title}»\n${extra}`);
  if (what === 'approved') return tellOthers(`📅 ${who}: пост «${p.title}» выйдет ${extra}`, [[see, { text: '↩️ Снять', callback_data: `u:${id}` }]]);
  if (what === 'unapproved') return tellOthers(`↩️ ${who}: пост «${p.title}» снят с публикации`, [[see]]);
  const by = p.author || owner();
  if (p.rubric === ch.OWN && by !== chat() && everyone().includes(by)) return tell([by], () => send(`✖️ ${who}: пост «${p.title}» решено не выпускать.`));
}
export const pauseNews = (on) => tellOthers(on ? `⏸ ${myName()}: канал остановлен, ничего не выходит. /go - включить снова` : `▶️ ${myName()}: канал снова работает`);
function sendPeople() {
  const list = everyone(), rest = channelPeople().filter((p) => p.id !== chat());
  return send(list.length > 1 ? `👥 С ботом работают:\n${list.map((id) => `• ${personName(id)}${id === owner() ? ', владелец' : ''}${id === chat() ? ' (это вы)' : ''}`).join('\n')}\n\nПрава у всех одинаковые.${rest.length ? ' Чтобы закрыть доступ, нажмите на имя.' : ''}` : '👥 Пока с ботом работаете только вы.\n\nПригласите человека: права у него будут такие же, как у вас.',
    { buttons: [...rest.slice(0, 30).map((p) => [{ text: `👤 ${personName(p.id)}`.slice(0, 60), callback_data: `p:${p.id}` }]), [{ text: '➕ Пригласить человека', callback_data: 'i:0' }]] });
}

export async function handleChannelUpdate(u) {
  if (u.my_chat_member) return onMyChat(u.my_chat_member);
  if (u.callback_query) { const from = String(u.callback_query.from?.id || ''); return from && everyone().includes(from) ? as(from, () => onCallback(u.callback_query)) : call('answerCallbackQuery', { callback_query_id: u.callback_query.id }).catch(() => {}); }
  const m = u.message;
  if (!m?.chat || m.chat.type !== 'private') return;
  const chatId = String(m.chat.id), text = (m.text || '').trim();
  if (!owner()) {
    const code = /^\/start\s+(\S+)/.exec(text)?.[1];
    if (code && code === cfg().bindCode) {
      patchConfig({ tgChannel: { people: channelPeople().filter((p) => p.id !== chatId), ownerChatId: chatId, ownerName: [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') } });
      await send(`Ассаламу алейкум${m.from?.first_name ? ', ' + m.from.first_name : ''}! Бот канала подключён.\n\n${HELP}`);
      if (!cfg().chatId) await send(CONNECT);
      await setMenu();
    } else if (/^\/start/.test(text)) await call('sendMessage', { chat_id: chatId, text: 'Чтобы подключиться, откройте ссылку из панели Вакиля: страница «Канал».' }).catch(() => {});
    return;
  }
  if (!everyone().includes(chatId)) {
    const code = /^\/start\s+(p-[0-9a-f]{18})$/.exec(text)?.[1];
    const joined = code && joinByInvite(code, { ...m.from, id: chatId });
    if (joined) {
      await as(chatId, () => send(`Ассаламу алейкум${m.from?.first_name ? ', ' + m.from.first_name : ''}! Вы подключены к каналу «${cfg().title || cfg().name}». Права у вас такие же, как у владельца.\n\n${HELP}`));
      await tell(everyone().filter((id) => id !== chatId), () => send(`👤 К боту подключился новый человек: ${personName(chatId)}.${joined.by !== chat() ? ` Приглашение от: ${personName(joined.by)}.` : ''}\nПрава такие же, как у вас.`, { buttons: [[{ text: '🗑 Закрыть доступ', callback_data: `p:${chatId}` }]] }));
      await setMenu();
    } else if (code) await call('sendMessage', { chat_id: chatId, text: 'Эта ссылка уже не действует. Попросите новую.' }).catch(() => {});
    else if (/^\/start/.test(text)) await call('sendMessage', { chat_id: chatId, text: 'Это служебный бот. Вопросы об отелях задавайте по кнопкам под постами канала.' }).catch(() => {});
    return;
  }
  return as(chatId, () => onMessage(m, text));
}
async function onMessage(m, text) {
  try {
    const aw = st().await, replyId = m.reply_to_message ? st().links[m.reply_to_message.message_id] : null, target = replyId || aw?.id, goal = target ? ch.getPost(target) : null;
    const alien = !!m.forward_origin, caption = (m.caption || '').trim();   // пересланное — материал, а не просьба владельца
    const isPhoto = m.photo || (m.document && kindOfFile(m.document.file_name || '', m.document.mime_type) === 'photo');
    if (goal && goal.rubric !== ch.OWN && isPhoto) {
      if (m.media_group_id && box().album === m.media_group_id && !caption) return;     // из альбома берём первое фото, подпись стоит у него
      box().album = m.media_group_id || '';
      const f = m.photo ? m.photo.at(-1) : m.document, { buf, ext } = await download(f.file_id, f.file_size);
      const file = ch.savePhoto(buf, /^\.(jpe?g|png|webp)$/i.test(ext) ? ext.toLowerCase() : '.jpg');
      setSt((s) => { s.await = null; });
      const r = await ch.setPhoto(target, file);
      if (!r.ok) return send(`⚠️ ${r.error}`);
      return caption ? revise(target, caption) : showPost(target);
    }
    if (m.photo || m.video || m.animation || m.video_note || m.document) {
      if (goal && goal.rubric !== ch.OWN) return send('К этому посту можно приложить только фото. Чтобы сделать пост с видео или файлом, пришлите их отдельным сообщением, не ответом на пост.');
      setSt((s) => { s.await = null; });
      const b = box();
      b.loading++;
      let item = null;
      try { item = await itemOf(m); } catch (e) { await send(`⚠️ ${itemLabel({ kind: 'doc', name: m.document?.file_name || 'без имени' })}: ${e.message}`, { replyTo: m.message_id }); } finally { b.loading--; }
      if (alien && caption) toDraft({ item: { kind: 'text', text: caption } });
      return item || (caption && !alien) ? toDraft({ item, words: alien ? '' : caption, target: goal?.id || 0 }) : st().draft ? settleSoon() : undefined;
    }
    let said = text;
    const b = box();
    if (m.voice || m.audio) { b.loading++; try { said = await heard(m); } finally { b.loading--; } }
    if (!said) return b.gate ? settleSoon() : undefined;
    const cmd = /^\/(\w+)/.exec(said)?.[1];
    if (cmd) { setSt((s) => { s.await = null; }); return command(cmd); }
    // «выложи»: о посте, на который ответили, или о последнем показанном. Материал ещё собираем — это слова к нему
    if (!alien && YES.test(said) && OUT.test(said) && (replyId || !(st().draft?.items.length || b.gate))) { const s = st(); setSt((x) => { x.await = null; }); return offerOut(replyId || aw?.id || (Date.now() - (s.lastAt || 0) < 12 * HOUR ? s.shown : 0)); }
    if (aw?.clips && !replyId) { setSt((s) => { s.await = null; }); if (!alien && await nameClips(aw.clips, said)) return undefined; }
    if (alien) return toDraft({ item: { kind: 'text', text: said } });
    if (target) { setSt((s) => { s.await = null; }); return fix(target, said, aw?.id === target ? aw.part || '' : ''); }
    if (st().draft?.items.length || b.gate) return toDraft({ words: said });
    // правка к последнему своему посту: отвечать на сообщение не нужно. Длинный текст — уже новый материал
    const s0 = st(), ago = Date.now() - (s0.lastAt || 0), lastOwn = ago < 12 * HOUR ? ch.getPost(s0.last || 0) : null;
    if (lastOwn?.status === 'pending' && YES.test(said)) return send('Чтобы пост вышел, подтвердите кнопкой.', { buttons: ownButtons(lastOwn, ch.postNotes(lastOwn).blocked).slice(0, 2) });
    if (lastOwn?.status === 'approved' && ago < HOUR && !NEW_POST.test(said)) return send(`Пост «${lastOwn.title}» уже стоит в очереди. Чтобы поправить, сначала снимите его. Чтобы сделать новый, начните со слов «Новый пост».`, { buttons: queuedButtons(lastOwn) });
    if (lastOwn?.status === 'pending' && !NEW_POST.test(said) && (said.length <= 500 || /^\s*(?:текст|озвучка|сценарий)\s*:/i.test(said))) return fix(lastOwn.id, said, '', `✏️ Правлю «${lastOwn.title}». Хотели новый пост - начните со слов «Новый пост».`);
    if (said.length < 25 && !ABOUT_POST.test(said) && !hotelFromText(said)) return send('Чтобы сделать пост, пришлите материал (текст, фото, видео, PDF) и скажите, чего хотите. Чтобы поправить пост, ответьте на него. Все команды: /help');
    return toDraft({ words: said });
  } catch (e) {
    log('Канал (Telegram):', e.message);
    await send(`⚠️ Не получилось: ${e.message}`).catch(() => {});
  }
}

async function command(cmd) {
  if (cmd === 'people') return sendPeople();
  if (cmd === 'voice') return sendVoices();
  if (cmd === 'shots') return sendShots();
  if (cmd === 'ideas') return sendWaitingIdeas();
  if (cmd === 'lessons') return sendLessons();
  if (cmd === 'start' || cmd === 'help') { await send(HELP); if (!cfg().chatId) await send(CONNECT); return; }
  if (cmd === 'week') { sendBatch().then((r) => { if (!r.ok) return send(r.error); }).catch((e) => log('Канал, пачка:', e.message)); return; }
  if (cmd === 'post') return send('Какой пост сделать?', { buttons: rubricButtons() });
  if (cmd === 'now') return sendReady();
  if (cmd === 'queue') {
    const list = ch.comingPosts();
    if (!list.length) return send('Пока пусто. /week - собрать пачку на неделю.');
    return send(`${ch.paused() ? '⏸ Канал остановлен, ничего не выходит.\n\n' : ''}${list.map((p) => `${p.status === 'approved' ? '✅' : '⏳'} ${p.slot ? ch.whenText(p.slot) : 'без даты'}\n${p.title}${byOther(p) ? `\nГотовит: ${byOther(p)}` : ''}`).join('\n\n')}\n\n✅ одобрен, ⏳ ждёт решения`,
      { buttons: list.slice(0, 8).map((p) => [{ text: `${p.status === 'approved' ? '✅' : '⏳'} ${p.title}`.slice(0, 60), callback_data: `s:${p.id}` }]) });
  }
  if (cmd === 'stop') { ch.setPaused(true); await pauseNews(true); return send('⏸ Остановил. В канал ничего не выйдет, пока вы не нажмёте /go. Одобренные посты сохранены.'); }
  if (cmd === 'go') { ch.setPaused(false); await pauseNews(false); const n = ch.comingPosts().find((p) => p.status === 'approved'); return send(`▶️ Канал снова работает.${n ? ` Ближайший пост: ${ch.whenText(n.slot)}.` : ' Одобренных постов нет.'}`); }
  return send('Не знаю такой команды. /help - что я умею.');
}

// ---------- кнопки ----------
async function onCallback(q) {
  const done = (text = '') => call('answerCallbackQuery', { callback_query_id: q.id, text: String(text).slice(0, 190) }).catch(() => {});
  const [kind, a, v] = String(q.data || '').split(':'), id = Number(a), msg = q.message?.message_id;
  const off = (rows = []) => call('editMessageReplyMarkup', { chat_id: chat(), message_id: msg, reply_markup: kb(rows) }).catch(() => {});
  try {
    if (kind === 'a') {
      const r = ch.approvePost(id, v);
      if (!r.ok) { await done('Не получилось'); await send(`⚠️ ${r.error[0].toUpperCase()}${r.error.slice(1)}`); return r.stale ? openPost(id) : undefined; }
      await done('Одобрено');
      await postNews(id, 'approved', ch.whenText(r.slot));
      return off([[{ text: `✅ Выйдет: ${ch.whenText(r.slot)}`, callback_data: `s:${id}` }], ...queuedButtons(ch.getPost(id))]);
    }
    if (kind === 'P') {
      await done('Публикую');
      const queued = ch.getPost(id)?.status === 'approved', r = await ch.publishNow(id, v);
      if (!r.ok) {
        await send(`${r.retry ? '⏳' : '⚠️'} ${r.error[0].toUpperCase()}${r.error.slice(1)}`);
        if (r.stale) return openPost(id);
        if (r.retry) return off();
        // стоял в очереди и не вышел: сам он теперь не выйдет, снова нужно решение
        if (queued && ch.getPost(id)?.status === 'pending') { await off(); await send('Пост снят с очереди и снова ждёт вашего решения.'); return showPost(id); }
        return undefined;
      }
      await off([[{ text: '📣 Опубликован', url: r.link }]]);
      await postNews(id, 'published', r.link);
      return send(`📣 Вышел пост «${ch.getPost(id).title}»\n${r.link}`);
    }
    if (kind === 'i') {
      await done();
      const r = invitePerson();
      if (!r.ok) return send(`⚠️ ${r.error[0].toUpperCase()}${r.error.slice(1)}`);
      await send(`Перешлите человеку следующее сообщение. Ссылка на одного, действует ${r.days} ${plural(r.days, 'день', 'дня', 'дней')}. Когда он подключится, я вам напишу.\n\nПрава у него будут такие же, как у вас: он сможет выпускать посты и без вас.`);
      return send(`Приглашение вести канал «${cfg().title || cfg().name}».\nОткройте ссылку и нажмите Start: ${r.link}`);
    }
    if (kind === 'p') { const p = person(a); await done(p ? '' : 'Доступ уже закрыт'); return p ? send(`👤 ${personName(a)}\nЗакрыть доступ? Человек больше не сможет работать с ботом, его посты останутся.`, { buttons: [[{ text: '🗑 Да, закрыть доступ', callback_data: `pd:${a}` }]] }) : off(); }
    if (kind === 'pd') {
      if (a === chat()) return done('Себе доступ закрыть нельзя');
      const name = personName(a), r = removePerson(a);
      await done(r.ok ? 'Доступ закрыт' : 'Доступ уже закрыт'); await off();
      if (!r.ok) return;
      await tellOthers(`🗑 ${myName()}: закрыт доступ к боту, ${name}`);
      return send(`🗑 Доступ закрыт: ${name}. Готовые посты остались.`);
    }
    if (kind === 'm') {
      await done(); await off();
      if (!st().draft) return send('Материала уже нет, пришлите его ещё раз.');
      return a === 'reel' || a === 'stock' ? makeReelFromDraft(a === 'stock') : a === 'store' ? storeFromDraft() : makeFromDraft();
    }
    if (kind === 't') { await done(); await off(); return nameText(a, v); }
    if (kind === 'w') { const w = st().doubt; setSt((s) => { s.doubt = null; }); await done(); await off(); return w && w.id === Number(v) ? fix(w.id, w.words, a) : send('Напишите правку ещё раз.'); }
    if (/^R[spv]?$/.test(kind)) { await done('Собираю'); await off(); return rebuild(id, kind === 'Rs' ? { voice: { provider: 'system' } } : kind === 'Rv' ? { voice: {} } : kind === 'Rp' ? { sound: 'place' } : {}); }
    if (kind === 'Rx') { const r = reels.dropReel(id); await done(r.ok ? 'Убрал' : r.error); return r.ok ? off() : undefined; }
    if (kind === 'I') { await done('Делаю'); await off(); return makeIdeaReel(id); }
    if (kind === 'In') { const r = stock.dropIdea(id); await done(r.ok ? 'Хорошо, не делаю' : r.error); return off(); }
    if (kind === 'h') { await done(); return sendShots(id); }
    if (kind === 'H') { await done(); return sendHotelShots(id); }
    if (kind === 'Hc') { await done(); return sendClips(id); }
    if (kind === 'Hx') { await done(); return getClip(id) ? off([[{ text: '🗑 Да, убрать насовсем', callback_data: `Hd:${id}` }]]) : off(); }
    if (kind === 'Hd') { const r = dropClip(id); await done(r.ok ? 'Убрал' : r.error); return off(); }
    if (kind === 'Hn') { const ids = st().await?.clips, h = ch.channelHotels().find((x) => x.id === id); await done(); await off(); if (!ids || !h) return send('Выберите отель в панели, на странице «Канал».'); setSt((s) => { s.await = null; }); setClipHotel(ids, id); return send(`📦 Записал: ${h.name}.`); }
    if (kind === 'S') { if (ch.getPost(id)?.status !== 'pending') return done('Этот пост уже нельзя править'); await done('Меняю звук'); return fixReel(id, { sound: v === 'place' ? 'place' : 'voice' }); }
    if (kind === 'L') {
      const r = keepLesson(id);
      if (!r.ok) { await done('Не получилось'); return send(`⚠️ ${r.error[0].toUpperCase()}${r.error.slice(1)}. Все уроки: /lessons`); }
      await done('Запомнил'); await off();
      await tellOthers(`🧠 ${myName()}: новый урок для роликов\n«${r.text}»`);
      return send(`🧠 Запомнил: «${r.text}»\n\nВсе уроки: /lessons`);
    }
    if (kind === 'Ln') { dropLesson(id); await done('Хорошо, только здесь'); return off(); }
    if (kind === 'Ld') {
      const r = dropLesson(id);
      await done(r.ok ? 'Убрал' : r.error); await off();
      if (r.ok) await tellOthers(`🧠 ${myName()}: урок для роликов убран\n«${r.text}»`);
      return sendLessons();
    }
    if (kind === 'V') {
      await done();
      if (!a) return sendVoices();
      const r = reels.setReelVoice({ provider: 'gemini', voice: a });
      if (!r.ok) return send(`⚠️ ${r.error}`);
      await tellOthers(`🎙 ${myName()}: ролики канала теперь читает ${geminiVoiceLabel(a)}`);
      return send(`🎙 Готово. Новые ролики будет читать ${geminiVoiceLabel(a)}.`);
    }
    if (kind === 'g') { const r = ch.toggleExtras(id); await done(r.ok ? 'Меняю' : r.error); if (!r.ok) return; await off(); return showPost(id); }
    if (kind === 'd') {
      await done(); await off();
      if (a === 'go') return makeFromDraft();
      const d = takeDraft();
      if (d) dropFiles(d.items);
      return send('🗑 Убрал.');
    }
    if (kind === 'A') {
      const [from, to] = a.split('-').map(Number), ok = [], bad = [];
      for (const p of waiting().filter((x) => x.id >= from && x.id <= to)) { const r = ch.approvePost(p.id, st().seen?.[p.id] || 'не видел'); (r.ok ? ok : bad).push(r.ok ? `${ch.whenText(r.slot)}: ${p.title}` : `${p.title}: ${r.error}`); }
      await done(); await off();
      if (ok.length) await tellOthers(`✅ ${myName()}: одобрено постов: ${ok.length}. /queue - посмотреть`);
      return send([ok.length && `✅ Одобрено:\n${ok.map((x) => `• ${x}`).join('\n')}`, bad.length && `⚠️ Не одобрено:\n${bad.map((x) => `• ${x}`).join('\n')}`].filter(Boolean).join('\n\n') || 'Одобрять нечего, эти посты вы уже разобрали.');
    }
    if (kind === 'u') { const r = ch.unapprovePost(id); await done(r.ok ? 'Снято' : r.error); if (r.ok) { await postNews(id, 'unapproved'); await off(); await send('↩️ Снял с публикации. Пост ждёт вашего решения.'); return showPost(id); } return; }
    if (kind === 'er') { if (ch.getPost(id)?.status !== 'pending') return done('Этот пост уже нельзя править'); setSt((s) => { s.await = { id, part: 'reel' }; }); await done(); return send('🎬 Что поправить в ролике? Например: «начни с Харама», «голос спокойнее», «короче». Можно прислать ещё видео и фото, свой текст («Озвучка: …») или сценарий («Сценарий: …»).'); }
    if (kind === 'e' && ch.reelOf(ch.getPost(id))) { if (ch.getPost(id).status !== 'pending') return done('Этот пост уже нельзя править'); setSt((s) => { s.await = { id, part: 'text' }; }); await done(); return send('✏️ Что поправить в тексте под роликом? Готовый текст начните со слова «Текст:».'); }
    if (kind === 'e') { if (ch.getPost(id)?.status !== 'pending') return done('Этот пост уже нельзя править'); setSt((s) => { s.await = { id }; }); await done(); return send(`✏️ Что поправить? Напишите или скажите голосом. Можно прислать ${ch.getPost(id).rubric === ch.OWN ? 'ещё фото, видео или файл' : 'своё фото'}. Готовый текст - начните со слова «Текст:».`); }
    if (kind === 'n') { await done('Пишу другой'); const r = await ch.anotherPost(id); if (!r.ok) return send(`⚠️ Другой пост не получился: ${r.error}`); await off(); return showPost(r.id); }
    if (kind === 'f') { const r = await ch.nextPhoto(id); await done(r.ok ? 'Меняю' : ''); if (!r.ok) return send(`⚠️ ${r.error}`); await off(); return showPost(id); }
    if (kind === 'x') { const r = ch.skipPost(id); await done(r.ok ? 'Убрал' : r.error); if (r.ok) await postNews(id, 'skipped'); return off(); }
    if (kind === 's') { await done(); return openPost(id); }
    if (kind === 'N') { await done(); await off(); return a === 'post' ? command('post') : sendReady(); }
    if (kind === 'r') { await done('Пишу'); await off(); return newPost({ rubric: a }); }
    if (kind === 'c') {
      const o = st().offer;
      setSt((s) => { s.offer = null; });
      if (!o || String(o.chatId) !== a) return done('Предложение устарело');
      await done(); await off();
      const r = await connectChannel(o.chatId);
      if (r.ok) await tellOthers(`✅ ${myName()}: подключён канал «${r.title}»`);
      return send(r.ok ? `✅ Канал «${r.title}» подключён. Сам ничего не публикую: только то, что вы одобрите.\n\n/week - собрать первую пачку.` : `⚠️ ${r.error}`);
    }
    if (kind === 'no') { setSt((s) => { s.offer = null; }); await done(); return off(); }
    return done();
  } catch (e) { log('Канал (Telegram):', e.message); await done('Ошибка'); await send(`⚠️ Не получилось: ${e.message}`).catch(() => {}); }
}

// ---------- события расписания ----------
async function onEvent({ type, post: p, message }) {
  if (!p) return;
  if (type === 'published') return send(`📣 Вышел пост «${p.title}»\n${message}`);
  if (type === 'failed') { await send(`⚠️ Пост «${p.title}» не вышел: ${message}`); return p.status === 'pending' ? showPost(p.id, '', { focus: (p.author || owner()) === chat() }) : null; }
  if (type === 'moved') return send(`🗓 Пост «${p.title}» не вышел вовремя: Вакиль был выключен. ${p.slot ? `Перенёс: ${ch.whenText(p.slot)}.` : 'Выберите дни выхода в панели.'}`);
  if (type === 'remind') return send(`⏰ Скоро время поста «${p.title}» (${ch.whenText(p.slot)}), а он не одобрен. Без вас не выйдет.`, { buttons: [[{ text: 'Посмотреть', callback_data: `s:${p.id}` }]] });
}

// ---------- подключение канала ----------
const CONNECT = `Осталось подключить канал:
1. Откройте канал, нажмите на его название, потом «Администраторы» и «Добавить администратора».
2. Найдите этого бота.
3. Из прав оставьте только «Публикация сообщений» и сохраните.
Я сразу спрошу вас здесь, подключать ли.`;
/** Подключить канал: проверяем, что это канал и что бот может публиковать. */
export async function connectChannel(chat) {
  const id = String(chat || '').trim().replace(/^(?:https?:\/\/)?t\.me\//i, '@').replace(/^(?=[A-Za-z])/, '@');
  try {
    const c = await call('getChat', { chat_id: id });
    if (c.type !== 'channel') return { ok: false, error: 'это не канал' };
    me ||= await call('getMe');
    const m = await call('getChatMember', { chat_id: c.id, user_id: me.id });
    if (m.status !== 'administrator' || !m.can_post_messages) return { ok: false, error: 'у бота нет права «Публикация сообщений» в этом канале' };
    patchConfig({ tgChannel: { chatId: String(c.id), title: c.title || '', username: c.username || '' } });
    return { ok: true, title: c.title || '' };
  } catch (e) { return { ok: false, error: /chat not found|member list is inaccessible/i.test(e.message) ? 'канал не найден. Сначала добавьте бота в администраторы канала' : e.message }; }
}
async function onMyChat(u) {
  if (u.chat?.type !== 'channel' || !owner()) return;
  const id = String(u.chat.id), m = u.new_chat_member || {};
  if (m.status === 'administrator' && m.can_post_messages) {
    // подключаем только канал, куда бота добавил кто-то из своих, и только по его «да»
    const from = String(u.from?.id || '');
    if (id === String(cfg().chatId) || !everyone().includes(from)) return;
    await as(from, async () => { setSt((s) => { s.offer = { chatId: id }; }); await send(`Подключить канал «${u.chat.title}»?${cfg().chatId ? ` Сейчас подключён «${cfg().title}», он отключится.` : ''}`, { buttons: [[{ text: '✅ Да, подключить', callback_data: `c:${id}` }, { text: 'Нет', callback_data: 'no:0' }]] }); });
  } else if (id === String(cfg().chatId)) await tell(everyone(), () => send(`⚠️ У меня больше нет права публиковать в канале «${u.chat.title}». Посты не выйдут, пока вы не вернёте «Публикация сообщений».`));
}

// ---------- опрос Telegram ----------
async function loop(mine) {
  let backoff = 2000;
  while (mine === session) {
    try {
      abort = new AbortController();
      const ups = await call('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query', 'my_chat_member'] }, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(65000)]) });
      if (mine !== session) break;
      backoff = 2000;
      status = { state: 'connected', error: '' };
      for (const u of ups) { offset = u.update_id + 1; handleChannelUpdate(u).catch((e) => log('Канал (Telegram):', e.message)); }
    } catch (e) {
      if (mine !== session) break;
      if (e.code === 401) { status = { state: 'error', error: 'Неверный ключ бота' }; break; }
      if (e.code === 409) status = { state: 'error', error: 'Этот бот уже запущен в другом месте. Для канала нужен отдельный бот' };
      else if (e.name !== 'TimeoutError') status = { state: 'connecting', error: e.message };
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(60000, backoff * 2);
    }
  }
  if (mine === session) running = false;
}
ch.onChannelEvent((e) => {
  const by = everyone().includes(e.author) ? e.author : owner();
  if (e.type === 'stock_full') return tell([by], () => send(`📦 Новые кадры на склад не легли: ${e.message}. С роликом всё в порядке.`));
  if (e.type !== 'reel_stopped') return tell(everyone(), () => onEvent(e));
  if (e.store) return tell([by], () => send('⏳ Вакиль перезапускался, и кадры не успели лечь на склад. Материал цел.', { buttons: reelButtons(e.reel) }));
  return tell([by], () => send(`⏳ Вакиль перезапускался, и ролик${e.title ? ` «${e.title}»` : ''} не успел собраться. Материал цел.`, { buttons: reelButtons(e.reel) }));
});
/** Меню команд видят только те, кто работает с ботом. gone — кому доступ закрыли. */
const setMenu = async (gone = '') => {
  await call('deleteMyCommands', {}).catch(() => {});
  if (gone) await call('deleteMyCommands', { scope: { type: 'chat', chat_id: gone } }).catch(() => {});
  for (const id of everyone()) await call('setMyCommands', { commands: COMMANDS.map(([command, description]) => ({ command, description })), scope: { type: 'chat', chat_id: id } }).catch(() => {});
};
/**
 * Подключить бота по ключу из настроек. Зовут отсюда и оттуда (сохранили ключ, поменяли любую настройку, запустился Вакиль),
 * часто по нескольку раз подряд, а опрос должен идти один: двум Telegram не отвечает, и бот молчит.
 */
export async function syncChannelBot() {
  const token = cfg().token;
  if (!token) { stopChannelBot(); status = { state: 'off', error: '' }; return; }
  if (token === config().telegram?.token || token === config().studio?.telegram?.token) { stopChannelBot(); status = { state: 'error', error: 'Этот бот уже занят в Вакиле. Для канала создайте отдельного бота в @BotFather' }; return; }
  if (startedToken === token && (running || connecting)) return connecting;
  if (startedToken !== token) retryMs = 2000;
  stopChannelBot();
  startedToken = token; offset = 0; me = null;
  const job = connect(session).finally(() => { if (connecting === job) connecting = null; });
  connecting = job;
  return job;
}
async function connect(mine) {
  try {
    const bot = await call('getMe');
    if (mine !== session) return;            // пока подключались, ключ сменили
    me = bot;
    if (me.username && me.username !== cfg().botUsername) patchConfig({ tgChannel: { botUsername: me.username } });
    await setMenu();
    await call('deleteWebhook', {}).catch(() => {});
  } catch (e) {
    if (mine !== session) return;
    if (e.code === 401 || e.code === 404) { status = { state: 'error', error: 'Неверный ключ бота' }; log('Канал (Telegram):', status.error); return; }
    // связи нет или Telegram лежит: иначе после перезапуска бот молчал бы, пока кто-нибудь не сохранит настройки
    status = { state: 'error', error: 'Telegram не отвечает. Вакиль пробует снова сам, ключ менять не нужно' };
    log('Канал (Telegram):', `не подключился (${e.message}), пробую снова через ${retryMs / 1000} с`);
    setTimeout(() => { if (mine === session) syncChannelBot(); }, retryMs).unref();
    retryMs = Math.min(60000, retryMs * 2);
    return;
  }
  if (mine !== session) return;
  running = true; retryMs = 2000; status = { state: 'connected', error: '' };
  log('Канал: Telegram-бот подключён — @' + me.username);
  loop(mine);
}
export function stopChannelBot() { session++; connecting = null; startedToken = ''; try { abort?.abort(); } catch {} running = false; }
export function unbindChannelBot() { patchConfig({ tgChannel: { ownerChatId: '', ownerName: '', bindCode: crypto.randomBytes(5).toString('hex') } }); }

/** Из main.mjs, раз в минуту. */
export const tickChannel = () => ch.channelTick(Date.now(), { batch: async () => { sendBatch({ auto: true }).catch((e) => log('Канал, пачка:', e.message)); } });
export async function recoverChannel() { ch.recoverChannel(); await reels.recoverReels(); }
