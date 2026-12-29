// Telegram-бот Студии (отдельный от помощника Вакиля, чтобы ролики не смешивались с уведомлениями о клиентах).
// Владелец присылает видео, фото, текст и голосовые → «🎬 Собрать» → готовый ролик приходит сюда с кнопками:
// опубликовать, в очередь, изменить (написать или сказать, что поменять), другой голос, текст поста.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, patchConfig, paths, log } from '../config.mjs';
import { kvGet, kvSet } from '../db.mjs';
import * as studio from './index.mjs';
import { voiceCfg } from './tts.mjs';
import { checkPublishing } from './instagram.mjs';

let api = null;
let running = false, abort = null, offset = 0, me = null;
/** Номер подключения: старый опрос видит, что он уже не нынешний, и уходит. connecting — подключаемся прямо сейчас. */
let session = 0, connecting = null;
let retryMs = 2000;             // через сколько пробовать снова, если Telegram не ответил на подключение
let status = { state: 'off', error: '' };
const cfgT = () => config().studio?.telegram || {};
const owner = () => String(cfgT().ownerChatId || '');
/** Для проверок: подменить Telegram. ('download', {file_path}) должен вернуть Buffer. */
export function setStudioTelegramApi(fn) { api = fn; }

async function call(method, params = {}, { form = null, timeoutMs = 30000, signal } = {}) {
  if (api) return api(method, params, form);
  const r = await fetch(`https://api.telegram.org/bot${cfgT().token}/${method}`, form
    ? { method: 'POST', body: form, signal: signal || AbortSignal.timeout(timeoutMs) }
    : { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params), signal: signal || AbortSignal.timeout(timeoutMs) });
  const j = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
  if (!j.ok) { const e = new Error(j.description || 'Telegram error'); e.code = j.error_code; throw e; }
  return j.result;
}
const kb = (rows) => ({ inline_keyboard: rows.filter((r) => r && r.length) });

async function send(text, { buttons = null, replyTo = null } = {}) {
  if (!owner()) return null;
  return call('sendMessage', { chat_id: owner(), text: String(text).slice(0, 4000), disable_web_page_preview: true, ...(replyTo ? { reply_parameters: { message_id: replyTo, allow_sending_without_reply: true } } : {}), ...(buttons ? { reply_markup: kb(buttons) } : {}) });
}
async function edit(msgId, text, buttons = null) {
  return call('editMessageText', { chat_id: owner(), message_id: msgId, text: String(text).slice(0, 4000), disable_web_page_preview: true, ...(buttons ? { reply_markup: kb(buttons) } : {}) });
}
const del = (msgId) => (msgId ? call('deleteMessage', { chat_id: owner(), message_id: msgId }).catch(() => {}) : Promise.resolve());
async function sendFile(method, field, file, caption, buttons) {
  const fd = new FormData();
  fd.append('chat_id', owner());
  if (caption) fd.append('caption', String(caption).slice(0, 1024));
  if (buttons) fd.append('reply_markup', JSON.stringify(kb(buttons)));
  if (method === 'sendVideo') { fd.append('supports_streaming', 'true'); fd.append('width', '1080'); fd.append('height', '1920'); }
  fd.append(field, new Blob([fs.readFileSync(file)]), path.basename(file));
  if (api) return api(method, { file, caption, buttons }, fd);
  return call(method, {}, { form: fd, timeoutMs: 300000 });
}

// ---------- состояние: какое сообщение о каком ролике, чего бот ждёт ----------
const st = () => kvGet('studio_tg', { links: {}, progress: {}, statusMsg: 0, await: null });
function setSt(fn) { const s = st(); fn(s); const keys = Object.keys(s.links); if (keys.length > 500) for (const k of keys.slice(0, keys.length - 500)) delete s.links[k]; kvSet('studio_tg', s); return s; }
const linkMsg = (msgId, projectId) => setSt((s) => { s.links[msgId] = projectId; });

