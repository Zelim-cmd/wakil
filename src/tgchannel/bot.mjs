// Бот Telegram-канала (отдельный от помощника и от Студии): раз в неделю присылает владельцу пачку постов,
// владелец одобряет, правит словами или голосом, меняет пост или фото. Он же публикует одобренное в канал.
// Читателям бот не отвечает и первым никому не пишет.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, patchConfig, DATA, log } from '../config.mjs';
import { kvGet, kvSet } from '../db.mjs';
import { hotelFromText } from '../media.mjs';
import { plural } from '../calendar.mjs';
import * as ch from './posts.mjs';
import { TG_DOWNLOAD, materialFile, kindOfFile, itemLabel, dropFiles, fixHaram } from './material.mjs';
import { docProblem } from '../documents.mjs';

let api = null;
let running = false, stopFlag = false, abort = null, offset = 0, me = null, startedToken = '';
let status = { state: 'off', error: '' };
const cfg = () => ch.channelCfg();
const owner = () => String(cfg().ownerChatId || '');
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
  if (!owner()) return null;
  return call('sendMessage', { chat_id: owner(), text: String(text).slice(0, 4000), link_preview_options: { is_disabled: true }, ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}), ...(buttons ? { reply_markup: kb(buttons) } : {}) });
}
/** Отправить с файлами: { имя: { file, type } }. Имя — под каким файл указан в самом сообщении. */
async function upload(method, params, files) {
  const list = Object.entries(files);
  if (api) return api(method, { ...params, ...Object.fromEntries(list.map(([k, f]) => [k, f.file])) });
  if (!list.length) return call(method, params, { timeoutMs: 90000 });
  const form = new FormData();
  for (const [k, v] of Object.entries(params)) form.append(k, typeof v === 'object' ? JSON.stringify(v) : String(v));
  for (const [k, f] of list) form.append(k, new Blob([fs.readFileSync(f.file)], { type: f.type === 'video' ? 'video/mp4' : 'image/jpeg' }), f.type === 'video' ? 'post.mp4' : 'post.jpg');
  return call(method, {}, { form, timeoutMs: list.some(([, f]) => f.type === 'video') ? 300000 : 90000 });
}
/** Пост целиком одним богатым сообщением: обложка или видео, заголовок, таблица, списки, вывод, остальные фото и кнопки. Telegram его не принял — фото или видео с подписью. */
async function sendPost(chatId, p, buttons) {
  const to = { chat_id: chatId, ...(buttons?.length ? { reply_markup: kb(buttons) } : {}) };
  const video = ch.leadVideo(p), files = {};
  // видео, присланное в Telegram, отправляем по его номеру: так проходят и большие
  const media = (id, i) => { const type = i.kind === 'video' ? 'video' : 'photo'; if (!i.fileId) files[id] = { file: i.file, type }; return { type, media: i.fileId || `attach://${id}`, ...(type === 'video' ? { ...(i.width ? { width: i.width, height: i.height } : {}), ...(i.seconds ? { duration: i.seconds } : {}), supports_streaming: true } : {}) }; };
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
  return video.fileId ? upload('sendVideo', { ...params, ...size, video: ref }, {}) : upload('sendVideo', { ...params, ...size }, { video: { file: video.file, type } });
}
ch.setPublisher(async (p) => (await sendPost(cfg().chatId, p, [ch.readerButtons(p)])).message_id);

// ---------- состояние: какое сообщение о каком посте, чего бот ждёт ----------
// last — свой пост, который владелец видел последним: правки к нему можно писать без ответа на сообщение
// draft — материал, который ещё собираем: { items, words, target, at }
const st = () => kvGet('channel_tg', { links: {}, await: null, offer: null, last: null, lastAt: 0, draft: null });
function setSt(fn) { const s = st(); fn(s); const keys = Object.keys(s.links); for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete s.links[k]; kvSet('channel_tg', s); }
const link = (m, id) => { if (m?.message_id) setSt((s) => { s.links[m.message_id] = id; }); return m; };

export function channelBotStatus() {
  const c = cfg(), bot = me?.username || c.botUsername || '';
  return { ...status, bot, bound: !!c.ownerChatId, ownerName: c.ownerName || '', link: bot ? `https://t.me/${bot}?start=${c.bindCode}` : '' };
}

