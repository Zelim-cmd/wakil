// Посредник: документы клиентам, поставщики, запросы на арабском, сводка владельцу, акции. ИИ и каналы подменены.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-broker-'));
process.env.WAKIL_DATA = DIR;

const { loadConfig, patchConfig, paths } = await import('../src/config.mjs');
const db = await import('../src/db.mjs');
const { setMockAi } = await import('../src/ai/providers.mjs');
const hub = await import('../src/channels/hub.mjs');
const agent = await import('../src/agent.mjs');
const broker = await import('../src/broker.mjs');
const docs = await import('../src/documents.mjs');
const { ensureKnowledge } = await import('../src/knowledge.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(20); } return fn(); }

const sent = [];      // текст: { channel, chatId, text }
const files = [];     // файлы: { channel, chatId, file }
const handlers = {};  // ответы подменённого ИИ по цели вызова
const calls = [];

const FACTS = { city: null, hotels: [], check_in: null, check_out: null, nights: null, guests: null, rooms: null, room_type: null, meals: null, budget: null, budget_note: null, currency: null, trip_type: null, nationality: null, location_pref: null, notes: null };
const reply = (o = {}) => ({
  reply: 'Ответ', language: 'ru', client_name: null, handoff: { needed: false, reason: '', urgency: 'low' }, facts: { ...FACTS, ...(o.facts || {}) },
  send_documents: [], request_ready: false, supplier_request: null,
  stage: 'consulting', lost_reason: null, payment_claim: { claimed: false, amount: null, currency: null }, unanswered: [], summary: 'Клиент', ...o, facts: { ...FACTS, ...(o.facts || {}) },
});
const ITEM = (o = {}) => ({ message_id: null, offer_id: null, kind: 'offer', sourcing_id: null, company: null, city: 'makkah', hotel: 'Swissotel', check_in: '2027-03-10', check_out: '2027-03-15',
  room: 'двухместный', rooms: 1, meals: 'завтрак', available: 'yes', price_sar: null, price_basis: 'unknown', total_sar: null, distance: null, free_bus: 'unknown', company_account: 'unknown', private: false, note: '', ...o });

before(async () => {
  loadConfig();
  patchConfig({ behavior: { botEnabled: true, debounceSec: 0, humanDelay: false }, business: { ownerPhone: '79990001122', name: 'Haramain IRS' }, broker: { supplierDebounceSec: 0, groupDebounceSec: 0, summaryMinutes: 60 } });
  db.openDb(paths.db);
  ensureKnowledge();
  hub.onInbound(agent.handleInbound);
  const fake = (channel) => ({
    send: async (chatId, text) => { const id = `${channel}-${sent.length}`; sent.push({ channel, chatId, text, id }); return { ok: true, extId: id }; },
    sendFile: async (chatId, file) => { files.push({ channel, chatId, file }); return { ok: true, extId: `${channel}-f${files.length}` }; },
    sendToPhone: async (p, text) => { sent.push({ channel, chatId: 'owner:' + p, text }); return { ok: true }; },
    status: () => ({ state: 'connected' }),
  });
  hub.register('waqr', fake('waqr'));
  hub.register('tguser', fake('tguser'));
  hub.register('test', fake('test'));
  setMockAi(async (o) => { calls.push(o); const h = handlers[o.purpose]; const data = typeof h === 'function' ? h(o) : h; return { ok: true, text: JSON.stringify(data), data }; });
});
after(async () => { await sleep(200); db.closeDb(); fs.rmSync(DIR, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });

const client = (id, text) => hub.inbound({ channel: 'waqr', chatId: `${id}@s.whatsapp.net`, phone: id, name: 'Ахмед', text, extId: 'c' + Math.random(), at: Date.now() });
const toOwner = () => sent.filter((s) => s.chatId === 'owner:79990001122');

test('отмеченный документ бот отправляет клиенту файлом, неотмеченный — нет, повторно — нет', async () => {
  fs.mkdirSync(paths.docs, { recursive: true });
  const file = path.join(paths.docs, 'price.pdf');
  fs.writeFileSync(file, '%PDF-1.4 test');
  const id = db.insert('documents', { name: 'Прайс Рамадан.pdf', file, status: 'done', title: 'Прайс Мекка Рамадан', created_at: Date.now() });
  const other = db.insert('documents', { name: 'Внутреннее.pdf', file, status: 'done', title: 'Внутреннее', created_at: Date.now() });
  docs.setDocumentSend(id, { client_send: true, period_from: '2027-02-08', period_to: '2099-03-09', city: 'makkah', send_hint: 'прайс Мекки на Рамадан' });
  assert.match(agent.buildSystem(), /Прайс Мекка Рамадан/);
  assert.doesNotMatch(agent.buildSystem(), /Внутреннее/);
  handlers.reply = reply({ reply: 'Отправляю прайс', send_documents: [id, other] });
  client('79280000001', 'Пришлите прайс на Рамадан');
  await until(() => files.length >= 1);
  await sleep(100);
  assert.equal(files.length, 1, 'только отмеченный документ');
  assert.equal(files[0].file.path, file);
  assert.equal(files[0].file.name, 'Прайс Рамадан.pdf');
  const c = db.get("SELECT id FROM contacts WHERE chat_id = '79280000001@s.whatsapp.net'");
  assert.ok(db.get("SELECT id FROM messages WHERE contact_id = ? AND media_kind = 'document'", c.id));
  client('79280000001', 'Ещё раз пришлите');
  await sleep(300);
  assert.equal(files.length, 1, 'тот же файл за сутки второй раз не уходит');
  // период прошёл — файл больше не предлагается
  docs.setDocumentSend(id, { period_to: '2020-01-01' });
  assert.equal(docs.clientDocuments().length, 0);
});

test('группы и личный Telegram: бот читает только отмеченных поставщиков', async () => {
  const before = db.get('SELECT COUNT(*) n FROM contacts').n;
  hub.inbound({ channel: 'waqr', chatId: '111@g.us', group: true, senderId: '966500000001@s.whatsapp.net', senderName: 'Абу Али', text: 'متوفر فندق', extId: 'g1', at: Date.now() });
  hub.inbound({ channel: 'tguser', chatId: '12345', group: false, text: 'привет, это друг', extId: 't1', at: Date.now() });
  await sleep(100);
  assert.equal(db.get('SELECT COUNT(*) n FROM contacts').n, before, 'чужие группы и личные чаты Telegram не становятся клиентами');
  assert.equal(db.get('SELECT COUNT(*) n FROM supplier_messages').n, 0);
  broker.addSupplier({ channel: 'waqr', chatId: '111@g.us', name: 'Группа поставщиков', isGroup: true });
  broker.addSupplier({ channel: 'tguser', chatId: '-1001', name: 'Рабочая группа', isGroup: true });
  broker.addSupplier({ channel: 'waqr', chatId: '966511111111@s.whatsapp.net', name: 'Компания Нур' });
  assert.equal(broker.listSuppliers().length, 3);
});

let sourcingId;
test('заявка собрана → запрос на арабском уходит поставщикам, клиенту цена не называется', async () => {
  const n = sent.length;
  handlers.reply = reply({
    reply: 'Уточняем наличие и стоимость по вашей заявке. После проверки сообщим итоговую цену.', request_ready: true,
    facts: { city: 'makkah', hotels: ['Swissotel'], check_in: '2027-03-10', check_out: '2027-03-15', guests: 2, rooms: 1, room_type: 'двухместный', meals: 'завтрак', nationality: 'Россия' },
    supplier_request: { hotel_ar: 'سويس أوتيل', guests_ar: '2', rooms_ar: 'غرفة ثنائية واحدة', meals_ar: 'إفطار', nationality_ar: 'روسيا' },
  });
  client('79280000002', 'Мекка, Swissotel, 10–15 марта, двое, один двухместный, с завтраком, мы из России');
  await until(() => db.get('SELECT id FROM sourcings'));
  await until(() => sent.length >= n + 4);
  const s = db.get('SELECT * FROM sourcings ORDER BY id DESC LIMIT 1');
  sourcingId = s.id;
  assert.match(s.text_ar, /مطلوب فندق في مكة المكرمة/);
  assert.match(s.text_ar, /تاريخ الدخول: 2027-03-10/);
  assert.match(s.text_ar, /الجنسية: روسية/, 'для гостей из России — روسية');
  const toSup = sent.slice(n).filter((x) => x.text === s.text_ar).map((x) => `${x.channel}:${x.chatId}`).sort();
  assert.deepEqual(toSup, ['tguser:-1001', 'waqr:111@g.us', 'waqr:966511111111@s.whatsapp.net']);
  assert.equal(JSON.parse(s.sent_to).length, 3);
  // инструкция бота: закупку не показывать, о заявке у поставщиков — помнить
  const c = db.get("SELECT * FROM contacts WHERE chat_id = '79280000002@s.whatsapp.net'");
  assert.match(agent.buildPrompt(c, []), /ЗАЯВКА ПЕРЕДАНА ПОСТАВЩИКАМ/);
  assert.match(agent.buildSystem(), /Закупочные цены, поставщиков и переписку с ними клиенту не показывай/);
  // та же заявка второй раз не уходит
  client('79280000002', 'Ну что там?');
  await sleep(300);
  assert.equal(db.get('SELECT COUNT(*) n FROM sourcings').n, 1);
});

test('ответ поставщика в группе → предложение, уточнение уходит ему в личку, а не в группу', async () => {
  handlers.supplier = (o) => {
    const id = Number(/\[(\d+)\] /.exec(o.prompt)[1]);
    return { items: [ITEM({ message_id: id, sourcing_id: sourcingId, company: 'Al Noor', price_sar: 500, price_basis: 'night' })],
      replies: [{ message_id: id, text: 'كم يبعد الفندق تقريبًا عن المسجد الحرام؟ وهل يوفر الفندق حافلة مجانية؟' }] };
  };
  const n = sent.length;
  hub.inbound({ channel: 'waqr', chatId: '111@g.us', group: true, senderId: '966500000001@s.whatsapp.net', senderName: 'Абу Али', text: 'سويس أوتيل متوفر 500 ريال لليلة', extId: 'g2', at: Date.now() });
  await until(() => db.get('SELECT id FROM offers'));
  const o = db.get('SELECT * FROM offers');
  assert.equal(o.total_sar, 2500, 'цена за ночь × 5 ночей');
  assert.equal(o.status, 'asking', 'расстояние и автобус ещё не известны');
  await until(() => sent.length > n);
  const dm = sent.slice(n);
  assert.equal(dm.length, 1);
  assert.equal(dm[0].chatId, '966500000001@s.whatsapp.net', 'уточнение — автору в личку');
  const auto = db.get("SELECT * FROM suppliers WHERE chat_id = '966500000001@s.whatsapp.net'");
  assert.ok(auto.via_group, 'личка с участником группы помнит группу');
  assert.equal(auto.send_requests, 0, 'в такую личку запросы по заявкам не рассылаются');
  assert.match(calls.filter((c) => c.purpose === 'supplier').at(-1).system, /مطلوب|№\d+: Мекка, Swissotel/);

  // поставщик ответил в личку: расстояние, автобус, счёт компании → предложение полное
  handlers.supplier = () => ({ items: [ITEM({ offer_id: o.id, sourcing_id: sourcingId, distance: '300 м', free_bus: 'no', company_account: 'yes' })], replies: [] });
  hub.inbound({ channel: 'waqr', chatId: '966500000001@s.whatsapp.net', phone: '966500000001', text: '300 متر، لا يوجد باص، الدفع لحساب الشركة', extId: 'd1', at: Date.now() });
  await until(() => db.get('SELECT status FROM offers WHERE id = ?', o.id).status === 'ready');
  const o2 = db.get('SELECT * FROM offers WHERE id = ?', o.id);
  assert.equal(o2.distance, '300 м');
  assert.equal(o2.total_sar, 2500, 'известная цена не стёрлась');
  assert.equal(db.get("SELECT COUNT(*) n FROM contacts WHERE chat_id = '966500000001@s.whatsapp.net'").n, 0, 'поставщик не стал клиентом');

  // второе предложение дешевле, но частник — исключается
  handlers.supplier = (op) => ({ items: [ITEM({ message_id: Number(/\[(\d+)\] /.exec(op.prompt)[1]), sourcing_id: sourcingId, total_sar: 1800, price_basis: 'total', price_sar: 1800, distance: '200 м', free_bus: 'yes', private: true })], replies: [] });
  hub.inbound({ channel: 'tguser', chatId: '-1001', group: true, senderId: '777', senderName: 'Частник', text: 'Swissotel 1800 на личную карту', extId: 'tg1', at: Date.now(), link: 'https://t.me/c/1/5' });
  await until(() => db.get('SELECT COUNT(*) n FROM offers').n === 2);
  assert.equal(db.get('SELECT status FROM offers ORDER BY id DESC LIMIT 1').status, 'rejected');
  assert.equal(broker.bestOffer(sourcingId).id, o.id);
});

test('через час — сводка владельцу: лучшее отмечено, частник исключён; клиенту закупка не уходит', async () => {
  const clientChat = '79280000002@s.whatsapp.net';
  const toClientBefore = sent.filter((s) => s.chatId === clientChat).length;
  await broker.brokerTick();
  assert.equal(db.get('SELECT status FROM sourcings WHERE id = ?', sourcingId).status, 'open', 'час ещё не прошёл');
  db.run('UPDATE sourcings SET created_at = ? WHERE id = ?', Date.now() - 61 * 60000, sourcingId);
  await broker.brokerTick();
  const msg = await until(() => toOwner().find((s) => /Заявка №/.test(s.text)));
  assert.match(msg.text, /⭐ Самое выгодное — Al Noor/);
  assert.match(msg.text, /2\s?500 SAR за весь период/);
  assert.match(msg.text, /Исключил/);
  assert.match(msg.text, /итоговую цену выбираете вы/);
  assert.equal(db.get('SELECT status FROM sourcings WHERE id = ?', sourcingId).status, 'summarized');
  assert.equal(sent.filter((s) => s.chatId === clientChat).length, toClientBefore, 'клиенту ничего не ушло');
  assert.ok(!sent.filter((s) => s.chatId === clientChat).some((s) => /2500|2 500|SAR/.test(s.text)));
});

test('акция из группы → владельцу сразу; после итоговой цены — текст для статуса', async () => {
  handlers.supplier = (o) => ({ items: [ITEM({ message_id: Number(/\[(\d+)\] /.exec(o.prompt)[1]), kind: 'deal', hotel: 'Hilton Suites', check_in: '2027-01-10', check_out: '2027-01-20', price_sar: 300, price_basis: 'night', distance: '100 м', free_bus: 'no', company_account: 'yes', company: 'Dar Al Eiman' })], replies: [] });
  hub.inbound({ channel: 'tguser', chatId: '-1001', group: true, senderId: '888', senderName: 'Dar', text: 'عرض خاص هيلتون 300 ريال', extId: 'tg2', at: Date.now(), link: 'https://t.me/c/1/9' });
  const m = await until(() => toOwner().find((s) => /Есть интересное предложение для статуса/.test(s.text)));
  assert.match(m.text, /Hilton Suites/);
  assert.match(m.text, /300 SAR за ночь/);
  assert.match(m.text, /поставщик Dar Al Eiman/);
  assert.match(m.text, /https:\/\/t\.me\/c\/1\/9/);
  const deal = db.get("SELECT * FROM offers WHERE kind = 'deal'");
  assert.equal(deal.status, 'sent');
  // та же акция ещё раз — не дублируется
  hub.inbound({ channel: 'tguser', chatId: '-1001', group: true, senderId: '888', senderName: 'Dar', text: 'عرض خاص هيلتون 300 ريال !', extId: 'tg3', at: Date.now() });
  await sleep(300);
  assert.equal(db.get("SELECT COUNT(*) n FROM offers WHERE kind = 'deal'").n, 1);
  handlers.status = { ok: true, text: 'Hilton Suites, Мекка, 10–20 января. Цена 450 SAR за ночь.' };
  const r = await broker.dealStatusText(deal.id, 'Подходит, для клиента 450 за ночь');
  assert.ok(r.ok);
  assert.match(r.text, /450/);
  assert.equal(db.get('SELECT status FROM offers WHERE id = ?', deal.id).status, 'approved');
});

test('проверочный чат: запрос поставщикам не уходит, текст показывается в чате проверки', async () => {
  const n = sent.length;
  handlers.reply = reply({ reply: 'Уточняем', request_ready: true, facts: { city: 'madinah', check_in: '2027-04-01', check_out: '2027-04-05', guests: 3, nationality: 'Казахстан', location_pref: 'пешком, до 500 м' }, supplier_request: { hotel_ar: 'قريب من المسجد النبوي مشيا حتى 500 متر', guests_ar: '3', rooms_ar: 'غرفة ثلاثية', meals_ar: 'بدون', nationality_ar: 'كازاخستانية' } });
  hub.inbound({ channel: 'test', chatId: 'panel', name: 'Проверка', text: 'Медина 1–5 апреля, трое, пешком до мечети', extId: 'x1', at: Date.now() });
  const sys = await until(() => db.get("SELECT * FROM messages WHERE author = 'system' AND text LIKE '%ушёл бы поставщикам%'"));
  assert.match(sys.text, /المدينة المنورة/);
  await sleep(100);
  assert.equal(sent.slice(n).filter((s) => s.channel !== 'test').length, 0, 'поставщикам и владельцу — ничего');
});

test('некуда отправить запрос → владельцу готовый текст', async () => {
  for (const s of broker.listSuppliers()) broker.removeSupplier(s.id);
  handlers.reply = reply({ reply: 'Уточняем', request_ready: true, facts: { city: 'makkah', check_in: '2027-05-01', check_out: '2027-05-03', guests: 1 }, supplier_request: { hotel_ar: 'أي فندق', guests_ar: '1', rooms_ar: 'غرفة مفردة', meals_ar: 'بدون', nationality_ar: 'روسية' } });
  client('79280000003', 'Мекка 1–3 мая, один');
  const m = await until(() => toOwner().find((s) => /отправить поставщикам мне некуда/.test(s.text)));
  assert.match(m.text, /مطلوب فندق في مكة المكرمة/);
});
