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
test('заявка собрана → владельцу черновик запроса; поставщикам уходит только после «Отправить»', async () => {
  const n = sent.length;
  handlers.reply = reply({
    reply: 'Уточняем наличие и стоимость по вашей заявке. После проверки сообщим итоговую цену.', request_ready: true,
    facts: { city: 'makkah', hotels: ['Swissotel'], check_in: '2027-03-10', check_out: '2027-03-15', guests: 2, rooms: 1, room_type: 'двухместный', meals: 'завтрак', nationality: 'Россия' },
    supplier_request: { hotel_ar: 'سويس أوتيل', guests_ar: '2', rooms_ar: 'غرفة ثنائية واحدة', meals_ar: 'إفطار', nationality_ar: 'روسيا' },
  });
  client('79280000002', 'Мекка, Swissotel, 10–15 марта, двое, один двухместный, с завтраком, мы из России');
  await until(() => db.get('SELECT id FROM sourcings'));
  const ask = await until(() => toOwner().find((x) => /📝 Заявка №/.test(x.text)));
  const s = db.get('SELECT * FROM sourcings ORDER BY id DESC LIMIT 1');
  sourcingId = s.id;
  assert.equal(s.status, 'draft', 'ждёт «да» владельца');
  assert.match(s.text_ar, /مطلوب فندق في مكة المكرمة/);
  assert.match(s.text_ar, /تاريخ الدخول: 2027-03-10/);
  assert.match(s.text_ar, /الجنسية: روسية/, 'для гостей из России — روسية');
  assert.match(ask.text, /Отправлю поставщикам \(3\)/);
  assert.match(ask.text, /Без вашего «да» никуда не уйдёт/);
  assert.doesNotMatch(ask.text, /Необычная заявка/);
  await sleep(100);
  assert.equal(sent.slice(n).filter((x) => x.text === s.text_ar && x.chatId !== 'owner:79990001122').length, 0, 'поставщикам — ничего без владельца');
  // инструкция бота: закупку не показывать, о заявке у менеджера — помнить
  const c = db.get("SELECT * FROM contacts WHERE chat_id = '79280000002@s.whatsapp.net'");
  assert.match(agent.buildPrompt(c, []), /ЗАЯВКА У МЕНЕДЖЕРА.*проверяет заявку/);
  assert.match(agent.buildSystem(), /Закупочные цены, поставщиков и переписку с ними клиенту не показывай/);
  // та же заявка второй раз не предлагается
  client('79280000002', 'Ну что там?');
  await sleep(300);
  assert.equal(db.get('SELECT COUNT(*) n FROM sourcings').n, 1);
  // владелец нажал «Отправить поставщикам»
  const m = sent.length;
  const r = await broker.sendSourcing(s.id);
  assert.ok(r.ok);
  const toSup = sent.slice(m).filter((x) => x.text === s.text_ar).map((x) => `${x.channel}:${x.chatId}`).sort();
  assert.deepEqual(toSup, ['tguser:-1001', 'waqr:111@g.us', 'waqr:966511111111@s.whatsapp.net']);
  const s2 = db.get('SELECT * FROM sourcings WHERE id = ?', s.id);
  assert.equal(s2.status, 'open');
  assert.ok(s2.sent_at);
  assert.equal(JSON.parse(s2.sent_to).length, 3);
  assert.equal((await broker.sendSourcing(s.id)).ok, false, 'второе нажатие не шлёт ещё раз');
  assert.equal(sent.slice(m).filter((x) => x.text === s.text_ar).length, 3);
});

test('странная заявка (300 номеров на 300 ночей) — предупреждение владельцу', () => {
  const id = db.insert('sourcings', { contact_id: 1, status: 'draft', city: 'makkah', params: JSON.stringify({ check_in: '2027-01-01', check_out: '2027-10-28', guests: 600, rooms: '300' }), text_ar: 'مطلوب', created_at: Date.now() });
  const t = broker.sourcingDraftText(db.get('SELECT * FROM sourcings WHERE id = ?', id));
  assert.match(t, /⚠️ Необычная заявка: 300 ночей, 300 номеров, 600 гостей/);
  broker.dropSourcing(id);
});