export function studioBotStatus() {
  const c = cfgT();
  return { ...status, bot: me?.username || c.botUsername || '', bound: !!c.ownerChatId, ownerName: c.ownerName || '', link: (me?.username || c.botUsername) ? `https://t.me/${me?.username || c.botUsername}?start=${c.bindCode}` : '' };
}

const HELP = `🎬 Я Студия: делаю ролики для Instagram из ваших видео и фото — с озвучкой и субтитрами.

Как сделать ролик:
1) Пришлите видео и фото (можно альбомом). Видео лучше обычным видео, не файлом: Telegram даёт боту скачать файл только до 20 МБ.
2) Напишите или скажите голосом, о чём ролик: «отель Swissôtel, вид на Каабу, цена от 1450, акцент на семьи».
3) Нажмите «🎬 Собрать ролик» — через 2–5 минут пришлю готовое видео.
4) Под роликом: ✅ опубликовать, 🕐 в очередь, ✏️ изменить («короче», «другой заголовок», «больше про завтрак»), 🎙 другой голос, 📝 текст поста.

Команды:
/new — начать новый ролик
/go — собрать ролик из присланного
/list — последние ролики
/queue — очередь публикаций
/voice — выбрать голос
/help — что я умею`;
const COMMANDS = [['new', 'Новый ролик'], ['go', 'Собрать ролик'], ['list', 'Последние ролики'], ['queue', 'Очередь публикаций'], ['voice', 'Выбрать голос'], ['help', 'Что я умею']];

// ---------- черновик: сводка в одном сообщении (старое удаляем, новое — внизу) ----------
const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
function draftText(p) {
  const v = p.assets.filter((a) => a.kind === 'video'), f = p.assets.filter((a) => a.kind === 'image');
  const items = [f.length ? `${f.length} фото` : '', v.length ? `${v.length} видео (${fmtDur(v.reduce((s, a) => s + a.duration, 0))})` : ''].filter(Boolean).join(', ');
  const task = [p.prompt, ...p.notes].filter(Boolean).join(' · ');
  return `📎 Ролик #${p.id}: ${items || 'пока нет материалов'}\n📝 ${task ? `Задание: «${task.slice(0, 600)}»` : 'Задание: пока нет — напишите или скажите голосом, о чём ролик (можно и без него)'}\n\n${p.assets.length ? 'Пришлите ещё или нажмите «Собрать».' : 'Пришлите видео и фото.'}`;
}
let draftTimer = null;
function refreshDraft(delay = 1200) {
  clearTimeout(draftTimer);
  draftTimer = setTimeout(async () => {
    const p = studio.currentDraft('telegram');
    if (!p) return;
    const s = st();
    await del(s.statusMsg);
    const m = await send(draftText(p), { buttons: [[{ text: '🎬 Собрать ролик', callback_data: `b:${p.id}` }], [{ text: '🗑 Начать заново', callback_data: `x:${p.id}` }]] }).catch(() => null);
    if (m) setSt((x) => { x.statusMsg = m.message_id; });
  }, delay);
}
function draft() { return studio.currentDraft('telegram') || studio.createProject({ via: 'telegram' }); }

