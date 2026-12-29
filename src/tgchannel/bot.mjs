// Бот Telegram-канала (отдельный от помощника и от Студии): раз в неделю присылает владельцу пачку постов,
// владелец одобряет, правит словами или голосом, меняет пост или фото. Он же публикует одобренное в канал.
// Читателям бот не отвечает и первым никому не пишет.
// Кроме владельца с ботом могут работать люди, которых он пригласил: готовят посты из своего материала.
// Каждый видит только свои посты. В канал их выпускает владелец, если не разрешил человеку выпускать самому.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { config, patchConfig, DATA, log } from '../config.mjs';
import { kvGet, kvSet, run } from '../db.mjs';
import { hotelFromText } from '../media.mjs';
import { plural } from '../calendar.mjs';
import * as ch from './posts.mjs';
import { TG_DOWNLOAD, materialFile, kindOfFile, itemLabel, dropFiles, fixHaram } from './material.mjs';
import { docProblem } from '../documents.mjs';

let api = null;
let running = false, abort = null, offset = 0, me = null, startedToken = '';
/** Номер подключения: старый опрос видит, что он уже не нынешний, и уходит. connecting — подключаемся прямо сейчас. */
let session = 0, connecting = null;
let status = { state: 'off', error: '' };
const cfg = () => ch.channelCfg();
const owner = () => String(cfg().ownerChatId || '');
// ---------- с кем сейчас разговор ----------
const talk = new AsyncLocalStorage();
/** Кому отвечаем. Вне разговора (расписание, панель) — владельцу. */
const chat = () => talk.getStore() || owner();
const as = (id, fn) => talk.run(String(id), fn);
const boss = () => chat() === owner();
export const channelPeople = () => cfg().people || [];
const person = (id) => channelPeople().find((p) => p.id === String(id)) || null;
const mayPublish = () => boss() || !!person(chat())?.publish;
export const personName = (id) => { const p = person(id); return p ? `${p.name || 'без имени'}${p.username ? ` (@${p.username})` : ''}` : 'доступ уже закрыт'; };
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
const stKey = (id = chat()) => (id === owner() ? 'channel_tg' : `channel_tg:${id}`);
const st = () => kvGet(stKey(), { links: {}, await: null, offer: null, last: null, lastAt: 0, draft: null });
function setSt(fn) { const s = st(); fn(s); const keys = Object.keys(s.links); for (const k of keys.slice(0, Math.max(0, keys.length - 300))) delete s.links[k]; kvSet(stKey(), s); }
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
/people - кто ещё готовит посты
/stop - остановить канал
/go - включить снова`;
const COMMANDS = [['week', 'Собрать пачку на неделю'], ['post', 'Один пост на выбор'], ['queue', 'Что и когда выйдет'], ['people', 'Кто ещё готовит посты'], ['stop', 'Остановить канал'], ['go', 'Включить канал снова'], ['help', 'Что я умею']];

const PERSON_COMMANDS = [['queue', 'Мои посты'], ['help', 'Что я умею']];
const personHelp = () => `📣 Здесь готовят посты для канала «${cfg().title || cfg().name}».

📎 Пришлите текст, фото, видео, PDF, Word или голосовое и скажите, какой пост хотите. Я покажу готовый пост. Что поправить - напишите или скажите голосом.

${mayPublish() ? 'Когда всё верно, нажмите «Опубликовать сейчас».' : 'Когда всё верно, нажмите «Отправить на подтверждение». В канал пост выпускает владелец, я напишу вам, когда он выйдет.'}

Цен и рекламы в канале нет, в пост они не попадут.
Готовый текст начните со слова «Текст:», слова я не поменяю.

