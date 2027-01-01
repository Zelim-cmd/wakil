// Telegram-помощник и голосовые: Telegram и ИИ подменены, расшифровка подменена (кроме чтения ogg).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-tg-'));
process.env.WAKIL_DATA = DIR;
const { loadConfig, patchConfig, config, paths } = await import('../src/config.mjs');
const db = await import('../src/db.mjs');
const { setMockAi } = await import('../src/ai/providers.mjs');
const hub = await import('../src/channels/hub.mjs');
const agent = await import('../src/agent.mjs');
const tg = await import('../src/telegram.mjs');
const voice = await import('../src/voice.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 3000) { const t = Date.now(); while (Date.now() - t < ms) { const v = fn(); if (v) return v; await sleep(20); } return fn(); }
const tgCalls = [];      // всё, что Вакиль отправил в Telegram
const toClient = [];     // всё, что ушло клиентам
let nextMsgId = 100;
let aiReply = null;
const OWNER = '555000';

const REPLY = (o = {}) => ({ reply: 'Ответ бота', language: 'ru', client_name: null, handoff: { needed: false, reason: '', urgency: 'low' },
  facts: { city: null, hotels: [], check_in: null, check_out: null, nights: null, guests: null, rooms: null, room_type: null, meals: null, budget: null, budget_note: null, currency: null, trip_type: null, notes: null },
  stage: 'consulting', lost_reason: null, payment_claim: { claimed: false, amount: null, currency: null }, unanswered: [], summary: 'Клиент хочет отель', ...o });

before(async () => {
  loadConfig();
  patchConfig({ behavior: { botEnabled: true, debounceSec: 0, humanDelay: false }, business: { ownerPhone: '' }, telegram: { token: 'TEST', bindCode: 'secret123' } });
  db.openDb(paths.db);
  hub.onInbound(agent.handleInbound);
  hub.register('waqr', { send: async (chatId, text) => { toClient.push({ chatId, text }); return { ok: true, extId: 'w' + toClient.length }; }, status: () => ({ state: 'connected' }) });
  tg.setTelegramApi(async (method, params) => {
    tgCalls.push({ method, params });
    if (method === 'getMe') return { id: 1, username: 'wakil_test_bot' };
    if (method === 'getUpdates') { await sleep(50); return []; }
    if (method === 'getFile') return { file_path: 'voice/file_1.oga' };
    if (method === 'sendMessage' || method === 'sendPhoto') return { message_id: nextMsgId++ };
    return true;
  });
  setMockAi(async (o) => {
    if (o.purpose === 'document') return { ok: true, data: { title: 'Прайс Медина', summary: 'Прайс на Медину', knowledge: '- Трансфер из аэропорта Медины: 150 SAR.', hotels: [{ name: 'Dar Al Iman InterContinental', city: 'madinah', stars: 5, distance: '50 м', area: null, description: null, prices: 'Двухместный — 900 SAR/ночь', prices_until: '2027-03-31', private_note: null, active: null }], questions: ['Цены с завтраком?'] } };
    if (o.purpose === 'teach') {
      const said = o.prompt.split('Владелец: ').pop();
      if (/поставщик/i.test(said)) return { ok: true, data: { reply: 'Хорошо', lessons: [], hotels: [], answers: [], retire_lessons: [], bot_enabled: null, suppliers_paused: /не пиши/i.test(said) ? true : null, documents: [] } };
      return { ok: true, data: { reply: 'Запомнил: ' + said, lessons: [{ kind: 'rule', text: said }], hotels: [], answers: [], retire_lessons: [], bot_enabled: /выключи/i.test(o.prompt) ? false : null } };
    }
    if (o.purpose === 'supplier') return { ok: true, data: { text: 'متاح؟ وكم السعر؟', about: 'наличие и цена' } };
    return { ok: true, data: typeof aiReply === 'function' ? aiReply(o) : aiReply || REPLY() };
  });
  voice.setMockVoice(async () => ({ ok: true, text: 'Нужен отель в Медине на три ночи', lang: 'ru' }));
  await tg.syncTelegram();
});
after(async () => { tg.stopTelegram(); await sleep(150); db.closeDb(); fs.rmSync(DIR, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });

const sentTexts = () => tgCalls.filter((c) => c.method === 'sendMessage').map((c) => c.params.text);
const lastSent = () => tgCalls.filter((c) => c.method === 'sendMessage').at(-1)?.params;
const msg = (o) => ({ update_id: Math.floor(Math.random() * 1e9), message: { message_id: nextMsgId++, chat: { id: Number(OWNER), type: 'private' }, from: { first_name: 'Хасан' }, ...o } });

test('привязка: чужой /start не проходит, /start с кодом из панели — проходит', async () => {
  await tg.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 777, type: 'private' }, text: '/start' } });
  assert.equal(config().telegram.ownerChatId, '');
  await tg.handleUpdate({ update_id: 2, message: { message_id: 2, chat: { id: 777, type: 'private' }, text: '/start wrongcode' } });
  assert.equal(config().telegram.ownerChatId, '');
  await tg.handleUpdate(msg({ text: '/start secret123' }));
  assert.equal(config().telegram.ownerChatId, OWNER);
  assert.match(lastSent().text, /Ассаламу алейкум, Хасан/);
  // теперь посторонний не может управлять
  const n = tgCalls.length;
  await tg.handleUpdate({ update_id: 3, message: { message_id: 3, chat: { id: 777, type: 'private' }, text: '/pause' } });
  assert.equal(config().behavior.botEnabled, true);
  assert.ok(tgCalls.slice(n).every((c) => String(c.params.chat_id) !== OWNER));
});

