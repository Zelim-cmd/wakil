// Самостоятельный бот: кто решает, вопрос владельцу и передача ответа, реквизиты, срочное, «Применить», «было — стало», ночи, курс,
// картинки в PDF и страница «Поведение бота». Отели, цены и телефоны здесь выдуманы.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-behavior-'));
process.env.WAKIL_DATA = DIR;
const { loadConfig, patchConfig, config, paths } = await import('../src/config.mjs');
const db = await import('../src/db.mjs');
const { setMockAi } = await import('../src/ai/providers.mjs');
const hub = await import('../src/channels/hub.mjs');
const agent = await import('../src/agent.mjs');
const care = await import('../src/care.mjs');
const persona = await import('../src/persona.mjs');
const duties = await import('../src/duties.mjs');
const cal = await import('../src/calendar.mjs');
const asks = await import('../src/asks.mjs');
const B = await import('../src/behavior.mjs');
const P = await import('../src/prices.mjs');
const K = await import('../src/knowledge.mjs');
const T = await import('../src/text.mjs');
const C = await import('../src/pricecheck.mjs');
const media = await import('../src/media.mjs');
const { pdfPictures, png } = await import('../src/pdfimages.mjs');
const tg = await import('../src/telegram.mjs');
const { startServers } = await import('../src/web.mjs');

const MIN = 60000, DAY = 86400000, OWNER = '555000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(15); } return fn(); }
const day = (n) => new Date(Date.now() + n * DAY).toISOString().slice(0, 10);
let toClient = [], tgCalls = [], aiCalls = [], aiReply = null, nextMsgId = 100, srv, base;
const FACTS = { city: null, hotels: [], check_in: null, check_out: null, nights: null, guests: null, rooms: null, room_type: null, meals: null, budget: null, budget_note: null, currency: null, trip_type: null, nationality: null, location_pref: null, notes: null, adults: null, children: null, distance: null };
const REPLY = (o = {}) => ({ reply: 'Ответ бота', language: 'ru', client_name: null, handoff: { needed: false, reason: '', urgency: 'low' }, facts: FACTS, send_documents: [], request_ready: false, supplier_request: null, stage: 'consulting', lost_reason: null,
  payment_claim: { claimed: false, amount: null, currency: null, paid_on: null }, summary: 'Клиент хочет отель', counterpart: 'client', new_trip: false, memory: '', send_hotel_media: [], ask_owner: null, urgent: false, wants_requisites: false, ...o });
const NONE = { lessons: [], retire_lessons: [], duties: [], manner: null };

const MOCK = async (o) => { aiCalls.push(o); const r = typeof aiReply === 'function' ? await aiReply(o) : aiReply; return r?.fail ? { ok: false, code: 'error', message: 'нет связи' } : { ok: true, data: r || REPLY() }; };

