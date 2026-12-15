// Аудит: бот замечает поставщика, разбор чатов владельца без лишних трат, болтовня в группах не тратит ИИ.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-audit-'));
process.env.WAKIL_DATA = DIR;

const { loadConfig, patchConfig, paths } = await import('../src/config.mjs');
const db = await import('../src/db.mjs');
const { setMockAi } = await import('../src/ai/providers.mjs');
const hub = await import('../src/channels/hub.mjs');
const agent = await import('../src/agent.mjs');
const broker = await import('../src/broker.mjs');
const store = await import('../src/store.mjs');
const { ensureKnowledge } = await import('../src/knowledge.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(20); } return fn(); }

const sent = [];
const calls = [];
const handlers = {};
const FACTS = { city: null, hotels: [], check_in: null, check_out: null, nights: null, guests: null, rooms: null, room_type: null, meals: null, budget: null, budget_note: null, currency: null, trip_type: null, nationality: null, location_pref: null, notes: null };
const reply = (o = {}) => ({
  reply: 'Ответ', language: 'ru', client_name: null, handoff: { needed: false, reason: '', urgency: 'low' }, facts: FACTS,
  send_documents: [], request_ready: false, supplier_request: null, stage: 'consulting', lost_reason: null,
  payment_claim: { claimed: false, amount: null, currency: null }, unanswered: [], summary: 'Кратко', counterpart: 'client', ...o,
});

before(async () => {
  loadConfig();
  patchConfig({ behavior: { botEnabled: true, debounceSec: 0, humanDelay: false, analyzeMinutes: 30, analyzeGapHours: 3 }, business: { ownerPhone: '79990001122', name: 'Haramain IRS' }, broker: { supplierDebounceSec: 0, groupDebounceSec: 0 } });
  db.openDb(paths.db);
  ensureKnowledge();
  hub.onInbound(agent.handleInbound);
  const fake = (channel) => ({
    send: async (chatId, text) => { const id = `${channel}-${sent.length}`; sent.push({ channel, chatId, text, id }); return { ok: true, extId: id }; },
    sendToPhone: async (p, text) => { sent.push({ channel, chatId: 'owner:' + p, text }); return { ok: true }; },
    status: () => ({ state: 'connected' }),
  });
  hub.register('waqr', fake('waqr'));
  hub.register('instagram', fake('instagram'));
  hub.register('test', fake('test'));
  setMockAi(async (o) => { calls.push(o); const h = handlers[o.purpose]; const data = typeof h === 'function' ? h(o) : h; return { ok: true, text: JSON.stringify(data), data }; });
});
after(async () => { await sleep(200); db.closeDb(); fs.rmSync(DIR, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });

const inbound = (phone, text, extra = {}) => hub.inbound({ channel: 'waqr', chatId: `${phone}@s.whatsapp.net`, phone, name: 'Абдулла', text, extId: 'x' + Math.random(), at: Date.now(), ...extra });
const toOwner = () => sent.filter((s) => s.chatId === 'owner:79990001122');
const toChat = (phone) => sent.filter((s) => s.chatId === `${phone}@s.whatsapp.net`);

test('ИИ решил, что пишет поставщик: клиентский ответ не уходит, бот молчит и спрашивает владельца', async () => {
  handlers.reply = reply({ reply: 'Здравствуйте! Какие даты?', counterpart: 'supplier', summary: 'Компания предлагает Hilton на Рамадан' });
  inbound('966500000001', 'السلام عليكم، عندنا فندق هيلتون متاح في رمضان بسعر 900 ريال لليلة');
  const c = await until(() => { const x = store.findContact('waqr', '966500000001@s.whatsapp.net'); return x?.kind === 'supplier?' && x; });
  assert.ok(c, 'чат помечен как «возможно поставщик»');
  await sleep(50);
  assert.equal(toChat('966500000001').length, 0, 'клиентский ответ поставщику не ушёл');
  assert.ok(toOwner().some((m) => /Похоже, пишет поставщик/.test(m.text)));
  // новое сообщение в этом чате — бот молчит и ИИ не тратит на ответ
  const n = calls.length;
  inbound('966500000001', 'هل تحتاجون غرف؟');
  await sleep(150);
  assert.equal(toChat('966500000001').length, 0);
  assert.equal(calls.filter((o) => o.purpose === 'reply').length, calls.slice(0, n).filter((o) => o.purpose === 'reply').length);
});

test('владелец нажал «Поставщик»: чат становится поставщиком, бот только читает и помнит ответы владельца', async () => {
  const c = store.findContact('waqr', '966500000001@s.whatsapp.net');
  // пока бот ждал решения, владелец сам ответил с телефона
  hub.inbound({ channel: 'waqr', chatId: '966500000001@s.whatsapp.net', phone: '966500000001', text: 'وعليكم السلام، كم يبعد عن الحرم؟', extId: 'own-1', at: Date.now(), fromMe: true });
  await until(() => db.get("SELECT id FROM messages WHERE ext_id = 'own-1'"));
  handlers.supplier = { items: [], replies: [{ message_id: null, text: 'كم السعر؟', ru: 'цена' }] };
  const r = await agent.setCounterpart(c.id, 'supplier');
  assert.ok(r.ok && r.supplierId);
  assert.match(r.note, /только читает/);
  const sup = broker.findSupplier('waqr', c.chat_id);
  assert.ok(sup && sup.active);
  assert.equal(sup.owner_hold, 1, 'бот не вмешивается, пока владелец не вернёт его');
  assert.ok(db.get("SELECT id FROM supplier_messages WHERE supplier_id = ? AND author = 'owner' AND text LIKE '%كم يبعد%'", sup.id), 'ответ владельца — в истории поставщика');
  const fresh = store.getContact(c.id);
  assert.equal(fresh.kind, 'supplier');
  assert.equal(fresh.imported, 1, 'ушёл из клиентов в архив');
  await until(() => calls.some((o) => o.purpose === 'supplier'));
  assert.ok(calls.some((o) => o.purpose === 'supplier' && /هيلتون/.test(o.prompt)), 'прежнее сообщение разобрано как предложение');
  // дальше всё из этого чата — посреднику
  const before = calls.filter((o) => o.purpose === 'supplier').length;
  inbound('966500000001', 'السعر 850 ريال للغرفة الثنائية');
  await until(() => calls.filter((o) => o.purpose === 'supplier').length > before);
  assert.match(calls.filter((o) => o.purpose === 'supplier').at(-1).prompt, /Мы \(владелец\): وعليكم السلام، كم يبعد عن الحرم؟/, 'ИИ видит, что владелец уже спросил');
  await sleep(100);
  assert.equal(toChat('966500000001').length, 0);
  assert.equal(db.get("SELECT COUNT(*) n FROM supplier_drafts").n, 0, 'черновиков нет — владелец ведёт сам');
  handlers.supplier = { items: [], replies: [] };
});

test('владелец нажал «Клиент»: бот отвечает на то, что человек написал, и больше не спрашивает', async () => {
  handlers.reply = reply({ reply: 'Ва алейкум ассалам! На какие даты?', counterpart: 'supplier' });
  inbound('79280000003', 'Ассаламу алейкум, у вас есть номера в Хилтоне?');
  const c = await until(() => { const x = store.findContact('waqr', '79280000003@s.whatsapp.net'); return x?.kind === 'supplier?' && x; });
  assert.ok(c);
  assert.equal(toChat('79280000003').length, 0);
  await agent.setCounterpart(c.id, 'client');
  await until(() => toChat('79280000003').length);
  assert.match(toChat('79280000003')[0].text, /На какие даты/);
  // ИИ снова скажет «поставщик» — владелец уже решил, бот отвечает
  inbound('79280000003', 'На март');
  await until(() => toChat('79280000003').length > 1);
  assert.equal(store.getContact(c.id).kind, 'client');
});

test('чат ведёт владелец: разбор короткий (без отелей и стиля), повторно без новых сообщений — не тратим ИИ', async () => {
  handlers.reply = reply();
  handlers.analyze = reply({ reply: '', stage: 'offer', summary: 'Ждёт цену на Swissotel' });
  inbound('79280000004', 'Сколько стоит Swissotel?');
  await until(() => toChat('79280000004').length);
  const c = store.findContact('waqr', '79280000004@s.whatsapp.net');
  // владелец ответил с телефона
  hub.inbound({ channel: 'waqr', chatId: c.chat_id, text: 'Сейчас уточню цену', fromMe: true, extId: 'own1', at: Date.now() });
  await until(() => store.getContact(c.id).paused_until > Date.now());
  // ответ бота уже включал разбор — следующий не раньше чем через analyzeGapHours; «перемотаем» время
  db.update('contacts', c.id, { analyzed_at: Date.now() - 4 * 3600000 });
  const n = calls.length;
  await agent.think(c.id, { analyzeOnly: true });
  const a = calls.slice(n).find((o) => o.purpose === 'analyze');
  assert.ok(a, 'разбор был');
  assert.ok(!/ОТЕЛИ И ЦЕНЫ|КАК ПИШЕТ ВЛАДЕЛЕЦ|УРОКИ ОТ ВЛАДЕЛЬЦА/.test(a.system), 'короткая инструкция без знаний');
  assert.equal(store.getContact(c.id).stage, 'offer');
  // ничего нового — второй разбор не нужен
  const m = calls.length;
  await agent.think(c.id, { analyzeOnly: true });
  assert.equal(calls.length, m);
  // новое сообщение, но разбирали только что — ждём паузу analyzeGapHours, ИИ не трогаем
  hub.inbound({ channel: 'waqr', chatId: c.chat_id, phone: '79280000004', text: 'Хорошо, жду', extId: 'cl2', at: Date.now() });
  await sleep(100);
  await agent.think(c.id, { analyzeOnly: true });
  assert.equal(calls.filter((o) => o.purpose === 'analyze').length, calls.slice(0, m).filter((o) => o.purpose === 'analyze').length);
});

test('старое сообщение владельца (досинхронизация) не останавливает бота', async () => {
  handlers.reply = reply();
  inbound('79280000005', 'Здравствуйте');
  await until(() => toChat('79280000005').length);
  const c = store.findContact('waqr', '79280000005@s.whatsapp.net');
  hub.inbound({ channel: 'waqr', chatId: c.chat_id, text: 'старое сообщение', fromMe: true, extId: 'old1', at: Date.now() - 5 * 3600000 });
  await sleep(100);
  assert.ok(!(store.getContact(c.id).paused_until > Date.now()));
});

test('группа поставщиков: «ок» и приветствия ИИ не тратят, сообщение с ценой — разбирается', async () => {
  const gid = broker.addSupplier({ channel: 'waqr', chatId: '1203630000@g.us', name: 'Группа', isGroup: true });
  handlers.supplier = { items: [], replies: [] };
  const n = calls.filter((o) => o.purpose === 'supplier').length;
  const g = (text) => hub.inbound({ channel: 'waqr', chatId: '1203630000@g.us', group: true, senderId: '966511111111@s.whatsapp.net', senderName: 'Али', text, extId: 'g' + Math.random(), at: Date.now() });
  g('جزاك الله خير'); g('👍'); g('ок');
  await sleep(150);
  assert.equal(calls.filter((o) => o.purpose === 'supplier').length, n, 'болтовня не ушла в ИИ');
  assert.equal(db.get('SELECT COUNT(*) n FROM supplier_messages WHERE supplier_id = ? AND handled = 0', gid).n, 0);
  g('فندق دار التوحيد متاح 10-15 مارس بسعر 1200 ريال');
  await until(() => calls.filter((o) => o.purpose === 'supplier').length > n);
  const last = calls.filter((o) => o.purpose === 'supplier').pop();
  assert.ok(!/جزاك/.test(last.prompt));
});

test('поставщик из группы пишет в личку под другим id WhatsApp — бот узнаёт его, а не отвечает как клиенту', async () => {
  broker.addSupplier({ channel: 'waqr', chatId: '123456789@lid', name: 'Омар', viaGroup: 1 });
  handlers.supplier = { items: [], replies: [] };
  const n = calls.filter((o) => o.purpose === 'supplier').length;
  hub.inbound({ channel: 'waqr', chatId: '966522222222@s.whatsapp.net', altId: '123456789@lid', phone: '966522222222', text: 'السعر 700 ريال', extId: 'alt1', at: Date.now() });
  await until(() => calls.filter((o) => o.purpose === 'supplier').length > n);
  assert.equal(toChat('966522222222').length, 0);
  assert.ok(!store.findContact('waqr', '966522222222@s.whatsapp.net'), 'клиентом не записан');
});

test('Instagram: ИИ знает, что файлы там отправить нельзя', () => {
  const c = store.upsertContact({ channel: 'instagram', chatId: 'ig1', name: 'Зарема' });
  assert.match(agent.buildPrompt(c, []), /файлы отправить нельзя/);
  const w = store.upsertContact({ channel: 'test', chatId: 'tt', name: 'Т' });
  assert.ok(!/файлы отправить нельзя/.test(agent.buildPrompt(w, [])) || !hub.canSendFiles('test'));
});