test('клиент прислал голосовое → бот понял его; клиент готов бронировать → уведомление в Telegram с кнопками', async () => {
  aiReply = (o) => REPLY({ reply: 'Ва алейкум ассалам! Есть Мовенпик', handoff: { needed: true, reason: 'Клиент готов бронировать', urgency: 'high' } });
  fs.mkdirSync(paths.media, { recursive: true });
  const ogg = path.join(paths.media, 'v.ogg'); fs.copyFileSync(path.join(import.meta.dirname, 'fixtures', 'tone.ogg'), ogg);
  hub.inbound({ channel: 'waqr', chatId: '79281110000@s.whatsapp.net', phone: '79281110000', name: 'Ахмед', text: '', media: { kind: 'audio', path: ogg }, extId: 'a1', at: Date.now() });
  await until(() => toClient.length >= 1);
  const m = db.get("SELECT * FROM messages WHERE ext_id = 'a1'");
  assert.equal(m.text, 'Нужен отель в Медине на три ночи', 'голосовое расшифровано и сохранено');
  assert.equal(m.media_kind, 'audio');
  await until(() => sentTexts().some((t) => /^🔴 Клиент готов бронировать/.test(t)));
  const n = tgCalls.filter((c) => c.method === "sendMessage").find((c) => /^🔴 Клиент готов бронировать/.test(c.params.text));
  const buttons = n.params.reply_markup.inline_keyboard.flat().map((b) => b.text);
  assert.ok(buttons.includes('📖 Переписка') && buttons.includes('✋ Отвечу сам') && buttons.includes('✅ Решено'));
  assert.match(n.params.text, /Ответьте на это сообщение/);
});

test('владелец отвечает (reply) на уведомление → текст уходит клиенту, бот замолкает в этом чате', async () => {
  const note = tgCalls.filter((c) => c.method === 'sendMessage').find((c) => /^🔴 Клиент готов бронировать/.test(c.params.text));
  const noteId = 100 + tgCalls.filter((c) => c.method === 'sendMessage' || c.method === 'sendPhoto').indexOf(note); // message_id выдавались по порядку
  const links = db.kvGet('tg_links', {});
  const linkedId = Object.keys(links).find((k) => links[k].c);
  const n = toClient.length;
  await tg.handleUpdate(msg({ text: 'Брат, держу номер до завтра', reply_to_message: { message_id: Number(linkedId) } }));
  assert.equal(toClient.length, n + 1);
  assert.equal(toClient.at(-1).text, 'Брат, держу номер до завтра');
  const c = db.get("SELECT * FROM contacts WHERE chat_id = '79281110000@s.whatsapp.net'");
  assert.ok(c.paused_until > Date.now());
  assert.match(lastSent().text, /Отправлено/);
  assert.ok(noteId);
});