/queue - мои посты`;

// ---------- черновик владельцу ----------
const ownButtons = (p, blocked) => { const v = ch.versionOf(p), day = ch.freeSlots(1)[0], pub = mayPublish(); return [
  blocked || pub || p.asked === v ? null : [{ text: '📨 Отправить на подтверждение', callback_data: `w:${p.id}:${v}` }],
  blocked || !pub ? null : [{ text: '📣 Опубликовать сейчас', callback_data: `P:${p.id}:${v}` }],
  blocked || !pub || !day ? null : [{ text: `📅 Поставить на ${ch.whenText(day).replace(/^среда/, 'среду').replace(/^пятница/, 'пятницу').replace(/^суббота/, 'субботу')}`, callback_data: `a:${p.id}:${v}` }],
  [{ text: '✏️ Изменить', callback_data: `e:${p.id}` }, { text: '🔁 Другой вариант', callback_data: `n:${p.id}` }],
  [ch.leadVideo(p) ? null : { text: '🖼 Другая обложка', callback_data: `f:${p.id}` }, ch.extraMedia(p).length ? { text: '➖ Без остальных фото', callback_data: `g:${p.id}` } : p.material.extras === false ? { text: '➕ Вернуть фото', callback_data: `g:${p.id}` } : null, { text: '✖️ Не надо', callback_data: `x:${p.id}` }].filter(Boolean),
]; };
const postButtons = (p, blocked) => (p.rubric === ch.OWN ? ownButtons(p, blocked) : [
  blocked ? null : [{ text: `✅ Одобрить${p.slot ? ` (${ch.whenText(p.slot).split(',')[0]})` : ''}`, callback_data: `a:${p.id}` }],
  [{ text: '✏️ Изменить', callback_data: `e:${p.id}` }, { text: '🔁 Другой пост', callback_data: `n:${p.id}` }],
  [{ text: '🖼 Другое фото', callback_data: `f:${p.id}` }, { text: '✖️ Не надо', callback_data: `x:${p.id}` }],
]);
/** Показать пост ровно так, как он выйдет, и отдельным сообщением — заметки и кнопки. focus: false — пост пришёл сам, следующие слова владельца не о нём. */
async function showPost(id, head = '', { focus = true } = {}) {
  const p = ch.getPost(id);
  if (!p || !chat()) return;
  const note = ch.postNotes(p), own = p.rubric === ch.OWN;
  if (focus) setSt((s) => { s.last = own ? id : null; s.lastAt = Date.now(); });
  if (ch.leadVideo(p) || (p.cover && fs.existsSync(p.cover))) link(await sendPost(chat(), p, [ch.readerButtons(p)]), id);
  else link(await send(ch.fullText(p)), id);
  const when = p.slot ? `📅 ${ch.whenText(p.slot)} (Москва)` : own ? `${mayPublish() ? 'Выйдет, только когда вы подтвердите.' : p.asked === ch.versionOf(p) ? '⏳ Пост у владельца на подтверждении.' : 'Всё верно? Отправьте пост на подтверждение.'}\n${focus ? '✏️ Что поправить? Просто напишите или скажите голосом.' : '✏️ Поправить: кнопка «Изменить» или ответ на это сообщение.'}` : '📅 День выхода не выбран';
  link(await send([`${head}${p.author && boss() ? `Готовит: ${personName(p.author)}` : ch.rubricLabel(p.rubric)}\n${when}`, note.text, p.error && `ℹ️ ${p.error}`].filter(Boolean).join('\n\n'), { buttons: postButtons(p, note.blocked) }), id);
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
  const { transcribeAny } = await import('../voice.mjs');
  const { buf } = await download(v.file_id, v.file_size);
  const file = path.join(DATA, 'channel', `voice-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.ogg`);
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
let settleMs = 1500;
/** Что ещё идёт в этом разговоре: gate — ждём остальные файлы, loading — сколько качается. У каждого человека своё. */
const boxes = new Map();
const box = () => { const id = chat(); if (!boxes.has(id)) boxes.set(id, { gate: null, loading: 0 }); return boxes.get(id); };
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
/** Сколько постов в сутки может сделать приглашённый человек: лимит ИИ общий с ответами клиентам. */
const PERSON_DAILY = 10;
async function makeFromDraft() {
  if (!boss() && ch.madeToday(chat()) >= PERSON_DAILY) { const d = takeDraft(); if (d) dropFiles(d.items); return send(`За сутки можно сделать ${PERSON_DAILY} постов, на сегодня всё. Завтра пришлите материал ещё раз.`); }
  const d = takeDraft();
  if (!d || !(d.items.length || d.words.length)) return send('Материала нет, пришлите его ещё раз.');
  await send(`✍️ Делаю пост${d.items.length ? ` из материала: ${d.items.map(itemLabel).join(', ')}` : ''}. Это минута-две.`);
  await call('sendChatAction', { chat_id: chat(), action: 'typing' }).catch(() => {});
  const r = await ch.makeOwn({ items: d.items, words: d.words, author: boss() ? '' : chat() });
  if (r.ok) return showPost(r.id);
  // материал не теряем: можно повторить одной кнопкой
  if (r.items?.length || d.words.length) setSt((s) => { s.draft ||= { items: r.items || [], words: d.words, target: 0, at: Date.now() }; });
  return send(`⚠️ Пост не получился: ${r.error}`, { buttons: [[{ text: '🔁 Попробовать ещё раз', callback_data: 'd:go' }, { text: '🗑 Убрать', callback_data: 'd:no' }]] });
}

// ---------- люди, которым доступен бот ----------
const INVITE_DAYS = 3;
const invites = () => kvGet('channel_invites', []).filter((i) => i.until > Date.now());
/** Ссылка-приглашение: на одного человека, на три дня. */
export function invitePerson() {
  const bot = me?.username || cfg().botUsername;
  if (!bot || !owner()) return { ok: false, error: 'сначала подключите бота (панель → Канал)' };
  const code = `p-${crypto.randomBytes(9).toString('hex')}`;
  kvSet('channel_invites', [...invites(), { code, until: Date.now() + INVITE_DAYS * 24 * HOUR }].slice(-20));
  return { ok: true, link: `https://t.me/${bot}?start=${code}`, days: INVITE_DAYS };
}
function joinByInvite(code, from) {
  const list = invites(), id = String(from.id);
  if (!list.some((i) => i.code === code)) return false;
  kvSet('channel_invites', list.filter((i) => i.code !== code));          // второй раз ссылка не сработает
  patchConfig({ tgChannel: { people: [...channelPeople().filter((p) => p.id !== id), { id, name: [from.first_name, from.last_name].filter(Boolean).join(' ').slice(0, 60), username: from.username || '', publish: false }] } });
  return true;
}
export function setPersonPublish(id, on) {
  if (!person(id)) return { ok: false, error: 'доступ этого человека уже закрыт' };
  patchConfig({ tgChannel: { people: channelPeople().map((p) => (p.id === String(id) ? { ...p, publish: !!on } : p)) } });
  return { ok: true };
}
/** Закрыть доступ. Готовые посты человека остаются владельцу, недособранный материал удаляется. */
export function removePerson(id) {
  if (!person(id)) return { ok: false, error: 'доступ этого человека уже закрыт' };
  patchConfig({ tgChannel: { people: channelPeople().filter((p) => p.id !== String(id)) } });
  const key = `channel_tg:${id}`, d = kvGet(key, null)?.draft;
  if (d) dropFiles(d.items);
  run('DELETE FROM kv WHERE key = ?', key);
  return { ok: true };
}
/** Сказать тому, кто готовил пост, что с ним стало. Сам нажал — не повторяем. */
export async function tellAuthor(id, what, extra = '') {
  const p = ch.getPost(id);
  if (!p?.author || p.author === chat() || !person(p.author)) return;
  const text = { published: `📣 Ваш пост «${p.title}» вышел в канале.${extra ? `\n${extra}` : ''}`, approved: `✅ Ваш пост «${p.title}» подтверждён. Выйдет: ${extra}`, unapproved: `↩️ Пост «${p.title}» владелец пока снял с публикации.`, skipped: `✖️ Пост «${p.title}» владелец решил не выпускать.` }[what];
  await as(p.author, () => send(text)).catch((e) => log('Канал (Telegram):', e.message));
}
/** Владельцу — о том, что человек с правом выпуска сделал сам. */
const tellOwner = async (text, buttons = null) => { if (!boss()) await as(owner(), () => send(text, { buttons })).catch((e) => log('Канал (Telegram):', e.message)); };
const personButtons = (p) => [[p.publish ? { text: '🔒 Только готовить посты', callback_data: `pn:${p.id}` } : { text: '📣 Разрешить выпускать самому', callback_data: `py:${p.id}` }], [{ text: '🗑 Закрыть доступ', callback_data: `pd:${p.id}` }]];
const personRight = (p) => (p.publish ? 'Готовит посты и выпускает свои без вас.' : 'Готовит посты, в канал их выпускаете вы.');
function sendPeople() {
  const list = channelPeople();
  return send(list.length ? '👥 Кто ещё готовит посты. Нажмите на имя, чтобы изменить права или закрыть доступ.' : '👥 Пока с ботом работаете только вы.\n\nПригласите человека: он сможет присылать материал и готовить посты. В канал их выпускаете вы.',
    { buttons: [...list.slice(0, 30).map((p) => [{ text: `${p.publish ? '📣' : '👤'} ${personName(p.id)}`.slice(0, 60), callback_data: `p:${p.id}` }]), [{ text: '➕ Пригласить человека', callback_data: 'i:0' }]] });
}