before(async () => {
  loadConfig();
  patchConfig({ panel: { port: 0, webhookPort: 0 }, behavior: { botEnabled: true, debounceSec: 0, humanDelay: false, rollout: 'all' }, telegram: { token: 'TEST', bindCode: 'x', ownerChatId: OWNER },
    business: { ramadan: { from: '2027-02-08', lastFrom: '2027-02-28', to: '2027-03-10' }, weekend: [4, 5] } });
  db.openDb(paths.db);
  db.kvSet('care_since', { key: `all|${config().behavior.testPhones || ''}`, at: Date.now() - 2 * DAY });
  hub.onInbound(agent.handleInbound);
  hub.register('waqr', {
    send: async (chatId, text) => { toClient.push({ chatId, text }); return { ok: true, extId: 'w' + Math.random() }; },
    sendFile: async (chatId, file) => { toClient.push({ chatId, file }); return { ok: true, extId: 'f' + Math.random() }; }, status: () => ({ state: 'connected' }),
  });
  tg.setTelegramApi(async (method, params) => {
    tgCalls.push({ method, params });
    if (method === 'getMe') return { id: 1, username: 'wakil_test_bot' };
    if (method === 'getUpdates') { await sleep(50); return []; }
    return /^send/.test(method) ? { message_id: nextMsgId++ } : true;
  });
  setMockAi(MOCK);
  await tg.syncTelegram();
  srv = startServers(); await srv.ready;
  base = `http://127.0.0.1:${srv.panel.address().port}`;
});
after(async () => { srv.panel.close(); srv.hooks.close(); tg.stopTelegram(); await sleep(150); db.closeDb(); fs.rmSync(DIR, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
beforeEach(() => { toClient = []; tgCalls = []; aiCalls = []; aiReply = null; });

let ext = 0;
const say = (phone, text, o = {}) => agent.handleInbound({ channel: 'waqr', chatId: `${phone}@s.whatsapp.net`, phone, name: 'Клиент', text, extId: 'e' + ++ext, at: Date.now(), ...o });
const contact = (phone) => db.get('SELECT * FROM contacts WHERE chat_id = ?', `${phone}@s.whatsapp.net`);
const sent = () => tgCalls.filter((c) => c.method === 'sendMessage').map((c) => ({ ...c.params, id: 0 }));
const lastTg = () => sent().at(-1);
const press = (data) => tg.handleUpdate({ callback_query: { id: '1', data, from: { id: Number(OWNER) }, message: { chat: { id: Number(OWNER) }, message_id: 1 } } });
const owner = (o) => tg.handleUpdate({ update_id: 1, message: { message_id: nextMsgId++, chat: { id: Number(OWNER), type: 'private' }, from: { first_name: 'Х' }, ...o } });
const buttons = (m) => (m.reply_markup?.inline_keyboard || []).flat();
const api = async (p, body) => { const r = await fetch(base + p, body === undefined ? {} : { method: 'POST', headers: { 'content-type': 'application/json', 'x-wakil': '1' }, body: JSON.stringify(body) }); return { status: r.status, ...(await r.json()) }; };

test('ночи: выходные — четверг и пятница, последние 10 ночей Рамадана отдельно', () => {
  assert.equal(cal.nightsOf('2027-01-10', '2027-01-15').length, 5);
  assert.deepEqual(cal.nightsOf('2027-01-15', '2027-01-10'), []);
  assert.ok(cal.isWeekend('2027-01-14') && cal.isWeekend('2027-01-15') && !cal.isWeekend('2027-01-16'), '14 января 2027 — четверг');
  assert.match(cal.nightsLine('2027-01-11', '2027-01-16'), /5 ночей.*будней — 3.*выходных — 2/);
  assert.match(cal.nightsLine('2027-02-28', '2027-03-10'), /весь пакет/);
  assert.match(cal.nightsLine('2027-02-25', '2027-03-04'), /По ночам — 3.*часть пакета/);
  const rules = cal.calendarRules(Date.parse('2027-01-01'));
  assert.match(rules, /Первые 20 ночей/); assert.match(rules, /четверг и пятница/);
  assert.doesNotMatch(cal.calendarRules(Date.parse('2027-05-01')), /Рамадан/, 'прошёл — не напоминаем');
});

test('курс: слова владельца, границы, старый курс, перевод не считается выдумкой', () => {
  assert.deepEqual(cal.parseRates('рубль 20,5, usdt 3.7'), { rub: 20.5, usdt: 3.7 });
  assert.equal(cal.parseRates('1 риял = 21').rub, 21);
  assert.throws(() => cal.setRates({ rub: 9999 }));
  cal.setRates({ rub: '20,5', usdt: 3.7 });
  assert.match(cal.ratesHuman(), /20,5 ₽/);
  assert.equal(cal.ratesOld(), false); assert.equal(cal.ratesOld(Date.now() + 8 * DAY), true);
  assert.deepEqual(T.unknownPrices('2 ночи — 600 SAR, примерно 12 300 ₽', ['300 SAR'], [2], [20.5]), []);
  assert.deepEqual(T.unknownPrices('Примерно 19 000 ₽', ['300 SAR'], [2], [20.5]), [19000]);
});

test('расписанная сумма должна сходиться', () => {
  const wrong = (t) => C.wrongSums(t).map((x) => [x.said, x.right]);
  assert.deepEqual(wrong('Тестовый Утёс, 4-местный — 2 200 SAR (400 + 350×4), без питания.'), [[2200, 1800]]);
  assert.deepEqual(wrong('140 SAR × 4 ночи × 1 номер = 580 SAR'), [[580, 560]]);
  assert.deepEqual(wrong('4 ночи по 310 SAR = 1 340 SAR'), [[1340, 1240]]);
  for (const ok of ['1 500 SAR (340 + 290×4)', '140 SAR × 4 ночи × 1 номер = 560 SAR.', '• 1 000 SAR (200×5)', '3 ночи по 310 SAR = 930 SAR, 2 ночи по 420 SAR = 840 SAR, итого 1770 SAR',
    '1 120 SAR (140 × 4 ночи × 2 номера), завтрак отдельно', '560 SAR × 22,5 = 12 600 ₽', '560 SAR — примерно 12 600 ₽ (560 × 22,47)', 'Пакет 10 300 SAR (5 + 5 ночей)', '1 700 SAR (340 × 1, 340 × 4)',
    '560 SAR — примерно 12 320 ₽ по курсу 1 риял = 22 ₽', 'с 20 по 26 января это 6 ночей', '560 SAR × 22 ₽ = 12 320 ₽, точный курс — в день оплаты', '4 ночи по 140 SAR = 560 SAR, это примерно 12 320 ₽ (1 SAR = 22 ₽)',
    '720 SAR (180×4), Другой — 1 560 SAR (390×4, без питания)', 'с 12 по 17 февраля — 5 ночей', 'Отель 4* (2 номера), 950 м до Харама']) assert.deepEqual(wrong(ok), [], ok);
});

test('цена — из карточки того отеля, о котором речь, и того номера, который нужен', async () => {
  const a = K.saveHotel({ name: 'Zarqa Tower Hotel', city: 'makkah', prices: '1–10 Рамадана — за номер за ночь: 2-местный — 351 SAR, 3-местный — 401 SAR, 4-местный — 451 SAR\nЗавтрак — 41 SAR', prices_until: day(90) });
  const b = K.saveHotel({ name: 'Marjan Plaza', city: 'makkah', prices: 'Номер на 1–4 гостей: будни 441 SAR, выходные 541 SAR', prices_until: day(90) });
  const see = (t, o = {}) => C.hotelPrices(t, { nights: 5, ...o });
  const clean = (t, o) => assert.deepEqual(see(t, o), { alien: [], size: [], days: [] }, t);
  clean('• Zarqa Tower, 4-местный — 2 255 SAR (451×5)\n• Marjan Plaza — 2 205 SAR (441×5)');
  assert.match(see('• Zarqa Tower — 2 205 SAR за 5 ночей').alien[0], /Zarqa Tower Hotel: 2 205/, '441 × 5 — цена соседнего отеля');
  assert.match(see('Zarqa Tower, 4-местный: 351 SAR за ночь').size[0], /2-местного, а 4-местный там 451/);
  assert.match(see('سعر الغرفة الرباعية: فندق Zarqa Tower من 351 ريال').size[0], /4-местный там 451/, 'и по-арабски');
  assert.match(see('Zarqa Tower — 351 SAR за ночь', { asked: 'нужен четырёхместный номер' }).size[0], /451/);
  clean('Zarqa Tower: 2-местный — 351 SAR, 4-местный — 451 SAR');
  clean('Zarqa Tower — 451 SAR за ночь. Marjan Plaza дешевле: 441 SAR', { asked: '4-местный' });
  clean('Zarqa Tower или Marjan Plaza: 451 и 441 SAR за ночь');
  clean('Zarqa Tower — 451 SAR, завтрак 41 SAR с человека', { asked: '4-местный' });
  clean('Zarqa Tower — 400 SAR, как договаривались', { extra: ['Муслим: отдам за 400'] });
  // итог без расписанных слагаемых: разные номера, будни с выходными, питание на всех
  clean('Zarqa Tower — 9 020 SAR за 5 ночей', { rooms: 4 });                         // (451 × 4) × 5
  clean('Zarqa Tower — 8 520 SAR за 5 ночей: два 4-местных и два 3-местных');         // (451 × 2 + 401 × 2) × 5
  clean('Marjan Plaza — 2 405 SAR за 5 ночей');                                      // 441 × 3 + 541 × 2
  clean('Zarqa Tower с завтраком — 3 075 SAR за 5 ночей', { rooms: 1, guests: 4 });   // (451 + 41 × 4) × 5
  assert.equal(see('Zarqa Tower — 9 999 SAR за 5 ночей').alien.length, 1);
  // риал пишут по-разному — чужая цена не проходит ни в какой записи
  for (const w of ['SAR', 'SR', 'риалов', 'риялов', 'реалов', 'саудовских риалов', 'riyals', 'ريال']) {
    clean(`Zarqa Tower — 2 255 ${w} за 5 ночей`);
    assert.equal(see(`Zarqa Tower — 9 999 ${w} за 5 ночей`).alien.length, 1, w);
    assert.deepEqual(T.pricesIn(`выйдет 9 999 ${w} за номер`), [9999], w);
  }
  assert.deepEqual(T.pricesIn('Есть 3 реальных варианта, 5 ночей'), []);
  // и совсем без валюты
  for (const t of ['Zarqa Tower — 2 255 за 5 ночей', 'Zarqa Tower: итого 2 255', 'Zarqa Tower — 2 255 (451 × 5)']) clean(t);
  for (const t of ['Zarqa Tower — 9 999 за 5 ночей', 'Zarqa Tower: итого 9 999', 'Zarqa Tower — 9 999.', 'Zarqa Tower выйдет примерно 9 999']) assert.equal(see(t).alien.length, 1, t);
  for (const t of ['26–30 января, 4 ночи, 950 м до Харама', 'Рамадан 2027 — 30 дней', 'заезд 27.02.2027, выезд 09.03.2027', 'Итого 10 ночей, всего 14 человек', 'выезд — 30 января', 'номер на 2–4 гостей']) assert.deepEqual(T.replyPrices(t), [], t);
  // рубли и USDT пересчитываем обратно в риалы; сам курс — не цена
  for (const t of ['Zarqa Tower — примерно 9 922 ₽ за ночь, 49 600 ₽ за 5 ночей', 'Zarqa Tower — 2 255 SAR, это примерно 49 600 ₽ по курсу 1 риял = 22 ₽', 'Marjan Plaza — около 52 900 ₽ за 5 ночей']) clean(t, { rates: [22] });
  assert.equal(see('Zarqa Tower — примерно 60 000 ₽ за 5 ночей', { rates: [22] }).alien.length, 1);
  // весь путь: первый раз ошибся, исправил; ошибся трижды — цену не отправляем, а спрашиваем владельца
  const p = '79990001071'; let n = 0;
  aiReply = (o) => (o.purpose === 'reply' ? REPLY({ reply: ++n < 3 ? 'Zarqa Tower, 4-местный — 2 205 SAR (401 + 351×4)' : 'Zarqa Tower, 4-местный — 2 255 SAR (451×5)', facts: { ...FACTS, nights: 5 } }) : NONE);
  await say(p, 'Zarqa Tower на 5 ночей, 4-местный, сколько?'); await until(() => toClient.length);
  assert.equal(toClient[0].text, 'Zarqa Tower, 4-местный — 2 255 SAR (451×5)');
  assert.match(aiCalls.filter((o) => o.purpose === 'reply')[1].prompt, /неверно посчитано: «401 \+ 351×4» — это 1805, а не 2205/);
  toClient = []; tgCalls = [];
  aiReply = (o) => (o.purpose === 'reply' ? REPLY({ reply: 'Zarqa Tower — 2 205 SAR (401 + 351×4)' }) : NONE);
  await say(p, 'А точно?'); await until(() => toClient.length);
  assert.equal(toClient[0].text, 'Точную цену уточню и напишу вам здесь.');
  assert.ok(await until(() => sent().some((m) => /^❓ Цена/.test(m.text))), 'цену спросили у владельца');
  for (const id of [a, b]) K.saveHotel({ id, active: 0 });
});

test('будни и выходные считаются по календарю и по строкам прайса на нужные даты', async () => {
  // 12 февраля 2027 — пятница: одна ночь по выходному тарифу и четыре по будням
  const id = K.saveHotel({ name: 'Lazurit Grand', city: 'makkah', prices_until: '2027-03-20',
    prices: '08.02–17.02.2027 — 4-местный номер: будни 291 SAR, выходные 341 SAR.\n17.02–27.02.2027 — 4-местный номер: будни 341 SAR, выходные 441 SAR.\nИфтар 81 SAR' });
  const see = (t, o = {}) => C.hotelPrices(t, { from: '2027-02-12', to: '2027-02-17', nights: 5, ...o });
  assert.deepEqual(see('Lazurit Grand — 1 505 SAR (341 + 291×4)'), { alien: [], size: [], days: [] });
  assert.match(see('Lazurit Grand — 1 555 SAR (2 выходные × 341 + 3 будних × 291)').days[0], /будней — 4 ночи, по тарифу выходных — 1/);
  assert.equal(see('Lazurit Grand: 291 × 5 = 1 455 SAR').days.length, 1, 'забыл про выходную ночь');
  assert.equal(see('Lazurit Grand — 1 555 SAR за 5 ночей').alien.length, 1, 'и без расписанной суммы');
  assert.match(see('Lazurit Grand — 1 455 SAR за 5 ночей').days[0], /1 455 — это 291 за каждую ночь/, 'будний тариф на все ночи');
  assert.equal(see('Lazurit Grand — 1 505 SAR (301 × 5)').alien.length, 1, 'итог случайно верный, а цены 301 в карточке нет');
  assert.deepEqual(see('Lazurit Grand — 3 010 SAR за 5 ночей, 2 номера', { rooms: 2 }), { alien: [], size: [], days: [] });
  assert.match(see('Lazurit Grand — 2 205 SAR (441 × 5)').size[0], /441 — цена на другие даты/);
  assert.deepEqual(see('Lazurit Grand — 2 205 SAR (441 × 5)', { from: '', to: '' }).days, [], 'дат не знаем — не спорим');
  K.saveHotel({ id, active: 0 });
});

test('даты из слов клиента: ночи посчитаны уже в первом ответе', async () => {
  const at = Date.parse('2026-12-28T00:00:00Z'), d = (t) => { const r = cal.datesIn(t, at); return r && `${r.from} ${r.to}`; };
  for (const [t, want] of [['с 12 по 17 февраля, нас четверо', '2027-02-12 2027-02-17'], ['14 человек, 20 января на 6 ночей', '2027-01-20 2027-01-26'], ['на 4 ночи с 12 января', '2027-01-12 2027-01-16'],
    ['заезд 26 января, выезд 30 января', '2027-01-26 2027-01-30'], ['26.01–30.01', '2027-01-26 2027-01-30'], ['с 28 декабря по 3 января', '2026-12-28 2027-01-03'],
    ['5 марта', null], ['1.5 км до Харама', null], ['с 31 июня по 2 июля', null], ['с 1 по 5 марта на 9 ночей', null]]) assert.equal(d(t), want, t);
  const c = { id: 0, channel: 'test', facts: '{}', created_at: Date.now() }, m = { id: 1, dir: 'in', author: 'client', text: 'нас четверо, с 12 по 17 февраля', at: Date.now() };
  assert.match(agent.buildPromptNew(c, [m], { pending: [m] }), /НОЧИ \(посчитано точно.*5 ночей.*будней — 4, по тарифу выходных — 1/);
});

test('всё для заказа известно — бот обязан спросить «всё верно?»', () => {
  const pending = [{ dir: 'in', author: 'client', text: 'Запишите: Тестовый Маяк, с 10 по 14 марта, двое, один номер', at: Date.now() }];
  const facts = { hotels: ['Тестовый Маяк'], check_in: '2027-03-10', check_out: '2027-03-14', guests: 2, rooms: 1 };
  const see = (reply, o = {}) => persona.reviewReply(reply, { msgs: pending, pending, facts, result: { ask_owner: { question: 'Сколько стоит завтрак?' } }, ...o }).problems.join();
  assert.match(see('Записал, по завтраку уточню.'), /спроси «Всё верно\?»/);
  assert.equal(see('Записал, по завтраку уточню. Всё верно?'), '');
  assert.equal(see('Записал, проверяем.', { ordered: true }), '', 'заявка уже у владельца');
  assert.equal(see('Записал, проверяем.', { facts: { ...facts, check_out: null } }), '', 'не всё известно');
});

test('английское слово посреди русского текста — переписать', () => {
  const see = (t, said = '') => persona.reviewReply(t, { msgs: said ? [{ dir: 'in', author: 'client', text: said, at: Date.now() }] : [] }).problems.join();
  assert.match(see('Советую этот отель: он comfortably укладывается в бюджет'), /английские слова: comfortably/);
  assert.doesNotMatch(see('Отель Zarqa Tower by Hilton, прайс в PDF, проверьте на nusuk.sa'), /английские/);
  assert.doesNotMatch(see('Завтрак — это breakfast, да', 'а breakfast есть?'), /английские/);
  assert.doesNotMatch(see('Your room is ready for these dates'), /английские/);
});

test('ИИ просит подождать: клиента не отсылаем к владельцу, а повторяем', async () => {
  const ai = await import('../src/ai/providers.mjs'); ai.setPatience(5);
  let n = 0; const p = '79990001073';
  setMockAi(async (o) => { if (o.purpose !== 'reply') return { ok: true, data: NONE }; return ++n < 3 ? { ok: false, code: 'limit', brief: true, message: '429' } : { ok: true, data: REPLY({ reply: 'Да, поможем' }) }; });
  await say(p, 'Поможете с отелем?'); await until(() => toClient.length);
  assert.deepEqual(toClient.map((m) => m.text), ['Да, поможем']);
  assert.ok(!contact(p).attention);
  setMockAi(MOCK);
});

test('пообещал уточнить — вопрос владельцу уйдёт обязательно; скидка не теряется за вопросом о цене', async () => {
  assert.ok(T && persona.promisesToAsk('Скидку уточню и напишу вам здесь.'));
  assert.ok(!persona.promisesToAsk('Наличие уточним перед бронью.') && !persona.promisesToAsk('Уточните, пожалуйста, даты'));
  const p = '79990001072';
  aiReply = (o) => (o.purpose === 'reply' ? REPLY({ reply: 'Про лифт уточню и напишу вам здесь.' }) : NONE);
  await say(p, 'В отеле есть лифт?'); await until(() => toClient.length);
  const c = contact(p);
  assert.ok(await until(() => asks.liveQuestions(c.id).some((q) => /лифт/.test(q.text))), 'ИИ забыл спросить — спросили за него');
  // ждём ответ про лифт, а человек просит скидку: это другой вопрос
  toClient = []; aiCalls = [];
  aiReply = (o) => (o.purpose !== 'reply' ? NONE : /topic = discount/.test(o.prompt.split('ИСПРАВЬ В НЁМ')[1] || '')
    ? REPLY({ reply: 'Скидку уточню и напишу вам здесь.', ask_owner: { question: 'Клиент просит скидку на Тестовый отель, 5 ночей', topic: 'discount' } }) : REPLY({ reply: 'Скидку уточню и напишу вам здесь.' }));
  await say(p, 'А скидку сделаете?'); await until(() => toClient.length);
  assert.match(aiCalls.find((o) => o.purpose === 'reply').prompt, /ЖДЁМ ОТВЕТА ВЛАДЕЛЬЦА.*\[.+\] .*лифт/);
  assert.ok(await until(() => asks.liveQuestions(c.id).some((q) => q.topic === 'discount')), 'вопрос о скидке ушёл владельцу');
});

test('итог с подытогами проходит, лишняя цена — нет', () => {
  const card = ['Будни 310 SAR, выходные 420 SAR, завтрак 45 SAR'];
  assert.deepEqual(T.unknownPrices('3 ночи по 310 SAR = 930 SAR, 2 ночи по 420 SAR = 840 SAR, итого 1770 SAR', card), []);
  assert.deepEqual(T.unknownPrices('Итого 1800 SAR за 5 ночей', card, [5]), [1800]);
});

test('кто решает: переключатель меняет слова для ИИ, цены прячутся, если их называет владелец', () => {
  K.saveHotel({ name: 'Тестовый Маяк', city: 'makkah', prices: 'Двухместный — 310 SAR/ночь', prices_until: day(60), distance: '400 м' });
  assert.equal(duties.duty('discount'), 'ask');
  assert.match(persona.buildSystemNew({ now: 'x' }), /310 SAR/);
  duties.setDuties({ price: 'owner', чужое: 'self', discount: 'абв' });
  assert.equal(duties.duty('price'), 'owner'); assert.equal(duties.duty('discount'), 'ask', 'незнакомое не записали');
  assert.doesNotMatch(persona.buildSystemNew({ now: 'x' }), /310 SAR/);
  duties.setDuties({ price: 'self' });
  assert.match(persona.buildSystemNew({ now: 'x' }), /310 SAR/);
});

test('бот не отсылает к владельцу, если цена есть: один раз просим ответить самому', async () => {
  const answers = [REPLY({ reply: 'Муслим уточнит цену и ответит вам' }), REPLY({ reply: 'Двухместный — 310 SAR за ночь. Наличие проверим перед бронью' })];
  aiReply = () => answers.shift();
  await say('79990000001', 'Сколько стоит Тестовый Маяк?'); await until(() => toClient.length);
  assert.equal(aiCalls.length, 2);
  assert.match(aiCalls[1].prompt, /должен ответить сам|назови её/);
  assert.match(toClient[0].text, /310 SAR/);
  assert.equal(sent().length, 0, 'владельца не беспокоили');
});

test('чего нет в знаниях: клиенту ответ, владельцу вопрос; ответ владельца бот передаёт сам и запоминает', async () => {
  const p = '79990000002';
  aiReply = REPLY({ reply: 'Двухместный — 310 SAR. Про парковку уточню и напишу', ask_owner: { question: 'Есть ли у Тестовый Маяк парковка и сколько стоит?', topic: 'unknown' } });
  await say(p, 'Сколько стоит и есть ли парковка?'); await until(() => sent().length);
  const c = contact(p);
  assert.equal(toClient.length, 1);
  assert.equal(c.attention, 0, 'разговор остаётся у бота');
  assert.match(lastTg().text, /парковка/);
  const card = nextMsgId - 1, q = asks.liveQuestions(c.id)[0];
  // тот же вопрос другими словами второй раз не шлём
  assert.equal(await asks.askOwner(c, { question: 'Есть ли парковка у Тестовый Маяк и сколько она стоит?', topic: 'unknown' }), null);
  aiCalls = []; toClient = [];
  aiReply = (o) => (o.schema.properties.remember ? { reply: 'Парковка есть, 35 SAR в сутки', remember: 'Вопрос: есть ли парковка в Тестовый Маяк? Ответ: есть, 35 SAR в сутки.' } : REPLY());
  await owner({ text: 'есть, 35 в сутки', reply_to_message: { message_id: card } });
  assert.equal(toClient.at(-1).text, 'Парковка есть, 35 SAR в сутки');
  assert.equal(asks.getQuestion(q.id).status, 'answered');
  assert.ok(db.get("SELECT id FROM lessons WHERE text LIKE '%парковка%' AND status = 'active'"), 'запомнил для всех');
  await owner({ text: 'есть, 35 в сутки', reply_to_message: { message_id: card } });
  assert.equal(toClient.length, 1, 'второй раз клиенту не ушло');
});

test('число из ответа владельца не теряется; ИИ не ответил — предлагаем отправить слова владельца как есть', async () => {
  const p = '79990000003';
  await say(p, 'Салам'); await until(() => toClient.length);
  const c = contact(p);
  const id = await asks.askOwner(c, { question: 'Клиент просит скидку на 5 ночей, что ответить?', topic: 'discount' });
  assert.ok(buttons(lastTg()).some((b) => /Скидки нет/.test(b.text)));
  toClient = [];
  const replies = [{ reply: 'Сделаем скидку', remember: '' }, { reply: 'Сделаем за 1450 SAR', remember: 'скидка' }];
  aiReply = () => replies.shift();
  const r = await asks.passAnswer(id, 'пусть будет 1450');
  assert.ok(r.ok, r.error);
  assert.match(toClient[0].text, /1450/);
  assert.equal(r.remembered, '', 'скидка для одного человека в знания не идёт');
  // дальше бот держится цены, которую дал владелец, — это не выдумка, хотя в карточке её нет
  toClient = []; aiCalls = []; aiReply = (o) => (o.purpose === 'reply' ? REPLY({ reply: 'Итог: Тестовый Маяк, 5 ночей — 1 450 SAR. Всё верно?' }) : NONE);
  await say(p, 'Хорошо, оформляем'); await until(() => toClient.length);
  assert.match(toClient[0].text, /1 450 SAR/);
  assert.equal(aiCalls.filter((o) => o.purpose === 'reply').length, 1, 'переписывать нечего');
  assert.match(aiCalls[0].prompt, /МУСЛИМ УЖЕ РЕШИЛ ПО ЭТОМУ КЛИЕНТУ.*скидку на 5 ночей.*→ пусть будет 1450/);
  toClient = [];
  const id2 = await asks.askOwner(c, { question: 'Можно ли поздний выезд?', topic: 'unknown' });
  aiReply = { fail: true }; toClient = [];
  const r2 = await asks.passAnswer(id2, 'до 15:00 бесплатно');
  assert.equal(r2.ok, false); assert.equal(r2.asIs.text, 'до 15:00 бесплатно');
  assert.equal(toClient.length, 0); assert.equal(asks.getQuestion(id2).status, 'open', 'вопрос остаётся');
});

test('владелец ответил клиенту сам — вопрос закрыт; без ответа напоминаем один раз', async () => {
  const p = '79990000004';
  await say(p, 'Салам'); await until(() => toClient.length);
  const c = contact(p);
  const id = await asks.askOwner(c, { question: 'Есть ли детский бассейн?', topic: 'unknown' });
  tgCalls = [];
  await asks.remindQuestions(Date.now() + 31 * MIN, 30); await asks.remindQuestions(Date.now() + 40 * MIN, 30);
  assert.equal(sent().filter((m) => /всё ещё ждёт[\s\S]*детский бассейн/.test(m.text)).length, 1);
  await say(p, 'Бассейна нет', { fromMe: true });
  assert.equal(asks.getQuestion(id).live, 0);
});

test('реквизиты: ИИ их не видит, уходят по кнопке слово в слово', async () => {
  patchConfig({ business: { requisites: [{ name: 'Банк', text: 'Получатель: Тест Тестов\nСчёт 000111' }] } });
  assert.doesNotMatch(persona.buildSystemNew({ now: 'x' }), /000111/);
  const p = '79990000005';
  aiReply = REPLY({ reply: 'Как подтвердим наличие, пришлём реквизиты сюда', wants_requisites: true });
  await say(p, 'Готов оплатить, куда переводить?'); await until(() => sent().length);
  const b = buttons(lastTg()).find((x) => /Банк/.test(x.text));
  assert.ok(b); assert.ok(aiCalls.every((o) => !(o.system + o.prompt).includes('000111')));
  toClient = [];
  await press(b.callback_data);
  assert.equal(toClient[0].text, 'Получатель: Тест Тестов\nСчёт 000111');
});

test('срочно и большая группа: бот ведёт сам, владельцу — красная отметка один раз', async () => {
  const p = '79990000006';
  aiReply = REPLY({ reply: 'Есть Тестовый Маяк', urgent: true });
  await say(p, 'Мы уже в аэропорту, нужен номер сегодня'); await until(() => sent().length);
  assert.match(lastTg().text, /^🔴 Срочно/); assert.equal(toClient.length, 1); assert.equal(contact(p).attention, 0);
  await say(p, 'Нас двое'); await until(() => toClient.length > 1); await sleep(40);
  assert.equal(sent().filter((m) => /Срочно/.test(m.text)).length, 1);
  tgCalls = []; aiReply = REPLY({ reply: 'На сколько ночей?', facts: { ...FACTS, guests: 14 } });
  await say('79990000007', 'Нас 14 человек'); await until(() => sent().length);
  assert.match(lastTg().text, /Группа: 14/);
});

test('«научить словами»: понял → примеры → «Применить» → «Отменить»; до кнопки ничего не меняется', async () => {
  const id0 = B.createProposal({ words: 'ничего', changes: NONE });
  assert.equal(id0, null, 'менять нечего — предложения нет');
  aiReply = (o) => (o.schema.properties.cases ? { cases: ['А скидка будет?', 'Дадите дешевле?'] } : REPLY({ reply: /Скидок не давай/.test(o.system) ? 'Скидок нет, есть отели дешевле' : 'Сейчас узнаю' }));
  const id = B.createProposal({ words: 'скидок не давай, смайлики убери', understood: 'Скидок не будет', changes: { ...NONE, lessons: [{ kind: 'rule', text: 'Скидок не давай' }], duties: [{ topic: 'discount', mode: 'self' }], manner: { emoji: 'none', banned_add: ['уважаемый'] } }, notify: true });
  await B.proposalReady(id);
  const p = B.getProposal(id);
  assert.equal(p.status, 'pending'); assert.equal(p.examples.length, 2);
  assert.equal(p.examples[0].before, 'Сейчас узнаю'); assert.equal(p.examples[0].after, 'Скидок нет, есть отели дешевле');
  assert.equal(duties.duty('discount'), 'ask');
  assert.match(lastTg().text, /Понял так[\s\S]*Сейчас:[\s\S]*Станет:/);
  await press(`a:${id}:ok`);
  assert.equal(duties.duty('discount'), 'self');
  assert.match(persona.buildSystemNew({ now: 'x' }), /Скидок не давай/);
  assert.match(config().persona.banned, /уважаемый/);
  assert.equal(B.applyProposal(id).ok, false, 'второй раз не применяется');
  await press(`a:${id}:undo`);
  assert.equal(duties.duty('discount'), 'ask');
  assert.doesNotMatch(persona.buildSystemNew({ now: 'x' }), /Скидок не давай/);
  assert.doesNotMatch(config().persona.banned || '', /уважаемый/);
});

test('пробный чат может отвечать с ещё не применённым изменением; клиенты — по-старому', async () => {
  aiReply = (o) => (o.schema.properties.cases ? { cases: ['Привет'] } : REPLY());
  const id = B.createProposal({ words: 'x', changes: { ...NONE, lessons: [{ kind: 'rule', text: 'Советуй сначала Медину' }] } });
  await B.proposalReady(id);
  B.setTestTrial(id); aiCalls = [];
  await agent.handleInbound({ channel: 'test', chatId: 'test', text: 'Привет', extId: 't1', at: Date.now(), name: 'Проверка' });
  await until(() => aiCalls.length);
  assert.match(aiCalls[0].system, /Советуй сначала Медину/);
  aiCalls = []; await say('79990000008', 'Привет'); await until(() => aiCalls.length);
  assert.doesNotMatch(aiCalls[0].system, /Советуй сначала Медину/);
  B.skipProposal(id);
  assert.equal(B.testTrialId(), 0);
});

test('«было — стало»: старые даты остаются, лишняя или потерянная цена не проходит', async () => {
  const id = K.saveHotel({ name: 'Тестовый Причал', city: 'madinah', prices: '1–31 января — 510 SAR\n1–20 марта — 730 SAR', prices_until: '2027-03-20' });
  const merged = '1–31 января — 560 SAR\n1–20 марта — 730 SAR';
  aiReply = { prices: merged, prices_until: '2027-03-20' };
  const r = await P.proposeHotels([{ name: 'Тестовый Причал', prices: '1–31 января — 560 SAR', prices_until: '2027-01-31' }], { source: 'прайс' });
  assert.equal(r.items.length, 1);
  assert.match(K.findHotel('Тестовый Причал').prices, /510/, 'до «Верно» цены прежние');
  const t = P.updateText(r.items[0]);
  assert.match(t, /− 1–31 января — 510 SAR/); assert.match(t, /\+ 1–31 января — 560 SAR/);
  assert.deepEqual(P.applyBatch(r.batch).done, ['Тестовый Причал']);
  assert.equal(K.findHotel('Тестовый Причал').prices, merged);
  assert.equal(K.findHotel('Тестовый Причал').prices_until, '2027-03-20');
  // ИИ дважды придумал цену — карточку не трогаем, владельцу показываем
  aiReply = { prices: '1–31 января — 999 SAR', prices_until: null };
  const bad = await P.proposeHotels([{ name: 'Тестовый Причал', prices: '1–31 января — 570 SAR' }]);
  assert.equal(P.applyBatch(bad.batch).failed.length, 1);
  assert.equal(K.findHotel('Тестовый Причал').prices, merged);
  P.skipBatch(bad.batch);
  // карточку поменяли руками, пока предложение ждало
  aiReply = { prices: '1–31 января — 580 SAR\n1–20 марта — 730 SAR', prices_until: null };
  const late = await P.proposeHotels([{ name: 'Тестовый Причал', prices: '1–31 января — 580 SAR' }]);
  K.saveHotel({ id, prices: '1–31 января — 600 SAR' });
  assert.match(P.applyBatch(late.batch).failed[0], /изменились/);
  P.skipBatch(late.batch);
});

test('PDF: таблица-картинка и фото различаются, логотип на каждой странице пропускаем', async () => {
  const W = 400, H = 200, rgb = (f) => { const b = Buffer.alloc(W * H * 3); for (let i = 0; i < W * H; i++) { const [r, g, bl] = f(i % W, Math.floor(i / W)); b[i * 3] = r; b[i * 3 + 1] = g; b[i * 3 + 2] = bl; } return b; };
  const table = rgb((x, y) => (y % 40 < 2 || x % 100 < 2 ? [0, 0, 0] : [255, 255, 255])), photo = rgb((x, y) => [(x * 7 + y * 3) % 256, (x * 5 + y * 11) % 256, (x * y) % 256]), logo = rgb((x) => (x < 200 ? [200, 0, 0] : [255, 255, 255]));
  const objs = []; const add = (s) => { objs.push(Buffer.isBuffer(s) ? s : Buffer.from(s, 'latin1')); return objs.length; };
  const image = (d) => { const z = zlib.deflateSync(d); return add(Buffer.concat([Buffer.from(`<< /Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${z.length} >>\nstream\n`, 'latin1'), z, Buffer.from('\nendstream', 'latin1')])); };
  add('<< /Type /Catalog /Pages 2 0 R >>'); add('');
  const [t, f, l] = [image(table), image(photo), image(logo)], kids = [];
  for (const own of [t, f, null]) {
    const s = `q 400 0 0 200 0 0 cm /L Do Q${own ? ' q 400 0 0 200 0 300 cm /A Do Q' : ''}`;
    const c = add(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
    kids.push(add(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 600] /Contents ${c} 0 R /Resources << /XObject << /L ${l} 0 R${own ? ` /A ${own} 0 R` : ''} >> >> >>`));
  }
  objs[1] = Buffer.from(`<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count 3 >>`, 'latin1');
  let buf = Buffer.from('%PDF-1.4\n', 'latin1'); const at = [];
  objs.forEach((o, i) => { at.push(buf.length); buf = Buffer.concat([buf, Buffer.from(`${i + 1} 0 obj\n`, 'latin1'), o, Buffer.from('\nendobj\n', 'latin1')]); });
  const x = buf.length;
  buf = Buffer.concat([buf, Buffer.from(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${at.map((n) => `${String(n).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF`, 'latin1')]);
  const file = path.join(DIR, 'pics.pdf'); fs.writeFileSync(file, buf);
  const r = await pdfPictures(file);
  assert.equal(r.pages, 3);
  assert.deepEqual(r.tables.map((i) => i.page), [1]); assert.deepEqual(r.photos.map((i) => i.page), [2]);
  assert.equal(r.tables[0].buf.subarray(1, 4).toString(), 'PNG');
});

test('«номер» без числа мест попадает в список один раз; фото из прайса клиенту — только после проверки', () => {
  const id = K.saveHotel({ name: 'Тестовый Берег', city: 'makkah', prices: 'Номер — 280 SAR/ночь', prices_until: day(30) });
  assert.ok(K.vagueRoom(K.findHotel('Тестовый Берег')));
  K.saveHotel({ id, room_size: '4 человек' });
  assert.ok(!K.vagueRoom(K.findHotel('Тестовый Берег')));
  assert.match(K.hotelsText({ strict: true }), /«Номер» в этом прайсе — на 4 человек/);
  const pic = png(Buffer.alloc(300 * 200 * 3, 90), 300, 200, 3);
  media.addHotelMedia(id, pic, { ext: '.png', ok: 0 });
  assert.equal(media.hotelMedia(id).length, 0); const m = media.mediaToCheck(); assert.equal(m.length, 1);
  media.approveHotelMedia([m[0].id]);
  assert.equal(media.hotelMedia(id).length, 1);
});

test('страница «Поведение бота»: всё нужное приходит одним запросом, настройки сохраняются', async () => {
  const d = await api('/api/behavior');
  assert.equal(d.status, 200);
  assert.equal(d.topics.length, Object.keys(duties.TOPICS).length); assert.ok(d.manner.emoji); assert.ok(d.config.business.requisites.length);
  const bare = await fetch(`${base}/api/behavior`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  assert.ok(bare.status >= 400, 'без заголовка X-Wakil не принимаем');
  await api('/api/behavior', { duties: { visa: 'ask' }, rates: { rub: 21 }, persona: { emoji: 'few', лишнее: 1 }, behavior: { groupFrom: 12, botEnabled: false }, requisites: [{ name: 'USDT', text: 'кошелёк-тест' }, { name: 'пусто', text: ' ' }] });
  assert.equal(duties.duty('visa'), 'ask'); assert.equal(cal.rates().rub, 21); assert.equal(config().persona.emoji, 'few');
  assert.equal(config().persona.лишнее, undefined); assert.equal(config().behavior.botEnabled, true, 'чужие настройки через эту страницу не меняются');
  assert.equal(duties.groupFrom(), 12); assert.deepEqual(asks.requisites().map((r) => r.name), ['USDT']);
  assert.equal((await api('/api/behavior', { ramadan: { from: '2027-03-01', lastFrom: '2027-02-20', to: '2027-03-10' } })).status, 400);
  assert.equal((await api('/api/behavior', { rates: { rub: 'много' } })).status, 400);
});

test('панель: «Не так», предложения, вопросы и проверка отелей', async () => {
  const p = '79990000009';
  aiReply = REPLY({ reply: 'Плохой ответ' });
  await say(p, 'Вопрос клиента'); await until(() => toClient.length);
  const m = db.get("SELECT id FROM messages WHERE contact_id = ? AND author = 'bot'", contact(p).id);
  aiReply = (o) => (o.schema.properties.understood ? { ...NONE, understood: 'Отвечать подробнее', better: 'Хороший ответ', lessons: [{ kind: 'rule', text: 'Отвечай по делу' }] } : REPLY({ reply: 'Хороший ответ' }));
  const r = await api(`/api/messages/${m.id}/correct`, { text: 'слишком сухо' });
  assert.ok(r.id); await B.proposalReady(r.id);
  const pr = (await api('/api/behavior')).proposals.find((x) => x.id === r.id);
  assert.equal(pr.examples[0].before, 'Плохой ответ'); assert.ok(pr.lines[0].includes('Отвечай по делу'));
  assert.equal((await api(`/api/proposals/${r.id}`, { action: 'try' })).trial, r.id);
  assert.equal((await api(`/api/proposals/${r.id}`, { action: 'apply' })).status, 200);
  assert.equal((await api(`/api/proposals/${r.id}`, { action: 'apply' })).status, 400);
  assert.equal((await api(`/api/proposals/${r.id}`, { action: 'абв' })).status, 400);
  // вопрос из панели
  const qid = await asks.askOwner(contact(p), { question: 'Есть ли сейф в номере?', topic: 'unknown' });
  toClient = []; aiReply = { reply: 'Сейф есть', remember: '' };
  assert.equal((await api(`/api/questions/${qid}`, { answer: 'есть' })).sent, 'Сейф есть');
  // расстояния списком: только после «Верно»
  const pp = await api('/api/hotels/propose', { source: 'Расстояния', items: [{ name: 'Тестовый Берег', distance: '650 м, 9 минут', map_url: 'https://maps.app.goo.gl/test' }] });
  assert.equal(pp.n, 1); assert.ok(!K.findHotel('Тестовый Берег').distance);
  const chk = await api('/api/hotel-check');
  assert.ok(chk.updates.some((u) => u.batch === pp.batch && /650 м/.test(u.text)));
  assert.equal((await api(`/api/hotel-updates/b${pp.batch}`, { ok: true })).done.length, 1);
  assert.match(K.findHotel('Тестовый Берег').distance, /650 м/);
  // «Отвечу сам» и вернуть бота
  await api(`/api/contacts/${contact(p).id}`, { hold: true }); assert.ok(contact(p).hold_until > Date.now());
  await api(`/api/contacts/${contact(p).id}`, { resume: true }); assert.equal(contact(p).hold_until, 0);
});

test('старый курс — напоминание владельцу раз в неделю', async () => {
  patchConfig({ business: { rates: { rub: 20, usdt: 3.7, at: Date.now() - 9 * DAY } } });
  const now = Date.now();
  await care.ratesReminder(now, { hour: 3 }); assert.equal(sent().length, 0, 'ночью не пишем');
  await care.ratesReminder(now, { hour: 12 }); await care.ratesReminder(now + DAY, { hour: 12 });
  assert.equal(sent().filter((m) => /Курсу уже больше недели/.test(m.text)).length, 1);
  await owner({ text: '22,5', reply_to_message: { message_id: nextMsgId - 1 } });
  assert.equal(cal.rates().rub, 22.5); assert.equal(cal.ratesOld(), false);
});

test('готовая инструкция приходит владельцу; принял — вошедшие уроки больше не предлагаем', async () => {
  const L = await import('../src/learning.mjs'); const I = await import('../src/instruction.mjs');
  const a = L.addLesson({ kind: 'rule', text: 'Про кровать уточняй: одна большая или две', status: 'proposed' });
  const b = L.addLesson({ kind: 'rule', text: 'Лифт есть не везде, предупреждай заранее', status: 'proposed' });
  const st = (id) => db.get('SELECT status FROM lessons WHERE id = ?', id).status;
  assert.equal((await api('/api/instruction', { action: 'propose', text: '' })).status, 400);
  assert.equal((await api('/api/instruction', { action: 'propose', text: 'ЗАКАЗ\n• Уточняй кровати', absorb: [a], notes: 'Добавил кровати' })).status, 200);
  assert.ok(await until(() => sent().find((m) => /Уточняй кровати/.test(m.text) && /Добавил кровати/.test(m.text))));
  assert.equal(st(a), 'proposed', 'до «Принять» ничего не меняется'); assert.ok(!I.instructionText().includes('Уточняй кровати'));
  assert.equal((await api('/api/instruction', { action: 'approve' })).status, 200);
  assert.match(I.instructionText(), /Уточняй кровати/); assert.equal(st(a), 'archived'); assert.equal(st(b), 'proposed');
});

test('пробный чат помнит, о чём уже спросил, и пометка «что проверить» видна в списке отелей', async () => {
  const id = db.insert('contacts', { channel: 'test', chat_id: 'проба', name: '', created_at: Date.now(), last_at: Date.now(), facts: '{}' });
  const c = db.get('SELECT * FROM contacts WHERE id = ?', id), q = { question: 'Какая цена на Тестовый Берег с 12 по 16 января?', topic: 'price' };
  const n = () => db.get("SELECT COUNT(*) n FROM messages WHERE contact_id = ? AND author = 'system'", id).n;
  await asks.askOwner(c, q); await asks.askOwner(c, q); assert.equal(n(), 1);
  assert.equal(asks.askedAlready(c)[0].text, q.question);
  await asks.askOwner(c, { question: 'Есть ли у отеля автобус до Харама?', topic: 'unknown' }); assert.equal(n(), 2);
  const r = await P.proposeHotels([{ name: 'Тестовый Берег', distance: '700 м, 10 минут', check: 'Сайты пишут разное' }], { source: 'Расстояния' });
  assert.match(P.updateText(r.items[0]), /⚠️ Сайты пишут разное/);
  assert.equal(P.applyUpdate(r.items[0].id).ok, true, 'пометка не мешает нажать «Верно»');
});

// ---------- когда лучше промолчать ----------
const shiftBack = (id, ms) => { db.run('UPDATE messages SET at = at - ? WHERE contact_id = ?', ms, id); db.run('UPDATE contacts SET last_in_at = last_in_at - ?, last_out_at = last_out_at - ?, promised_at = CASE WHEN promised_at > 0 THEN promised_at - ? ELSE 0 END WHERE id = ?', ms, ms, ms, id); };
const oggFile = () => { const f = path.join(DIR, `v${++ext}.ogg`); fs.writeFileSync(f, 'OggS'); return { media: { kind: 'audio', path: f, mime: 'audio/ogg' } }; };
const voices = await import('../src/voice.mjs');
const mumble = () => voices.setMockVoice(async () => ({ ok: true, text: 'Мы с вами, мы с вами, мы с вами, мы с вами', lang: 'ce', understood: false, meaning: 'неясно' }));

test('чат ведёт владелец, голосовое не разобрать: клиенту ни слова, владельцу одно напоминание', async () => {
  const p = '79990000021';
  aiReply = REPLY({ reply: 'Слушаю вас' }); await say(p, 'Есть номер?'); await until(() => toClient.length);
  await say(p, 'Сейчас посмотрю', { fromMe: true });
  mumble(); toClient = []; aiCalls = []; tgCalls = [];
  await say(p, '', oggFile()); await sleep(40);
  shiftBack(contact(p).id, 16 * MIN);
  await care.careTick(); await sleep(60);
  assert.equal(toClient.length, 0, 'бот не вмешался'); assert.equal(aiCalls.length, 0, 'и ИИ не тратили');
  let c = contact(p);
  assert.ok(c.paused_until > Date.now(), 'чат остался за владельцем'); assert.equal(c.attention, 1); assert.match(c.attention_reason, /послушайте/);
  shiftBack(c.id, 16 * MIN); await care.careTick(); await care.careTick(); await sleep(40);
  const night = new Date(Date.now() + 3 * 3600000).getUTCHours(); // ночью (1–7 по Мекке) не будим
  assert.equal(sent().filter((m) => /ждёт вашего ответа/.test(m.text)).length, night >= 1 && night < 7 ? 0 : 1);
  assert.equal(toClient.length, 0);
  // пауза кончилась, пришло ещё одно непонятное голосовое — всё равно молчим
  db.run('UPDATE contacts SET paused_until = 0 WHERE id = ?', c.id);
  await say(p, '', oggFile()); await sleep(80);
  assert.equal(toClient.length, 0);
  // а понятный вопрос бот по-прежнему подхватывает сам
  voices.setMockVoice(null); await say(p, 'Уже смотрю', { fromMe: true }); await say(p, 'Завтрак входит?'); await sleep(40);
  shiftBack(c.id, 16 * MIN); aiReply = REPLY({ reply: 'Завтрак не входит' });
  await care.careTick(); await until(() => toClient.length);
  assert.equal(toClient[0].text, 'Завтрак не входит'); c = contact(p); assert.equal(c.paused_until, 0);
});

test('расшифровка — бессмыслица: ИИ хочет написать «не разобрал» в чат владельца — не отправляем', async () => {
  const p = '79990000022';
  aiReply = REPLY({ reply: 'Слушаю вас' }); await say(p, 'Добрый день'); await until(() => toClient.length);
  await say(p, 'Я на связи', { fromMe: true });
  voices.setMockVoice(async () => ({ ok: true, text: 'Малик, слава тебе, дай ответ', lang: 'ru' })); toClient = []; tgCalls = [];
  await say(p, '', oggFile()); await sleep(40); shiftBack(contact(p).id, 16 * MIN);
  aiReply = REPLY({ reply: 'Не совсем разобрал голосовое. Муслим послушает и ответит лично.' });
  await care.careTick(); await until(() => contact(p).attention); await sleep(40);
  assert.equal(toClient.length, 0); assert.ok(contact(p).paused_until > Date.now()); assert.ok(sent().some((m) => /послушайте/.test(m.text)), 'владелец узнал');
  voices.setMockVoice(null);
});

test('новому клиенту «не разобрал голосовое» говорим один раз за сутки', async () => {
  const p = '79990000023'; mumble();
  aiReply = REPLY({ reply: 'Не разобрал голосовое, напишите главное текстом, пожалуйста', handoff: { needed: true, reason: 'Голосовое', urgency: 'normal' } });
  await say(p, '', oggFile()); await until(() => toClient.length); assert.equal(toClient.length, 1);
  await say(p, '', oggFile()); await sleep(100); assert.equal(toClient.length, 1, 'второй раз не повторяем');
  voices.setMockVoice(null);
});

test('поздоровался после перерыва: старый подбор не вываливаем', async () => {
  const p = '79990000024';
  aiReply = REPLY({ reply: 'На 5 ночей есть варианты' }); await say(p, 'Нужен отель с 10 февраля'); await until(() => toClient.length);
  shiftBack(contact(p).id, 2 * DAY); toClient = []; aiCalls = [];
  aiReply = REPLY({ reply: 'Здравствуйте! Самый бюджетный — 3 700 SAR за 10 ночей. Сколько лет детям?' });
  await say(p, 'Здравствуйте'); await say(p, 'Я к вам от халал маркет'); await until(() => toClient.length);
  assert.match(aiCalls[0].prompt, /вернулся после перерыва/); assert.match(aiCalls[1].prompt, /только поздоровался/);
  assert.equal(toClient[0].text, 'Здравствуйте! Чем могу помочь?', 'не исправился — уходит простое приветствие');
  const h = (...t) => T.justHello(t.map((text, i) => ({ id: i, text })));
  for (const t of ['Ассаламу алейкум', 'Салам, брат! Как дела?', 'Здравствуйте, я от халал маркет']) assert.ok(h(t), t);
  for (const t of ['Здравствуйте, сколько стоит номер?', 'Салам, 4 человека', 'Здравствуйте! Можно вопрос?', 'Да, верно', 'Добрый день, нужен отель']) assert.ok(!h(t), t);
});

test('автоприветствие телефона уже всё спросило — бот ждёт ответа и не повторяет', async () => {
  const AUTO = 'Здравствуйте! Благодарим за обращение. Укажите, пожалуйста: 1. Название отеля 2. Количество гостей 3. Даты заезда и выезда';
  await say('79990000025', 'Привет'); await say('79990000025', AUTO, { fromMe: true });
  const p = '79990000026'; toClient = []; aiCalls = [];
  patchConfig({ behavior: { debounceSec: 0.05 } });
  await say(p, 'Здравствуйте'); await say(p, AUTO, { fromMe: true }); await sleep(150);
  assert.equal(toClient.filter((m) => m.chatId.startsWith(p)).length, 0);
  aiReply = REPLY({ reply: 'Есть' }); await say(p, 'А есть отель у Харама?'); await until(() => toClient.some((m) => m.chatId.startsWith(p)));
  assert.match(aiCalls.at(-1).prompt, /этих вопросов не повторяй/);
  patchConfig({ behavior: { debounceSec: 0 } });
});

test('«Да, верно» на итог заявки: она доходит до владельца, даже если ИИ забыл её передать', async () => {
  const facts = { hotels: ['Тестовый Маяк'], check_in: '2027-01-26', check_out: '2027-01-30', guests: 2 };
  const see = (said, result = {}, was = 'Тестовый Маяк, 26–30 января, двое. Всё верно?') => { const msgs = [{ id: 1, dir: 'out', author: 'bot', text: was, at: Date.now() - MIN }, { id: 2, dir: 'in', author: 'client', text: said, at: Date.now() }];
    return persona.reviewReply('Отлично, проверим наличие и напишем вам здесь.', { msgs, pending: [msgs[1]], result, facts }).confirmed; };
  for (const t of ['Да, верно', 'Верно', 'да', 'Всё верно, спасибо', 'Да, верно. Как оплатить?', 'Подтверждаю']) assert.equal(see(t), true, t);
  for (const t of ['Да, но на 5 ночей', 'Нет', 'Да, верно. Только завтрак уберите', 'А какая цена?']) assert.equal(see(t), false, t);
  assert.equal(see('Да, верно', { request_ready: true }), false); assert.equal(see('Да', {}, 'Вам нужен завтрак?'), false);
  const p = '79990000027';
  aiReply = REPLY({ reply: 'Тестовый Маяк, 26–30 января, двое. Всё верно?', facts: { ...FACTS, ...facts } }); await say(p, 'Двое, Маяк, 26–30 января'); await until(() => toClient.length);
  toClient = []; tgCalls = []; aiReply = REPLY({ reply: 'Отлично, проверим наличие и напишем вам здесь.' });
  await say(p, 'Да, верно'); await until(() => toClient.length); await until(() => sent().some((m) => /подтвердил заявку/.test(m.text)));
  assert.ok(sent().some((m) => /подтвердил заявку/.test(m.text)), 'владелец узнал'); assert.equal(toClient.length, 1);
});