test('голосовой ответ клиенту — сначала показываем, что поняли, отправляем по кнопке', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, o) => (String(url).includes('/file/bot') ? new Response(fs.readFileSync(path.join(import.meta.dirname, 'fixtures', 'tone.ogg'))) : realFetch(url, o));
  voice.setMockVoice(async () => ({ ok: true, text: 'Ваучер пришлю вечером', lang: 'ru' }));
  const links = db.kvGet('tg_links', {});
  const linkedId = Object.keys(links).find((k) => links[k].c);
  const n = toClient.length;
  await tg.handleUpdate(msg({ voice: { file_id: 'F1', mime_type: 'audio/ogg' }, reply_to_message: { message_id: Number(linkedId) } }));
  globalThis.fetch = realFetch;
  assert.equal(toClient.length, n, 'без подтверждения не отправили');
  const p = lastSent();
  assert.match(p.text, /Ваучер пришлю вечером/);
  const ok = p.reply_markup.inline_keyboard[0][0].callback_data;
  await tg.handleUpdate({ update_id: 9, callback_query: { id: 'cb1', data: ok, from: { id: Number(OWNER) }, message: { message_id: 1, chat: { id: Number(OWNER) } } } });
  assert.equal(toClient.at(-1).text, 'Ваучер пришлю вечером');
});

test('оплата: уведомление с кнопками, «Деньги пришли» подтверждает оплату', async () => {
  aiReply = REPLY({ reply: 'Спасибо, проверим', stage: 'paid', payment_claim: { claimed: true, amount: 5000, currency: 'SAR' } });
  db.update('contacts', db.get("SELECT id FROM contacts WHERE chat_id = '79281110000@s.whatsapp.net'").id, { paused_until: 0 });
  hub.inbound({ channel: 'waqr', chatId: '79281110000@s.whatsapp.net', text: 'Перевёл 5000', extId: 'pay', at: Date.now() });
  const call = await until(() => tgCalls.find((c) => c.method === 'sendMessage' && /^💰/.test(c.params.text)));
  const cb = call.params.reply_markup.inline_keyboard[0][0].callback_data;
  assert.match(cb, /^p:\d+:ok$/);
  await tg.handleUpdate({ update_id: 10, callback_query: { id: 'cb2', data: cb, from: { id: Number(OWNER) }, message: { message_id: 5, chat: { id: Number(OWNER) } } } });
  assert.equal(db.get('SELECT status FROM payments WHERE id = ?', Number(cb.split(':')[1])).status, 'confirmed');
});

test('свободный разговор: голосом «запомни…», текстом «выключи бота», команды', async () => {
  voice.setMockVoice(async () => ({ ok: true, text: 'Запомни: в Рамадан минимум пять ночей', lang: 'ru' }));
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, o) => (String(url).includes('/file/bot') ? new Response(Buffer.from('OggS')) : realFetch(url, o));
  await tg.handleUpdate(msg({ voice: { file_id: 'F2' } }));
  globalThis.fetch = realFetch;
  assert.ok(sentTexts().some((t) => /🎤 «Запомни: в Рамадан минимум пять ночей»/.test(t)), 'показал, что расслышал');
  const B = await import('../src/behavior.mjs');
  const pr = B.listProposals()[0];
  await B.proposalReady(pr.id);
  assert.match(lastSent().text, /Начнёт действовать после «Применить»/);
  assert.ok(!db.get("SELECT id FROM lessons WHERE text LIKE '%Рамадан минимум пять ночей%'"));
  await cb(`a:${pr.id}:ok`);
  assert.ok(db.get("SELECT id FROM lessons WHERE text LIKE '%Рамадан минимум пять ночей%' AND status = 'active'"));
  await tg.handleUpdate(msg({ text: 'выключи бота пока' }));
  assert.equal(config().behavior.botEnabled, false);
  await tg.handleUpdate(msg({ text: '/resume' }));
  assert.equal(config().behavior.botEnabled, true);
  await tg.handleUpdate(msg({ text: '/status' }));
  assert.match(lastSent().text, /Бот отвечает клиентам/);
});