/** Что можно приглашённому: только свои посты, а выпуск — если владелец разрешил. Одобренный владельцем пост без этого права не трогает. */
const PERSON_KEYS = new Set(['w', 'e', 'n', 'f', 'g', 'x', 's']), PUBLISH_KEYS = new Set(['P', 'a', 'u']);
function allowed(kind, id) {
  if (boss() || kind === 'd') return true;
  const p = ch.getPost(id);
  if (p?.author !== chat() || !(PERSON_KEYS.has(kind) || (PUBLISH_KEYS.has(kind) && mayPublish()))) return false;
  return kind === 's' || mayPublish() || p.status === 'pending';
}

export async function handleChannelUpdate(u) {
  if (u.my_chat_member) return onMyChat(u.my_chat_member);
  if (u.callback_query) { const from = String(u.callback_query.from?.id || ''); return from && (from === owner() || person(from)) ? as(from, () => onCallback(u.callback_query)) : call('answerCallbackQuery', { callback_query_id: u.callback_query.id }).catch(() => {}); }
  const m = u.message;
  if (!m?.chat || m.chat.type !== 'private') return;
  const chatId = String(m.chat.id), text = (m.text || '').trim();
  if (!owner()) {
    const code = /^\/start\s+(\S+)/.exec(text)?.[1];
    if (code && code === cfg().bindCode) {
      patchConfig({ tgChannel: { ownerChatId: chatId, ownerName: [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') } });
      await send(`Ассаламу алейкум${m.from?.first_name ? ', ' + m.from.first_name : ''}! Бот канала подключён.\n\n${HELP}`);
      if (!cfg().chatId) await send(CONNECT);
      await setMenu();
    } else if (/^\/start/.test(text)) await call('sendMessage', { chat_id: chatId, text: 'Чтобы подключиться, откройте ссылку из панели Вакиля: страница «Канал».' }).catch(() => {});
    return;
  }
  if (chatId !== owner() && !person(chatId)) {
    const code = /^\/start\s+(p-[0-9a-f]{18})$/.exec(text)?.[1];
    if (code && joinByInvite(code, { ...m.from, id: chatId })) {
      await as(chatId, () => send(`Ассаламу алейкум${m.from?.first_name ? ', ' + m.from.first_name : ''}!\n\n${personHelp()}`));
      const p = person(chatId);
      await as(owner(), () => send(`👤 К боту подключился новый человек: ${personName(p.id)}.\n${personRight(p)}`, { buttons: personButtons(p) }));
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
    if (alien) return toDraft({ item: { kind: 'text', text: said } });
    if (target) { setSt((s) => { s.await = null; }); return revise(target, said); }
    if (st().draft?.items.length || b.gate) return toDraft({ words: said });
    // правка к последнему своему посту: отвечать на сообщение не нужно. Длинный текст — уже новый материал
    const s0 = st(), ago = Date.now() - (s0.lastAt || 0), lastOwn = ago < 12 * HOUR ? ch.getPost(s0.last || 0) : null;
    if (lastOwn?.status === 'pending' && YES.test(said)) return send(mayPublish() ? 'Чтобы пост вышел, подтвердите кнопкой.' : lastOwn.asked === ch.versionOf(lastOwn) ? 'Пост уже у владельца. Напишу, когда он решит.' : 'Чтобы отправить пост владельцу, нажмите кнопку.', { buttons: ownButtons(lastOwn, ch.postNotes(lastOwn).blocked).slice(0, 3) });
    if (lastOwn?.status === 'approved' && ago < HOUR && !NEW_POST.test(said) && !mayPublish()) return send(`Пост «${lastOwn.title}» владелец уже подтвердил, правит его теперь только он. Чтобы сделать новый, начните со слов «Новый пост».`);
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
  if (!boss()) {
    if (cmd === 'start' || cmd === 'help') return send(personHelp());
    if (cmd !== 'queue') return send('Эта команда только для владельца. /help - что можно вам.');
  }
  if (cmd === 'people') return sendPeople();
  if (cmd === 'start' || cmd === 'help') { await send(HELP); if (!cfg().chatId) await send(CONNECT); return; }
  if (cmd === 'week') { sendBatch().then((r) => { if (!r.ok) return send(r.error); }).catch((e) => log('Канал, пачка:', e.message)); return; }
  if (cmd === 'post') return send('Какой пост сделать?', { buttons: Object.entries(ch.RUBRICS).map(([k, r]) => [{ text: r.label, callback_data: `r:${k}` }]) });
  if (cmd === 'queue') {
    const list = ch.comingPosts().filter((p) => boss() || p.author === chat());
    if (!list.length) return send(boss() ? 'Пока пусто. /week - собрать пачку на неделю.' : 'Пока пусто. Пришлите материал и скажите, какой пост хотите.');
    return send(`${ch.paused() ? '⏸ Канал остановлен, ничего не выходит.\n\n' : ''}${list.map((p) => `${p.status === 'approved' ? '✅' : '⏳'} ${p.slot ? ch.whenText(p.slot) : 'без даты'}\n${p.title}${p.author && boss() ? `\nГотовит: ${personName(p.author)}` : ''}`).join('\n\n')}\n\n✅ одобрен, ⏳ ${boss() ? 'ждёт вас' : 'ещё не подтверждён'}`,
      { buttons: list.slice(0, 8).map((p) => [{ text: `${p.status === 'approved' ? '✅' : '⏳'} ${p.title}`.slice(0, 60), callback_data: `s:${p.id}` }]) });
  }
  if (cmd === 'stop') { ch.setPaused(true); return send('⏸ Остановил. В канал ничего не выйдет, пока вы не нажмёте /go. Одобренные посты сохранены.'); }
  if (cmd === 'go') { ch.setPaused(false); const n = ch.comingPosts().find((p) => p.status === 'approved'); return send(`▶️ Канал снова работает.${n ? ` Ближайший пост: ${ch.whenText(n.slot)}.` : ' Одобренных постов нет.'}`); }
  return send('Не знаю такой команды. /help - что я умею.');
}

// ---------- кнопки ----------
async function onCallback(q) {
  const done = (text = '') => call('answerCallbackQuery', { callback_query_id: q.id, text: String(text).slice(0, 190) }).catch(() => {});
  const [kind, a, v] = String(q.data || '').split(':'), id = Number(a), msg = q.message?.message_id;
  if (!allowed(kind, id)) return done(ch.getPost(id)?.author === chat() ? 'Это решает владелец' : 'Недоступно');
  const off = (rows = []) => call('editMessageReplyMarkup', { chat_id: chat(), message_id: msg, reply_markup: kb(rows) }).catch(() => {});
  try {
    if (kind === 'a') {
      const r = ch.approvePost(id, v);
      if (!r.ok) { await done('Не получилось'); await send(`⚠️ ${r.error[0].toUpperCase()}${r.error.slice(1)}`); return r.stale ? showPost(id) : undefined; }
      await done('Одобрено');
      await tellAuthor(id, 'approved', ch.whenText(r.slot));
      await tellOwner(`📅 ${personName(chat())}: пост «${ch.getPost(id).title}» выйдет ${ch.whenText(r.slot)}`, [[{ text: 'Посмотреть', callback_data: `s:${id}` }, { text: '↩️ Снять', callback_data: `u:${id}` }]]);
      return off([[{ text: `✅ Выйдет: ${ch.whenText(r.slot)}`, callback_data: `s:${id}` }], [{ text: '↩️ Снять', callback_data: `u:${id}` }]]);
    }
    if (kind === 'P') {
      await done('Публикую');
      const r = await ch.publishNow(id, v);
      if (!r.ok) { await send(`${r.retry ? '⏳' : '⚠️'} ${r.error[0].toUpperCase()}${r.error.slice(1)}`); return r.stale ? showPost(id) : r.retry ? off() : undefined; }
      await off([[{ text: '📣 Опубликован', url: r.link }]]);
      await tellAuthor(id, 'published', r.link);
      await tellOwner(`📣 ${personName(chat())}: вышел пост «${ch.getPost(id).title}»\n${r.link}`);
      return send(`📣 Вышел пост «${ch.getPost(id).title}»\n${r.link}`);
    }
    if (kind === 'w') {
      const r = ch.submitPost(id, v);
      if (!r.ok) { await done('Не получилось'); await send(`⚠️ ${r.error[0].toUpperCase()}${r.error.slice(1)}`); return r.stale ? showPost(id) : undefined; }
      await done('Отправляю');
      // не дошло до владельца — считаем, что не отправляли
      try { await as(owner(), () => showPost(id, '📨 Пост на подтверждение. ', { focus: false })); } catch (e) { ch.unsubmitPost(id); throw e; }
      await off([[{ text: '⏳ Отправлен на подтверждение', callback_data: `s:${id}` }]]);
      return send('📨 Отправил владельцу. Напишу, когда он решит.');
    }
    if (kind === 'i') {
      await done();
      const r = invitePerson();
      if (!r.ok) return send(`⚠️ ${r.error[0].toUpperCase()}${r.error.slice(1)}`);
      await send(`Перешлите человеку следующее сообщение. Ссылка на одного, действует ${r.days} ${plural(r.days, 'день', 'дня', 'дней')}. Когда он подключится, я вам напишу.`);
      return send(`Приглашение готовить посты для канала «${cfg().title || cfg().name}».\nОткройте ссылку и нажмите Start: ${r.link}`);
    }
    if (kind === 'p') { const p = person(a); await done(p ? '' : 'Доступ уже закрыт'); return p ? send(`👤 ${personName(a)}\n${personRight(p)}`, { buttons: personButtons(p) }) : off(); }
    if (kind === 'py' || kind === 'pn') {
      const r = setPersonPublish(a, kind === 'py'), p = person(a);
      await done(r.ok ? 'Готово' : 'Доступ уже закрыт');
      if (!r.ok) return off();
      await off(personButtons(p));
      await as(a, () => send(p.publish ? '📣 Теперь вы можете выпускать свои посты сами.' : 'Теперь ваши посты выпускает владелец. Готовый пост отправляйте кнопкой «Отправить на подтверждение».')).catch(() => {});
      return send(`${personName(a)}. ${personRight(p)}`);
    }
    if (kind === 'pd') { const name = personName(a), r = removePerson(a); await done(r.ok ? 'Доступ закрыт' : 'Доступ уже закрыт'); await off(); return r.ok ? send(`🗑 Доступ закрыт: ${name}. Готовые посты остались у вас.`) : undefined; }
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
    if (kind === 'u') { const r = ch.unapprovePost(id); await done(r.ok ? 'Снято' : r.error); if (r.ok) { await tellAuthor(id, 'unapproved'); await off(); await send('↩️ Снял с публикации. Пост ждёт вашего решения.'); return showPost(id); } return; }
    if (kind === 'e') { if (ch.getPost(id)?.status !== 'pending') return done('Этот пост уже нельзя править'); setSt((s) => { s.await = { id }; }); await done(); return send(`✏️ Что поправить? Напишите или скажите голосом. Можно прислать ${ch.getPost(id).rubric === ch.OWN ? 'ещё фото, видео или файл' : 'своё фото'}. Готовый текст - начните со слова «Текст:».`); }
    if (kind === 'n') { await done('Пишу другой'); const r = await ch.anotherPost(id); if (!r.ok) return send(`⚠️ Другой пост не получился: ${r.error}`); await off(); return showPost(r.id); }
    if (kind === 'f') { const r = await ch.nextPhoto(id); await done(r.ok ? 'Меняю' : ''); if (!r.ok) return send(`⚠️ ${r.error}`); await off(); return showPost(id); }
    if (kind === 'x') { const r = ch.skipPost(id); await done(r.ok ? 'Убрал' : r.error); if (r.ok) await tellAuthor(id, 'skipped'); return off(); }
    if (kind === 's') { await done(); const p = ch.getPost(id); if (!p || p.status === 'skipped') return send('Этого поста уже нет.'); if (p.status === 'pending') return showPost(id); link(await sendPost(chat(), p, [ch.readerButtons(p)]), id); return p.status === 'approved' ? send(`✅ Выйдет: ${ch.whenText(p.slot)}`, { buttons: mayPublish() ? [[{ text: '↩️ Снять', callback_data: `u:${id}` }]] : null }) : null; }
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
  if (type === 'published') { await send(`📣 Вышел пост «${p.title}»\n${message}`); return tellAuthor(p.id, 'published', message); }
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
ch.onChannelEvent((e) => as(owner(), () => onEvent(e)));
/** Меню команд: у владельца полное, у остальных — только их посты. */
const setMenu = async () => {
  const menu = (list) => list.map(([command, description]) => ({ command, description }));
  await call('setMyCommands', { commands: menu(PERSON_COMMANDS) }).catch(() => {});
  if (owner()) await call('setMyCommands', { commands: menu(COMMANDS), scope: { type: 'chat', chat_id: owner() } }).catch(() => {});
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
    status = { state: 'error', error: e.code === 401 || e.code === 404 ? 'Неверный ключ бота' : e.message };
    log('Канал (Telegram):', status.error);
    startedToken = '';
    return;
  }
  if (mine !== session) return;
  running = true; status = { state: 'connected', error: '' };
  log('Канал: Telegram-бот подключён — @' + me.username);
  loop(mine);
}
export function stopChannelBot() { session++; connecting = null; startedToken = ''; try { abort?.abort(); } catch {} running = false; }
export function unbindChannelBot() { patchConfig({ tgChannel: { ownerChatId: '', ownerName: '', bindCode: crypto.randomBytes(5).toString('hex') } }); }

/** Из main.mjs, раз в минуту. */
export const tickChannel = () => ch.channelTick(Date.now(), { batch: async () => { sendBatch({ auto: true }).catch((e) => log('Канал, пачка:', e.message)); } });
export const recoverChannel = ch.recoverChannel;