test('ответ поставщика в группе → предложение; ни в группу, ни автору в личку бот сам не пишет', async () => {
  handlers.supplier = (o) => {
    const id = Number(/\[(\d+)\] /.exec(o.prompt)[1]);
    return { items: [ITEM({ message_id: id, sourcing_id: sourcingId, company: 'Al Noor', price_sar: 500, price_basis: 'night' })],
      replies: [{ message_id: id, text: 'كم يبعد الفندق عن الحرم؟', ru: 'расстояние' }] };
  };
  const n = sent.length;
  hub.inbound({ channel: 'waqr', chatId: '111@g.us', group: true, senderId: '966500000001@s.whatsapp.net', senderName: 'Абу Али', text: 'سويس أوتيل متوفر 500 ريال لليلة', extId: 'g2', at: Date.now() });
  await until(() => db.get('SELECT id FROM offers'));
  const o = db.get('SELECT * FROM offers');
  assert.equal(o.total_sar, 2500, 'цена за ночь × 5 ночей');
  assert.equal(o.status, 'asking', 'расстояние и автобус ещё не известны');
  await sleep(200);
  assert.equal(sent.length, n, 'никому ничего — ни поставщикам, ни владельцу');
  assert.equal(db.get('SELECT COUNT(*) n FROM supplier_drafts').n, 0, 'для групп черновиков нет');
  assert.match(calls.filter((c) => c.purpose === 'supplier').at(-1).system, /№\d+: Мекка, Swissotel/);
  assert.match(calls.filter((c) => c.purpose === 'supplier').at(-1).system, /Это группа: replies = \[\]/);

  // владелец сам решил уточнить → черновик автору объявления, уходит по кнопке
  const ask = broker.askAboutDeal(o.id);
  assert.ok(ask.ok);
  const d = db.get('SELECT * FROM supplier_drafts WHERE id = ?', ask.draftId);
  assert.equal(d.chat_id, '966500000001@s.whatsapp.net');
  assert.ok(d.via_group);
  assert.match(d.text, /كم يبعد عن الحرم؟/);
  assert.match(d.text, /فيه باص مجاني/);
  const card = await until(() => toOwner().find((x) => /✍️ Черновик для «Абу Али»/.test(x.text)));
  assert.match(card.text, /из группы «Группа поставщиков»/);
  assert.equal(sent.filter((x) => x.chatId === '966500000001@s.whatsapp.net').length, 0, 'без кнопки не ушло');
  const r = await broker.sendDraft(d.id);
  assert.ok(r.ok);
  const dm = sent.filter((x) => x.chatId === '966500000001@s.whatsapp.net');
  assert.equal(dm.length, 1);
  assert.equal(dm[0].text, d.text);
  assert.equal(db.get('SELECT status FROM supplier_drafts WHERE id = ?', d.id).status, 'sent');
  assert.equal((await broker.sendDraft(d.id)).ok, false, 'второй раз не уходит');
  const auto = db.get("SELECT * FROM suppliers WHERE chat_id = '966500000001@s.whatsapp.net'");
  assert.ok(auto.via_group, 'личка с участником группы помнит группу');
  assert.equal(auto.send_requests, 0, 'в такую личку запросы по заявкам не рассылаются');
  // эхо отправленного (WhatsApp присылает своё же сообщение) — это не «владелец написал сам»
  hub.inbound({ channel: 'waqr', chatId: '966500000001@s.whatsapp.net', phone: '966500000001', text: d.text, extId: 'echo-1', at: Date.now(), fromMe: true });
  await sleep(100);
  assert.equal(db.get('SELECT owner_hold FROM suppliers WHERE id = ?', auto.id).owner_hold, 0);

  // поставщик ответил в личку: расстояние, автобус, счёт компании → предложение полное; ответ ему — только черновиком
  handlers.supplier = () => ({ items: [ITEM({ sourcing_id: sourcingId, distance: '300 м', free_bus: 'no', company_account: 'yes' })], replies: [{ message_id: null, text: 'تمام، شكرا', ru: 'спасибо' }] });
  const k = sent.length;
  hub.inbound({ channel: 'waqr', chatId: '966500000001@s.whatsapp.net', phone: '966500000001', text: '300 متر، لا يوجد باص، الدفع لحساب الشركة', extId: 'd1', at: Date.now() });
  await until(() => db.get('SELECT status FROM offers WHERE id = ?', o.id).status === 'ready');
  assert.match(calls.filter((c) => c.purpose === 'supplier').at(-1).system, new RegExp(`№${o.id} \\(заявка №${sourcingId}\\): Swissotel`), 'в личке ИИ видит его объявление из группы');
  const o2 = db.get('SELECT * FROM offers WHERE id = ?', o.id);
  assert.equal(o2.distance, '300 м', 'уточнение без цены дописалось к тому же предложению, а не новым');
  assert.equal(o2.total_sar, 2500, 'известная цена не стёрлась');
  assert.equal(db.get('SELECT COUNT(*) n FROM offers').n, 1);
  await until(() => db.get("SELECT id FROM supplier_drafts WHERE status = 'pending'"));
  assert.equal(sent.slice(k).filter((x) => x.chatId === '966500000001@s.whatsapp.net').length, 0, 'поставщику сам не пишет');
  assert.equal(db.get("SELECT COUNT(*) n FROM contacts WHERE chat_id = '966500000001@s.whatsapp.net'").n, 0, 'поставщик не стал клиентом');
  broker.skipDraft(db.get("SELECT id FROM supplier_drafts WHERE status = 'pending'").id);

  // второе предложение дешевле, но частник — исключается
  handlers.supplier = (op) => ({ items: [ITEM({ message_id: Number(/\[(\d+)\] /.exec(op.prompt)[1]), sourcing_id: sourcingId, total_sar: 1800, price_basis: 'total', price_sar: 1800, distance: '200 м', free_bus: 'yes', private: true })], replies: [] });
  hub.inbound({ channel: 'tguser', chatId: '-1001', group: true, senderId: '777', senderName: 'Частник', text: 'Swissotel 1800 на личную карту', extId: 'tg1', at: Date.now(), link: 'https://t.me/c/1/5' });
  await until(() => db.get('SELECT COUNT(*) n FROM offers').n === 2);
  assert.equal(db.get('SELECT status FROM offers ORDER BY id DESC LIMIT 1').status, 'rejected');
  assert.equal(broker.bestOffer(sourcingId).id, o.id);
});