test('уведомления идут в Telegram, а в WhatsApp — только если Telegram не подключён или так выбрано', async () => {
  const { notifyOwner } = await import('../src/notify.mjs');
  const wa = [];
  hub.register('waqr', { send: async (chatId, text) => { if (chatId.startsWith('79990001122')) wa.push(text); return { ok: true, extId: 'x' }; }, sendToPhone: async (p, text) => { wa.push(text); return { ok: true }; }, status: () => ({ state: 'connected' }) });
  patchConfig({ business: { ownerPhone: '79990001122' } });
  await notifyOwner('info', 'проверка 1');
  assert.equal(wa.length, 0);
  assert.ok(sentTexts().includes('проверка 1'));
  patchConfig({ notify: { whatsappOwner: true } });
  await notifyOwner('info', 'проверка 2');
  assert.equal(wa.length, 1);
  patchConfig({ notify: { whatsappOwner: false }, telegram: { ownerChatId: '' } });
  await notifyOwner('info', 'проверка 3');
  assert.equal(wa.at(-1), 'проверка 3', 'Telegram не привязан — запасной путь WhatsApp');
  patchConfig({ telegram: { ownerChatId: OWNER } });
});

test('голосовое помощнику не разобрано: говорим примерный смысл и ничего не запоминаем', async () => {
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, o) => (String(url).includes('/file/bot') ? new Response(Buffer.from('OggS')) : realFetch(url, o));
  try {
    const lessons = () => db.all('SELECT id FROM lessons').length, n = lessons();
    voice.setMockVoice(async () => ({ ok: true, text: 'Отель хаза ю', lang: 'ce', understood: false, meaning: 'Отель хороший' }));
    await tg.handleUpdate(msg({ voice: { file_id: 'V9', mime_type: 'audio/ogg' } }));
    assert.match(lastSent().text, /Не уверен, что разобрал[\s\S]*«Отель хороший»[\s\S]*по-русски/);
    voice.setMockVoice(async () => ({ ok: true, text: '', lang: 'ru', understood: false, meaning: '' }));
    await tg.handleUpdate(msg({ voice: { file_id: 'V10', mime_type: 'audio/ogg' } }));
    assert.match(lastSent().text, /Не смог разобрать голосовое/);
    assert.equal(lessons(), n);
  } finally { globalThis.fetch = realFetch; voice.setMockVoice(async () => ({ ok: true, text: 'Нужен отель в Медине на три ночи', lang: 'ru' })); }
});

test('голосовые: чтение OGG/Opus (как в WhatsApp и Telegram)', async () => {
  const pcm = await voice.decodeAudio(path.join(import.meta.dirname, 'fixtures', 'tone.ogg'));
  assert.ok(pcm.length > 16000 * 1.3 && pcm.length < 16000 * 1.7, `длина ${pcm.length}`);
  const rms = Math.sqrt(pcm.reduce((s, x) => s + x * x, 0) / pcm.length);
  assert.ok(rms > 0.1, 'звук не пустой');
});

test('документ в Telegram: прайс → отели и знания; экспорт чата .txt — в изучение стиля', async () => {
  const { findHotel, listKnowledge } = await import('../src/knowledge.mjs');
  const realFetch = globalThis.fetch;
  let file = Buffer.from('Прайс Медина\nDar Al Iman InterContinental — двухместный 900 SAR, до 31.03.2027\nТрансфер из аэропорта: 150 SAR');
  globalThis.fetch = async (url, o) => (String(url).includes('/file/bot') ? new Response(file) : realFetch(url, o));
  try {
    await tg.handleUpdate(msg({ document: { file_id: 'D1', file_name: 'прайс медина.txt', file_size: 200 }, caption: 'цены с завтраком' }));
    assert.ok(sentTexts().some((t) => /^📄 Читаю «прайс медина\.txt»/.test(t)));
    assert.ok(sentTexts().some((t) => /Новые отели: Dar Al Iman InterContinental/.test(t) && /❓ Цены с завтраком\?/.test(t)));
    assert.match(lastSent().text, /новый отель[\s\S]*900 SAR/, 'показал, что добавит');
    assert.equal(findHotel('Dar Al Iman'), null, 'до «Верно» отеля нет');
    const yes = lastSent().reply_markup.inline_keyboard.flat().find((b) => /ok$/.test(b.callback_data));
    await cb(yes.callback_data);
    assert.equal(findHotel('Dar Al Iman').prices_until, '2027-03-31');
    assert.ok(listKnowledge().some((f) => /^Документ — Прайс Медина/.test(f.name)));
    // формат, который не читаем, — подсказка, файл даже не скачиваем
    await tg.handleUpdate(msg({ document: { file_id: 'D2', file_name: 'прайс.pages', file_size: 200 } }));
    assert.match(lastSent().text, /PDF/);
    // экспорт чата WhatsApp — как раньше, в изучение
    file = Buffer.from(Array.from({ length: 8 }, (_, i) => `12.03.2026, 10:0${i} - ${i % 2 ? 'Ахмед' : 'Хасан'}: сообщение ${i}`).join('\n'));
    await tg.handleUpdate(msg({ document: { file_id: 'D3', file_name: 'WhatsApp Chat with Ахмед.txt', file_size: 300 } }));
    assert.doesNotMatch(lastSent().text, /Читаю/);
    assert.match(lastSent().text, /Принял: чатов 1|несколько авторов/);
  } finally { globalThis.fetch = realFetch; }
});

