// Личный аккаунт Telegram владельца — чтобы читать рабочие группы и чаты поставщиков и писать в них.
// Это не бот: вход по номеру телефона и коду, как в Telegram Desktop (библиотека teleproto, протокол MTProto).
// Бот читает только чаты, которые владелец отметил как «поставщики» (src/broker.mjs), остальное пропускает.
// Ключи приложения (api_id и api_hash) владелец получает сам на my.telegram.org. Вход хранится в data/telegram-user.session.
// Telegram может ограничить аккаунт, если программа пишет слишком часто, — поэтому broker.mjs ограничивает число сообщений.
import fs from 'node:fs';
import path from 'node:path';
import { DATA, config, log } from '../config.mjs';
import * as hub from './hub.mjs';

const sessionFile = () => path.join(DATA, 'telegram-user.session');
let lib = null;           // teleproto, грузится только когда нужен
let client = null;
let state = 'off';        // off | need_login | code | password | connecting | connected | error
let lastError = '';
let me = null;
let hint = '';
let waiters = {};
let saveTimer = null;

async function load() {
  if (lib) return lib;
  try {
    const [main, sessions, events] = await Promise.all([import('teleproto'), import('teleproto/sessions'), import('teleproto/events')]);
    lib = { TelegramClient: main.TelegramClient, utils: main.utils, StringSession: sessions.StringSession, NewMessage: events.NewMessage, Logger: main.Logger };
  } catch (e) {
    throw new Error('Не установлена библиотека Telegram (teleproto). Перезапустите Вакиля — лаунчер доставит её сам.');
  }
  return lib;
}

const cfg = () => config().telegramUser || {};
const creds = () => ({ apiId: Number(cfg().apiId), apiHash: String(cfg().apiHash || '') });

function newClient(session) {
  const { TelegramClient, StringSession } = lib;
  const c = new TelegramClient(new StringSession(session || ''), creds().apiId, creds().apiHash, {
    connectionRetries: 10, autoReconnect: true, deviceModel: 'Wakil', appVersion: '1.0', systemVersion: process.platform, baseLogger: new lib.Logger('error'),
  });
  try { c.setLogLevel?.('error'); } catch {}
  return c;
}

function saveSession() {
  if (!client) return;
  try { fs.writeFileSync(sessionFile(), client.session.save(), { mode: 0o600 }); } catch (e) { log('Telegram (аккаунт): не сохранился вход —', e.message); }
}

export function status() {
  const c = cfg();
  return { state, error: lastError, me, hint, configured: !!(c.apiId && c.apiHash), hasSession: fs.existsSync(sessionFile()) };
}

/** При запуске: если вход уже был — подключаемся. */
export async function start() {
  const c = cfg();
  if (!c.apiId || !c.apiHash) { state = 'off'; return; }
  if (!fs.existsSync(sessionFile())) { state = 'need_login'; return; }
  if (client && state === 'connected') return;
  await load();
  state = 'connecting';
  try {
    client = newClient(fs.readFileSync(sessionFile(), 'utf8').trim());
    await client.connect();
    if (!(await client.checkAuthorization())) { state = 'need_login'; lastError = 'Вход в Telegram больше не действует — войдите заново.'; await stop(); state = 'need_login'; return; }
    await onConnected();
  } catch (e) { state = 'error'; lastError = e.message; log('Telegram (аккаунт):', e.message); }
}

async function onConnected() {
  const u = await client.getMe();
  me = { id: String(u.id), name: [u.firstName, u.lastName].filter(Boolean).join(' '), username: u.username || '', phone: u.phone || '' };
  state = 'connected'; lastError = ''; hint = '';
  saveSession();
  client.addEventHandler((ev) => onMessage(ev).catch((e) => log('Telegram (аккаунт) входящее:', e.message)), new lib.NewMessage({}));
  clearInterval(saveTimer);
  saveTimer = setInterval(saveSession, 10 * 60000);
  log('Telegram (личный аккаунт) подключён:', me.name || me.username || me.id);
}