// ---------- входящие ----------
async function download(fileId, fileSize) {
  if ((fileSize || 0) > 20 * 1024 * 1024) throw Object.assign(new Error('big'), { big: true });
  const f = await call('getFile', { file_id: fileId });
  let buf;
  if (api) buf = await api('download', { file_path: f.file_path });
  else {
    const r = await fetch(`https://api.telegram.org/file/bot${cfgT().token}/${f.file_path}`, { signal: AbortSignal.timeout(300000) });
    if (!r.ok) throw new Error('не скачалось');
    buf = Buffer.from(await r.arrayBuffer());
  }
  const dir = path.join(paths.studio, 'incoming');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}${path.extname(f.file_path || '') || ''}`);
  fs.writeFileSync(file, buf);
  return { file, name: path.basename(f.file_path || file) };
}

function mediaOf(m) {
  if (m.photo) { const ph = m.photo[m.photo.length - 1]; return { id: ph.file_id, size: ph.file_size, name: 'photo.jpg' }; }
  if (m.video) return { id: m.video.file_id, size: m.video.file_size, name: m.video.file_name || 'video.mp4' };
  if (m.animation) return { id: m.animation.file_id, size: m.animation.file_size, name: m.animation.file_name || 'clip.mp4' };
  if (m.document && /^(image|video)\//.test(m.document.mime_type || '')) return { id: m.document.file_id, size: m.document.file_size, name: m.document.file_name || 'file' };
  return null;
}

const BUILD_WORDS = /^(собирай|собери|монтируй|смонтируй|готово|поехали|делай|го)[.!]*$/i;

export async function handleStudioUpdate(u) {
  if (u.callback_query) return onCallback(u.callback_query);
  const m = u.message;
  if (!m?.chat) return;
  const chatId = String(m.chat.id);
  if (!owner()) {
    const code = /^\/start\s+(\S+)/.exec(m.text || '')?.[1];
    if (code && code === cfgT().bindCode && m.chat.type === 'private') {
      patchConfig({ studio: { telegram: { ownerChatId: chatId, ownerName: [m.from?.first_name, m.from?.last_name].filter(Boolean).join(' ') } } });
      await send(`Ассаламу алейкум${m.from?.first_name ? ', ' + m.from.first_name : ''}! Студия подключена.\n\n${HELP}`);
      return;
    }
    if (/^\/start/.test(m.text || '')) await call('sendMessage', { chat_id: chatId, text: 'Чтобы подключиться, откройте ссылку из панели Вакиля: Студия → Telegram-бот Студии.' }).catch(() => {});
    return;
  }
  if (chatId !== owner()) {
    if (/^\/start/.test(m.text || '')) await call('sendMessage', { chat_id: chatId, text: 'Это личная студия компании. Доступ есть только у владельца.' }).catch(() => {});
    return;
  }
  try {
    // видео и фото → в черновик
    const media = mediaOf(m);
    if (media) {
      if (st().await) setSt((x) => { x.await = null; }); // новые материалы — значит, уже не правка прошлого ролика
      const prob = studio.mediaProblem(media.name.includes('.') ? media.name : media.name + '.mp4');
      if (prob && m.document) return send(prob, { replyTo: m.message_id });
      let dl;
      try { dl = await download(media.id, media.size); }
      catch (e) { if (e.big) return send('Файл больше 20 МБ — Telegram не даёт боту его скачать. Пришлите как обычное видео (не файлом) — Telegram его сожмёт, — или загрузите в панели: Студия → «Новый ролик».', { replyTo: m.message_id }); throw e; }
      const p = draft();
      const caption = (m.caption || '').trim();
      try {
        await studio.addAsset(p.id, dl.file, { name: media.name, note: p.prompt ? caption : '' });
        if (caption && !p.prompt) studio.setPrompt(p.id, caption);
      } catch (e) { fs.rmSync(dl.file, { force: true }); return send(`⚠️ ${e.message}`, { replyTo: m.message_id }); }
      return refreshDraft();
    }
    let text = (m.text || '').trim();
    if (m.voice || m.audio) {
      const { transcribeAny } = await import('../voice.mjs');
      await call('sendChatAction', { chat_id: owner(), action: 'typing' }).catch(() => {});
      const dl = await download((m.voice || m.audio).file_id, (m.voice || m.audio).file_size);
      const t = await transcribeAny(dl.file, (m.voice || m.audio).mime_type || 'audio/ogg');
      fs.rmSync(dl.file, { force: true });
      if (!t.ok || !t.text) return send(`🎤 Не смог разобрать голосовое${t.error ? ` (${t.error})` : ''}. Напишите, пожалуйста, текстом.`, { replyTo: m.message_id });
      text = t.text;
      await send(`🎤 «${text}»`, { replyTo: m.message_id });
    }
    if (!text) return;
    const cmd = /^\/(\w+)/.exec(text)?.[1];
    if (cmd) { if (st().await) setSt((x) => { x.await = null; }); return command(cmd); }
    // ответ на сообщение о ролике или ожидание правки
    const replyId = m.reply_to_message ? st().links[m.reply_to_message.message_id] : null;
    const aw = st().await;
    if (aw?.kind === 'caption' && !replyId) {
      setSt((s) => { s.await = null; });
      const p = studio.setCaption(aw.id, text);
      return send(`📝 Текст поста ролика «${p.title}» обновил.`);
    }
    if (replyId || aw?.kind === 'revise') {
      const id = replyId || aw.id;
      setSt((s) => { s.await = null; });
      return startBuild(id, { feedback: text });
    }
    const p = draft();
    if (BUILD_WORDS.test(text) && p.assets.length) return startBuild(p.id);
    studio.addNote(p.id, text);
    return refreshDraft(300);
  } catch (e) {
    log('Студия (Telegram):', e.message);
    await send(`⚠️ Не получилось: ${e.message}`).catch(() => {});
  }
}

async function command(cmd) {
  if (cmd === 'start' || cmd === 'help') return send(HELP);
  if (cmd === 'new') {
    const cur = studio.currentDraft('telegram');
    if (cur && !cur.assets.length && !cur.prompt) return send('Новый ролик уже начат — присылайте видео и фото.');
    studio.createProject({ via: 'telegram' });
    await send('🆕 Начал новый ролик. Присылайте видео, фото и задание.');
    return refreshDraft(100);
  }
  if (cmd === 'go') {
    const p = studio.currentDraft('telegram');
    if (!p?.assets.length) return send('Сначала пришлите видео или фото.');
    return startBuild(p.id);
  }
  if (cmd === 'list') {
    const rows = studio.listProjects({ limit: 8 }).filter((p) => p.status !== 'draft' || p.assets.length);
    if (!rows.length) return send('Роликов пока нет. Пришлите видео и фото — начнём.');
    return send(`Последние ролики:\n\n${rows.map((p) => `#${p.id} ${p.title || 'без названия'} — ${studio.STATUS_LABEL[p.status]}${p.status === 'queued' ? ` (${studio.fmtWhen(p.scheduled_at)})` : ''}`).join('\n')}`,
      { buttons: rows.filter((p) => p.video).slice(0, 6).map((p) => [{ text: `▶️ #${p.id} ${p.title || ''}`.slice(0, 60), callback_data: `s:${p.id}` }]) });
  }
  if (cmd === 'queue') {
    const q = studio.listProjects({ limit: 50 }).filter((p) => p.status === 'queued').sort((a, b) => a.scheduled_at - b.scheduled_at);
    if (!q.length) return send('Очередь пуста.');
    return send(`🕐 Очередь:\n\n${q.map((p) => `${studio.fmtWhen(p.scheduled_at)} — «${p.title}»`).join('\n')}`);
  }
  if (cmd === 'voice') return voiceMenu(null);
  return send('Не знаю такой команды. /help — что я умею.');
}