const cb = (data, messageId = 1) => tg.handleUpdate({ update_id: Math.floor(Math.random() * 1e9), callback_query: { id: 'cb' + Math.random(), data, from: { id: Number(OWNER) }, message: { message_id: messageId, chat: { id: Number(OWNER) } } } });

test('поставщики: черновик с кнопками, «Отправить», свой текст ответом, «перепиши», «Не надо»', async () => {
  const broker = await import('../src/broker.mjs');
  const out = [];
  hub.register('tguser', { send: async (chatId, text) => { out.push({ chatId, text }); return { ok: true, extId: 'tu' + out.length }; }, status: () => ({ state: 'connected' }) });
  const sid = broker.addSupplier({ channel: 'tguser', chatId: '4242', name: 'Menna' });
  const draft = (text) => broker.proposeDraft({ channel: 'tguser', chatId: '4242', name: 'Menna', supplierId: sid, text, about: 'расстояние' });
  const id = draft('كم يبعد عن الحرم؟');
  const card = await until(() => tgCalls.find((c) => c.method === 'sendMessage' && /✍️ Черновик для «Menna»/.test(c.params.text)));
  assert.deepEqual(card.params.reply_markup.inline_keyboard.flat().map((b) => b.text), ['📤 Отправить', '✏️ Изменить', '✖️ Не надо']);
  assert.match(card.params.text, /Зачем: расстояние/);
  assert.equal(out.length, 0, 'без кнопки ничего не ушло');
  // бот захотел дописать — тот же черновик, правка того же сообщения
  assert.equal(draft('كم يبعد عن الحرم؟ وفيه باص؟'), id);
  const msgId = await until(() => db.get('SELECT tg_msg FROM supplier_drafts WHERE id = ?', id).tg_msg);
  await until(() => tgCalls.some((c) => c.method === 'editMessageText' && c.params.message_id === msgId && /وفيه باص/.test(c.params.text)));
  // «Отправить»
  await cb(`w:${id}:ok`, msgId);
  assert.deepEqual(out, [{ chatId: '4242', text: 'كم يبعد عن الحرم؟ وفيه باص؟' }]);
  const done = await until(() => tgCalls.filter((c) => c.method === 'editMessageText' && c.params.message_id === msgId && /✅ Отправлено/.test(c.params.text)).at(-1));
  assert.deepEqual(done.params.reply_markup.inline_keyboard, [], 'кнопки убраны');
  await cb(`w:${id}:ok`, msgId);
  assert.equal(out.length, 1, 'второе нажатие не шлёт ещё раз');

  // ответ на черновик по-арабски — уходит как есть
  const id2 = draft('السعر للمدة كاملة؟');
  const m2 = await until(() => db.get('SELECT tg_msg FROM supplier_drafts WHERE id = ?', id2).tg_msg);
  await tg.handleUpdate(msg({ text: 'تمام، ابعث لي السعر النهائي', reply_to_message: { message_id: m2 } }));
  assert.equal(out.at(-1).text, 'تمام، ابعث لي السعر النهائي');
  assert.match(lastSent().text, /Отправил ваш текст: Menna/);
  assert.equal(db.get('SELECT status FROM supplier_drafts WHERE id = ?', id2).status, 'sent');

  // по-русски — переписать и показать снова, не отправлять
  const id3 = draft('سؤال طويل جدا عن كل شيء');
  const m3 = await until(() => db.get('SELECT tg_msg FROM supplier_drafts WHERE id = ?', id3).tg_msg);
  const n = out.length;
  await tg.handleUpdate(msg({ text: 'спроси только наличие и цену', reply_to_message: { message_id: m3 } }));
  assert.equal(out.length, n);
  assert.equal(db.get('SELECT text FROM supplier_drafts WHERE id = ?', id3).text, 'متاح؟ وكم السعر؟');
  assert.match(lastSent().text, /متاح؟ وكم السعر؟/);
  assert.notEqual(db.get('SELECT tg_msg FROM supplier_drafts WHERE id = ?', id3).tg_msg, m3, 'новая карточка внизу');
  // «Не надо»
  await cb(`w:${id3}:no`);
  assert.equal(db.get('SELECT status FROM supplier_drafts WHERE id = ?', id3).status, 'skipped');
  assert.equal(out.length, n);
});