test('личка с поставщиком: один черновик на чат; владелец написал сам — бот молчит до «Вернуть бота»', async () => {
  const nur = broker.findSupplier('waqr', '966511111111@s.whatsapp.net');
  let i = 0;
  handlers.supplier = () => ({ items: [], replies: [{ message_id: null, text: `سؤال ${++i}`, ru: `вопрос ${i}` }] });
  const say = (text, extra = {}) => hub.inbound({ channel: 'waqr', chatId: '966511111111@s.whatsapp.net', phone: '966511111111', text, extId: 'n' + Math.random(), at: Date.now(), ...extra });
  const pend = () => db.all("SELECT * FROM supplier_drafts WHERE status = 'pending' AND chat_id = '966511111111@s.whatsapp.net'");
  const n = sent.length;
  say('السلام عليكم');
  await until(() => pend().length === 1);
  say('عندي عرض');
  await until(() => pend()[0]?.text === 'سؤال 2');
  assert.equal(pend().length, 1, 'второй ответ — тот же черновик, новым текстом');
  assert.equal(sent.slice(n).filter((x) => x.chatId === '966511111111@s.whatsapp.net').length, 0);
  // владелец сам ответил с телефона
  say('ابشر، ارسل التفاصيل', { fromMe: true });
  await until(() => db.get('SELECT owner_hold FROM suppliers WHERE id = ?', nur.id).owner_hold === 1);
  assert.equal(pend().length, 0, 'черновик снят');
  assert.match(db.get("SELECT note FROM supplier_drafts WHERE chat_id = '966511111111@s.whatsapp.net' ORDER BY id DESC LIMIT 1").note, /вы написали сами/);
  assert.equal(db.get("SELECT author FROM supplier_messages WHERE supplier_id = ? AND dir = 'out' ORDER BY id DESC LIMIT 1", nur.id).author, 'owner');
  const callsBefore = calls.filter((c) => c.purpose === 'supplier').length;
  say('سويس 500 لليلة');
  await until(() => calls.filter((c) => c.purpose === 'supplier').length > callsBefore);
  await sleep(100);
  assert.equal(pend().length, 0, 'пока владелец ведёт сам — черновиков нет (предложения всё равно разбираются)');
  assert.match(broker.supplierStateText(), /Вы ведёте сами.*Компания Нур/);
  // «Вернуть бота»
  broker.releaseSupplier(nur.id);
  say('تبي؟');
  await until(() => pend().length === 1);
  // стоп для поставщиков: читает, но черновиков не предлагает; отправка по кнопке — можно
  broker.skipDraft(pend()[0].id);
  broker.setSuppliersPaused(true);
  const c2 = calls.filter((c) => c.purpose === 'supplier').length;
  say('موجود؟');
  await until(() => calls.filter((c) => c.purpose === 'supplier').length > c2);
  await sleep(100);
  assert.equal(pend().length, 0, 'стоп: черновиков нет');
  assert.match(broker.supplierStateText(), /Поставщикам — стоп/);
  broker.setSuppliersPaused(false);
});