function startBuild(id, opts = {}) {
  studio.buildProject(id, opts).catch(() => {});
  if (studio.currentDraft('telegram')?.id === Number(id)) setSt((s) => { s.statusMsg = 0; });
  return null;
}

// ---------- голос ----------
function presetsList() {
  const v = voiceCfg();
  return (v.presets || []).filter((p) => p && p.name);
}
async function voiceMenu(projectId) {
  const pr = presetsList();
  const v = voiceCfg();
  const cur = v.provider === 'gemini' ? `Gemini, ${v.gemini.voice}` : v.provider === 'elevenlabs' ? v.elevenlabs.voiceName || 'не выбран' : v.provider === 'openai' ? v.openai.voice : 'голос компьютера';
  if (!pr.length) return send(`🎙 Сейчас: ${cur}.\nНаборы голоса пока не сохранены. Настройте голос в панели (Студия → Голос) и нажмите «Сохранить как набор» — тогда здесь можно будет переключать голоса одной кнопкой.`);
  const rows = pr.slice(0, 10).map((p, i) => [{ text: `🎙 ${p.name}`.slice(0, 60), callback_data: projectId ? `vp:${projectId}:${i}` : `vs:${i}` }]);
  return send(projectId ? 'Каким голосом переозвучить ролик?' : `🎙 Сейчас: ${cur}. Выберите голос для следующих роликов:`, { buttons: rows });
}