/** Шаг 1: отправить код на телефон. Дальше — submitCode, при облачном пароле — submitPassword. */
export async function beginLogin(phone) {
  const c = cfg();
  if (!c.apiId || !c.apiHash) throw new Error('Сначала впишите api_id и api_hash с my.telegram.org.');
  phone = String(phone || c.phone || '').replace(/[^\d+]/g, '');
  if (phone.replace(/\D/g, '').length < 7) throw new Error('Впишите номер телефона аккаунта Telegram с кодом страны.');
  await load();
  await stop();
  fs.rmSync(sessionFile(), { force: true });
  client = newClient('');
  state = 'connecting'; lastError = ''; hint = '';
  await client.connect();
  const cl = client;
  cl.start({
    phoneNumber: async () => phone,
    phoneCode: async () => { state = 'code'; return new Promise((r) => { waiters.code = r; }); },
    password: async (h) => { state = 'password'; hint = h || ''; return new Promise((r) => { waiters.password = r; }); },
    onError: async (e) => {
      const m = String(e?.errorMessage || e?.message || e);
      lastError = /PHONE_CODE_INVALID/.test(m) ? 'Неверный код — введите ещё раз.' : /PASSWORD_HASH_INVALID/.test(m) ? 'Неверный облачный пароль — введите ещё раз.'
        : /PHONE_CODE_EXPIRED/.test(m) ? 'Код устарел — нажмите «Получить код» ещё раз.' : /PHONE_NUMBER_INVALID/.test(m) ? 'Telegram не принял номер телефона.' : /FLOOD/.test(m) ? 'Telegram просит подождать перед новой попыткой.' : m;
      return /EXPIRED|PHONE_NUMBER_INVALID|FLOOD|API_ID/.test(m); // эти ошибки не исправить повтором — останавливаемся
    },
  }).then(async () => { if (client === cl) await onConnected(); })
    .catch((e) => { if (client !== cl) return; state = 'error'; lastError = lastError || e.message; });
  // ждём, пока Telegram отправит код (или сразу попросит пароль)
  for (let i = 0; i < 100 && state === 'connecting'; i++) await new Promise((r) => setTimeout(r, 100));
  return status();
}

export async function submitCode(code) {
  if (!waiters.code) throw new Error('Сначала нажмите «Получить код».');
  const w = waiters.code; waiters.code = null;
  state = 'connecting'; lastError = '';
  w(String(code || '').replace(/\D/g, ''));
  for (let i = 0; i < 100 && state === 'connecting'; i++) await new Promise((r) => setTimeout(r, 100));
  return status();
}

export async function submitPassword(password) {
  if (!waiters.password) throw new Error('Пароль сейчас не нужен.');
  const w = waiters.password; waiters.password = null;
  state = 'connecting'; lastError = '';
  w(String(password || ''));
  for (let i = 0; i < 150 && state === 'connecting'; i++) await new Promise((r) => setTimeout(r, 100));
  return status();
}

export async function stop() {
  clearInterval(saveTimer);
  waiters = {};
  const c = client; client = null;
  try { await c?.disconnect(); } catch {}
  try { await c?.destroy?.(); } catch {}
  if (state !== 'need_login') state = 'off';
}

export async function logout() {
  const c = client;
  try { await c?.invoke(new (await import('teleproto')).Api.auth.LogOut()); } catch {}
  await stop();
  fs.rmSync(sessionFile(), { force: true });
  me = null; state = cfg().apiId ? 'need_login' : 'off';
}

// ---------- входящие ----------
const peerId = (p) => { try { return lib.utils.getPeerId(p); } catch { return ''; } };
const personName = (e) => (e ? [e.firstName, e.lastName].filter(Boolean).join(' ') || e.title || e.username || '' : '');

async function onMessage(ev) {
  const m = ev.message;
  if (!m || !m.message) return; // только текст
  const chatId = peerId(m.peerId);
  if (!chatId) return;
  const group = !m.isPrivate;
  let senderName = '', link = '';
  if (!m.out) { try { senderName = personName(await m.getSender()); } catch {} }
  if (group) {
    try {
      const chat = await m.getChat();
      if (chat?.username) link = `https://t.me/${chat.username}/${m.id}`;
      else if (/^-100\d+$/.test(chatId)) link = `https://t.me/c/${chatId.slice(4)}/${m.id}`;
    } catch {}
  }
  hub.inbound({
    channel: 'tguser', chatId, group,
    senderId: m.senderId ? String(m.senderId) : '', senderName, name: group ? undefined : senderName,
    text: m.message, extId: `${chatId}:${m.id}`, at: (Number(m.date) || Math.floor(Date.now() / 1000)) * 1000, fromMe: !!m.out, link,
  });
}

/** Чаты и группы аккаунта — владелец отмечает поставщиков. */
export async function listDialogs(limit = 300) {
  if (!client || state !== 'connected') return [];
  const out = [];
  for await (const d of client.iterDialogs({ limit })) {
    out.push({ id: String(d.id), name: d.title || d.name || String(d.id), isGroup: !!(d.isGroup || d.isChannel), isUser: !!d.isUser });
  }
  return out;
}

const toPeer = (chatId) => (/^-?\d+$/.test(String(chatId)) ? Number(chatId) : String(chatId));

export const adapter = {
  async send(chatId, text) {
    if (!client || state !== 'connected') return { ok: false, error: 'Личный Telegram не подключён' };
    try {
      const r = await client.sendMessage(toPeer(chatId), { message: text });
      return { ok: true, extId: `${chatId}:${r?.id}` };
    } catch (e) { return { ok: false, error: e.errorMessage || e.message }; }
  },
  status,
  async listGroups() { return (await listDialogs()).filter((d) => d.isGroup).map((d) => ({ id: d.id, name: d.name })); },
};
