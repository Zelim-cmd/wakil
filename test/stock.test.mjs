// Склад кадров, список съёмки и идеи роликов. Монтирует настоящий ffmpeg в уменьшенном размере, Telegram, ИИ и голос подменены.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-stock-'));
process.env.WAKIL_DATA = DIR;
const { loadConfig, patchConfig, paths } = await import('../src/config.mjs');
const db = await import('../src/db.mjs');
const { setMockAi } = await import('../src/ai/providers.mjs');
const { saveHotel } = await import('../src/knowledge.mjs');
const { runFf, probe, ffmpegStatus } = await import('../src/studio/ffmpeg.mjs');
const studio = await import('../src/studio/index.mjs');
const clips = await import('../src/studio/clips.mjs');
const tts = await import('../src/studio/tts.mjs');
const { setMockVoice } = await import('../src/voice.mjs');
const ch = await import('../src/tgchannel/posts.mjs');
const stock = await import('../src/tgchannel/stock.mjs');
const bot = await import('../src/tgchannel/bot.mjs');
const { channelRoutes } = await import('../src/tgchannel/web.mjs');

const FF = ffmpegStatus().ready, needFf = { skip: FF ? false : 'нет ffmpeg' };
const OWNER = 555000, OTHER = 777000, CHAN = '-1001234567890', TOKEN = '123456789:AAHchannelchannelchannelchannelchan';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let calls = [], asked = [], plan, ideas, places, n = 100, voiceFail = null, ELAF, ANJUM;
const files = {};
const scene = (o) => ({ asset: 1, from: null, to: null, seconds: null, say: '', text: null, motion: 'zoom_in', keep_sound: false, ...o });
const PLAN = (o = {}) => ({ title: 'Вход и номер', idea: 'Показать отель', sound: 'voice', voice_style: '', hook: 'Как выглядит отель', cover: 0, questions: [], scenes: [scene({ from: 0, say: 'Это вход.' })], ...o });
const POST = { title: 'Elaf Kinda изнутри', text: 'В ролике вход и номер.', hotels: ['Elaf Kinda'], cover: 'Изнутри', rows: [], questions: [] };
const has = (o, k) => !!o.schema?.properties[k];
/** Что «увидел» ИИ: места по порядку материалов. */
const SEEN = () => ({ materials: places.map((p, i) => ({ n: i + 1, what: p, moments: [{ from: 0, to: 4, seen: typeof p === 'string' ? `видно: ${p}` : p.seen, place: typeof p === 'string' ? p : p.place, quality: p.quality || 'good', why: '', face: false }] })) });
const idea = (o = {}) => ({ hotel: 1, title: 'Что увидите, когда войдёте', about: 'Покажем вход и лобби.', clips: db.all('SELECT id FROM studio_clips ORDER BY id').map((c) => c.id), ...o });