test('владелец написал поставщику сам → бот молчит и предлагает «Вернуть бота»', async () => {
  const broker = await import('../src/broker.mjs');
  const sup = broker.findSupplier('tguser', '4242');
  broker.onSupplierMessage(sup, { channel: 'tguser', chatId: '4242', fromMe: true, text: 'ابشر يا غالية', extId: 'own1', at: Date.now() });
  const note = await until(() => tgCalls.find((c) => c.method === 'sendMessage' && /✋ Вы сами написали «Menna»/.test(c.params.text)));
  assert.equal(db.get('SELECT owner_hold FROM suppliers WHERE id = ?', sup.id).owner_hold, 1);
  const back = note.params.reply_markup.inline_keyboard.flat()[0];
  assert.equal(back.callback_data, `h:${sup.id}:off`);
  await tg.handleUpdate(msg({ text: '/suppliers' }));
  assert.match(lastSent().text, /Вы ведёте сами.*Menna/);
  await cb(back.callback_data, 77);
  assert.equal(db.get('SELECT owner_hold FROM suppliers WHERE id = ?', sup.id).owner_hold, 0);
});

test('стоп для поставщиков — отдельно от паузы клиентов; помощник называет то, что сделал на самом деле', async () => {
  await tg.handleUpdate(msg({ text: '/suppliers' }));
  assert.match(lastSent().text, /Бот сам поставщикам не пишет/);
  assert.ok(lastSent().reply_markup.inline_keyboard.flat().some((b) => b.callback_data === 'u:off'));
  await cb('u:off');
  assert.equal(config().broker.paused, true);
  assert.equal(config().behavior.botEnabled, true, 'клиентам бот отвечает как раньше');
  await cb('u:on');
  assert.equal(config().broker.paused, false);
  // словами
  await tg.handleUpdate(msg({ text: 'не пиши поставщикам пока' }));
  assert.equal(config().broker.paused, true);
  assert.match(lastSent().text, /✔️ Сделал: стоп для поставщиков/);
  await cb('u:on');
  // /pause — только клиенты
  await tg.handleUpdate(msg({ text: '/pause' }));
  assert.equal(config().behavior.botEnabled, false);
  assert.equal(config().broker.paused, false);
  assert.match(lastSent().text, /не отвечает клиентам/);
  assert.match(lastSent().text, /\/suppliers/);
  await tg.handleUpdate(msg({ text: '/resume' }));
  await tg.handleUpdate(msg({ text: '/status' }));
  assert.match(lastSent().text, /Поставщики: только по вашей кнопке/);
});

test('о том же клиенте чаще раза в 15 минут — правка прошлого уведомления, а не новое', async () => {
  const { notifyOwner } = await import('../src/notify.mjs');
  const cid = db.get("SELECT id FROM contacts WHERE chat_id = '79281110000@s.whatsapp.net'").id;
  db.kvSet('tg_notify_last', {});
  const count = () => tgCalls.filter((c) => c.method === 'sendMessage').length;
  await notifyOwner('handoff', '❓ Вопрос 1', cid);
  const n = count();
  await notifyOwner('handoff', '❓ Вопрос 2', cid);
  assert.equal(count(), n, 'нового сообщения нет');
  const e = tgCalls.filter((c) => c.method === 'editMessageText').at(-1);
  assert.match(e.params.text, /Вопрос 2/);
  assert.match(e.params.text, /🔄 обновлено/);
  // прошло 16 минут — снова новым сообщением
  const map = db.kvGet('tg_notify_last', {});
  map[cid].at -= 16 * 60000;
  db.kvSet('tg_notify_last', map);
  await notifyOwner('handoff', '❓ Вопрос 3', cid);
  assert.equal(count(), n + 1);
});
