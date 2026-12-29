// Запуск Telegram-ботов (помощник и Студия): опрос Telegram всегда один. Двум сразу Telegram отвечает 409, и бот молчит.
// Подменён сам Telegram (fetch): видно, каким ключом идёт каждый опрос, а второй опрос получает 409, как в жизни.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-bots-'));
process.env.WAKIL_DATA = DIR;
const { loadConfig, patchConfig, onConfigChange, paths } = await import('../src/config.mjs');
const db = await import('../src/db.mjs');
const tg = await import('../src/telegram.mjs');
const st = await import('../src/studio/bot.mjs');

const realTimeout = globalThis.setTimeout, realFetch = globalThis.fetch;
const sleep = (ms) => new Promise((r) => realTimeout(r, ms));
let pauses = [];                         // какие паузы ботов были; в проверке они идут в десять раз быстрее
globalThis.setTimeout = (fn, ms, ...a) => { if (!(ms >= 2000)) return realTimeout(fn, ms, ...a); pauses.push(ms); return realTimeout(fn, ms / 10, ...a); };
const live = new Set();                  // опросы, которые идут прямо сейчас
let polls = [], maxPolls = 0;            // все опросы по порядку; сколько их шло одновременно
let inbox = {}, broken = new Set();      // ключ → что пришло боту; ключи, на которых опрос один раз падает
let silent = 0, wrong = '', greets = []; // сколько раз Telegram не ответит на подключение; неверный ключ; кто подключался
let onCall = null;                       // подглядеть за вызовом: (ключ, метод)

const answer = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const ok = (result) => answer({ ok: true, result });
const no = (code, description) => answer({ ok: false, error_code: code, description }, code);

async function getUpdates(token, { offset }, signal) {
  signal.throwIfAborted();
  polls.push({ token, offset });
  maxPolls = Math.max(maxPolls, live.size + 1);
  if ([...live].some((p) => p.token === token)) return no(409, 'Conflict: terminated by other getUpdates request');
  if (broken.delete(token)) return no(500, 'Internal Server Error');
  if (inbox[token]) { const ups = inbox[token]; delete inbox[token]; return ok(ups); }
  const p = { token };
  live.add(p);
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { live.delete(p); resolve(ok([])); }, 40);
    signal.addEventListener('abort', () => { clearTimeout(t); live.delete(p); reject(signal.reason); }, { once: true });
  });
}
async function fakeTelegram(url, { body, signal } = {}) {
  const m = /^https:\/\/api\.telegram\.org\/bot([^/]*)\/(\w+)$/.exec(String(url));
  if (!m) throw new Error('Проверка пошла в сеть');
  const [, token, method] = m;
  if (method === 'getUpdates') return getUpdates(token, JSON.parse(body), signal);
  onCall?.(token, method);
  await sleep(10);
  if (method === 'getMe') {
    greets.push(token);
    if (silent > 0) { silent--; throw new TypeError('fetch failed'); }
    if (token === wrong) return no(401, 'Unauthorized');
  }
  return ok(method === 'getMe' ? { id: 1, username: `bot_${token}` } : method === 'sendMessage' ? { message_id: 1 } : true);
}