test('предел сообщений в час — понятная ошибка, черновик ждёт', async () => {
  patchConfig({ broker: { maxDmPerHour: 0 } });
  const id = broker.proposeDraft({ channel: 'waqr', chatId: '966511111111@s.whatsapp.net', name: 'Компания Нур', text: 'كم السعر؟' });
  const r = await broker.sendDraft(id);
  assert.equal(r.ok, false);
  assert.match(r.error, /предел 0 сообщений в час/);
  assert.equal(db.get('SELECT status FROM supplier_drafts WHERE id = ?', id).status, 'pending');
  patchConfig({ broker: { maxDmPerHour: 10 } });
  broker.skipDraft(id);
});

test('через час после отправки — сводка владельцу: лучшее отмечено, частник исключён; клиенту закупка не уходит', async () => {
  const clientChat = '79280000002@s.whatsapp.net';
  const toClientBefore = sent.filter((s) => s.chatId === clientChat).length;
  await broker.brokerTick();
  assert.equal(db.get('SELECT status FROM sourcings WHERE id = ?', sourcingId).status, 'open', 'час ещё не прошёл');
  db.run('UPDATE sourcings SET sent_at = ? WHERE id = ?', Date.now() - 61 * 60000, sourcingId);
  await broker.brokerTick();
  const msg = await until(() => toOwner().find((s) => /📋 Заявка №/.test(s.text)));
  assert.match(msg.text, /⭐ Самое выгодное — Al Noor/);
  assert.match(msg.text, /2\s?500 SAR за весь период/);
  assert.match(msg.text, /Исключил/);
  assert.match(msg.text, /итоговую цену выбираете вы/);
  assert.equal(db.get('SELECT status FROM sourcings WHERE id = ?', sourcingId).status, 'summarized');
  assert.equal(sent.filter((s) => s.chatId === clientChat).length, toClientBefore, 'клиенту ничего не ушло');
  assert.ok(!sent.filter((s) => s.chatId === clientChat).some((s) => /2500|2 500|SAR/.test(s.text)));
});

