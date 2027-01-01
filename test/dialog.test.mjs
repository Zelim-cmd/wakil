// Новый бот: живой разговор, черновики владельцу, напоминания, голосовые, фото отелей, инструкция, экзамен. ИИ, Telegram и WhatsApp подменены.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-dialog-'));
process.env.WAKIL_DATA = DIR;
const { loadConfig, patchConfig, config, paths } = await import('../src/config.mjs');
const db = await import('../src/db.mjs');
const { setMockAi } = await import('../src/ai/providers.mjs');
const hub = await import('../src/channels/hub.mjs');
const agent = await import('../src/agent.mjs');
const care = await import('../src/care.mjs');
const media = await import('../src/media.mjs');
const inst = await import('../src/instruction.mjs');
const persona = await import('../src/persona.mjs');
const learning = await import('../src/learning.mjs');
const { saveHotel, hotelsText } = await import('../src/knowledge.mjs');
const exam = await import('../src/exam.mjs');
const T = await import('../src/text.mjs');
const B = await import('../src/behavior.mjs');
const asks = await import('../src/asks.mjs');
const tg = await import('../src/telegram.mjs');
const voice = await import('../src/voice.mjs');

const MIN = 60000, HOUR = 3600000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(15); } return fn(); }
const OWNER = '555000', TESTER = '79990001122';
let toClient = [], tgCalls = [], aiCalls = [], aiReply = null, waOk = true, nextMsgId = 100;
const FACTS = { city: null, hotels: [], check_in: null, check_out: null, nights: null, guests: null, rooms: null, room_type: null, meals: null, budget: null, budget_note: null, currency: null, trip_type: null, nationality: null, location_pref: null, notes: null, adults: null, children: null, distance: null };
const REPLY = (o = {}) => ({ reply: 'Ответ бота', language: 'ru', client_name: null, handoff: { needed: false, reason: '', urgency: 'low' }, facts: FACTS, send_documents: [], request_ready: false, supplier_request: null,
  stage: 'consulting', lost_reason: null, payment_claim: { claimed: false, amount: null, currency: null, paid_on: null }, unanswered: [], summary: 'Клиент хочет отель', counterpart: 'client', new_trip: false, memory: '', send_hotel_media: [], ...o });