before(() => {
  loadConfig();
  patchConfig({ studio: { enabled: true } });      // из коробки Студия выключена
  db.openDb(paths.db);
  globalThis.fetch = fakeTelegram;
  onConfigChange(() => { tg.syncTelegram(); st.syncStudioBot(); });      // так подключено в main.mjs
});
after(async () => { tg.stopTelegram(); st.stopStudioBot(); await sleep(100); globalThis.fetch = realFetch; globalThis.setTimeout = realTimeout; db.closeDb(); fs.rmSync(DIR, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
beforeEach(async () => {
  onCall = null; inbox = {}; broken.clear(); silent = 0; wrong = '';
  patchConfig({ telegram: { token: '', botUsername: '' }, studio: { telegram: { token: '', botUsername: '' } } });
  await sleep(80);
  polls = []; maxPolls = 0; greets = []; pauses = [];
});

const BOTS = [
  { name: 'помощник', setKey: (token) => patchConfig({ telegram: { token } }), sync: tg.syncTelegram, status: tg.telegramStatus },
  { name: 'бот Студии', setKey: (token) => patchConfig({ studio: { telegram: { token } } }), sync: st.syncStudioBot, status: st.studioBotStatus },
];
const keys = () => [...new Set(polls.map((p) => p.token))];

for (const b of BOTS) {
  test(`${b.name}: вставили ключ — идёт ровно один опрос, сколько бы раз настройки ни сохранились`, async () => {
    b.setKey('A');
    patchConfig({ business: { name: 'Умра' } });
    await Promise.all([b.sync(), b.sync()]);
    assert.equal(b.status().state, 'connected', 'кто позвал запуск, дождался подключения');
    assert.equal(b.status().bot, 'bot_A');
    patchConfig({ business: { name: 'Умра-Сервис' } });
    await sleep(200);
    assert.equal(maxPolls, 1, 'два опроса сразу — и бот молчит');
    assert.ok(polls.length > 1, 'опрос продолжается');
    assert.deepEqual(b.status(), { ...b.status(), state: 'connected', error: '' });
  });

  for (const during of ['getMe', 'setMyCommands', 'deleteWebhook']) {
    test(`${b.name}: ключ сменили посреди подключения (${during}) — старый не опрашивается`, async () => {
      onCall = (token, method) => { if (token === 'A' && method === during) { onCall = null; setTimeout(() => b.setKey('B'), 3); } };
      b.setKey('A');
      await sleep(250);
      assert.equal(onCall, null, 'ключ и правда сменили посреди подключения');
      assert.deepEqual(keys(), ['B']);
      assert.equal(maxPolls, 1);
      assert.equal(b.status().state, 'connected');
      assert.equal(b.status().bot, 'bot_B');
    });
  }

  test(`${b.name}: ключ убрали посреди подключения — бот выключен и не опрашивается`, async () => {
    onCall = (token, method) => { if (method === 'setMyCommands') { onCall = null; setTimeout(() => b.setKey(''), 3); } };
    b.setKey('A');
    await sleep(150);
    assert.equal(onCall, null);
    assert.equal(polls.length, 0);
    assert.equal(b.status().state, 'off');
  });

  test(`${b.name}: сменили ключ работающему боту — старый опрос ушёл, новый бот читает свои сообщения с начала`, async () => {
    const hello = (id) => ({ update_id: id, message: { message_id: id, chat: { id: 999, type: 'private' }, from: { first_name: 'Гость' }, text: '/start' } });
    inbox.A = [hello(9000), hello(9001), hello(9002)];
    // ключ меняют, пока старый бот ещё разбирает пришедшее
    onCall = (token, method) => { if (method === 'sendMessage') { onCall = null; setTimeout(() => b.setKey('B'), 3); } };
    b.setKey('A');
    await sleep(300);
    assert.equal(onCall, null);
    const from = polls.findIndex((p) => p.token === 'B');
    assert.ok(from > 0 && polls.slice(from).every((p) => p.token === 'B'), 'после смены ключа старый не опрашивается');
    assert.ok(polls.slice(from).every((p) => p.offset === 0), 'номера сообщений старого бота новому не подходят');
    assert.equal(maxPolls, 1);
    assert.equal(b.status().state, 'connected');
  });

  test(`${b.name}: старый опрос ждал после ошибки — после смены ключа не оживает`, async () => {
    broken.add('A');
    b.setKey('A');
    await sleep(120);
    assert.deepEqual(polls.map((p) => p.token), ['A'], 'опрос упал и ждёт');
    assert.deepEqual(pauses, [2000]);
    b.setKey('B');
    await sleep(350);
    assert.deepEqual(keys(), ['A', 'B']);
    assert.equal(polls.filter((p) => p.token === 'A').length, 1);
    assert.equal(maxPolls, 1);
    assert.equal(b.status().state, 'connected');
  });

  test(`${b.name}: Telegram не ответил при запуске — бот пробует снова сам, всё реже, и подключается`, async () => {
    silent = 2;
    b.setKey('C');
    await sleep(80);
    assert.equal(b.status().state, 'error');
    assert.match(b.status().error, /Telegram не отвечает.*снова.*ключ менять не нужно/i, 'в панели понятно, что делать ничего не надо');
    await sleep(900);
    assert.deepEqual(greets, ['C', 'C', 'C']);
    assert.deepEqual(pauses, [2000, 4000]);
    assert.equal(b.status().state, 'connected');
    assert.equal(b.status().error, '');
    assert.equal(maxPolls, 1);
  });

  test(`${b.name}: пока ждал повтора, настройки сохранили — подключился сразу и один раз`, async () => {
    silent = 1;
    b.setKey('A');
    await sleep(80);
    patchConfig({ business: { name: 'Умра' } });
    await sleep(80);
    assert.equal(b.status().state, 'connected');
    await sleep(300);
    assert.deepEqual(greets, ['A', 'A'], 'отложенный повтор уже не нужен');
    assert.equal(maxPolls, 1);
  });

  test(`${b.name}: Telegram лежит, а настройки сохраняют — повторы не множатся`, async () => {
    silent = 2;
    b.setKey('D');
    await sleep(80);
    patchConfig({ business: { name: 'Умра-Сервис' } });
    await sleep(200);
    assert.deepEqual(greets, ['D', 'D'], 'прежний повтор отменён, ждём только новый');
    await sleep(350);
    assert.deepEqual(greets, ['D', 'D', 'D']);
    assert.equal(b.status().state, 'connected');
    assert.equal(maxPolls, 1);
  });

  test(`${b.name}: пока ждал повтора, ключ сменили или убрали — старый не подключается`, async () => {
    silent = 1;
    b.setKey('A');
    await sleep(80);
    b.setKey('B');
    await sleep(350);
    assert.deepEqual(greets, ['A', 'B']);
    assert.deepEqual(keys(), ['B']);
    assert.equal(maxPolls, 1);
    silent = 1; greets = [];
    b.setKey('A');
    await sleep(80);
    b.setKey('');
    await sleep(350);
    assert.deepEqual(greets, ['A']);
    assert.equal(b.status().state, 'off');
  });

  test(`${b.name}: ключ неверный — не повторяет, ждёт новый`, async () => {
    wrong = 'A';
    b.setKey('A');
    await sleep(350);
    assert.deepEqual(greets, ['A']);
    assert.deepEqual(b.status().error, 'Неверный токен бота');
    b.setKey('B');
    await sleep(80);
    assert.equal(b.status().state, 'connected');
  });
}
