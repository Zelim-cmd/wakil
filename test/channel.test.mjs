// Посты для Telegram-канала: Telegram и ИИ подменены.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-channel-'));
process.env.WAKIL_DATA = DIR;
const { loadConfig, patchConfig, config, paths } = await import('../src/config.mjs');
const db = await import('../src/db.mjs');
const { setMockAi } = await import('../src/ai/providers.mjs');
const { saveHotel } = await import('../src/knowledge.mjs');
const { addHotelMedia } = await import('../src/media.mjs');
const ch = await import('../src/tgchannel.mjs');
const tg = await import('../src/telegram.mjs');

const OWNER = '555000', CHAN = '-1001234567890', FOOTER = 'Забронировать: wa.me/79990000000';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let calls = [], asked = [], answers = [], n = 100, failWith = null, rights = { status: 'administrator', can_post_messages: true };
let good, old, bare;
const POST = 'Hilton Suites, Мекка\n\nУдобен семьям: до мечети 300 м.\n4-местный номер — 450 SAR за ночь.';

before(async () => {
  loadConfig();
  patchConfig({ telegram: { token: 'TEST', ownerChatId: OWNER }, tgChannel: { chatId: CHAN, title: 'Отели', username: 'hotels_ch', footer: FOOTER } });
  db.openDb(paths.db);
  good = saveHotel({ name: 'Hilton Suites', city: 'makkah', stars: 5, distance: '300 м', description: 'Завтрак включён', prices: '2-местный 350 SAR за ночь\n4-местный 450 SAR за ночь', prices_until: '2099-03-31', private_note: 'комиссия 777, звонить Али', active: 1 });
  old = saveHotel({ name: 'Anjum', city: 'makkah', stars: 5, distance: '500 м', prices: '2-местный 900 SAR за ночь', prices_until: '2020-01-01', active: 1 });
  bare = saveHotel({ name: 'Taiba Front', city: 'madinah', distance: '100 м', active: 1 });
  addHotelMedia(good, Buffer.from('photo-1')); addHotelMedia(good, Buffer.from('photo-2')); addHotelMedia(good, Buffer.from('not-checked'), { ok: 0 });
  tg.setTelegramApi(async (method, params) => {
    if (method === 'getUpdates') { await sleep(50); return []; }
    calls.push({ method, params });
    if (failWith && String(params.chat_id) === CHAN) throw failWith;
    if (method === 'getMe') return { id: 1, username: 'wakil_test_bot' };
    if (method === 'getChat') return params.chat_id === '@people' ? { id: -5, type: 'supergroup', title: 'Люди' } : { id: Number(CHAN), type: 'channel', title: 'Отели', username: 'hotels_ch' };
    if (method === 'getChatMember') return rights;
    if (method === 'sendMessage' || method === 'sendPhoto') return { message_id: n++ };
    return true;
  });
  setMockAi(async (o) => { asked.push(o); const a = answers.length > 1 ? answers.shift() : answers[0]; return a.ok === false ? a : { ok: true, data: { questions: [], ...(typeof a === 'string' ? { text: a } : a) } }; });
  await tg.syncTelegram();
});
after(async () => { tg.stopTelegram(); await sleep(100); db.closeDb(); fs.rmSync(DIR, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
beforeEach(() => { calls = []; asked = []; answers = [POST]; failWith = null; db.run('DELETE FROM channel_posts'); });

const press = (data) => tg.handleUpdate({ callback_query: { id: 'q', data, from: { id: Number(OWNER) }, message: { message_id: 1, chat: { id: Number(OWNER) } } } });
const say = (o) => tg.handleUpdate({ message: { message_id: n++, chat: { id: Number(OWNER), type: 'private' }, from: { first_name: 'М' }, ...o } });
const toChannel = () => calls.filter((c) => /^send(Message|Photo)$/.test(c.method) && String(c.params.chat_id) === CHAN);
const texts = () => calls.filter((c) => c.method === 'sendMessage' && c.params.chat_id === OWNER).map((c) => c.params.text).join('\n');
const buttonsOf = (c) => (c.params.buttons || c.params.reply_markup?.inline_keyboard || []).flat().map((b) => b.text).join(' ');
const last = () => db.get('SELECT * FROM channel_posts ORDER BY id DESC LIMIT 1');
const hotel = (id) => db.get('SELECT * FROM hotels WHERE id = ?', id);

test('/post с названием → черновик с фото и кнопками у владельца, в канал ничего', async () => {
  await say({ text: '/post Hilton Suites' });
  const p = last();
  assert.equal(p.status, 'pending');
  assert.ok(p.text.endsWith(FOOTER), 'строка владельца — последней');
  assert.match(p.text, /Цены актуальны до 31 марта 2099\./, 'срок цены дописан');
  const photo = calls.find((c) => c.method === 'sendPhoto');
  assert.equal(photo.params.caption, p.text);
  assert.match(buttonsOf(photo), /Опубликовать.*Изменить.*Не надо.*Другое фото/);
  assert.equal(toChannel().length, 0);
});

test('личная заметка и устаревшая цена до ИИ не доходят', async () => {
  await ch.draftPost(good);
  assert.doesNotMatch(asked[0].system + asked[0].prompt, /777|Али/);
  assert.equal(asked[0].purpose, 'channel');
  answers = ['Anjum, Мекка\nДо мечети 500 м.'];
  asked = [];
  const r = await ch.draftPost(old);
  assert.doesNotMatch(asked[0].prompt, /900/);
  const note = ch.postNotes(ch.getPost(r.id));
  assert.match(note.text, /срок вышел 1 января 2020/);
  assert.equal(note.blocked, false);
});

test('«Опубликовать» → пост в канале один раз, владельцу ссылка', async () => {
  await tg.makePost(good);
  const p = last();
  await Promise.all([press(`z:${p.id}:ok`), press(`z:${p.id}:ok`)]);
  await press(`z:${p.id}:ok`);
  assert.equal(toChannel().length, 1);
  assert.equal(toChannel()[0].params.caption, p.text);
  assert.equal(last().status, 'published');
  assert.match(texts(), /https:\/\/t\.me\/hotels_ch\/\d+/);
});

test('«Не надо» → в канал не уходит и потом', async () => {
  await tg.makePost(good);
  const { id } = last();
  await press(`z:${id}:no`);
  await press(`z:${id}:ok`);
  assert.equal(toChannel().length, 0);
  assert.equal(last().status, 'skipped');
});

test('чужой нажал кнопку → ничего', async () => {
  await tg.makePost(good);
  await tg.handleUpdate({ callback_query: { id: 'q', data: `z:${last().id}:ok`, from: { id: 777 }, message: { message_id: 1, chat: { id: 777 } } } });
  assert.equal(toChannel().length, 0);
  assert.equal(last().status, 'pending');
});

test('ИИ выдумал цену → исправляет; не исправил → публиковать нельзя', async () => {
  answers = [POST.replace('450', '390'), POST];
  await tg.makePost(good);
  assert.equal(asked.length, 2);
  assert.match(asked[1].prompt, /цена 390/);
  assert.match(last().text, /450/);

  calls = []; asked = []; answers = [POST.replace('450', '390')];
  await tg.makePost(good);
  assert.equal(asked.length, 3);
  assert.match(texts(), /Публиковать пока нельзя/);
  assert.doesNotMatch(buttonsOf(calls.find((c) => c.method === 'sendPhoto')), /Опубликовать/);
  await press(`z:${last().id}:ok`);
  assert.equal(toChannel().length, 0, 'и старой кнопкой тоже нельзя');
});

test('проверка текста: числа, размер номера, контакты, штампы, длина', () => {
  const h = hotel(good), c = (t, o = {}) => ch.checkPost(t, { hotel: h, ...o });
  assert.deepEqual(c(POST), { hard: [], soft: [] });
  assert.match(c('Hilton Suites, 7 минут пешком').hard[0], /числа 7 нет/);
  assert.match(c('Hilton Suites\n4-местный номер — 350 SAR за ночь').hard.join(), /не того номера/);
  assert.match(c('Hilton Suites, от 200 за ночь').hard[0], /цена 200/);
  assert.match(c('Hilton Suites, пишите @someone').hard[0], /контакт/);
  assert.match(c('Уникальный Hilton Suites в самом сердце Мекки').soft[0], /уникальный.*в самом сердце/);
  assert.match(c('а'.repeat(1001), { photo: true }).hard[0], /длиннее/);
  assert.deepEqual(c('До мечети 300 м, это рядом с мечетью').soft, [], '«мечеть» — не «мечта»');
  assert.match(ch.checkPost('Anjum — 900 SAR за ночь', { hotel: hotel(old) }).hard[0], /действующей цены/);
  const feb = { ...h, prices: 'Февраль 1–15:\n4-местный 450 SAR за ночь' };
  assert.match(ch.checkPost('4-местный 450 SAR за ночь.\nЦены актуальны до 31 марта 2099.', { hotel: feb }).soft[0], /на какие даты/);
  assert.deepEqual(ch.checkPost('1–15 февраля: 4-местный 450 SAR за ночь.', { hotel: feb }), { hard: [], soft: [] });
  const dec = { ...h, prices: '15.12.2026–05.02.2027:\n4-местный 450 SAR за ночь' };
  assert.deepEqual(ch.checkPost('15 декабря – 5 февраля: 4-местный 450 SAR за ночь.', { hotel: dec }), { hard: [], soft: [] }, 'дата словами — та же дата');
  assert.match(ch.checkPost('15 декабря – 7 февраля: 4-местный 450 SAR за ночь.', { hotel: dec }).hard[0], /числа 7/);
  assert.deepEqual(ch.checkPost('Anjum — 900 SAR за ночь', { hotel: hotel(old), words: ['цена 900 риалов'] }).hard, [], 'названному владельцем верим');
});

test('черновик ждал, а цена в карточке поменялась → не публикуем', async () => {
  await tg.makePost(good);
  saveHotel({ id: good, prices: '4-местный 520 SAR за ночь' });
  await press(`z:${last().id}:ok`);
  assert.equal(toChannel().length, 0);
  assert.match(texts(), /цена 450 — такой нет в карточке/);
  saveHotel({ id: good, prices: '2-местный 350 SAR за ночь\n4-местный 450 SAR за ночь', prices_until: '2020-01-01' });
  await press(`z:${last().id}:ok`);
  assert.equal(toChannel().length, 0, 'срок вышел');
  saveHotel({ id: good, prices_until: '2099-03-31' });
  await press(`z:${last().id}:ok`);
  assert.equal(toChannel().length, 1);
});

test('«Изменить»: ответ словами → переписал; «Текст:» → ставит как есть', async () => {
  await tg.makePost(good);
  const p = last();
  await press(`z:${p.id}:edit`);
  const ask = n - 1;
  answers = ['Hilton Suites, Мекка\nДо мечети 300 м.'];
  await say({ text: 'убери цену', reply_to_message: { message_id: ask } });
  assert.match(asked.at(-1).prompt, /убери цену/);
  assert.equal(last().id, p.id);
  assert.doesNotMatch(last().text, /450/);
  const before = asked.length;
  await say({ text: 'Текст: Мой пост. Цена 999 SAR, звоните +7 999 111-22-33', reply_to_message: { message_id: ask } });
  assert.equal(asked.length, before, 'ИИ не нужен');
  assert.equal(last().text, 'Мой пост. Цена 999 SAR, звоните +7 999 111-22-33');
  await press(`z:${p.id}:ok`);
  assert.equal(toChannel()[0].params.caption, last().text);
});

test('«Другое фото» берёт только проверенные фото по кругу', async () => {
  await tg.makePost(good);
  const a = last().media_id;
  await press(`z:${last().id}:photo`);
  const b = last().media_id;
  assert.notEqual(a, b);
  await press(`z:${last().id}:photo`);
  assert.equal(last().media_id, a);
});

test('нет фото и цены → пост текстом, владельцу сказано, чего нет', async () => {
  answers = [{ text: 'Taiba Front, Медина\nДо мечети 100 м.', questions: ['Есть ли завтрак?'] }];
  await tg.makePost(bare);
  assert.equal(calls.filter((c) => c.method === 'sendPhoto').length, 0);
  assert.match(texts(), /в карточке отеля она не указана[\s\S]*ещё нет проверенных фото[\s\S]*Есть ли завтрак/);
});

test('Telegram отказал → черновик цел, причина понятна; нет ответа → просим заглянуть в канал', async () => {
  await tg.makePost(good);
  failWith = Object.assign(new Error('Bad Request: not enough rights to send photos'), { code: 400 });
  await press(`z:${last().id}:ok`);
  assert.match(texts(), /Публикация сообщений/);
  assert.equal(last().status, 'pending');
  failWith = new Error('fetch failed');
  await press(`z:${last().id}:ok`);
  assert.match(texts(), /загляните в канал/);
  failWith = null;
  await press(`z:${last().id}:ok`);
  assert.equal(last().status, 'published');
});

test('ИИ недоступен → сказали владельцу, черновика нет', async () => {
  answers = [{ ok: false, code: 'limit', message: 'x' }];
  await tg.makePost(good);
  assert.match(texts(), /кончился лимит ИИ/);
  assert.equal(last(), undefined);
});

test('данные для панели: посты и отели по порядку', async () => {
  await tg.makePost(good);
  await press(`z:${last().id}:ok`);
  assert.equal(ch.listPosts()[0].hotel, 'Hilton Suites');
  assert.equal(ch.suggestHotels().at(-1).id, good);
});

test('«сделай пост про …» и /post без названия; новый черновик заменяет старый', async () => {
  await say({ text: 'Сделай пост про Hilton Suites' });
  const first = last().id;
  await say({ text: 'Сделай пост про Hilton Suites' });
  assert.equal(ch.getPost(first).status, 'skipped');
  await press(`z:${last().id}:ok`);
  calls = [];
  await say({ text: '/post' });
  const list = calls.findLast((c) => c.method === 'sendMessage').params.reply_markup.inline_keyboard.flat().map((b) => b.text);
  assert.match(list.at(-1), /Hilton Suites 🖼 💰/, 'о нём уже писали — в конце');
  assert.equal(list.length, 3);
});

test('подключение канала: добавил владелец → «да»; добавил чужой → молчим; нет права → подсказка', async () => {
  patchConfig({ tgChannel: { chatId: '', title: '', username: '' } });
  const added = (from, st) => tg.handleUpdate({ my_chat_member: { chat: { id: Number(CHAN), type: 'channel', title: 'Отели' }, from: { id: from }, new_chat_member: st } });
  await added(777, rights);
  assert.equal(calls.length, 0);
  await added(Number(OWNER), { status: 'administrator', can_post_messages: false });
  assert.match(texts(), /Публикация сообщений/);
  await added(Number(OWNER), rights);
  assert.equal(config().tgChannel.chatId, '', 'без «да» не подключаем');
  await tg.makePost(good);
  assert.match(texts(), /Канал ещё не подключён/);
  await press(`z:ch:${CHAN}`);
  assert.equal(config().tgChannel.chatId, CHAN);
  assert.equal(config().tgChannel.footer, FOOTER, 'настройки постов целы');
  assert.equal((await tg.connectChannel('@people')).error, 'Это не канал');
  assert.equal((await tg.connectChannel('https://t.me/hotels_ch')).ok, true);
  rights = { status: 'administrator', can_post_messages: false };
  assert.match((await tg.connectChannel('hotels_ch')).error, /нет права/);
  calls = [];
  await added(777, { status: 'left' });
  assert.match(texts(), /больше нет права/);
});