test('акции из групп — не сразу, а сводкой: лучшие по цене, повторы один раз, расстояние делится между объявлениями отеля', async () => {
  const n = toOwner().length;
  let k = 0;
  const deal = (o) => () => ({ items: [ITEM({ message_id: null, kind: 'deal', company_account: 'yes', ...o })], replies: [] });
  const post = (text) => hub.inbound({ channel: 'tguser', chatId: '-1001', group: true, senderId: '888', senderName: 'Dar', text, extId: 'tgd' + ++k, at: Date.now(), link: `https://t.me/c/1/${k}` });
  handlers.supplier = deal({ hotel: 'Hilton Suites Makkah', check_in: '2027-01-10', check_out: '2027-01-20', price_sar: 300, price_basis: 'night', distance: '100 м', free_bus: 'no', company: 'Dar Al Eiman' });
  post('عرض خاص هيلتون سويتس 300 ريال');
  await until(() => db.get("SELECT id FROM offers WHERE kind = 'deal'"));
  // тот же отель в другом объявлении, без расстояния — расстояние подтянется
  handlers.supplier = deal({ hotel: 'Hotel Hilton Suites', city: 'makkah', check_in: '2027-02-01', check_out: '2027-02-05', price_sar: 900, price_basis: 'total' });
  post('هيلتون سويتس 900 للمدة');
  await until(() => db.get("SELECT COUNT(*) n FROM offers WHERE kind = 'deal'").n === 2);
  // другой отель «Хилтон» одним словом — не путаем
  handlers.supplier = deal({ hotel: 'Hilton', check_in: '2027-02-01', check_out: '2027-02-03', price_sar: 250, price_basis: 'night' });
  post('هيلتون 250');
  await until(() => db.get("SELECT COUNT(*) n FROM offers WHERE kind = 'deal'").n === 3);
  // тот же пост ещё раз — не дублируется
  handlers.supplier = deal({ hotel: 'Hilton Suites Makkah', check_in: '2027-01-10', check_out: '2027-01-20', price_sar: 300, price_basis: 'night', distance: '100 м', free_bus: 'no', company: 'Dar Al Eiman' });
  post('عرض خاص هيلتون سويتس 300 ريال !');
  await sleep(300);
  const deals = db.all("SELECT * FROM offers WHERE kind = 'deal' ORDER BY id");
  assert.equal(deals.length, 3);
  assert.equal(deals[1].distance, '100 м', 'расстояние того же отеля из другого объявления');
  assert.equal(deals[1].free_bus, 'no');
  assert.equal(deals[2].distance, '', 'одно слово «Хилтон» — другой отель, расстояние не придумываем');
  assert.equal(toOwner().length, n, 'сразу владельцу не пишет');
  assert.equal(db.get('SELECT COUNT(*) n FROM supplier_drafts WHERE status = ?', 'pending').n, 0, 'по акциям сам ничего не спрашивает');

  const ids = await broker.sendDealDigest();
  assert.equal(ids.length, 3);
  const m = toOwner().at(-1);
  assert.match(m.text, /🔥 Акции из групп: 3 лучших из 3/);
  assert.ok(m.text.indexOf('900 SAR') < m.text.indexOf('250 SAR/ночь') && m.text.indexOf('250 SAR/ночь') < m.text.indexOf('300 SAR/ночь'), 'дешевле за ночь — выше');
  assert.match(m.text, /от Dar \(группа «Рабочая группа»\)/);
  assert.match(m.text, /https:\/\/t\.me\/c\/1\/1/);
  assert.deepEqual(await broker.sendDealDigest(), [], 'второй раз те же не показывает');

  // «В статус»: итоговая цена владельца → текст для статуса
  handlers.status = { ok: true, text: 'Hilton Suites, Мекка, 10–20 января. Цена 450 SAR за ночь.' };
  const r = await broker.dealStatusText(deals[0].id, 'Подходит, для клиента 450 за ночь');
  assert.ok(r.ok);
  assert.match(r.text, /450/);
  assert.equal(db.get('SELECT status FROM offers WHERE id = ?', deals[0].id).status, 'approved');
});