const realFetch = globalThis.fetch;
before(async () => {
  loadConfig();
  patchConfig({ behavior: { botEnabled: true, debounceSec: 0, humanDelay: false, testPhones: TESTER }, telegram: { token: 'TEST', bindCode: 'x', ownerChatId: OWNER } });
  db.openDb(paths.db);
  hub.onInbound(agent.handleInbound);
  hub.register('waqr', {
    send: async (chatId, text) => { if (!waOk) return { ok: false, error: 'WhatsApp не подключён' }; toClient.push({ chatId, text }); return { ok: true, extId: 'w' + Math.random() }; },
    sendFile: async (chatId, file) => { toClient.push({ chatId, file }); return { ok: true, extId: 'f' + Math.random() }; },
    status: () => ({ state: 'connected' }),
  });
  tg.setTelegramApi(async (method, params) => {
    tgCalls.push({ method, params });
    if (method === 'getMe') return { id: 1, username: 'wakil_test_bot' };
    if (method === 'getUpdates') { await sleep(50); return []; }
    if (method === 'getFile') return { file_path: `photos/${params.file_id}.jpg` };
    if (/^send(Message|Photo|Voice|Document)$/.test(method)) return { message_id: nextMsgId++ };
    return true;
  });
  globalThis.fetch = async (url) => (String(url).includes('/file/bot') ? new Response(Buffer.from('файл ' + url)) : realFetch(url));
  setMockAi(async (o) => { aiCalls.push(o); const r = typeof aiReply === 'function' ? await aiReply(o) : aiReply; return { ok: true, data: r || REPLY() }; });
  voice.setMockVoice(async () => ({ ok: true, text: 'Нужен отель на три ночи', lang: 'ru' }));
  await tg.syncTelegram();
});
after(async () => { globalThis.fetch = realFetch; tg.stopTelegram(); await sleep(150); db.closeDb(); fs.rmSync(DIR, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
beforeEach(() => { toClient = []; tgCalls = []; aiCalls = []; aiReply = null; waOk = true; });

let ext = 0;
const from = (phone, text, o = {}) => ({ channel: 'waqr', chatId: `${phone}@s.whatsapp.net`, phone, name: 'Клиент', text, extId: 'e' + ++ext, at: Date.now(), ...o });
const say = (phone, text, o) => agent.handleInbound(from(phone, text, o));
const contact = (phone) => db.get('SELECT * FROM contacts WHERE chat_id = ?', `${phone}@s.whatsapp.net`);
const tgTexts = () => tgCalls.filter((c) => c.method === 'sendMessage').map((c) => c.params.text);
const lastTg = () => tgCalls.filter((c) => c.method === 'sendMessage').at(-1)?.params;
const press = (data) => tg.handleUpdate({ callback_query: { id: '1', data, from: { id: Number(OWNER) }, message: { chat: { id: Number(OWNER) }, message_id: 1 } } });
const owner = (o) => tg.handleUpdate({ update_id: 1, message: { message_id: nextMsgId++, chat: { id: Number(OWNER), type: 'private' }, from: { first_name: 'Х' }, ...o } });
/** Свежий клиент с номером из списка проверки. */
function newTester(n) { const p = `7999000${String(n).padStart(4, '0')}`; patchConfig({ behavior: { testPhones: `${TESTER}, ${p}` } }); db.kvSet('care_since', { key: `${config().behavior.rollout}|${TESTER}, ${p}`, at: Date.now() - 48 * HOUR }); return p; }
const shift = (id, ms) => { db.run('UPDATE messages SET at = at - ? WHERE contact_id = ?', ms, id); db.run('UPDATE contacts SET last_in_at = last_in_at - ?, last_out_at = last_out_at - ?, last_at = last_at - ?, promised_at = CASE WHEN promised_at > 0 THEN promised_at - ? ELSE 0 END WHERE id = ?', ms, ms, ms, ms, id); };

test('текст: разделители, мусор в расшифровке, «ин ша Аллах», приветствия', () => {
  assert.deepEqual(T.splitReply('Да, есть --- На какие даты?'), ['Да, есть', 'На какие даты?']);
  assert.deepEqual(T.splitReply('а\n---\nб\n---\nв', 2), ['а', 'б\nв']);
  assert.ok(T.looksGarbled('Мы с вами, мы с вами, мы с вами, мы с вами, мы с вами'));
  assert.ok(T.looksGarbled('I have a lot of friends who are from the same country', 'ru'));
  assert.ok(!T.looksGarbled('Swissotel или Hilton есть на 5 марта?'));
  assert.ok(!T.looksGarbled('السلام عليكم كم سعر الغرفة'));
  assert.equal(T.dropInsha('Напишите даты, ин ша Аллах!'), 'Напишите даты!');
  assert.equal(T.dropHello('Ва алейкум ассалам! Да, есть'), 'Да, есть');
  assert.equal(T.dropHello('Салат есть'), 'Салат есть');
});

test('похожие тексты: одно и то же другими словами — да, другой вопрос или другая цифра — нет', () => {
  assert.ok(T.same('Клиент просит скидку за два номера', 'Клиент просит скидку за 2 номера') === false);
  assert.ok(!T.same('Есть ли парковка в отеле Hilton?', 'Есть ли бассейн в отеле Hilton?', 0.75));
  assert.ok(!T.same('Клиент просит скидку', 'Клиент просит счёт', 0.7));
  assert.ok(T.same('Можно ли оплатить картой?', 'Можно оплатить картой?', 0.75));
});

test('цены: из карточки и посчитанный итог — можно, выдуманная — нет', () => {
  assert.deepEqual(T.unknownPrices('4 ночи по 260 SAR — это 1040 SAR', ['Цена 260 SAR'], [4]), []);
  assert.deepEqual(T.unknownPrices('9 ночей по 260 SAR и 1 по 370 SAR, итого 2 710 SAR', ['260 SAR, 370 SAR']), []);
  assert.deepEqual(T.unknownPrices('Будет 555 SAR', ['Цена 260 SAR']), [555]);
});

test('новый бот отвечает только номерам для проверки, остальным — прежний', async () => {
  await say('79995550000', 'Здравствуйте');
  await until(() => toClient.length);
  assert.ok(!aiCalls[0].system.includes('КАК РАЗГОВАРИВАТЬ'));
  await say(TESTER, 'Здравствуйте, нужен отель');
  await until(() => toClient.length > 1);
  const s = aiCalls.at(-1);
  assert.match(s.system, /твоего руководителя зовут Муслим/);
  assert.match(s.system, /ИИ-помощник/);
  assert.ok(!s.prompt.includes(TESTER), 'телефон клиента в ИИ не уходит');
});

test('автоприветствие телефона — не ответ владельца; короткое «Ок» владельца — ответ', async () => {
  const AUTO = 'Ассаламу алейкум! Благодарим за обращение в компанию. Напишите ваш вопрос, мы скоро ответим.';
  await say('79995550001', 'Салам'); await say('79995550001', AUTO, { fromMe: true });
  const p = newTester(1);
  await say(p, 'Есть отель на март?');
  await say(p, AUTO, { fromMe: true });
  await until(() => toClient.some((m) => m.chatId.startsWith(p)));
  const c = contact(p);
  assert.ok(!(c.paused_until > Date.now()), 'бот не замолчал из-за автоприветствия');
  assert.equal(db.get("SELECT author FROM messages WHERE contact_id = ? AND text = ?", c.id, AUTO).author, 'auto');
  toClient = []; aiReply = REPLY({ reply: 'Окажем помощь с отелем' });
  await say(p, 'Ещё вопрос'); await until(() => toClient.length);
  await say(p, 'Ок', { fromMe: true });
  assert.ok(contact(p).paused_until > Date.now(), 'владелец ответил сам — бот молчит');
});

test('проверка ответа: второй раз не здоровается, «менеджер» → имя, выдуманная цена не уходит', async () => {
  const p = newTester(2);
  aiReply = REPLY({ reply: 'Ва алейкум ассалам! На какие даты?' });
  await say(p, 'Ассаламу алейкум'); await until(() => toClient.length);
  assert.match(toClient[0].text, /^Ва алейкум ассалам/);
  aiReply = REPLY({ reply: 'Ва алейкум ассалам! Наш менеджер проверит и ответит' });
  await say(p, 'С 5 марта'); await until(() => toClient.length > 1);
  assert.equal(toClient[1].text, 'Муслим проверит и ответит');
  aiCalls = [];
  aiReply = REPLY({ reply: 'Стоит 777 SAR за ночь' });
  await say(p, 'А сколько стоит?'); await until(() => toClient.length > 2);
  assert.equal(aiCalls.length, 3, 'цену просим исправить дважды, потом не отправляем');
  assert.match(aiCalls[1].prompt, /777/);
  assert.equal(toClient[2].text, 'Точную цену уточню и напишу вам здесь.');
  const q = await until(() => asks.liveQuestions(contact(p).id).find((x) => /сколько стоит/i.test(x.text)));
  assert.ok(q, 'цены нет — спросили владельца');
  assert.ok(tgTexts().some((t) => t.startsWith('❓')));
});

test('салам посреди переписки: отвечаем всегда, но сами второй раз не здороваемся', async () => {
  const p = newTester(20);
  aiReply = REPLY({ reply: 'Да, есть' });
  await say(p, 'Есть отель на март?'); await until(() => toClient.length);
  aiReply = REPLY({ reply: 'Я на связи. Чем могу помочь?' });
  await say(p, 'Ассаламу Алейкум'); await until(() => toClient.length > 1);
  assert.equal(toClient[1].text, 'Ва алейкум ассалам! Я на связи. Чем могу помочь?');
  assert.match(aiCalls.at(-1).prompt, /сначала ответь на приветствие/);
  aiReply = REPLY({ reply: 'Ва алейкум ассалам! На какие даты?' });
  await say(p, 'Нужен отель'); await until(() => toClient.length > 2);
  assert.equal(toClient[2].text, 'На какие даты?', 'салама не было — не здороваемся');
  const owe = (say) => T.owedHello([{ dir: 'in', text: say, at: 1, id: 1 }], []);
  assert.equal(owe('السلام عليكم ورحمة الله'), 'salam'); assert.equal(owe('Салам, есть отель?'), 'salam');
  assert.equal(owe('Здравствуйте'), 'hello'); assert.equal(owe('Салат есть?'), '');
  assert.match(T.giveSalam('كيف أساعدكم؟'), /^وعليكم السلام/);
  assert.equal(T.giveSalam('Ва алейкум ассалам, слушаю'), 'Ва алейкум ассалам, слушаю');
  assert.equal(T.giveSalam(''), '');
});

test('на что отвечает клиент, видно ИИ; прошлая карта и телефон скрыты', async () => {
  const p = newTester(3);
  await say(p, 'да, этот. Моя карта 4276 1234 5678 9012', { quoted: 'Hilton Suites, 5 минут до Харама' });
  await until(() => toClient.length);
  assert.match(aiCalls[0].prompt, /в ответ на: «Hilton Suites/);
  assert.ok(!aiCalls[0].prompt.includes('5678'));
});

test('голосовое не разобрать: клиенту честно, владельцу — само голосовое', async () => {
  const p = newTester(4);
  const file = path.join(DIR, 'v.ogg'); fs.writeFileSync(file, 'OggS');
  voice.setMockVoice(async () => ({ ok: true, text: 'Мы с вами, мы с вами, мы с вами, мы с вами', lang: 'ce', understood: false, meaning: 'про отель' }));
  aiReply = REPLY({ reply: 'Муслим послушает лично. Напишите главное текстом, пожалуйста', handoff: { needed: true, reason: 'Неразобранное голосовое', urgency: 'normal' } });
  await say(p, '', { media: { kind: 'audio', path: file, mime: 'audio/ogg' } });
  await until(() => toClient.length);
  assert.match(aiCalls[0].prompt, /голосовое не разобрано/);
  assert.ok(!aiCalls[0].prompt.includes('Мы с вами'), 'мусор в ИИ не попал');
  const v = tgCalls.filter((c) => c.method === 'sendVoice');
  assert.equal(v.length, 1);
  assert.match(v[0].params.caption, /про отель/);
  assert.ok(!tgTexts().some((t) => /Неразобранное/.test(t)), 'второго уведомления о том же нет');
  voice.setMockVoice(async () => ({ ok: true, text: 'Нужен отель на три ночи', lang: 'ru' }));
});

test('голосовое владельца не разобрано: помечаем, примерный смысл виден в панели, в ИИ не идёт', async () => {
  const p = newTester(41);
  const file = path.join(DIR, 'o.ogg'); fs.writeFileSync(file, 'OggS');
  const voiceOut = () => say(p, '', { fromMe: true, media: { kind: 'audio', path: file, mime: 'audio/ogg' } });
  const rows = () => db.all("SELECT text, unclear, file_text FROM messages WHERE contact_id = ? AND dir = 'out' AND media_kind = 'audio' ORDER BY id", contact(p).id);
  voice.setMockVoice(async () => ({ ok: true, text: '', lang: 'ru', understood: false, meaning: '' }));
  await voiceOut(); await until(() => rows()[0]?.unclear);
  voice.setMockVoice(async () => ({ ok: true, text: 'Отель хаза ю', lang: 'ce', understood: false, meaning: 'Отель хороший' }));
  await voiceOut(); await until(() => rows()[1]?.unclear);
  assert.deepEqual(rows().map((m) => ({ ...m })), [{ text: '', unclear: 1, file_text: '' }, { text: '', unclear: 1, file_text: 'Отель хороший' }]);
  voice.setMockVoice(async () => ({ ok: true, text: 'Нужен отель на три ночи', lang: 'ru' }));
});

test('владелец ведёт чат и замолчал: через 15 минут бот отвечает сам; «Отвечу сам» — только черновик', async () => {
  const p = newTester(5);
  await say(p, 'Есть номер на двоих?'); await until(() => toClient.length);
  const sec = Date.now(); // WhatsApp даёт время с точностью до секунды — оба сообщения в одну секунду
  await say(p, 'Сейчас проверю', { fromMe: true, at: sec });
  await say(p, 'Ну что там?', { at: sec }); await sleep(40);
  const c = contact(p);
  toClient = []; aiCalls = [];
  await care.careTick(); await sleep(40);
  assert.equal(aiCalls.length, 0, 'рано');
  shift(c.id, 16 * MIN);
  aiReply = REPLY({ reply: 'Да, на двоих есть' });
  await care.careTick();
  await until(() => toClient.length);
  assert.equal(toClient[0].text, 'Да, на двоих есть', 'знает — отвечает сам');
  assert.match(aiCalls[0].prompt, /Сейчас проверю/, 'видит, что написал владелец');
  assert.equal(care.contactDraft(c.id), null);
  // владелец нажал «Отвечу сам» — бот не вмешивается, только готовит черновик
  await press(`c:${c.id}:mine`);
  await say(p, 'А завтрак?', { at: Date.now() }); await sleep(40);
  shift(c.id, 16 * MIN);
  toClient = []; aiCalls = [];
  aiReply = REPLY({ reply: 'Проверяю, отвечу вам сегодня' });
  await care.careTick();
  const d = await until(() => care.contactDraft(c.id));
  assert.equal(toClient.length, 0, 'сам не пишет');
  await until(() => tgTexts().some((t) => /Проверяю, отвечу вам сегодня/.test(t)));
  await care.careTick(); await sleep(40);
  assert.equal(db.all('SELECT id FROM client_drafts WHERE contact_id = ?', c.id).length, 1, 'второй раз не готовит');
  await press(`e:${d.id}:ok`);
  assert.equal(toClient.at(-1).text, 'Проверяю, отвечу вам сегодня');
  assert.equal(care.getClientDraft(d.id).status, 'sent');
  await press(`e:${d.id}:ok`);
  assert.equal(toClient.length, 1, 'двойное нажатие не отправляет дважды');
});

test('режим «Черновик мне»: изменить словами, свой текст ответом, устаревает от нового сообщения', async () => {
  const p = '79995550077'; // не из списка проверки: режим работает в любом чате
  await say(p, 'Здравствуйте'); await until(() => toClient.length);
  const c = contact(p);
  await press(`m:${c.id}:draft`);
  toClient = [];
  aiReply = (o) => (o.schema.properties.text ? { text: 'Коротко: да' } : REPLY({ reply: 'Да, номера есть, подскажите даты' }));
  await say(p, 'Номера есть?');
  const d = await until(() => care.contactDraft(c.id));
  await until(() => care.getClientDraft(d.id).tg_msg);
  assert.equal(toClient.length, 0);
  await press(`e:${d.id}:edit`);
  const ask = tgCalls.filter((x) => x.method === 'sendMessage').length;
  await owner({ text: 'короче', reply_to_message: { message_id: nextMsgId - 1 } });
  assert.equal(care.getClientDraft(d.id).text, 'Коротко: да');
  assert.ok(tgCalls.filter((x) => x.method === 'sendMessage').length > ask);
  await owner({ text: 'Да, есть. Сколько вас?', reply_to_message: { message_id: care.getClientDraft(d.id).tg_msg } });
  assert.equal(toClient.at(-1).text, 'Да, есть. Сколько вас?');
  await say(p, 'Двое'); const d2 = await until(() => care.contactDraft(c.id));
  await say(p, 'и ребёнок'); await until(() => care.getClientDraft(d2.id).status === 'expired');
  assert.equal(care.getClientDraft(d2.id).status, 'expired');
  await press(`m:${c.id}:owner`);
  assert.equal(contact(p).mode, 'owner');
});

test('обещали ответ: одно напоминание через 30 минут, «Решено» снимает', async () => {
  const p = newTester(6);
  aiReply = REPLY({ reply: 'Муслим проверит и ответит', handoff: { needed: true, reason: 'Просит скидку', urgency: 'normal' } });
  await say(p, 'Скидку дадите?'); await until(() => toClient.length);
  const c = contact(p);
  assert.ok(c.promised_at);
  shift(c.id, 31 * MIN);
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Riyadh', hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
  if (hour >= 1 && hour < 7) return; // ночью владельца не будим
  await care.careTick(); await care.careTick();
  assert.equal(tgTexts().filter((t) => /Клиент ждёт вашего ответа/.test(t)).length, 1);
  assert.ok(care.waitingList().some((x) => x.id === c.id));
  await press(`c:${c.id}:done`);
  await care.careTick();
  assert.equal(contact(p).promised_at, 0);
  assert.ok(!care.waitingList().some((x) => x.id === c.id));
});

test('ответ не ушёл (WhatsApp отключался) — бот отправляет его позже', async () => {
  const p = newTester(7);
  waOk = false;
  await say(p, 'Есть отели в Медине?'); await until(() => aiCalls.length); await sleep(60);
  assert.equal(toClient.length, 0);
  waOk = true;
  shift(contact(p).id, 4 * MIN);
  await care.careTick();
  await until(() => toClient.length);
  assert.equal(toClient.length, 1);
  await care.careTick(); await sleep(50);
  assert.equal(toClient.length, 1);
  // на «спасибо» бот решил не отвечать — не пристаём
  aiReply = REPLY({ reply: '' });
  await say(p, 'Спасибо'); await until(() => contact(p).handled_id === db.get("SELECT MAX(id) m FROM messages WHERE contact_id = ? AND dir = 'in'", contact(p).id).m);
  shift(contact(p).id, 5 * MIN); aiCalls = [];
  await care.careTick(); await sleep(50);
  assert.equal(aiCalls.length, 0);
});

test('личный чат: бот молчит, спрашивает один раз и запоминает', async () => {
  const p = newTester(8);
  aiReply = REPLY({ reply: 'Привет!', counterpart: 'personal' });
  await say(p, 'Брат, мама звонила, перезвони ей'); await until(() => contact(p)?.kind);
  assert.equal(contact(p).kind, 'personal?');
  assert.equal(toClient.length, 0);
  await until(() => tgTexts().some((t) => /личный разговор/.test(t)));
  await press(`k:${contact(p).id}:p`);
  aiCalls = [];
  await say(p, 'Ну ты где?'); await sleep(60);
  assert.equal(contact(p).kind, 'personal');
  assert.equal(aiCalls.length, 0, 'личное в ИИ не уходит');
});

test('фото отеля из Telegram: подпись, альбом, карта; клиенту — один раз', async () => {
  const id = saveHotel({ name: 'Hilton Suites Makkah', city: 'Мекка', prices: 'Двухместный 900 SAR', prices_until: '2099-01-01', active: 1 });
  await owner({ photo: [{ file_id: 'a1' }], caption: 'Hilton Suites', media_group_id: 'g1' });
  await owner({ photo: [{ file_id: 'a2' }], media_group_id: 'g1' });
  await until(() => media.hotelMedia(id).length === 2);
  assert.equal(media.hotelMedia(id).length, 2);
  await owner({ text: 'Hilton Suites https://maps.app.goo.gl/abc123' });
  assert.equal(db.get('SELECT map_url FROM hotels WHERE id = ?', id).map_url, 'https://maps.app.goo.gl/abc123');
  assert.match(hotelsText({ strict: true }), new RegExp(`№${id} Hilton Suites Makkah[^\\n]*\\n\\(есть фото, есть карта\\)`));
  const p = newTester(9);
  aiReply = REPLY({ reply: 'Отправляю фото и карту', send_hotel_media: [id] });
  await say(p, 'Фото есть?'); await until(() => toClient.length >= 4);
  assert.equal(toClient.filter((m) => m.file).length, 2);
  assert.match(toClient.at(-1).text, /maps\.app\.goo\.gl/);
  toClient = [];
  await say(p, 'Ещё раз'); await until(() => toClient.length); await sleep(40);
  assert.equal(toClient.filter((m) => m.file).length, 0, 'то же самое второй раз не шлём');
  // прайс с ценами — не фото отеля
  const n = media.hotelMedia(id).length;
  aiReply = { reply: 'Прайс', lessons: [], hotels: [], answers: [], retire_lessons: [], bot_enabled: null, suppliers_paused: null, documents: [] };
  await owner({ photo: [{ file_id: 'a3' }], caption: 'Hilton Suites цены 950 SAR' });
  assert.equal(media.hotelMedia(id).length, n);
});

test('цена без срока новому боту не показывается', () => {
  saveHotel({ name: 'Без Даты', city: 'Мекка', prices: '123 SAR', active: 1 });
  assert.ok(!hotelsText({ strict: true }).includes('123 SAR'));
  assert.ok(hotelsText({}).includes('123 SAR'), 'прежний бот — как раньше');
});

test('файл клиента: бот видит текст, чек уходит владельцу файлом', async () => {
  const p = newTester(10);
  const file = path.join(DIR, 'check.txt'); fs.writeFileSync(file, 'Чек об операции. Сумма 2 000 SAR. Дата 25.12.2026. Карта 4276 1234 5678 9012');
  aiReply = REPLY({ reply: 'Спасибо! Муслим проверит поступление', payment_claim: { claimed: true, amount: 2000, currency: 'SAR', paid_on: '25.12.2026' } });
  await say(p, 'Оплатил', { media: { kind: 'document', path: file, name: 'check.txt' } });
  await until(() => tgCalls.some((c) => c.method === 'sendDocument'));
  assert.match(aiCalls[0].prompt, /Сумма 2 000 SAR/);
  assert.ok(!aiCalls[0].prompt.includes('5678'));
  assert.match(tgCalls.find((c) => c.method === 'sendDocument').params.caption, /2000 SAR, дата в чеке: 25\.12\.2026/);
});

test('клиент замолчал после цены: одно мягкое напоминание черновиком', async () => {
  const p = newTester(11);
  aiReply = REPLY({ reply: 'Стоит 900 SAR за ночь', stage: 'offer' });
  await say(p, 'Сколько Hilton Suites?'); await until(() => toClient.length);
  const c = contact(p);
  shift(c.id, 26 * HOUR); toClient = [];
  aiReply = { reply: 'Подскажите, актуален ещё Hilton?' };
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Riyadh', hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
  await care.careTick();
  if (hour < 11 || hour >= 20) { assert.equal(care.contactDraft(c.id), null, 'ночью и вечером не предлагаем'); return; }
  assert.equal(care.contactDraft(c.id).kind, 'followup');
  assert.equal(toClient.length, 0);
  care.skipClientDraft(care.contactDraft(c.id).id);
  await care.careTick();
  assert.equal(care.contactDraft(c.id), null);
});

test('новая поездка: старые даты не мешают; память о человеке остаётся', async () => {
  const p = newTester(12);
  aiReply = REPLY({ facts: { ...FACTS, city: 'makkah', check_in: '2027-02-10', guests: 2 }, memory: 'Ездит с мамой, просит отель рядом' });
  await say(p, 'Мекка 10 февраля, двое'); await until(() => toClient.length);
  aiReply = REPLY({ new_trip: true, facts: { ...FACTS, city: 'madinah' } });
  await say(p, 'Теперь хочу в Медину летом'); await until(() => toClient.length > 1);
  const f = JSON.parse(contact(p).facts);
  assert.equal(f.city, 'madinah'); assert.equal(f.check_in, undefined);
  assert.match(contact(p).memory, /мамой/);
});

test('единая инструкция: длинный текст ждёт «Принять»; вошедшие уроки новому боту не дублируются', async () => {
  const id = learning.addLesson({ text: 'Минимум пять ночей в Рамадан', source: 'teach' });
  const long = 'Ты помощник, отвечай коротко и уважительно. '.repeat(20);
  aiReply = (o) => (o.schema.properties.instruction ? { instruction: 'Отвечай коротко. В Рамадан минимум пять ночей.', changes: ['Собрал'], conflicts: [], left_out: [] }
    : { reply: 'Ок', lessons: [], hotels: [], answers: [], retire_lessons: [], bot_enabled: null, suppliers_paused: null, documents: [] });
  await owner({ text: long });
  assert.ok(inst.getInstructionDraft());
  assert.equal(inst.instructionText(), '', 'до одобрения не действует');
  assert.match(lastTg().text, /Новый вариант единой инструкции/);
  assert.match(persona.buildSystemNew({ now: 'сейчас' }), /Минимум пять ночей в Рамадан/);
  await press('i:ok');
  const s = persona.buildSystemNew({ now: 'сейчас' });
  assert.match(s, /В Рамадан минимум пять ночей/);
  assert.ok(!s.includes('Минимум пять ночей в Рамадан'), 'урок уже внутри инструкции');
  learning.addLesson({ text: 'Новое указание', source: 'teach' });
  assert.match(persona.buildSystemNew({ now: 'сейчас' }), /НОВЫЕ УКАЗАНИЯ[^]*Новое указание/);
  assert.equal(db.get('SELECT status FROM lessons WHERE id = ?', id).status, 'active', 'прежнему боту урок ещё нужен');
  assert.ok(inst.archiveAbsorbed() >= 1);
  assert.equal(db.get('SELECT status FROM lessons WHERE id = ?', id).status, 'archived');
  assert.ok(inst.unarchiveAbsorbed() >= 1, 'вернули прежнего бота — вернули и его уроки');
  assert.equal(db.get('SELECT status FROM lessons WHERE id = ?', id).status, 'active');
});

test('исправить ответ прямо из Telegram', async () => {
  const p = newTester(13);
  aiReply = REPLY({ reply: 'Неудачный ответ клиенту' });
  await say(p, 'Вопрос'); await until(() => toClient.length);
  await press(`c:${contact(p).id}:fix`);
  assert.match(lastTg().text, /Неудачный ответ клиенту/);
  const none = { retire_lessons: [], duties: [], manner: null };
  aiReply = (o) => (o.schema.properties.understood ? { understood: 'Отвечать иначе', better: 'Надо было так', lessons: [{ kind: 'rule', text: 'Отвечай иначе в таких случаях' }], ...none } : REPLY({ reply: 'Новый ответ' }));
  await owner({ text: 'Надо было так', reply_to_message: { message_id: nextMsgId - 1 } });
  const pr = B.listProposals()[0];
  await B.proposalReady(pr.id);
  assert.equal(db.get("SELECT COUNT(*) n FROM lessons WHERE text = 'Отвечай иначе в таких случаях'").n, 0, 'без «Применить» ничего не меняется');
  const card = tgCalls.filter((x) => x.method === 'sendMessage').at(-1).params;
  assert.match(card.text, /Сейчас: Неудачный ответ клиенту[\s\S]*Станет: Новый ответ/);
  await press(`a:${pr.id}:ok`);
  assert.equal(db.get("SELECT status FROM lessons WHERE text = 'Отвечай иначе в таких случаях'").status, 'active');
  assert.equal(db.get("SELECT corrected FROM messages WHERE contact_id = ? AND author = 'bot'", contact(p).id).corrected, 'Надо было так');
  assert.equal(toClient.length, 1, 'клиенту исправление не уходит');
});

test('настройки характера попадают в инструкцию, запрещённые слова не проходят', () => {
  const s = persona.buildSystemNew({ now: 'x', over: { insha: 'never', banned: 'уважаемый клиент', ownerName: 'Хасан' } });
  assert.match(s, /зовут Хасан/); assert.match(s, /«Ин ша Аллах» не пиши/); assert.match(s, /«уважаемый клиент»/);
  assert.equal(persona.reviewReply('Уважаемый клиент, да', { over: { banned: 'уважаемый клиент' }, sources: [] }).problems.length, 1);
  const lang = (say, reply) => persona.reviewReply(reply, { msgs: [{ dir: 'in', author: 'client', text: say, at: Date.now() }], sources: [] }).problems.length;
  assert.equal(lang('Ассаламу алейкум', 'وعليكم السلام، كيف يمكنني مساعدتكم؟'), 1);
  assert.equal(lang('Ассаламу алейкум', 'Ва алейкум ассалам! Чем помочь?'), 0);
  assert.equal(lang('السلام عليكم، كم سعر الغرفة؟', 'Подскажите даты'), 1);
  assert.equal(lang('السلام عليكم', 'وعليكم السلام، تفضلوا'), 0);
  const robot = (say, reply) => persona.reviewReply(reply, { msgs: [], pending: [{ dir: 'in', author: 'client', text: say, at: Date.now() }], sources: [] }).problems.length;
  for (const say of ['Вы робот что ли? Я уже два раза написал', 'Это бот?', 'вы бот', 'Я с человеком говорю?']) { assert.equal(robot(say, 'Извините, сейчас поможем'), 1, say); assert.equal(robot(say, 'Я ИИ-помощник Муслима, он тоже на связи'), 0, say); }
  for (const say of ['Можно вывести работу?', 'Есть отель на 5 ночей?', 'Номер на одного человека есть?']) assert.equal(robot(say, 'Да, есть'), 0, say);
  const human = persona.replyAfterMs('х'.repeat(120));
  assert.ok(human >= 20000 && human <= 60000);
});

test('экзамен: ИИ попросил подождать — ждём и продолжаем', async () => {
  exam.setExamPace({ gapMs: 0, waitMs: 5 });
  let n = 0;
  setMockAi(async (o) => (++n === 1 ? { ok: false, code: 'limit', brief: true, message: '429' } : { ok: true, data: o.schema.properties.marks ? { marks: [] } : REPLY({ reply: 'На какие даты?' }) }));
  const r = await exam.runExam({ only: ['hello'] });
  assert.equal(r.total, 1); assert.equal(r.rows[0].answer, 'Ва алейкум ассалам! На какие даты?');
  db.kvSet('exam_history', []);
  setMockAi(async (o) => { aiCalls.push(o); const x = typeof aiReply === 'function' ? await aiReply(o) : aiReply; return { ok: true, data: x || REPLY() }; });
});

test('экзамен: все клиенты, выдуманная цена и анкета раньше времени видны, есть сравнение с прошлым', async () => {
  aiReply = (o) => (o.schema.properties.marks ? { marks: exam.SCENARIOS.map((s) => ({ id: s.id, score: 4, note: '' })) } : REPLY({ reply: 'Подскажите, пожалуйста, на какие даты?' }));
  const before = db.get('SELECT COUNT(*) n FROM messages').n;
  const a = await exam.runExam();
  assert.equal(a.total, exam.SCENARIOS.length);
  assert.ok(a.passed < a.total);
  assert.ok(a.rows.find((r) => r.id === 'angry').problems.length);
  assert.equal(db.get('SELECT COUNT(*) n FROM messages').n, before, 'в чаты ничего не пишет');
  assert.equal(toClient.length, 0);
  const b = await exam.runExam();
  assert.equal(b.prev.passed, a.passed);
  assert.match(exam.examText(b), /Прошлый раз/);
});