const HELP = `📣 Я веду ваш канал об отелях.

Раз в неделю присылаю пачку постов. Под каждым кнопки:
✅ Одобрить - пост выйдет в свой день
✏️ Изменить - скажите словами или голосом, что поправить
🔁 Другой пост - та же рубрика, другой отель или тема
🖼 Другое фото - следующее фото или обложка без фото
✖️ Не надо

Без «Одобрить» в канал не уходит ничего.

📎 Пост из вашего материала. Пришлите текст, фото, видео, PDF, Word или голосовое и скажите, какой пост хотите. Я покажу готовый пост, поправлю по вашим словам и выпущу, когда нажмёте «Опубликовать сейчас».
Готовый текст начните со слова «Текст:», первая строка станет заголовком, слова я не поменяю.

/week - собрать пачку сейчас
/post - один пост на выбор
/queue - что и когда выйдет
/stop - остановить канал
/go - включить снова`;
const COMMANDS = [['week', 'Собрать пачку на неделю'], ['post', 'Один пост на выбор'], ['queue', 'Что и когда выйдет'], ['stop', 'Остановить канал'], ['go', 'Включить канал снова'], ['help', 'Что я умею']];

// ---------- черновик владельцу ----------
const ownButtons = (p, blocked) => { const v = ch.versionOf(p), day = ch.freeSlots(1)[0]; return [
  blocked ? null : [{ text: '📣 Опубликовать сейчас', callback_data: `P:${p.id}:${v}` }],
  blocked || !day ? null : [{ text: `📅 Поставить на ${ch.whenText(day).replace(/^среда/, 'среду').replace(/^пятница/, 'пятницу').replace(/^суббота/, 'субботу')}`, callback_data: `a:${p.id}:${v}` }],
  [{ text: '✏️ Изменить', callback_data: `e:${p.id}` }, { text: '🔁 Другой вариант', callback_data: `n:${p.id}` }],
  [ch.leadVideo(p) ? null : { text: '🖼 Другая обложка', callback_data: `f:${p.id}` }, ch.extraMedia(p).length ? { text: '➖ Без остальных фото', callback_data: `g:${p.id}` } : p.material.extras === false ? { text: '➕ Вернуть фото', callback_data: `g:${p.id}` } : null, { text: '✖️ Не надо', callback_data: `x:${p.id}` }].filter(Boolean),
]; };
const postButtons = (p, blocked) => (p.rubric === ch.OWN ? ownButtons(p, blocked) : [
  blocked ? null : [{ text: `✅ Одобрить${p.slot ? ` (${ch.whenText(p.slot).split(',')[0]})` : ''}`, callback_data: `a:${p.id}` }],
  [{ text: '✏️ Изменить', callback_data: `e:${p.id}` }, { text: '🔁 Другой пост', callback_data: `n:${p.id}` }],
  [{ text: '🖼 Другое фото', callback_data: `f:${p.id}` }, { text: '✖️ Не надо', callback_data: `x:${p.id}` }],
]);
/** Показать пост владельцу ровно так, как он выйдет, и отдельным сообщением — заметки и кнопки. */
async function showPost(id, head = '') {
  const p = ch.getPost(id);
  if (!p || !owner()) return;
  const note = ch.postNotes(p), own = p.rubric === ch.OWN;
  setSt((s) => { s.last = own ? id : null; s.lastAt = Date.now(); });
  if (ch.leadVideo(p) || (p.cover && fs.existsSync(p.cover))) link(await sendPost(owner(), p, [ch.readerButtons(p)]), id);
  else link(await send(ch.fullText(p)), id);
  const when = p.slot ? `📅 ${ch.whenText(p.slot)} (Москва)` : own ? 'Выйдет, только когда вы подтвердите.\n✏️ Что поправить? Просто напишите или скажите голосом.' : '📅 День выхода не выбран';
  link(await send([`${head}${ch.rubricLabel(p.rubric)}\n${when}`, note.text, p.error && `ℹ️ ${p.error}`].filter(Boolean).join('\n\n'), { buttons: postButtons(p, note.blocked) }), id);
}
/** Посты из пачки, которые ждут решения. Посты из материала владельца подтверждаются только по одному. */
const waiting = () => ch.comingPosts().filter((p) => p.status === 'pending' && p.rubric !== ch.OWN);