test('сводка акций приходит в часы из настроек, один раз за час', async () => {
  const tz = 'Asia/Riyadh';
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: tz, hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
  patchConfig({ business: { timezone: tz }, broker: { dealDigestHours: [(hour + 1) % 24] } });
  handlers.supplier = () => ({ items: [ITEM({ kind: 'deal', hotel: 'Pullman Zamzam', price_sar: 400, price_basis: 'night', company_account: 'yes' })], replies: [] });
  hub.inbound({ channel: 'tguser', chatId: '-1001', group: true, senderId: '889', senderName: 'Zam', text: 'بولمان زمزم 400', extId: 'tgz1', at: Date.now() });
  await until(() => db.get("SELECT id FROM offers WHERE hotel = 'Pullman Zamzam'"));
  const n = toOwner().length;
  await broker.brokerTick();
  assert.equal(toOwner().length, n, 'не тот час');
  patchConfig({ broker: { dealDigestHours: [hour] } });
  await broker.brokerTick();
  assert.match(toOwner().at(-1).text, /Pullman Zamzam/);
  await broker.brokerTick();
  assert.equal(toOwner().length, n + 1, 'в тот же час второй раз не шлёт');
});

test('до владельца не достучаться — сводка акций ждёт и приходит, как только он снова на связи', async () => {
  const hour = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Riyadh', hour: '2-digit', hourCycle: 'h23' }).format(new Date()));
  handlers.supplier = () => ({ items: [ITEM({ kind: 'deal', hotel: 'Anjum Hotel', price_sar: 350, price_basis: 'night', company_account: 'yes' })], replies: [] });
  hub.inbound({ channel: 'tguser', chatId: '-1001', group: true, senderId: '890', senderName: 'Anj', text: 'انجم 350', extId: 'tga1', at: Date.now() });
  await until(() => db.get("SELECT id FROM offers WHERE hotel = 'Anjum Hotel'"));
  patchConfig({ business: { ownerPhone: '' }, broker: { dealDigestHours: [hour] } });
  db.kvSet('deal_digest_slot', '');
  assert.equal(broker.ownerReachable(), false, 'ни Telegram-помощника, ни номера владельца');
  const n = sent.length;
  await broker.brokerTick();
  assert.equal(sent.length, n, 'никуда не отправлял');
  assert.equal(db.get("SELECT digest_at FROM offers WHERE hotel = 'Anjum Hotel'").digest_at, 0, 'акции не потрачены впустую');
  // час сводки прошёл, владелец снова на связи — сводка приходит сразу
  patchConfig({ business: { ownerPhone: '79990001122' }, broker: { dealDigestHours: [(hour + 5) % 24] } });
  await broker.brokerTick();
  assert.match(toOwner().at(-1).text, /Anjum Hotel/);
  const m = toOwner().length;
  await broker.brokerTick();
  assert.equal(toOwner().length, m, 'второй раз не шлёт');
});

test('тот же отель: осторожное сравнение названий', () => {
  assert.ok(broker.sameHotel('فندق سويس أوتيل مكة', 'سويس اوتيل'));
  assert.ok(broker.sameHotel('Hilton Suites Makkah', 'هيلتون سويتس') === false, 'разные алфавиты — не угадываем');
  assert.ok(broker.sameHotel('Hilton Suites Makkah', 'hilton suites'));
  assert.ok(!broker.sameHotel('صفوة برج 1', 'صفوة برج 3'));
  assert.ok(!broker.sameHotel('Hilton', 'Hilton Suites'));
});

test('проверочный чат: запрос поставщикам не уходит, текст показывается в чате проверки', async () => {
  const n = sent.length;
  handlers.reply = reply({ reply: 'Уточняем', request_ready: true, facts: { city: 'madinah', check_in: '2027-04-01', check_out: '2027-04-05', guests: 3, nationality: 'Казахстан', location_pref: 'пешком, до 500 м' }, supplier_request: { hotel_ar: 'قريب من المسجد النبوي مشيا حتى 500 متر', guests_ar: '3', rooms_ar: 'غرفة ثلاثية', meals_ar: 'بدون', nationality_ar: 'كازاخستانية' } });
  hub.inbound({ channel: 'test', chatId: 'panel', name: 'Проверка', text: 'Медина 1–5 апреля, трое, пешком до мечети', extId: 'x1', at: Date.now() });
  const sys = await until(() => db.get("SELECT * FROM messages WHERE author = 'system' AND text LIKE '%получил бы в Telegram%'"));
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