// ---------- кнопки ----------
const readyButtons = (id) => [
  [{ text: '✅ Опубликовать', callback_data: `p:${id}` }, { text: '🕐 В очередь', callback_data: `q:${id}` }],
  [{ text: '✏️ Изменить', callback_data: `e:${id}` }, { text: '🎙 Голос', callback_data: `v:${id}` }],
  [{ text: '📝 Текст поста', callback_data: `t:${id}` }, { text: '🗑 Удалить', callback_data: `d:${id}` }],
];

async function onCallback(q) {
  if (String(q.message?.chat?.id || q.from?.id) !== owner()) return call('answerCallbackQuery', { callback_query_id: q.id }).catch(() => {});
  const [kind, a, b] = String(q.data || '').split(':');
  const id = Number(a);
  let note = '';
  try {
    if (kind === 'b') { const p = studio.getProject(id); if (!p) note = 'Ролика уже нет'; else if (!p.assets.length) note = 'Сначала пришлите видео или фото'; else { startBuild(id); note = 'Собираю!'; } }
    else if (kind === 'x') { studio.deleteProject(id); await del(q.message?.message_id); setSt((s) => { s.statusMsg = 0; }); note = 'Черновик удалён'; await send('🗑 Начнём заново — присылайте видео и фото.'); }
    else if (kind === 'p') { studio.publishProject(id).catch(() => {}); note = 'Публикую…'; }
    else if (kind === 'q') { const p = studio.queueProject(id); note = `В очереди: ${studio.fmtWhen(p.scheduled_at)}`; }
    else if (kind === 'u') { studio.unqueueProject(id); note = 'Убрал из очереди'; }
    else if (kind === 'e') { setSt((s) => { s.await = { kind: 'revise', id }; }); await send('✏️ Напишите или скажите голосом, что поменять. Например: «короче, секунд 20», «другой заголовок», «больше про вид из окна», «убери фото с лифтом», «голос спокойнее».', { replyTo: q.message?.message_id }); }
    else if (kind === 'v') await voiceMenu(id);
    else if (kind === 'vp') { const pr = presetsList()[Number(b)]; if (!pr) note = 'Набор не найден'; else { studio.buildProject(id, { replan: false, voice: pr.voice || {} }).catch(() => {}); note = `Переозвучиваю: ${pr.name}`; } }
    else if (kind === 'vs') { const pr = presetsList()[Number(a)]; if (!pr) note = 'Набор не найден'; else { patchConfig({ studio: { voice: { ...pr.voice, presets: voiceCfg().presets } } }); note = `Голос по умолчанию: ${pr.name}`; } }
    else if (kind === 't') { const p = studio.getProject(id); setSt((s) => { s.await = { kind: 'caption', id }; }); await send(`📝 Текст поста:\n\n${p?.caption || '—'}\n\n↩️ Пришлите новый текст целиком — заменю. Или ничего не делайте — оставлю этот.`); }
    else if (kind === 'd') { studio.deleteProject(id); note = 'Ролик удалён'; await call('editMessageReplyMarkup', { chat_id: owner(), message_id: q.message?.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {}); }
    else if (kind === 's') { const p = studio.getProject(id); if (p?.preview && fs.existsSync(p.preview)) await sendReady(p); else note = 'Видео уже нет'; }
    else if (kind === 'f') { const p = studio.getProject(id); if (p?.video && fs.existsSync(p.video) && fs.statSync(p.video).size < 49 * 1024 * 1024) await sendFile('sendDocument', 'document', p.video, `«${p.title}» — файл для публикации вручную`); else note = 'Файл больше 50 МБ — скачайте в панели'; }
  } catch (e) { note = e.message; }
  await call('answerCallbackQuery', { callback_query_id: q.id, text: String(note).slice(0, 190) }).catch(() => {});
}

// ---------- события Студии → сообщения ----------
const lastEdit = new Map();
async function sendReady(p) {
  const r = p.result || {};
  const head = `🎬 «${p.title}» — ${fmtDur(r.duration || 0)}${r.version > 1 ? ` (версия ${r.version})` : ''}\n${p.plan?.idea || ''}${r.questions?.length ? `\n\n❓ ${r.questions.join('\n❓ ')}` : ''}\n\n🎙 ${r.voiceName || r.provider || ''}${r.chars ? ` · ${r.chars} знаков озвучки` : ''}`;
  let m;
  try { m = await sendFile('sendVideo', 'video', p.preview || p.video, head, readyButtons(p.id)); }
  catch (e) { log('Студия (Telegram): видео не отправилось —', e.message); m = await send(`${head}\n\n(видео не отправилось в Telegram: ${e.message} — посмотрите в панели)`, { buttons: readyButtons(p.id) }); }
  if (m?.message_id) linkMsg(m.message_id, p.id);
  const cap = await send(`📝 Текст поста:\n\n${p.caption}\n\n↩️ Ответьте на видео, что поменять, — переделаю.`);
  if (cap?.message_id) linkMsg(cap.message_id, p.id);
}

async function onEvent({ type, project: p, message }) {
  if (!owner() || status.state !== 'connected' || !p || studio.isChannelReel(p)) return;   // ролики канала показывает бот канала
  const fromTg = p.via === 'telegram';
  const s = st();
  const progressId = s.progress[p.id];
  if (type === 'progress') {
    if (!fromTg && !progressId) return;
    const text = `⏳ Ролик #${p.id}${p.title ? ` «${p.title}»` : ''}: ${p.step || 'работаю'}…`;
    const prev = lastEdit.get(p.id);
    if (prev && (prev.text === text || Date.now() - prev.at < 1500)) return;
    lastEdit.set(p.id, { text, at: Date.now() });
    if (progressId) { await edit(progressId, text).catch(() => {}); return; }
    const m = await send(text).catch(() => null);
    if (m) setSt((x) => { x.progress[p.id] = m.message_id; });
    return;
  }
  if (progressId) { await del(progressId); setSt((x) => { delete x.progress[p.id]; }); lastEdit.delete(p.id); }
  if (type === 'ready') return sendReady(p);
  if (type === 'error') return send(`⚠️ Ролик #${p.id} не собрался: ${p.error}`, { buttons: [[{ text: '🔁 Собрать заново', callback_data: `b:${p.id}` }]] });
  if (type === 'queued') return send(`🕐 «${p.title}» опубликую ${studio.fmtWhen(p.scheduled_at)}.`, { buttons: [[{ text: '✅ Опубликовать сейчас', callback_data: `p:${p.id}` }, { text: '↩️ Убрать из очереди', callback_data: `u:${p.id}` }]] });
  if (type === 'published') return send(`✅ Опубликовано: «${p.title}»${p.permalink ? `\n${p.permalink}` : ''}`);
  if (type === 'publish_error') {
    const chk = await checkPublishing().catch(() => ({ ready: false }));
    return send(`⚠️ «${p.title}» не опубликовался: ${message}${chk.ready ? '' : '\n\nМожно выложить вручную: скачайте файл и опубликуйте в приложении Instagram.'}`,
      { buttons: [[{ text: '🔁 Ещё раз', callback_data: `p:${p.id}` }, { text: '📥 Файл', callback_data: `f:${p.id}` }]] });
  }
}

// ---------- опрос Telegram ----------
async function loop(mine) {
  let backoff = 2000;
  while (mine === session) {
    try {
      abort = new AbortController();
      const ups = await call('getUpdates', { offset, timeout: 50, allowed_updates: ['message', 'callback_query'] }, { signal: AbortSignal.any([abort.signal, AbortSignal.timeout(65000)]) });
      if (mine !== session) break;
      backoff = 2000;
      status = { state: 'connected', error: '' };
      // по очереди: альбом из 10 фото не должен перепутаться
      for (const u of ups) { if (mine !== session) break; offset = u.update_id + 1; await handleStudioUpdate(u).catch((e) => log('Студия (Telegram):', e.message)); }
    } catch (e) {
      if (mine !== session) break;
      if (e.code === 401) { status = { state: 'error', error: 'Неверный токен бота' }; break; }
      if (e.code === 409) status = { state: 'error', error: 'Этот бот уже запущен в другом месте — для Студии нужен отдельный бот' };
      else if (e.name !== 'TimeoutError') status = { state: 'connecting', error: e.message };
      await new Promise((r) => setTimeout(r, backoff));
      backoff = Math.min(60000, backoff * 2);
    }
  }
  if (mine === session) running = false;
}

let unsub = null;
let startedToken = '';
/**
 * Подключить бота по ключу из настроек. Зовут отсюда и оттуда (сохранили ключ, поменяли любую настройку, запустился Вакиль),
 * часто по нескольку раз подряд, а опрос должен идти один: двум Telegram отвечает 409, и бот молчит.
 */
export async function syncStudioBot() {
  const c = cfgT();
  if (!c.token || config().studio?.enabled === false) { stopStudioBot(); status = { state: 'off', error: '' }; return; }
  if (c.token === config().telegram?.token) { stopStudioBot(); status = { state: 'error', error: 'Это тот же бот, что у помощника Вакиля. Для Студии создайте отдельного бота в @BotFather.' }; return; }
  if (startedToken === c.token && (running || connecting)) return connecting;
  stopStudioBot();
  if (startedToken !== c.token) { offset = 0; me = null; retryMs = 2000; }   // другой бот — у него свои номера сообщений и своё имя
  startedToken = c.token;
  const job = connect(session).finally(() => { if (connecting === job) connecting = null; });
  connecting = job;
  return job;
}
async function connect(mine) {
  try {
    const bot = await call('getMe');
    if (mine !== session) return;            // пока подключались, ключ сменили или убрали
    me = bot;
    if (me.username && me.username !== cfgT().botUsername) patchConfig({ studio: { telegram: { botUsername: me.username } } });
    await call('setMyCommands', { commands: COMMANDS.map(([command, description]) => ({ command, description })) }).catch(() => {});
    if (mine !== session) return;
    await call('deleteWebhook', {}).catch(() => {});
  } catch (e) {
    if (mine !== session) return;
    if (e.code === 401 || e.code === 404) { status = { state: 'error', error: 'Неверный токен бота' }; log('Студия (Telegram):', status.error); return; }
    // связи нет или Telegram лежит: иначе после перезапуска бот молчал бы, пока кто-нибудь не сохранит настройки
    status = { state: 'error', error: 'Telegram не отвечает. Вакиль пробует снова сам, ключ менять не нужно' };
    log('Студия (Telegram):', `не подключился (${e.message}), пробую снова через ${retryMs / 1000} с`);
    setTimeout(() => { if (mine === session) syncStudioBot(); }, retryMs).unref();
    retryMs = Math.min(60000, retryMs * 2);
    return;
  }
  if (mine !== session) return;
  running = true; retryMs = 2000; status = { state: 'connected', error: '' };
  unsub ||= studio.onStudioEvent(onEvent);
  log('Студия: Telegram-бот подключён — @' + me.username);
  loop(mine);
}
export function stopStudioBot() { session++; connecting = null; try { abort?.abort(); } catch {} running = false; }
export function unbindStudioBot() { patchConfig({ studio: { telegram: { ownerChatId: '', ownerName: '', bindCode: crypto.randomBytes(5).toString('hex') } } }); }