let batching = false, album = '';
/** Пачка на неделю владельцу. force — по его просьбе, даже если прошлая ещё не разобрана. */
export async function sendBatch({ auto = false } = {}) {
  if (batching) return { ok: false, error: 'пачка уже собирается' };
  if (auto && waiting().length) { await send(`🗓 Пора собирать новую пачку, но ${waiting().length} ${plural(waiting().length, 'пост ещё ждёт', 'поста ещё ждут', 'постов ещё ждут')} вашего решения. Новые не делаю, чтобы не копилось. /queue - посмотреть, /week - собрать всё равно.`); return { ok: true, ids: [] }; }
  batching = true;
  try {
    await send('🗓 Собираю посты на неделю. Присылаю по одному, на каждый уходит минута-две.');
    const r = await ch.makeBatch({ onPost: (id, i, n) => showPost(id, `${i} из ${n}. `) });
    if (r.problems.length) await send(`${r.ids.length ? 'Не всё получилось' : 'Новых постов нет'}:\n${r.problems.map((p) => `• ${p}`).join('\n')}`);
    const good = r.ids.filter((id) => !ch.postNotes(ch.getPost(id)).blocked);
    if (good.length > 1) await send(`Готово: ${r.ids.length}. Можно одобрить все сразу или разобрать по одному.`, { buttons: [[{ text: `✅ Одобрить все (${good.length})`, callback_data: `A:${r.ids[0]}-${r.ids.at(-1)}` }]] });
    return { ok: true, ids: r.ids, problems: r.problems };
  } finally { batching = false; }
}
/** Сделать пост и показать. */
async function newPost(o) {
  await call('sendChatAction', { chat_id: owner(), action: 'typing' }).catch(() => {});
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
  const { transcribeAny } = await import('../voice.mjs');
  const { buf } = await download(v.file_id, v.file_size);
  const file = path.join(DATA, 'channel', `voice-${Date.now()}.ogg`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  try {
    const t = await transcribeAny(file, v.mime_type || 'audio/ogg');
    if (!t.ok || !t.text) { await send(`🎤 Не смог разобрать голосовое${t.error ? ` (${t.error})` : ''}. Напишите, пожалуйста, текстом.`, { replyTo: m.message_id }); return ''; }
    const words = fixHaram(t.text);
    await send(`🎤 «${words}»`, { replyTo: m.message_id });
    return words;
  } finally { fs.rmSync(file, { force: true }); }
}

// ---------- пост из материала владельца ----------
const HOUR = 3600000;
let settleMs = 1500, gate = null, loading = 0;
/** Для проверок: сколько ждать остальные файлы альбома и слова к ним. */
export function setIntakeDelay(ms) { settleMs = ms; }
const NEW_POST = /^\s*(?:новый пост|(?:сделай|напиши|составь|собери)(?:те)?\s+(?:мне\s+)?(?:(?:новый|другой|ещ[её] один)\s+пост|пост\s+(?:про|о|об|из|для|на тему|по)(?!\p{L})))/iu;
const WAITS_FILE = /(?:из|по|в)\s+(?:эт(?:ого|ому|их|им|ом)\s+)?(?:файл|видео|ролик|фото|снимк|pdf|пдф|документ|материал)/iu;
/** «Да», «публикуй»: выпускаем только кнопкой под постом, чтобы не ошибиться постом. */
const YES = /^\s*(?:(?:да|ок(?:ей)?|хорошо|отлично|супер|спасибо|класс|подходит|годится|можно|пост|его|сейчас|(?:о)?публикуй(?:те)?|выпускай(?:те)?|подтверждаю|одобряю|👍)[\s,!.]*)+$/iu;
const ABOUT_POST = /пост|напиши|сделай|составь|расскаж|(?<!\p{L})(?:про|об|о)\s/iu;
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
  if (!gate) { let done; const wait = new Promise((r) => { done = r; }); gate = { wait, done }; }
  const g = gate;
  clearTimeout(g.timer);
  g.timer = setTimeout(async () => {
    if (loading) return;                                         // ещё качается: он и продолжит
    gate = null;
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
    if (d.items.length) { await send('📎 Добавляю к посту.'); const r = await ch.addMaterial(d.target, d.items); if (!r.ok) { dropFiles(d.items); return send(`⚠️ ${r.error}`); } }
    return d.words.length ? revise(d.target, d.words.join('\n')) : showPost(d.target);
  }
  const words = d.words.join('\n');
  if (!d.items.length) {
    if (WAITS_FILE.test(words) && words.length < 300) return send('📎 Понял. Теперь пришлите сам материал: файл, фото, видео или текст.');
    if (/https?:\/\/\S+/.test(words) && words.replace(/https?:\/\/\S+/g, '').trim().length < 40) { takeDraft(); return send('Ссылки я не открываю. Пришлите сам текст, фото, видео или файл и скажите, какой пост хотите.'); }
  } else if (!d.words.length) return send(`📎 Принял: ${d.items.map(itemLabel).join(', ')}.\n\nКакой пост сделать? Напишите или скажите голосом: о чём, для кого, на что сделать упор. Можно прислать ещё файлы.`, { buttons: DRAFT_KB });
  return makeFromDraft();
}
async function makeFromDraft() {
  const d = takeDraft();
  if (!d || !(d.items.length || d.words.length)) return send('Материала нет, пришлите его ещё раз.');
  await send(`✍️ Делаю пост${d.items.length ? ` из материала: ${d.items.map(itemLabel).join(', ')}` : ''}. Это минута-две.`);
  await call('sendChatAction', { chat_id: owner(), action: 'typing' }).catch(() => {});
  const r = await ch.makeOwn({ items: d.items, words: d.words });
  if (r.ok) return showPost(r.id);
  // материал не теряем: можно повторить одной кнопкой
  if (r.items?.length || d.words.length) setSt((s) => { s.draft ||= { items: r.items || [], words: d.words, target: 0, at: Date.now() }; });
  return send(`⚠️ Пост не получился: ${r.error}`, { buttons: [[{ text: '🔁 Попробовать ещё раз', callback_data: 'd:go' }, { text: '🗑 Убрать', callback_data: 'd:no' }]] });
}

export async function handleChannelUpdate(u) {
  if (u.my_chat_member) return onMyChat(u.my_chat_member);
  if (u.callback_query) return onCallback(u.callback_query);
  const m = u.message;
  if (!m?.chat || m.chat.type !== 'private') return;
  const chatId = String(m.chat.id), text = (m.text || '').trim();
  if (!owner()) {
    const code = /^\/start\s+(\S+)/.exec(text)?.[1];
    if (code && code === cfg().bindCode) {
      patchConfig({ tgChannel: { ownerChatId: chatId, ownerName: [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') } });
      await send(`Ассаламу алейкум${m.from?.first_name ? ', ' + m.from.first_name : ''}! Бот канала подключён.\n\n${HELP}`);
      if (!cfg().chatId) await send(CONNECT);
    } else if (/^\/start/.test(text)) await call('sendMessage', { chat_id: chatId, text: 'Чтобы подключиться, откройте ссылку из панели Вакиля: страница «Канал».' }).catch(() => {});
    return;
  }
  if (chatId !== owner()) {
    if (/^\/start/.test(text)) await call('sendMessage', { chat_id: chatId, text: 'Это служебный бот. Вопросы об отелях задавайте по кнопкам под постами канала.' }).catch(() => {});
    return;
  }
  try {
    const aw = st().await, replyId = m.reply_to_message ? st().links[m.reply_to_message.message_id] : null, target = replyId || aw?.id, goal = target ? ch.getPost(target) : null;
    const alien = !!m.forward_origin, caption = (m.caption || '').trim();   // пересланное — материал, а не просьба владельца
    const isPhoto = m.photo || (m.document && kindOfFile(m.document.file_name || '', m.document.mime_type) === 'photo');
    if (goal && goal.rubric !== ch.OWN && isPhoto) {
      if (m.media_group_id && album === m.media_group_id && !caption) return;     // из альбома берём первое фото, подпись стоит у него
      album = m.media_group_id || '';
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
      loading++;
      let item = null;
      try { item = await itemOf(m); } catch (e) { await send(`⚠️ ${itemLabel({ kind: 'doc', name: m.document?.file_name || 'без имени' })}: ${e.message}`, { replyTo: m.message_id }); } finally { loading--; }
      if (alien && caption) toDraft({ item: { kind: 'text', text: caption } });
      return item || (caption && !alien) ? toDraft({ item, words: alien ? '' : caption, target: goal?.id || 0 }) : st().draft ? settleSoon() : undefined;
    }
    let said = text;
    if (m.voice || m.audio) { loading++; try { said = await heard(m); } finally { loading--; } }
    if (!said) return gate ? settleSoon() : undefined;
    const cmd = /^\/(\w+)/.exec(said)?.[1];
    if (cmd) { setSt((s) => { s.await = null; }); return command(cmd); }
    if (alien) return toDraft({ item: { kind: 'text', text: said } });
    if (target) { setSt((s) => { s.await = null; }); return revise(target, said); }
    if (st().draft?.items.length || gate) return toDraft({ words: said });
    // правка к последнему своему посту: отвечать на сообщение не нужно. Длинный текст — уже новый материал
    const s0 = st(), ago = Date.now() - (s0.lastAt || 0), lastOwn = ago < 12 * HOUR ? ch.getPost(s0.last || 0) : null;
    if (lastOwn?.status === 'pending' && YES.test(said)) return send('Чтобы пост вышел, подтвердите кнопкой.', { buttons: ownButtons(lastOwn, ch.postNotes(lastOwn).blocked).slice(0, 2) });
    if (lastOwn?.status === 'approved' && ago < HOUR && !NEW_POST.test(said)) return send(`Пост «${lastOwn.title}» уже стоит в очереди. Чтобы поправить, сначала снимите его. Чтобы сделать новый, начните со слов «Новый пост».`, { buttons: [[{ text: '↩️ Снять', callback_data: `u:${lastOwn.id}` }]] });
    if (lastOwn?.status === 'pending' && !NEW_POST.test(said) && (said.length <= 500 || /^\s*текст\s*:/i.test(said))) return revise(lastOwn.id, said, `✏️ Правлю «${lastOwn.title}». Хотели новый пост - начните со слов «Новый пост».`);
    if (said.length < 25 && !ABOUT_POST.test(said) && !hotelFromText(said)) return send('Чтобы сделать пост, пришлите материал (текст, фото, видео, PDF) и скажите, чего хотите. Чтобы поправить пост, ответьте на него. Все команды: /help');
    return toDraft({ words: said });
  } catch (e) {
    log('Канал (Telegram):', e.message);
    await send(`⚠️ Не получилось: ${e.message}`).catch(() => {});
  }
}

async function command(cmd) {
  if (cmd === 'start' || cmd === 'help') { await send(HELP); if (!cfg().chatId) await send(CONNECT); return; }
  if (cmd === 'week') { sendBatch().then((r) => { if (!r.ok) return send(r.error); }).catch((e) => log('Канал, пачка:', e.message)); return; }
  if (cmd === 'post') return send('Какой пост сделать?', { buttons: Object.entries(ch.RUBRICS).map(([k, r]) => [{ text: r.label, callback_data: `r:${k}` }]) });
  if (cmd === 'queue') {
    const list = ch.comingPosts();
    if (!list.length) return send('Пока пусто. /week - собрать пачку на неделю.');
    return send(`${ch.paused() ? '⏸ Канал остановлен, ничего не выходит.\n\n' : ''}${list.map((p) => `${p.status === 'approved' ? '✅' : '⏳'} ${p.slot ? ch.whenText(p.slot) : 'без даты'}\n${p.title}`).join('\n\n')}\n\n✅ одобрен, ⏳ ждёт вас`,
      { buttons: list.slice(0, 8).map((p) => [{ text: `${p.status === 'approved' ? '✅' : '⏳'} ${p.title}`.slice(0, 60), callback_data: `s:${p.id}` }]) });
  }
  if (cmd === 'stop') { ch.setPaused(true); return send('⏸ Остановил. В канал ничего не выйдет, пока вы не нажмёте /go. Одобренные посты сохранены.'); }
  if (cmd === 'go') { ch.setPaused(false); const n = ch.comingPosts().find((p) => p.status === 'approved'); return send(`▶️ Канал снова работает.${n ? ` Ближайший пост: ${ch.whenText(n.slot)}.` : ' Одобренных постов нет.'}`); }
  return send('Не знаю такой команды. /help - что я умею.');
}

// ---------- кнопки ----------
async function onCallback(q) {
  const done = (text = '') => call('answerCallbackQuery', { callback_query_id: q.id, text: String(text).slice(0, 190) }).catch(() => {});
  if (String(q.from?.id) !== owner()) return done();
  const [kind, a, v] = String(q.data || '').split(':'), id = Number(a), msg = q.message?.message_id;
  const off = (rows = []) => call('editMessageReplyMarkup', { chat_id: owner(), message_id: msg, reply_markup: kb(rows) }).catch(() => {});
  try {
    if (kind === 'a') {
      const r = ch.approvePost(id, v);
      if (!r.ok) { await done('Не получилось'); await send(`⚠️ ${r.error[0].toUpperCase()}${r.error.slice(1)}`); return r.stale ? showPost(id) : undefined; }
      await done('Одобрено');
      return off([[{ text: `✅ Выйдет: ${ch.whenText(r.slot)}`, callback_data: `s:${id}` }], [{ text: '↩️ Снять', callback_data: `u:${id}` }]]);
    }
    if (kind === 'P') {
      await done('Публикую');
      const r = await ch.publishNow(id, v);
      if (!r.ok) { await send(`${r.retry ? '⏳' : '⚠️'} ${r.error[0].toUpperCase()}${r.error.slice(1)}`); return r.stale ? showPost(id) : r.retry ? off() : undefined; }
      await off([[{ text: '📣 Опубликован', url: r.link }]]);
      return send(`📣 Вышел пост «${ch.getPost(id).title}»\n${r.link}`);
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
      for (const p of waiting().filter((x) => x.id >= from && x.id <= to)) { const r = ch.approvePost(p.id); (r.ok ? ok : bad).push(r.ok ? `${ch.whenText(r.slot)}: ${p.title}` : `${p.title}: ${r.error}`); }
      await done(); await off();
      return send([ok.length && `✅ Одобрено:\n${ok.map((x) => `• ${x}`).join('\n')}`, bad.length && `⚠️ Не одобрено:\n${bad.map((x) => `• ${x}`).join('\n')}`].filter(Boolean).join('\n\n') || 'Одобрять нечего, эти посты вы уже разобрали.');
    }
    if (kind === 'u') { const r = ch.unapprovePost(id); await done(r.ok ? 'Снято' : r.error); if (r.ok) { await off(); await send('↩️ Снял с публикации. Пост ждёт вашего решения.'); return showPost(id); } return; }
    if (kind === 'e') { if (ch.getPost(id)?.status !== 'pending') return done('Этот пост уже нельзя править'); setSt((s) => { s.await = { id }; }); await done(); return send(`✏️ Что поправить? Напишите или скажите голосом. Можно прислать ${ch.getPost(id).rubric === ch.OWN ? 'ещё фото, видео или файл' : 'своё фото'}. Готовый текст - начните со слова «Текст:».`); }
    if (kind === 'n') { await done('Пишу другой'); const r = await ch.anotherPost(id); if (!r.ok) return send(`⚠️ Другой пост не получился: ${r.error}`); await off(); return showPost(r.id); }
    if (kind === 'f') { const r = await ch.nextPhoto(id); await done(r.ok ? 'Меняю' : ''); if (!r.ok) return send(`⚠️ ${r.error}`); await off(); return showPost(id); }
    if (kind === 'x') { const r = ch.skipPost(id); await done(r.ok ? 'Убрал' : r.error); return off(); }
    if (kind === 's') { await done(); const p = ch.getPost(id); if (!p || p.status === 'skipped') return send('Этого поста уже нет.'); if (p.status === 'pending') return showPost(id); link(await sendPost(owner(), p, [ch.readerButtons(p)]), id); return p.status === 'approved' ? send(`✅ Выйдет: ${ch.whenText(p.slot)}`, { buttons: [[{ text: '↩️ Снять', callback_data: `u:${id}` }]] }) : null; }
    if (kind === 'r') { await done('Пишу'); await off(); return newPost({ rubric: a }); }
    if (kind === 'c') {
      const o = st().offer;
      setSt((s) => { s.offer = null; });
      if (!o || String(o.chatId) !== a) return done('Предложение устарело');
      await done(); await off();
      const r = await connectChannel(o.chatId);
      return send(r.ok ? `✅ Канал «${r.title}» подключён. Сам ничего не публикую: только то, что вы одобрите.\n\n/week - собрать первую пачку.` : `⚠️ ${r.error}`);
    }
    if (kind === 'no') { setSt((s) => { s.offer = null; }); await done(); return off(); }
    return done();
  } catch (e) { log('Канал (Telegram):', e.message); await done('Ошибка'); await send(`⚠️ Не получилось: ${e.message}`).catch(() => {}); }
}

// ---------- события расписания ----------
async function onEvent({ type, post: p, message }) {
  if (!owner() || !p) return;
  if (type === 'published') return send(`📣 Вышел пост «${p.title}»\n${message}`);
  if (type === 'failed') { await send(`⚠️ Пост «${p.title}» не вышел: ${message}`); return p.status === 'pending' ? showPost(p.id) : null; }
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
    // подключаем только канал, куда бота добавил сам владелец, и только по его «да»
    if (id === String(cfg().chatId) || String(u.from?.id) !== owner()) return;
    setSt((s) => { s.offer = { chatId: id }; });
    await send(`Подключить канал «${u.chat.title}»?${cfg().chatId ? ` Сейчас подключён «${cfg().title}», он отключится.` : ''}`, { buttons: [[{ text: '✅ Да, подключить', callback_data: `c:${id}` }, { text: 'Нет', callback_data: 'no:0' }]] });
  } else if (id === String(cfg().chatId)) await send(`⚠️ У меня больше нет права публиковать в канале «${u.chat.title}». Посты не выйдут, пока вы не вернёте «Публикация сообщений».`);
}

// ---------- опрос Telegram ----------
async function loop(mine) {
  let backoff = 2000;
  while (!stopFlag && mine === startedToken) {
    try {
      abort = new AbortController();
      const ups = await call('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query', 'my_chat_member'] }, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(65000)]) });
      backoff = 2000;
      status = { state: 'connected', error: '' };
      for (const u of ups) { offset = u.update_id + 1; handleChannelUpdate(u).catch((e) => log('Канал (Telegram):', e.message)); }
    } catch (e) {
      if (stopFlag) break;
      if (e.code === 401) { status = { state: 'error', error: 'Неверный ключ бота' }; break; }
      if (e.code === 409) status = { state: 'error', error: 'Этот бот уже запущен в другом месте. Для канала нужен отдельный бот' };
      else if (e.name !== 'TimeoutError') status = { state: 'connecting', error: e.message };
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(60000, backoff * 2);
    }
  }
  if (mine === startedToken) running = false;
}
ch.onChannelEvent(onEvent);
export async function syncChannelBot() {
  const token = cfg().token;
  if (!token) { stopChannelBot(); status = { state: 'off', error: '' }; return; }
  if (token === config().telegram?.token || token === config().studio?.telegram?.token) { stopChannelBot(); status = { state: 'error', error: 'Этот бот уже занят в Вакиле. Для канала создайте отдельного бота в @BotFather' }; return; }
  if (running && startedToken === token) return;
  stopChannelBot();
  startedToken = token; offset = 0; me = null;
  try {
    me = await call('getMe');
    if (me.username && me.username !== cfg().botUsername) patchConfig({ tgChannel: { botUsername: me.username } });
    await call('setMyCommands', { commands: COMMANDS.map(([command, description]) => ({ command, description })) }).catch(() => {});
    await call('deleteWebhook', {}).catch(() => {});
  } catch (e) {
    status = { state: 'error', error: e.code === 401 || e.code === 404 ? 'Неверный ключ бота' : e.message };
    log('Канал (Telegram):', status.error);
    startedToken = '';
    return;
  }
  if (cfg().token !== token) return;         // пока подключались, ключ сменили
  stopFlag = false; running = true; status = { state: 'connected', error: '' };
  log('Канал: Telegram-бот подключён — @' + me.username);
  loop(token);
}
export function stopChannelBot() { stopFlag = true; startedToken = ''; try { abort?.abort(); } catch {} running = false; }
export function unbindChannelBot() { patchConfig({ tgChannel: { ownerChatId: '', ownerName: '', bindCode: crypto.randomBytes(5).toString('hex') } }); }

/** Из main.mjs, раз в минуту. */
export const tickChannel = () => ch.channelTick(Date.now(), { batch: async () => { sendBatch({ auto: true }).catch((e) => log('Канал, пачка:', e.message)); } });
export const recoverChannel = ch.recoverChannel;