before(async () => {
  loadConfig(); db.openDb(paths.db);
  patchConfig({ studio: { enabled: false }, tgChannel: { token: TOKEN, ownerChatId: String(OWNER), chatId: CHAN, title: 'Отели Харамейн', whatsapp: '79990000000' } });
  ELAF = saveHotel({ name: 'Elaf Kinda', city: 'makkah', stars: 5, distance: '5 минут пешком', prices: 'двухместный 2 350 SAR', prices_until: '2099-03-31', active: 1 });
  ANJUM = saveHotel({ name: 'Anjum Hotel', city: 'makkah', stars: 5, distance: '7 минут пешком', active: 1 });
  studio.setRenderScale(0.25);
  if (FF) {
    const make = async (name, src, extra = []) => { files[name] = path.join(DIR, `${name}.mp4`); await runFf(['-v', 'error', '-y', '-f', 'lavfi', '-i', src, '-f', 'lavfi', '-i', 'sine=f=330:d=4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', ...extra, files[name]]); };
    await make('door', 'testsrc2=s=640x360:r=25:d=4'); await make('hall', 'testsrc2=s=640x360:r=25:d=4,hflip,negate'); await make('street', 'rgbtestsrc=s=360x640:r=25:d=4,rotate=1');
    await make('big', 'testsrc2=s=2560x1440:r=10:d=4,vflip');
    files.small = path.join(DIR, 'small.mp4');                     // тот же вход, пережатый Telegram
    await runFf(['-v', 'error', '-y', '-i', files.door, '-vf', 'scale=320:180', '-crf', '38', '-c:v', 'libx264', '-an', files.small]);
    files.room = path.join(DIR, 'room.jpg');
    await runFf(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc=s=600x800', '-frames:v', '1', files.room]);
  }
  bot.setChannelTelegramApi(async (method, params) => {
    if (method === 'getUpdates') { await sleep(50); return []; }
    if (method === 'download') return fs.readFileSync(files[params.file_path.split('.')[0]]);
    calls.push({ method, params });
    if (method === 'getMe') return { id: 1, username: 'haramain_channel_bot' };
    if (method === 'getFile') return { file_path: `${params.file_id}${path.extname(files[params.file_id])}` };
    if (method === 'getChatMember') return { status: 'administrator', can_post_messages: true };
    if (method === 'getChat') return { id: Number(CHAN), type: 'channel', title: 'Отели Харамейн' };
    if (/^send/.test(method)) return { message_id: n++ };
    return true;
  });
  setMockVoice(async () => ({ ok: true, text: '' }));
  setMockAi(async (o) => {
    asked.push(o);
    const d = has(o, 'materials') ? SEEN() : has(o, 'problems') ? { problems: [] } : has(o, 'scenes') ? (typeof plan === 'function' ? plan(o) : plan) : has(o, 'ideas') ? (typeof ideas === 'function' ? ideas(o) : ideas) : POST;
    return d.ok === false ? d : { ok: true, data: d };
  });
  tts.setMockTts(async (t, outBase) => {
    if (voiceFail) throw voiceFail;
    const prepared = t.ttsByTags('drop'), file = outBase + '.src.wav';
    await runFf(['-y', '-f', 'lavfi', '-i', `sine=f=200:d=${(prepared.words.length * 0.3 + 0.4).toFixed(2)}`, '-ac', '1', file]);
    return { file, prepared, alignment: null, model: 'mock', chars: prepared.ttsText.length };
  });
  bot.setIntakeDelay(30);
  await bot.syncChannelBot();
});
after(async () => { bot.stopChannelBot(); await sleep(100); db.closeDb(); fs.rmSync(DIR, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
const quiet = () => studio.inLine(async () => {});                 // дождаться, пока фоновая работа склада закончится
beforeEach(async () => {
  await quiet();
  calls = []; asked = []; plan = PLAN(); ideas = { ideas: [] }; places = ['entrance']; voiceFail = null;
  for (const t of ['tg_posts', 'studio_projects', 'studio_lessons', 'studio_clips', 'studio_ideas']) db.run(`DELETE FROM ${t}`);
  db.run("DELETE FROM kv WHERE key LIKE 'channel_%'");
  fs.rmSync(path.join(paths.studio, 'clips'), { recursive: true, force: true });
  clips.setStockLimits({ total: 10 * 1024 ** 3, free: 0 });
  patchConfig({ tgChannel: { people: [], paused: false } });
});

const press = (data, from = OWNER) => bot.handleChannelUpdate({ callback_query: { id: 'q', data, from: { id: from }, message: { message_id: 1, chat: { id: from } } } });
const say = (o, from = OWNER) => bot.handleChannelUpdate({ message: { message_id: n++, chat: { id: from, type: 'private' }, from: { id: from, first_name: 'М' }, ...o } });
const video = (id, o = {}) => ({ video: { file_id: id, file_size: 5000, duration: 4, width: 640, height: 360 }, ...o });
const texts = (to = OWNER) => calls.filter((c) => c.method === 'sendMessage' && String(c.params.chat_id) === String(to)).map((c) => c.params.text).join('\n');
const button = (re) => calls.flatMap((c) => (c.params.reply_markup?.inline_keyboard || []).flat()).filter((b) => re.test(b.text)).at(-1)?.callback_data;
const last = () => ch.getPost(db.get('SELECT MAX(id) m FROM tg_posts').m);
const project = () => studio.getProject(ch.reelOf(last()).reel);
async function until(fn, ms = 20000) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(40); } return fn(); }
/** Кадр прямо на склад, без бота. */
async function put(file, place, { hotelId = ELAF, quality = 'good' } = {}) {
  const i = await probe(files[file]);
  return clips.keepClip({ file: files[file], name: path.basename(files[file]), kind: i.kind, duration: i.duration, width: i.width, height: i.height, hasAudio: i.hasAudio, seen: { what: '', moments: [{ from: 0, to: i.duration, seen: `видно: ${place}`, place, quality, why: '', face: false }] } }, { hotelId });
}

// ---------- склад ----------
test('кадры готового ролика ложатся на склад своего отеля и переживают удаление ролика', needFf, async () => {
  await say(video('door', { caption: 'Смонтируй ролик про вход в Elaf Kinda' }));
  assert.match(texts() + JSON.stringify(calls), /Новые кадры сохраню на складе: отель Elaf Kinda/);
  await quiet();
  const [c, more] = clips.listClips();
  assert.equal(more, undefined); assert.equal(c.hotel_id, ELAF); assert.deepEqual(c.places, ['entrance']); assert.equal(c.used, 1);
  assert.ok(fs.existsSync(c.thumb));
  studio.deleteProject(project().id);
  assert.ok(fs.existsSync(c.file), 'исходник ролика стёрли, а кадр остался'); assert.ok((await probe(c.file)).duration > 3);
});
test('тот же кадр, пережатый Telegram, второй раз не кладём; лучшую копию меняем; другой кадр — новый', needFf, async () => {
  const a = await put('small', 'entrance', { hotelId: 0 });
  assert.equal(a.state, 'new');
  const b = await put('door', 'entrance');
  assert.equal(b.state, 'same'); assert.equal(b.clip.id, a.clip.id); assert.equal(b.clip.width, 640, 'взяли копию крупнее'); assert.equal(b.clip.hotel_id, ELAF, 'и узнали отель'); assert.ok(b.clip.hasAudio);
  assert.equal(fs.existsSync(a.clip.file), false); assert.ok(fs.existsSync(b.clip.file));
  assert.equal((await put('small', 'entrance')).state, 'same'); assert.equal(clips.getClip(a.clip.id).width, 640);
  assert.equal((await put('hall', 'lobby')).state, 'new'); assert.equal((await put('room', 'room')).state, 'new');
  assert.equal(clips.listClips().length, 3);
});
test('большое видео ужимается до 1080p, плохое не берём, на полный склад не кладём', needFf, async () => {
  const c = (await put('big', 'road')).clip;
  assert.deepEqual([c.width, c.height], [1920, 1080]);
  assert.equal((await put('hall', 'lobby', { quality: 'bad' })).state, 'bad');
  clips.setStockLimits({ total: 1000 });
  await assert.rejects(put('door', 'entrance'), /склад кадров заполнен/);
  clips.setStockLimits({ total: 10 * 1024 ** 3, free: 1e15 });
  await assert.rejects(put('door', 'entrance'), /на диске мало места/);
  assert.equal(clips.listClips().length, 1);
});
test('ролик берёт со склада то, чего нет в присланном, и только того же отеля', needFf, async () => {
  const room = (await put('room', 'room')).clip, door = (await put('small', 'entrance')).clip, alien = (await put('hall', 'room', { hotelId: ANJUM })).clip;
  plan = PLAN({ scenes: [scene({ from: 0, say: 'Это вход.' }), scene({ asset: 2, say: 'Это номер.' })] });
  await say(video('door', { caption: 'Смонтируй ролик про Elaf Kinda' }));
  const p = project();
  assert.deepEqual(p.assets.map((a) => a.clip || 0), [0, room.id], 'вход уже есть в новом, чужой номер не нужен');
  assert.match(asked.find((o) => has(o, 'scenes')).prompt, /СО СКЛАДА, снято раньше/); assert.match(asked.find((o) => has(o, 'scenes')).system, /Материалы с пометкой СО СКЛАДА/);
  assert.equal(asked.filter((o) => has(o, 'materials')).length, 1); assert.match(ch.reelOf(last()).notes.join('\n'), /Со склада взял: номер \(прислано /);
  await quiet();
  assert.equal(clips.getClip(room.id).used, 1); assert.equal(clips.getClip(alien.id).used, 0); assert.ok(clips.getClip(door.id));
  // кадр убрали со склада — готовый ролик цел и его можно поправить
  clips.dropClip(room.id);
  assert.equal(fs.existsSync(room.file), false); assert.ok(fs.existsSync(p.assets[1].file));
});
test('«только из этих видео» и неизвестный отель — со склада ничего', needFf, async () => {
  await put('room', 'room');
  await say(video('door', { caption: 'Смонтируй ролик про Elaf Kinda, только из этих видео' }));
  assert.equal(project().assets.length, 1);
  await quiet(); db.run('DELETE FROM tg_posts'); db.run("DELETE FROM kv WHERE key LIKE 'channel_tg%'");
  await say(video('hall', { caption: 'Смонтируй ролик про отель' }));
  assert.equal(project().assets.length, 1);
  assert.match(ch.reelOf(last()).notes.join('\n'), /Какой это отель, не понял/);
  await quiet();
  assert.equal(clips.listClips(0).length, 1, 'лежит без отеля, а не у случайного');
});
test('правка «покажи номер» достаёт номер со склада', needFf, async () => {
  await say(video('door', { caption: 'Смонтируй ролик про вход в Elaf Kinda' }));
  await quiet();
  const room = (await put('room', 'room')).clip;
  await say({ text: 'в ролике покажи ещё номер' });
  assert.deepEqual(project().assets.map((a) => a.clip || 0), [0, room.id]);
});
test('ролик не собрался и собран ещё раз: кадры со склада второй раз не добавляются', needFf, async () => {
  for (const [f, p] of [['room', 'room'], ['hall', 'lobby']]) await put(f, p);
  voiceFail = Object.assign(new Error('лимит'), { code: 'voice_day' });
  await say(video('door', { caption: 'Смонтируй ролик про Elaf Kinda' }));
  const id = db.get('SELECT id FROM studio_projects').id, was = studio.getProject(id).assets.length;
  assert.equal(was, 3);
  voiceFail = null;
  await press(`R:${id}`);
  assert.equal(studio.getProject(id).assets.length, was); assert.equal(last().status, 'pending');
});
test('на вывеске другой отель — кадр кладём без отеля', needFf, async () => {
  places = [{ place: 'entrance', seen: 'вход, вывеска Anjum Hotel' }];
  await say(video('door', { caption: 'На склад, Elaf Kinda' }));
  assert.equal(clips.listClips(0).length, 1); assert.match(texts(), /Какой это отель/);
});
test('удалили карточку отеля — кадры остались, но без отеля', needFf, async () => {
  const c = (await put('door', 'entrance', { hotelId: ANJUM })).clip;
  clips.freeHotelClips(ANJUM);
  assert.equal(clips.getClip(c.id).hotel_id, 0); assert.ok(fs.existsSync(c.file));
});

// ---------- только на склад ----------
test('«На склад, отель»: ролика нет, кадры легли, видно, чего не хватает', needFf, async () => {
  places = ['entrance', 'room'];
  await Promise.all([say(video('door', { caption: 'На склад, Elaf Kinda' })), say({ photo: [{ file_id: 'room', file_size: 1000 }] })]);
  assert.equal(db.get('SELECT COUNT(*) c FROM tg_posts').c, 0); assert.equal(db.get('SELECT COUNT(*) c FROM studio_projects').c, 0, 'временное убрано');
  assert.deepEqual(clips.listClips(ELAF).map((c) => c.places[0]).sort(), ['entrance', 'room']);
  assert.match(texts(), /Положил на склад: 2 кадра\.\n• вход\n• номер/); assert.match(texts(), /Elaf Kinda: ещё не снято: лобби, вид из окна, завтрак, дорога/);
  calls = [];
  await say(video('door', { caption: 'На склад, Elaf Kinda' }));
  assert.match(texts(), /Нового на склад не положил[\s\S]*1 кадр на складе уже есть/); assert.equal(clips.listClips().length, 2);
});
test('кнопка «Только на склад»; отель не назван — бот спрашивает и записывает ответ', needFf, async () => {
  await say(video('door'));
  await press(button(/Только на склад/));
  assert.match(texts(), /Какой это отель\?/);
  calls = []; await say({ text: 'Неизвестный' });
  assert.match(texts(), /в карточках нет/);
  await say({ text: 'Elaf Kinda' });
  assert.equal(clips.listClips(ELAF).length, 1); assert.match(texts(), /Записал: Elaf Kinda/);
  calls = []; await say(video('hall', { caption: 'На склад' }));
  await say({ text: 'Kinda' });
  await press(button(/Elaf Kinda/) || `Hn:${ELAF}`);
  assert.equal(clips.listClips(ELAF).length, 2);
});
test('перезапуск, пока кадры ложились: материал цел, кнопка доделывает', needFf, async () => {
  const p = studio.createProject({ target: 'channel', via: 'channel', prompt: 'Кадры на склад', brief: { store: true, words: ['На склад, Elaf Kinda'] } });
  await studio.addAsset(p.id, files.door, { name: 'door.mp4', move: false });
  db.run("UPDATE studio_projects SET status = 'working' WHERE id = ?", p.id);
  studio.recoverStudio();
  await bot.recoverChannel(); await sleep(50);
  assert.match(texts(), /не успели лечь на склад/);
  await press(button(/ещё раз/));
  assert.equal(clips.listClips(ELAF).length, 1); assert.match(texts(), /Положил на склад/);
});

// ---------- список съёмки ----------
test('/shots: чего не снято, готовое сообщение и удаление кадра только со второго нажатия', needFf, async () => {
  const c = (await put('door', 'entrance')).clip;
  await say({ text: '/shots' });
  assert.equal(button(/Elaf Kinda: нет 5 из 6/), `H:${ELAF}`); assert.ok(button(/Anjum Hotel: не снят/));
  calls = []; await press(`H:${ELAF}`);
  const sent = calls.filter((x) => x.method === 'sendMessage').map((x) => x.params.text);
  assert.match(sent[0], /✅ Снято: вход\n▫️ Не снято: лобби, номер, вид из окна, завтрак, дорога/);
  assert.match(sent[1], /^Нужно снять отель Elaf Kinda\.[\s\S]*1\. Лобби[\s\S]*5\. Дорога до Харама/); assert.doesNotMatch(sent[1], /Вход\. С улицы|undefined/);
  await press(button(/Показать кадры/));
  await press(button(/Убрать со склада/));
  assert.ok(clips.getClip(c.id), 'с первого нажатия не удаляем');
  await press(button(/Да, убрать/));
  assert.equal(clips.getClip(c.id), null); assert.equal(fs.existsSync(c.file), false);
});
test('всё снято — сообщения для съёмки нет; кадр без файла не считается', () => {
  for (const p of Object.keys(clips.SHOTS)) db.insert('studio_clips', { hotel_id: ELAF, file: paths.db, kind: 'video', duration: 5, seen: '{}', places: JSON.stringify([p]), created_at: Date.now() });
  db.insert('studio_clips', { hotel_id: ANJUM, file: '/нет', kind: 'video', duration: 5, seen: '{}', places: '["room"]', created_at: Date.now() });
  assert.deepEqual(stock.shotsOf(ANJUM).have, []);
  assert.equal(stock.shotText({ id: ELAF, name: 'Elaf Kinda' }), ''); assert.equal(stock.shotHotels().at(-1).id, ELAF, 'готовый отель в конце');
});

// ---------- идеи ----------
const fill = async () => { await put('door', 'entrance'); await put('hall', 'lobby'); await put('room', 'room'); };
test('идея приходит раз в неделю; без кнопки ничего не собирается', needFf, async () => {
  await fill();
  ideas = () => ({ ideas: [idea()] });
  const now = Date.now();
  assert.equal((await stock.makeIdeas({ now })).ids.length, 1);
  assert.equal(db.get('SELECT COUNT(*) c FROM studio_projects').c, 0); assert.equal(db.get('SELECT COUNT(*) c FROM tg_posts').c, 0);
  const n1 = asked.length;
  assert.deepEqual(await stock.makeIdeas({ now: now + 2 * 86400000 }), { ids: [], note: '' }); assert.equal(asked.length, n1, 'второй раз на неделе ИИ не спрашиваем');
  assert.deepEqual((await stock.makeIdeas({ now: now + 7 * 86400000 })).ids, [], 'новых кадров нет, прежняя идея ждёт'); assert.equal(asked.length, n1);
  assert.equal(stock.listIdeas().length, 1);
});
test('«Сделай» — ролик из кадров со склада, пост ждёт кнопки; второе нажатие и другой человек ничего не удваивают', needFf, async () => {
  patchConfig({ tgChannel: { people: [{ id: String(OTHER), name: 'Али', username: '' }] } });
  await fill();
  ideas = () => ({ ideas: [idea()] });
  await stock.makeIdeas();
  await say({ text: '/ideas' }, OTHER);
  assert.match(texts(OTHER), /Идея ролика: Elaf Kinda\n\nЧто увидите, когда войдёте/);
  plan = PLAN({ scenes: [scene({ from: 0, say: 'Это вход.' }), scene({ asset: 2, from: 0, say: 'Это лобби.' })] });
  const go = button(/Сделай/);
  await Promise.all([press(go, OTHER), press(go)]);
  assert.equal(db.get('SELECT COUNT(*) c FROM tg_posts').c, 1);
  assert.equal(last().status, 'pending'); assert.equal(last().author, String(OTHER));
  assert.ok(project().assets.every((a) => a.clip)); assert.match(texts(OWNER), /этот ролик уже делают/i); assert.match(texts(OWNER), /Али: собираю ролик по идее/);
  assert.equal(calls.filter((c) => /^send/.test(c.method) && String(c.params.chat_id) === CHAN).length, 0);
  const post = asked.find((o) => has(o, 'cover') && has(o, 'text'));
  assert.match(post.prompt, /Что видно в кадрах:\n- видно: entrance\n- видно: lobby/, 'пост знает, что в ролик вошло'); assert.doesNotMatch(post.prompt, /видно: room/);
  assert.equal(stock.listIdeas().length, 0); await quiet();
  assert.equal(clips.listClips().filter((c) => c.used === 1).length, 2, 'посчитано по одному разу'); assert.equal(clips.listClips().length, 3);
});
test('ролик по идее не собрался и его убрали — идея вернулась; «Не надо» убирает её', needFf, async () => {
  await fill();
  ideas = () => ({ ideas: [idea()] });
  await stock.makeIdeas();
  const [i] = stock.listIdeas();
  voiceFail = Object.assign(new Error('лимит'), { code: 'voice_day' });
  await press(`I:${i.id}`);
  assert.equal(stock.listIdeas().length, 0);
  await press(button(/Убрать/));
  assert.equal(stock.listIdeas().length, 1);
  await press(`In:${i.id}`);
  assert.equal(stock.listIdeas().length, 0); assert.equal(stock.getIdea(i.id).status, 'no');
});
test('идея с ценой, чужим числом, чужими кадрами или другим отелем не проходит', needFf, async () => {
  await fill();
  const alien = (await put('street', 'road', { hotelId: ANJUM })).clip;
  for (const bad of [{ about: 'Номер за 2350 SAR.' }, { about: 'До Харама 12 минут.' }, { clips: [alien.id] }, { title: 'Лучше, чем Anjum Hotel' }]) {
    db.run("DELETE FROM kv WHERE key = 'channel_ideas_at'"); asked = [];
    ideas = () => ({ ideas: [idea(bad)] });
    const r = await stock.makeIdeas();
    assert.deepEqual(r.ids, [], JSON.stringify(bad)); assert.equal(asked.length, 2, 'один раз просим исправить'); assert.match(asked[1].prompt, /В НЁМ ОШИБКИ/);
  }
});
test('идеи приходят вместе с пачкой; кадров мало — говорим, что снять, и неделю не засчитываем', needFf, async () => {
  await say({ text: '/week' }); await until(() => /мало кадров/.test(texts()));
  assert.match(texts(), /на складе мало кадров\. \/shots/); assert.equal(db.kvGet('channel_ideas_at', 0), 0);
  await fill();
  calls = []; ideas = () => ({ ideas: [idea()] });
  await say({ text: '/week' }); await until(() => button(/Сделай/));
  assert.match(texts(), /Идея ролика: Elaf Kinda/); assert.ok(button(/Сделай/));
});

// ---------- панель ----------
const routes = [];
channelRoutes((method, pattern, fn) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn }), (status, message) => Object.assign(new Error(message), { status }));
async function api(url, body, method = body === undefined ? 'GET' : 'POST') {
  const u = new URL(url, 'http://x');
  for (const r of routes) { const m = r.method === method && r.re.exec(u.pathname); if (m) return r.fn(u.searchParams, m.groups || {}, body); }
  throw new Error(`нет адреса ${url}`);
}
test('панель: только на склад, выбор отеля, удаление, идея кнопкой', needFf, async () => {
  await assert.rejects(api('/api/tg-channel/store', { files: [] }), /Выберите видео/);
  const id = (await api('/api/tg-channel/material?for=reel&name=door.mp4', Readable.from([fs.readFileSync(files.door)]))).id;
  await api('/api/tg-channel/store', { files: [{ id, name: 'door.mp4' }], words: '' });
  const s = await until(async () => { const x = await api('/api/tg-channel'); return x.stock.last && x; });
  assert.match(s.stock.last, /Положил на склад: 1 кадр/);
  let c = await api('/api/tg-channel/clips');
  assert.equal(c.lost.length, 1); assert.equal(c.lost[0].file, undefined, 'пути к файлам наружу не отдаём');
  await assert.rejects(api(`/api/tg-channel/clip/${c.lost[0].id}/hotel`, { hotel: 0 }), /Выберите отель/);
  await api(`/api/tg-channel/clip/${c.lost[0].id}/hotel`, { hotel: ELAF });
  c = await api('/api/tg-channel/clips');
  const h = c.hotels.find((x) => x.id === ELAF);
  assert.equal(c.lost.length, 0); assert.deepEqual(h.have, ['вход']); assert.match(h.text, /Нужно снять отель Elaf Kinda/);
  assert.notEqual((await api('/api/tg-channel')).stock.mark, s.stock.mark, 'страница узнаёт, что склад изменился');
  await put('hall', 'lobby'); await put('room', 'room');
  ideas = () => ({ ideas: [idea()] });
  await stock.makeIdeas();
  const [i] = (await api('/api/tg-channel')).ideas;
  assert.equal(i.clips.length, 3);
  assert.ok((await api(`/api/tg-channel/idea/${i.id}/do`, {})).reel);
  await until(async () => (await api('/api/tg-channel')).coming.length);
  assert.equal(last().status, 'pending'); await assert.rejects(api(`/api/tg-channel/idea/${i.id}/do`, {}), /уже/);
  await quiet();
  await api(`/api/tg-channel/clip/${h.clips[0].id}/drop`, {});
  await assert.rejects(api(`/api/tg-channel/clip/${h.clips[0].id}/drop`, {}), /уже нет/);
});
test('слова о местах и о том, что брать', () => {
  assert.deepEqual(clips.placesAsked('ролик про номера и вид из окна'), ['room', 'view']); assert.deepEqual(clips.placesAsked('дорога до Харама'), ['road']); assert.deepEqual(clips.placesAsked('позвони по номеру телефона'), ['room']);
  for (const x of ['только из этих видео', 'сделай без склада', 'со склада не бери', 'не бери со склада']) assert.ok(clips.onlyNew(x), x);
  assert.equal(clips.onlyNew('можно взять со склада номер'), false);
});
