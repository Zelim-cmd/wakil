// Ролики Telegram-канала: материал владельца → монтаж → пост. Монтирует настоящий ffmpeg в уменьшенном размере,
// Telegram, ИИ и голос подменены.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-reels-'));
process.env.WAKIL_DATA = DIR;
const { loadConfig, patchConfig, config, paths } = await import('../src/config.mjs');
const db = await import('../src/db.mjs');
const { setMockAi } = await import('../src/ai/providers.mjs');
const { saveHotel } = await import('../src/knowledge.mjs');
const { runFf, probe, ffmpegStatus } = await import('../src/studio/ffmpeg.mjs');
const studio = await import('../src/studio/index.mjs');
const cp = await import('../src/studio/channelplan.mjs');
const tts = await import('../src/studio/tts.mjs');
const { setMockVoice } = await import('../src/voice.mjs');
const watch = await import('../src/studio/watch.mjs');
const lessons = await import('../src/studio/lessons.mjs');
const ch = await import('../src/tgchannel/posts.mjs');
const reels = await import('../src/tgchannel/reels.mjs');
const bot = await import('../src/tgchannel/bot.mjs');
const { channelRoutes } = await import('../src/tgchannel/web.mjs');
const { spokenNumbers, spokenPrice } = await import('../src/text.mjs');

const FF = ffmpegStatus().ready, needFf = { skip: FF ? false : 'нет ffmpeg' };
const OWNER = 555000, OTHER = 777000, CHAN = '-1001234567890', TOKEN = '123456789:AAHchannelchannelchannelchannelchan';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let calls = [], asked = [], plan, voiceFail = null, spoken = [], n = 100;
let refuseRich = false;                                      // Telegram не принимает богатые сообщения
let looked = [], checked = [], seen, found, heard = '';   // просмотр материала, проверка готового ролика, речь в видео
const files = {};

const scene = (o) => ({ asset: 1, from: null, to: null, seconds: null, say: '', text: null, motion: 'zoom_in', keep_sound: false, ...o });
const PLAN = (o = {}) => ({ title: 'Дорога до Харама', idea: 'Показать путь', sound: 'voice', voice_style: '', hook: 'Дорога от отеля до Харама', cover: 0, questions: [],
  scenes: [scene({ from: 0, say: 'Выходим из отеля и идём прямо.' }), scene({ asset: 2, say: 'Дорога ровная.', text: 'Без подъёма' })], ...o });
const POST = { title: 'Дорога от Elaf Kinda до Харама', text: 'В ролике дорога от отеля до Харама.\n\nПешком: 5 минут', hotels: ['Elaf Kinda'], cover: 'Дорога до Харама', rows: [], questions: [] };
const isPlan = (o) => !!o.schema?.properties.scenes, isLook = (o) => !!o.schema?.properties.materials, isCheck = (o) => !!o.schema?.properties.problems;
const SEEN = { materials: [{ n: 1, what: 'Дорога', moments: [{ from: 0, to: 4, seen: 'улица и люди', quality: 'good', why: '', face: false }] }, { n: 2, what: 'Вход', moments: [{ from: 0, to: 0, seen: 'вход в отель', quality: 'good', why: '', face: false }] }] };
const problem = (o) => ({ scene: 1, kind: 'frame', what: 'кадр с дорогой смазан', fix: 'возьми другой кусок', can_fix: true, old: 0, ...o });

before(async () => {
  loadConfig();
  db.openDb(paths.db);
  patchConfig({ studio: { enabled: false, publish: { mode: 'auto' } }, tgChannel: { token: TOKEN, ownerChatId: String(OWNER), chatId: CHAN, title: 'Отели Харамейн', whatsapp: '79990000000', telegram: 'haramain_irs' } });
  const id = saveHotel({ name: 'Elaf Kinda', city: 'makkah', stars: 5, distance: 'около 360 м, 5 минут пешком', prices: 'двухместный 2 350 SAR за ночь', prices_until: '2099-03-31', active: 1 });
  ch.setHotelFacts(id, 'Дорога ровная');
  studio.setRenderScale(0.25);
  if (FF) {
    files.walk = path.join(DIR, 'walk.mp4'); files.mute = path.join(DIR, 'mute.mp4'); files.room = path.join(DIR, 'room.jpg');
    await runFf(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=4', '-f', 'lavfi', '-i', 'sine=f=330:d=4', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', files.walk]);
    await runFf(['-v', 'error', '-y', '-i', files.walk, '-an', '-c:v', 'copy', files.mute]);
    files.road = path.join(DIR, 'road.mp4');
    await runFf(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=180x320:r=10:d=80', '-f', 'lavfi', '-i', 'sine=f=330:d=80', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', files.road]);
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
    if (method === 'sendRichMessage' && refuseRich) throw Object.assign(new Error('Bad Request'), { code: 400 });
    if (/^send/.test(method)) return { message_id: n++ };
    return true;
  });
  setMockVoice(async () => ({ ok: true, text: heard }));
  setMockAi(async (o) => {
    if (isLook(o)) { looked.push(o); return seen.ok === false ? seen : { ok: true, data: seen }; }
    if (isCheck(o)) { checked.push(o); const d = typeof found === 'function' ? found(o, checked.length) : found; return d.ok === false ? d : { ok: true, data: Array.isArray(d) ? { problems: d } : d }; }
    asked.push(o); const d = isPlan(o) ? (typeof plan === 'function' ? plan(o) : plan) : POST; return d.ok === false ? d : { ok: true, data: d };
  });
  tts.setMockTts(async (t, outBase) => {
    if (voiceFail) throw voiceFail;
    const prepared = t.ttsByTags('drop'), file = outBase + '.src.wav';
    spoken.push(prepared.ttsText);
    await runFf(['-y', '-f', 'lavfi', '-i', `sine=f=200:d=${(prepared.words.length * 0.3 + 0.4).toFixed(2)}`, '-ac', '1', file]);
    return { file, prepared, alignment: null, model: 'mock', chars: prepared.ttsText.length };
  });
  bot.setIntakeDelay(30);
  await bot.syncChannelBot();
});
after(async () => { bot.stopChannelBot(); await sleep(100); db.closeDb(); fs.rmSync(DIR, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });
beforeEach(async () => {
  await studio.inLine(async () => {});                         // прошлый ролик мог ещё раскладывать кадры по складу
  db.run('DELETE FROM studio_clips');
  calls = []; asked = []; plan = PLAN(); voiceFail = null; spoken = []; looked = []; checked = []; seen = SEEN; found = []; heard = ''; refuseRich = false;
  db.run('DELETE FROM tg_posts'); db.run('DELETE FROM studio_projects'); db.run('DELETE FROM studio_lessons'); db.run("DELETE FROM kv WHERE key LIKE 'channel_tg%' OR key = 'channel_invites'");
  patchConfig({ tgChannel: { people: [], paused: false, reelVoice: { provider: '' } } });
});

const press = (data, from = OWNER) => bot.handleChannelUpdate({ callback_query: { id: 'q', data, from: { id: from }, message: { message_id: 1, chat: { id: from } } } });
const say = (o, from = OWNER) => bot.handleChannelUpdate({ message: { message_id: n++, chat: { id: from, type: 'private' }, from: { id: from, first_name: 'М' }, ...o } });
const video = (id = 'walk', o = {}) => ({ video: { file_id: id, file_size: 5000, duration: 4, width: 640, height: 360 }, ...o });
const photo = (o = {}) => ({ photo: [{ file_id: 'room', file_size: 1000 }], ...o });
const texts = (to = OWNER) => calls.filter((c) => c.method === 'sendMessage' && String(c.params.chat_id) === String(to)).map((c) => c.params.text).join('\n');
const buttons = () => calls.flatMap((c) => (c.params.reply_markup?.inline_keyboard || []).flat());
const button = (re) => buttons().filter((b) => re.test(b.text)).at(-1)?.callback_data;
const last = () => ch.getPost(db.get('SELECT MAX(id) m FROM tg_posts').m);
const toChannel = () => calls.filter((c) => /^send/.test(c.method) && String(c.params.chat_id) === CHAN);
const project = (p = last()) => studio.getProject(ch.reelOf(p).reel);
/** Прислать видео и фото с просьбой и получить пост с роликом. */
async function reel(words = 'Смонтируй ролик про дорогу от Elaf Kinda', from = OWNER) { await Promise.all([say(video('walk', { caption: words }), from), say(photo(), from)]); return last(); }

// ---------- вид ролика ----------
const ROAD = () => PLAN({ scenes: [scene({ asset: 2, say: 'Выходим из отеля.', text: 'Вход' }), scene({ from: 5, to: 40, clock: true, say: 'Идём прямо, дорога ровная.', text: 'Дорога ровная' }), scene({ from: 40, to: 75, clock: true, say: 'Дошли за одну минуту.' })] });
const roadReel = async (words = 'Смонтируй ролик про дорогу от Elaf Kinda') => { await Promise.all([say(video('road', { caption: words })), say(photo())]); return last(); };
test('дорога одним видео: часы в ролике, время от выхода до прихода названо владельцу, диктор может его сказать', needFf, async () => {
  plan = ROAD();
  const p = await roadReel(), r = project(p);
  assert.equal(r.plan.road.sec, 70); assert.equal(r.result.road, 70);
  const notes = ch.postNotes(p).info.join('\n');
  assert.match(notes, /На часах дороги 1 мин 10 с: столько идёт ваше видео с 0:05 до 1:15/);
  assert.match(notes, /В карточке отеля дорога 5 мин, а на видео она заняла 1 мин 10 с/);
  assert.deepEqual(ch.checkNow(p).hard, [], '«за одну минуту» подтверждает само видео');
  assert.match(looked[0].prompt, /видео/); assert.match(asked[0].prompt, /склеек нет, снято без перерыва/);
  assert.match(checked[0].prompt, /видео ускорено, сверху идут часы/);
});
test('дорога по частям: ролик есть, часов нет, владелец знает почему', needFf, async () => {
  plan = PLAN({ scenes: [scene({ from: 0, clock: true, say: 'Идём.' }), scene({ asset: 2, clock: true, say: 'Пришли.' })] });
  const p = await reel();
  assert.equal(project(p).plan.road, undefined);
  assert.match(ch.postNotes(p).info.join('\n'), /Часы дороги не поставил: дорога снята по частям/);
  assert.ok(project(p).plan.scenes.every((s) => !s.clock));
});
test('обложка ролика: уходит в Telegram вместе с видео обоими способами и стоит в панели', needFf, async () => {
  plan = PLAN({ cover_asset: 1, cover_at: 2.5 });
  const p = await reel(), item = ch.leadVideo(p), c = await probe(item.cover);
  assert.deepEqual(project(p).plan.photo, { asset: 1, at: 2.5 });
  assert.match(checked[0].prompt, /Сцена 0 \(0:00-0:01\), обложка, материал 1 на 2[.,]5 с, заголовок: «Дорога от отеля до Харама»/);
  assert.deepEqual([c.width, c.height], [1080, 1920]);
  const rich = calls.filter((x) => x.method === 'sendRichMessage').at(-1).params;
  assert.equal(rich.rich_message.media[0].media.cover, 'attach://cover_cover'); assert.equal(rich.cover_cover, item.cover);
  refuseRich = true;
  await press(button(/Опубликовать сейчас/));
  const plain = toChannel().find((x) => x.method === 'sendVideo').params;
  assert.equal(plain.cover, 'attach://video_cover'); assert.equal(plain.video_cover, item.cover); assert.equal(plain.video, item.file);
});

test('на обложке не тот отель: ИИ замечает и сам берёт другой кадр, голос второй раз не тратит', needFf, async () => {
  plan = (o) => PLAN({ cover_asset: /ПРОВЕРКА НАШЛА/.test(o.prompt) ? 2 : 1, cover_at: null });
  found = (_, k) => (k === 1 ? [problem({ scene: 0, kind: 'match', what: 'на обложке соседнее здание', fix: 'возьми материал 2' })] : []);
  const p = await reel();
  assert.match(asked.filter(isPlan)[1].prompt, /• обложка: на обложке соседнее здание\. возьми материал 2/);
  assert.match(asked.filter(isPlan)[1].prompt, /"cover_asset":1/);
  assert.equal(project(p).plan.photo.asset, 2);
  assert.deepEqual(project(p).result.self.fixed, ['на обложке соседнее здание']);
  assert.equal(spoken.length, 1);
});

// ---------- текст владельца ----------
test('«Озвучка:», «Сценарий:» и пожелание в одном сообщении', () => {
  assert.deepEqual(cp.parseBrief(['Сделай ролик для семей\nОзвучка: Идём в Харам. Пять минут.\nСценарий: сначала вход, потом дорога']), { wish: 'Сделай ролик для семей', speech: 'Идём в Харам. Пять минут.', script: 'сначала вход, потом дорога' });
  const b = cp.parseBrief(['Сценарий:\n1. Вход\nОзвучка: Это вход.\n2. Дорога\nОзвучка: Это дорога.']);
  assert.equal(b.speech, '', 'озвучка у каждой сцены — часть сценария');
  assert.match(b.script, /Это вход[\s\S]*Это дорога/);
});
test('текст делится на фразы и собирается обратно до знака', () => {
  for (const t of ['Идём в Харам. Пять минут! А дальше? Увидите сами…', 'Отель у ул. аль-Халиль, д. 5. Рядом кафе.', '«Мы пришли». 360 метров позади.\nОтдыхаем.', `Очень длинная фраза, ${'в которой много слов, '.repeat(12)}и вот конец.`]) assert.equal(cp.splitLines(t).join(' '), t.replace(/\s+/g, ' ').trim());
  assert.ok(cp.splitLines(`Слово, ${'ещё несколько слов, '.repeat(20)}конец.`).every((l) => l.length <= 160));
});
test('ИИ напутал с номерами фраз — раскладываем сами, ни одна не теряется', () => {
  const lines = ['А.', 'Б.', 'В.', 'Г.', 'Д.'];
  for (const wrong of [[[1, 2], [4]], [[2], [1, 3, 4, 5]], [[1, 1, 2, 3, 4, 5], []], [[], []], [[9], [1]]]) {
    const scenes = wrong.map((l) => ({ lines: l }));
    assert.equal(cp.fitLines(scenes, lines), false);
    assert.equal(scenes.map((s) => s.say).filter(Boolean).join(' '), lines.join(' '));
  }
  const ok = [{ lines: [1, 2] }, { lines: [] }, { lines: [3, 4, 5] }];
  assert.equal(cp.fitLines(ok, lines), true);
  assert.deepEqual(ok.map((s) => s.say), ['А. Б.', '', 'В. Г. Д.']);
});
test('числа и цены словами', () => {
  assert.deepEqual(spokenNumbers('Идти триста шестьдесят метров').map((x) => [x.n, x.after]), [[360, 'метров']]);
  assert.deepEqual(spokenNumbers('от семи-десяти минут').map((x) => [x.n, x.after]), [[7, 'минут'], [10, 'минут']]);
  assert.equal(spokenPrice('Номер от тысячи риалов'), true);
  assert.equal(spokenPrice('Риалы меняют рядом. Идти пять минут.'), false);
  const hotels = [db.get("SELECT * FROM hotels WHERE name = 'Elaf Kinda'")], c = (s) => ch.checkSaid([s], { hotels });
  assert.deepEqual(c('От Elaf Kinda идти пять минут, триста шестьдесят метров.').hard, []);
  assert.match(c('От Elaf Kinda идти две минуты.').hard.join(), /2/);
  assert.match(c('Триста метров от отеля.').hard.join(), /300/);
  assert.match(c('Номер за две тысячи риалов.').hard.join(), /цена/);
  assert.match(c('Бронируйте сейчас.').hard.join(), /реклам/);
});

// ---------- весь путь ----------
test('видео и фото с просьбой → пост с роликом; выходит только по кнопке и никогда в Instagram', needFf, async () => {
  const p = await reel(), item = ch.reelOf(p), pr = project(p);
  assert.ok(item, texts());
  assert.equal(pr.target, 'channel'); assert.equal(pr.status, 'ready'); assert.equal(pr.post_id, p.id);
  assert.equal(pr.assets.length, 2);
  assert.ok(fs.existsSync(item.file));
  const info = await probe(item.file);
  assert.ok(info.height > info.width, 'вертикальный'); assert.equal(info.hasAudio, true);
  assert.equal(spoken[0], 'Выходим из отеля и идём прямо. Дорога ровная.');
  assert.deepEqual(item.said, ['Дорога от отеля до Харама', 'Выходим из отеля и идём прямо.', 'Дорога ровная.', 'Без подъёма']);
  const sys = asked.find(isPlan).system;
  assert.match(sys, /Цены, скидки/); assert.doesNotMatch(sys + asked.find(isPlan).prompt, /2[\s ]?350|SAR/, 'цен ИИ не видит');
  assert.match(asked.find((o) => !isPlan(o)).prompt, /ПОСТ СТОИТ ПОД РОЛИКОМ[\s\S]*Дорога ровная/);
  assert.ok(calls.some((c) => c.method === 'editMessageText' && /Ролик готов/.test(c.params.text)), 'ход сборки — в одном сообщении');
  assert.match(texts(), /Голос пока временный/);
  assert.equal(toChannel().length, 0, 'сам в канал не уходит');
  // Instagram: даже при publish.mode = auto
  assert.equal(config().studio.publish.mode, 'auto');
  assert.throws(() => studio.queueProject(pr.id), /Telegram-канала/);
  await assert.rejects(studio.publishProject(pr.id), /Telegram-канала/);
  assert.equal(studio.listProjects().length, 0); assert.equal(studio.currentDraft('channel'), null);
  await press(button(/Опубликовать сейчас/));
  assert.equal(toChannel().length, 1);
  assert.equal(last().status, 'published');
});
test('свой текст диктор читает слово в слово и целиком, даже если ИИ всё перепутал: цену владельца называет и напоминает о законе', needFf, async () => {
  plan = PLAN({ scenes: [{ ...scene({}), lines: [2] }, { ...scene({ asset: 2 }), lines: [1] }].map(({ say: _, ...s }) => s) });
  const p = await reel('Смонтируй ролик про Elaf Kinda\nОзвучка: Мы живём рядом с Харамом. Идти семь минут, я засекал! Номер стоит две тысячи риалов. Лифтов три.');
  assert.equal(spoken[0], 'Мы живём рядом с Харамом. Идти семь минут, я засекал! Номер стоит две тысячи риалов. Лифтов три.');
  assert.match(texts(), /Проверьте:\n• в ролике: по вашему тексту звучат цены\. С 1 января 2027 реклама/);
  assert.equal(ch.postNotes(p).blocked, false, texts());
  assert.match(asked.filter(isPlan)[0].prompt, /1\. Мы живём[\s\S]*2\. Идти семь/);
  assert.equal(asked.filter(isPlan).length, 3, 'сначала просим исправить, потом раскладываем сами');
});
test('фраза из сценария владельца пропала — просим вернуть, не вернул — говорим', needFf, async () => {
  await reel('Сценарий: сначала вход, голос говорит «Вот вход в наш отель», потом дорога');
  assert.match(asked.filter(isPlan)[1].prompt, /пропали слова[^\n]*Вот вход в наш отель/);
  assert.match(texts(), /Фраза из вашего сценария не вошла: «Вот вход в наш отель»/);
});
test('живой звук: без диктора, голос не тратим; кнопка возвращает диктора', needFf, async () => {
  plan = (o) => PLAN(/Владелец уже решил: voice/.test(o.system) ? {} : { sound: 'place', scenes: [scene({ seconds: 2, say: 'лишнее', text: 'Выходим' }), scene({ asset: 2, seconds: 2, text: 'Пришли' })] });
  const p = await reel();
  assert.equal(ch.reelOf(p).sound, 'place'); assert.equal(spoken.length, 0);
  assert.doesNotMatch(ch.reelText(p), /лишнее/);
  await press(button(/Озвучить диктором/));
  assert.equal(ch.reelOf(last()).sound, 'voice'); assert.equal(spoken.length, 1);
});
test('цена или чужое число в ролике не выпускают пост', needFf, async () => {
  plan = PLAN({ scenes: [scene({ say: 'Номер стоит две тысячи риалов.' }), scene({ asset: 2, say: 'Идти две минуты.' })] });
  const p = await reel();
  assert.equal(asked.filter(isPlan).length, 3, 'ИИ дважды просили исправить');
  assert.equal(ch.postNotes(p).blocked, true);
  assert.match(texts(), /в ролике: в тексте цена/);
  assert.equal(button(/Опубликовать сейчас/), undefined);
  const r = await ch.publishNow(p.id, ch.versionOf(p));
  assert.equal(r.ok, false); assert.equal(toChannel().length, 0);
});

test('видео с редкими опорными кадрами ИИ тоже видит', needFf, async () => {
  const { contactSheet } = await import('../src/studio/ffmpeg.mjs');
  const f = path.join(DIR, 'rare.mp4'), out = path.join(DIR, 'rare.jpg');
  await runFf(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=360x640:r=30:d=7', '-c:v', 'libx264', '-preset', 'ultrafast', '-g', '999', '-pix_fmt', 'yuv420p', f]);
  await contactSheet(f, 7, out);
  assert.equal((await probe(out)).width, 960);
});

// ---------- подробный просмотр материала ----------
test('листов кадров хватает на подробный просмотр, но не больше предела', () => {
  const v = (duration) => ({ kind: 'video', duration }), photo = { kind: 'image' };
  assert.deepEqual(watch.sheetPlan([v(4), v(60), v(600), photo]), [1, 4, 4, 1]);
  const many = watch.sheetPlan(Array.from({ length: 20 }, () => v(120)));
  assert.ok(many.reduce((a, b) => a + b, 0) <= 24 && many.every((x) => x >= 1), many.join());
});
test('почти чёрные кадры меряет программа', needFf, async () => {
  const { contactSheet } = await import('../src/studio/ffmpeg.mjs');
  const f = path.join(DIR, 'dark.mp4'), out = path.join(DIR, 'dark.jpg');
  await runFf(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=s=360x640:r=30:d=4', '-vf', "eq=brightness=-0.45:contrast=0.4:enable='lt(t,2)'", '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', f]);
  assert.deepEqual((await contactSheet(f, 4, out, { times: [0.5, 1.5, 2.5, 3.5], light: true })).dark, [true, true, false, false]);
  assert.ok(!fs.existsSync(`${out}.gray`));
  // широкое фото стоит на тёмно-синем поле: поле - это не чернота
  const wide = async (color) => { const w = path.join(DIR, 'wide.mp4'); await runFf(['-v', 'error', '-y', '-f', 'lavfi', '-i', `color=${color}:s=360x110:r=30:d=2`, '-vf', 'pad=360:640:0:265:color=0x152438', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', w]); return (await contactSheet(w, 2, out, { times: [1], light: true, field: '#152438' })).dark[0]; };
  assert.equal(await wide('0xC8B090'), false); assert.equal(await wide('0x060606'), true);
});
test('сцена не заезжает на плохое место: начало сдвигается, но внутри хорошего куска', () => {
  const m = (from, to, quality) => ({ from, to, seen: 'улица', quality, why: quality === 'bad' ? 'смазано' : '', face: false });
  const a = { kind: 'video', duration: 14, seen: { moments: [m(0, 4, 'bad'), m(4, 9, 'good'), m(9, 14, 'bad')] } };
  assert.equal(watch.goodStart(4.5, 3, a), 4.5); assert.equal(watch.goodStart(7, 3, a), 5, 'до смазанного остаётся секунда запаса'); assert.equal(watch.goodStart(7, 4, a), 4); assert.equal(watch.goodStart(6, 9, a), 4, 'дальше хорошего куска не уходим');
  assert.equal(watch.goodStart(1, 3, a), 1, 'плохое место выбрали нарочно — не спорим'); assert.equal(watch.goodStart(7, 4, { ...a, seen: null }), 7);
  assert.equal(watch.badPiece({ from: 6, to: 8 }, a, 4), ''); assert.match(watch.badPiece({ from: 6, to: 8 }, a, 7), /смазано; хороших секунд здесь 5, а слова звучат 7/); assert.equal(watch.badPiece({ from: 0, to: 3 }, a), 'смазано');
});
test('ИИ отметил у сцены «плохо видно», но в ошибки не выписал — не теряем', needFf, async () => {
  const file = path.join(DIR, 'walk.mp4'), look = [{ scene: 1, seen: 'Смазанная улица', clear: false, fits: false }];
  // «тёмный» про светлый кадр отбрасываем: программа меряет яркость сама
  found = { look, problems: [problem({ scene: 1, kind: 'covered', what: 'надпись закрыта' }), problem({ scene: 1, kind: 'frame', what: 'кадр слишком тёмный' })] };
  const review = () => watch.reviewReel({ file: files.walk, duration: 4, timeline: { scenes: [{ i: 0, start: 0, dur: 4 }] }, plan: { hook: 'Улица', sound: 'voice', scenes: [{ asset: 1, from: 0, say: 'Идём.', text: '' }] }, assets: [{ kind: 'video', duration: 4, width: 360, height: 640, file, name: 'walk.mp4' }], dir: path.join(DIR, 'chk') });
  const r = await review();
  assert.deepEqual(r.map((x) => x.what), ['надпись закрыта']);
  found = { look, problems: [] };
  assert.deepEqual((await review()).map((x) => [x.scene, x.kind, x.what, x.canFix]), [[1, 'frame', 'плохо видно кадр: смазанная улица', true]]);
});
test('одна и та же ошибка другими словами — не «исправлено»', () => {
  const p = (what, kind = 'frame') => ({ what, kind });
  assert.ok(watch.sameProblem(p('Кадр почти чёрный, вход неразличим'), p('Кадр почти чёрный, вход плохо различим')));
  assert.ok(!watch.sameProblem(p('Кадр почти чёрный'), p('В конце фасад сильно размыт'))); assert.ok(!watch.sameProblem(p('Кадр почти чёрный'), p('Кадр почти чёрный', 'match')));
});
test('ИИ смотрит материал до сценария: моменты и речь доходят до сценариста, второй раз не смотрим', needFf, async () => {
  heard = 'Мы вышли из отеля, идём девять минут, телефон +966 55 123 45 67';
  seen = { materials: [{ n: 1, what: 'Дорога к Хараму', moments: [{ from: 2, to: 99, seen: 'ворота Харама', quality: 'good', why: '', face: true, best: 3 }, { from: 0, to: 2, seen: 'асфальт', quality: 'bad', why: 'камера трясётся', face: false }] }, SEEN.materials[1]] };
  plan = PLAN({ scenes: [scene({ from: 2, say: 'Идти девять минут.' }), scene({ asset: 2, say: 'Это вход.' })] });
  const p = await reel(), pr = project(p), prompt = asked.find(isPlan).prompt;
  assert.equal(looked.length, 1); assert.equal(looked[0].images.length, 2);
  assert.match(prompt, /0-2 с: асфальт - ПЛОХО: камера трясётся\n\s+2-4 с: ворота Харама; крупно чужое лицо; лучше всего видно на 3 с/);
  assert.match(prompt, /Речь в видео[^\n]*идём девять минут/); assert.doesNotMatch(prompt, /55 123/, 'телефон скрыт');
  assert.equal(pr.assets[0].seen.moments.length, 2);
  assert.equal(ch.postNotes(p).blocked, false, 'число из речи в видео владельца подтверждено: ' + texts());
  await say({ text: 'ролик покороче' });
  assert.equal(looked.length, 1, 'то же видео заново не смотрим');
  await say(photo({ caption: 'добавь в конец', reply_to_message: { message_id: Number(Object.entries(db.kvGet('channel_tg').links).at(-1)[0]) } }));
  assert.equal(looked.length, 2); assert.match(looked[1].prompt, /Материал 3/); assert.doesNotMatch(looked[1].prompt, /Материал 1/, 'смотрим только новое');
});
test('сценарий взял плохой кусок — просим другой', needFf, async () => {
  seen = { materials: [{ n: 1, what: 'Дорога', moments: [{ from: 0, to: 2, seen: 'асфальт', quality: 'bad', why: 'камера трясётся', face: false }, { from: 2, to: 4, seen: 'ворота', quality: 'good', why: '', face: false }] }, SEEN.materials[1]] };
  let k = 0;
  plan = () => PLAN({ scenes: [scene({ from: k++ ? 2 : 0, to: k ? 4 : 2, say: 'Идём прямо.' }), scene({ asset: 2, say: 'Это вход.' })] });
  plan = ((orig) => (o) => { const d = orig(o); d.scenes[0].to = d.scenes[0].from + 2; return d; })(plan);
  const p = await reel();
  assert.match(asked.filter(isPlan)[1].prompt, /сцена 1 взята из плохого места \(камера трясётся\)/);
  assert.equal(project(p).plan.scenes[0].from, 2); assert.equal(asked.filter(isPlan).length, 2);
});
test('посмотреть подробно не вышло — ролик всё равно собирается, и об этом сказано', needFf, async () => {
  seen = { ok: false, code: 'timeout', message: 'долго' };
  await reel();
  assert.match(texts(), /Подробно посмотреть материал не вышло/);
  assert.ok(ch.reelOf(last()));
});

// ---------- проверка готового ролика ----------
test('ошибок нет — ролик собран один раз, и видно, что он проверен', needFf, async () => {
  await reel();
  assert.equal(checked.length, 1); assert.ok(checked[0].images.length >= 1);
  assert.match(checked[0].prompt, /Сцена 1[\s\S]*Выходим из отеля[\s\S]*ЧТО ПРОСИЛ ВЛАДЕЛЕЦ[^\n]*\nСмонтируй ролик/);
  assert.equal(asked.filter(isPlan).length, 1); assert.match(texts(), /Проверил ролик, ошибок не нашёл/);
});
test('нашёл ошибку — сам исправляет один раз, голос на те же слова не тратит, владельцу говорит', needFf, async () => {
  found = (o, i) => (i === 1 ? [problem(), problem({ scene: 2, kind: 'face', what: 'крупно видно лицо прохожего', can_fix: false })] : [problem({ scene: 2, kind: 'face', what: 'крупно видно лицо прохожего', can_fix: false, old: 2 })]);
  const p = await reel(), pr = project(p);
  assert.equal(asked.filter(isPlan).length, 2); assert.equal(checked.length, 2); assert.equal(spoken.length, 1);
  assert.match(asked.filter(isPlan)[1].prompt, /ПРОВЕРКА НАШЛА ОШИБКИ\n• сцена 1: кадр с дорогой смазан\. возьми другой кусок\n\n/);
  assert.match(checked[1].prompt, /1\. сцена 1: кадр с дорогой смазан/);
  assert.match(texts(), /сам исправил: кадр с дорогой смазан\./); assert.match(texts(), /Осталось: крупно видно лицо прохожего\./);
  assert.ok(fs.existsSync(pr.video)); assert.equal(fs.readdirSync(path.dirname(pr.video)).filter((f) => /^reel-\d+\.mp4$/.test(f)).length, 1, 'лишние версии удалены');
});
test('исправление не помогло — остаётся первая версия, и ошибка названа', needFf, async () => {
  let k = 0;
  plan = () => PLAN({ hook: k++ ? 'Вторая версия' : 'Первая версия' });
  found = () => [problem()];
  const p = await reel();
  assert.equal(checked.length, 2, 'больше одного исправления не делаем');
  assert.equal(ch.reelOf(p).said[0], 'Первая версия'); assert.ok(fs.existsSync(ch.reelOf(p).file));
  assert.match(texts(), /Сам исправить не смог: кадр с дорогой смазан/);
});
test('исправляя себя, ИИ не меняет текст владельца; голос кончился на исправлении — первая версия цела', needFf, async () => {
  const own = (l) => ({ ...PLAN(), scenes: [{ ...scene({}), lines: l[0] }, { ...scene({ asset: 2 }), lines: l[1] }].map(({ say: _, ...s }) => s), edits: [{ line: 1, text: 'Подменил' }] });
  let k = 0;
  plan = () => (k++ ? own([[1, 2], [3]]) : own([[1], [2, 3]]));
  found = (o, i) => (i === 1 ? [problem()] : []);
  await reel('Смонтируй ролик\nОзвучка: Это наш вход. Лифты тут старые. Идём дальше.');
  assert.deepEqual(spoken, ['Это наш вход. Лифты тут старые. Идём дальше.'], 'слова те же — голос второй раз не тратим');
  assert.deepEqual(ch.reelOf(last()).said.slice(1, 3), ['Это наш вход. Лифты тут старые.', 'Идём дальше.']);
  calls = []; k = 0; checked = [];
  plan = (o) => { if (k++) voiceFail = Object.assign(new Error('лимит'), { code: 'voice_day' }); return PLAN({ hook: 'Живы', scenes: [scene({ say: k > 1 ? 'Другие слова.' : 'Идём.' })] }); };
  db.run('DELETE FROM tg_posts'); db.run("DELETE FROM kv WHERE key LIKE 'channel_tg%'");
  const p = await reel('Смонтируй ролик');
  assert.deepEqual(ch.reelOf(p).said, ['Живы', 'Идём.']); assert.match(texts(), /Сам исправить не смог/);
});
test('проверить не вышло — ролик показываем и честно говорим', needFf, async () => {
  found = { ok: false, code: 'limit', message: 'лимит' };
  await reel();
  assert.ok(ch.reelOf(last())); assert.match(texts(), /Сам проверить ролик не смог: кончился лимит/);
});

// ---------- уроки ----------
const learned = (o) => PLAN({ lesson: 'Начинай ролик с Харама', lesson_replaces: 0, ...o });
test('урок запоминается только по кнопке и работает в следующем ролике', needFf, async () => {
  await reel();
  assert.doesNotMatch(texts(), /Запомнить это/, 'без правки уроков не предлагаем');
  plan = (o) => (o.schema.properties.lesson ? learned() : PLAN());
  await say({ text: 'начни ролик с Харама' });
  assert.match(texts(), /Запомнить это для следующих роликов\?\n\n«Начинай ролик с Харама»/);
  assert.equal(lessons.listLessons().length, 0, 'сам ничего не запоминает');
  await press(button(/Только для этого/));
  assert.equal(lessons.lessonOffers(project().id).length, 0);
  calls = [];
  await say({ text: 'всё-таки начни ролик с Харама' });
  const keep = button(/^✅ Запомнить/);
  await press(keep);
  assert.deepEqual(lessons.listLessons().map((l) => l.text), ['Начинай ролик с Харама']);
  calls = []; await press(keep); assert.match(texts(), /уже неактуально/); assert.equal(lessons.listLessons().length, 1);
  calls = []; await say({ text: 'и снова: начни ролик с Харама' });
  assert.doesNotMatch(texts(), /Запомнить это/, 'второй раз о том же не спрашиваем');
  asked = []; checked = []; plan = PLAN();
  await say(video('walk', { caption: 'Смонтируй новый ролик про вход' }));
  assert.match(asked.find(isPlan).system, /УРОКИ ВЛАДЕЛЬЦА[^\n]*\n1\. Начинай ролик с Харама/);
  assert.match(checked[0].prompt, /УРОКИ ВЛАДЕЛЬЦА\n- Начинай ролик с Харама/);
  assert.equal(asked.find(isPlan).schema.properties.lesson, undefined);
});
test('новый урок заменяет тот, которому противоречит; /lessons показывает и убирает; остальные узнают', needFf, async () => {
  patchConfig({ tgChannel: { people: [{ id: String(OTHER), name: 'Али', username: '' }] } });
  lessons.addLesson('Говори бодро');
  await reel('Смонтируй ролик про дорогу от Elaf Kinda', OTHER);
  plan = (o) => (o.schema.properties.lesson ? learned({ lesson: 'Говори спокойно', lesson_replaces: 1 }) : PLAN());
  await say({ text: 'голос в ролике спокойнее' }, OTHER);
  assert.match(texts(OTHER), /забуду прежний урок: «Говори бодро»/);
  await press(button(/^✅ Запомнить/), OTHER);
  assert.deepEqual(lessons.listLessons().map((l) => [l.text, l.author]), [['Говори спокойно', String(OTHER)]]);
  assert.match(texts(OWNER), /Али: новый урок[\s\S]*Говори спокойно/);
  calls = []; await say({ text: '/lessons' });
  assert.match(texts(), /1\. Говори спокойно/);
  await press(button(/🗑 1/));
  assert.equal(lessons.listLessons().length, 0); assert.match(texts(), /Уроков пока нет/);
});
test('одобренные ролики — образец для следующего', needFf, async () => {
  await reel();
  await press(button(/Опубликовать сейчас/));
  asked = [];
  await reel('Смонтируй новый ролик про вход');
  assert.match(asked.find(isPlan).prompt, /ВЛАДЕЛЕЦ ОДОБРИЛ[^\n]*\n\{"hook":"Дорога от отеля до Харама"[^\n]*Выходим из отеля/);
});

// ---------- понять, чего хотят ----------
test('видео с неясной подписью — вопрос кнопками; «пост» и «ролик» решают сами', needFf, async () => {
  await say(video('walk', { caption: 'дорога от Elaf Kinda, для пожилых' }));
  assert.equal(asked.length, 0);
  assert.match(texts(), /Смонтировать из этого ролик или поставить в пост как есть/);
  await press('m:reel');
  assert.ok(ch.reelOf(last()));
  assert.match(asked[0].prompt, /для пожилых/);
  calls = [];
  await say({ text: 'Смонтируй новый ролик про номера' });
  assert.match(texts(), /пришлите/i, 'материала ещё нет');
});
test('длинный текст без пометки: спрашиваем, что это, и читаем как сказали', needFf, async () => {
  const long = 'Мы часто слышим вопрос о дороге. '.repeat(9).trim();
  await say(video('walk', { caption: 'Сделай ролик' }));
  calls = []; asked = []; spoken = []; db.run('DELETE FROM tg_posts'); db.run("DELETE FROM kv WHERE key LIKE 'channel_tg%'");
  await Promise.all([say(video()), say({ text: `Сделай ролик. ${long}` })]);
  assert.equal(asked.length, 0);
  assert.match(texts(), /что это для ролика\?/);
  plan = PLAN({ scenes: [scene({})].map(({ say: _, ...s }) => ({ ...s, lines: [] })) });
  await press(button(/слово в слово/));
  assert.equal(spoken[0], `Сделай ролик. ${long}`);
});
test('только большие видео: ролик не собрать, подсказываем панель, материал цел', needFf, async () => {
  await say({ video: { file_id: 'huge', file_size: 90 * 1024 * 1024, duration: 65, width: 1920, height: 1080 }, caption: 'Смонтируй ролик' });
  assert.match(texts(), /больше 20 МБ[\s\S]*панели/);
  assert.equal(db.get('SELECT COUNT(*) c FROM studio_projects').c, 0);
  assert.ok(button(/Попробовать ещё раз/));
});

// ---------- правки ----------
test('правка словами пересобирает ролик, текст поста не трогает; старая кнопка неувиденное не выпускает', needFf, async () => {
  const p1 = await reel(), old = button(/Опубликовать сейчас/), file1 = ch.reelOf(p1).file;
  plan = PLAN({ hook: 'Идём в Харам' }); asked = [];
  await say({ text: 'начни с кадра, где видно вход' });
  const p2 = last();
  assert.equal(p2.id, p1.id);
  assert.equal(asked.length, 1); assert.match(asked[0].prompt, /ВЛАДЕЛЕЦ ПРОСИТ ИЗМЕНИТЬ\nначни с кадра/);
  assert.notEqual(ch.reelOf(p2).file, file1); assert.equal(fs.existsSync(file1), false);
  assert.equal(p2.text, p1.text);
  await press(old);
  assert.equal(toChannel().length, 0, 'прошлую версию выпустить нельзя');
  // о тексте — отдельно, ролик не пересобираем
  const made = spoken.length;
  await say({ text: 'в тексте поста добавь про магазины' });
  assert.equal(spoken.length, made);
  // непонятно, о чём, — спрашиваем
  calls = [];
  await say({ text: 'сделай короче' });
  assert.match(texts(), /в ролике или в тексте/);
  const v = ch.reelOf(last()).version;
  await press(button(/В ролике/));
  assert.equal(ch.reelOf(last()).version, v + 1, 'ролик собран заново');
  assert.equal(spoken.length, made, 'слова те же — лимит голоса цел');
});
test('владелец просит поменять свою фразу — меняется только она', needFf, async () => {
  const own = (l, edits) => ({ ...PLAN(), scenes: [{ ...scene({}), lines: l }].map(({ say: _, ...s }) => s), ...(edits ? { edits } : {}) });
  plan = own([1, 2, 3]);
  await reel('Смонтируй ролик\nОзвучка: Это наш вход. Лифты тут старые. Идём дальше.');
  plan = own([1, 3], [{ line: 2, text: '' }]);
  await say({ text: 'убери из ролика фразу про лифты' });
  const now = () => studio.getProject(ch.reelOf(last()).reel).plan.scenes.map((s) => s.say).join(' ');
  assert.equal(now(), 'Это наш вход. Идём дальше.'); assert.match(texts(), /по просьбе поменял: убрал «Лифты тут старые\.»/);
  assert.equal(spoken.length, 1, 'фразу вырезали из записи, диктора второй раз не звали');
  plan = own([1, 2], []);
  await say({ text: 'голос спокойнее' });
  assert.equal(spoken.at(-1), 'Это наш вход. Идём дальше.', 'правка помнится, а на просьбу о голосе читаем заново');
  // живой звук и обратно: текст владельца ИИ видит, а правки не теряются
  plan = PLAN({ sound: 'place' }); asked = [];
  await press(button(/Живой звук/));
  assert.match(asked[0].prompt, /диктора не будет[^\n]*\nЭто наш вход\. Идём дальше\./);
  plan = own([1, 2], []);
  await press(button(/Озвучить диктором/));
  assert.equal(spoken.at(-1), 'Это наш вход. Идём дальше.');
});
test('новое видео ответом на пост попадает в тот же ролик', needFf, async () => {
  const p = await reel();
  await press(`er:${p.id}`);
  await say(photo({ caption: 'добавь в конец', reply_to_message: { message_id: Number(Object.entries(db.kvGet('channel_tg').links).at(-1)[0]) } }));
  assert.equal(last().id, p.id);
  assert.equal(project().assets.length, 3);
  assert.match(asked.filter(isPlan).at(-1).prompt, /добавил материалы 3/);
});

// ---------- неудачи ----------
test('лимит голоса кончился: материал цел, кнопки на выбор, голос сам не меняется', needFf, async () => {
  voiceFail = Object.assign(new Error('бесплатный лимит озвучки Gemini на сегодня закончился. Он обновится завтра'), { code: 'voice_day' });
  await reel();
  assert.equal(db.get('SELECT COUNT(*) c FROM tg_posts').c, 0);
  assert.match(texts(), /лимит озвучки[\s\S]*Материал цел/);
  const id = db.get('SELECT id FROM studio_projects').id, plans = asked.filter(isPlan).length;
  assert.equal(button(/ещё раз/), `R:${id}`); assert.equal(button(/живым звуком/), `Rp:${id}`); assert.equal(button(/Убрать/), `Rx:${id}`);
  voiceFail = null;
  await press(`R:${id}`);
  assert.ok(ch.reelOf(last()));
  assert.equal(asked.filter(isPlan).length, plans, 'сценарий уже есть, заново не пишем');
});
test('перезапуск на середине: владельцу кнопка «Собрать ещё раз», ролик собирается из того же', needFf, async () => {
  const p = studio.createProject({ target: 'channel', via: 'channel', prompt: 'дорога', brief: { wish: 'дорога', words: ['дорога'], pending: { feedback: '' } } });
  await studio.addAsset(p.id, files.walk, { name: 'walk.mp4', move: false });
  db.run("UPDATE studio_projects SET status = 'working' WHERE id = ?", p.id);
  studio.recoverStudio();
  await bot.recoverChannel(); await sleep(50);
  assert.match(texts(), /перезапускался/);
  plan = PLAN({ scenes: [scene({ say: 'Идём.' })] });
  await press(button(/ещё раз/));
  assert.equal(last().status, 'pending');
  calls = [];
  await bot.recoverChannel(); await sleep(50);
  assert.equal(texts(), '', 'второй раз не беспокоим');
});

// ---------- люди и голос ----------
test('приглашённый человек проходит весь путь сам', needFf, async () => {
  patchConfig({ tgChannel: { people: [{ id: String(OTHER), name: 'Али', username: '' }] } });
  const p = await reel('Смонтируй ролик про дорогу от Elaf Kinda', OTHER);
  assert.equal(p.author, String(OTHER));
  await say({ text: 'начни с кадра, где видно вход' }, OTHER);
  await press(button(/Опубликовать сейчас/), OTHER);
  assert.equal(last().status, 'published');
  assert.match(texts(), /вышел пост/, 'владелец об этом узнаёт');
});
test('кнопка «Править ролик руками»: только владельцу и только когда у панели есть адрес https', needFf, async () => {
  const link = () => buttons().filter((b) => b.url?.includes('#reel/')).at(-1);
  await reel(); assert.equal(link(), undefined, 'адреса нет — Telegram такую кнопку не примет');
  patchConfig({ panel: { publicUrl: 'https://panel.example.org/' }, tgChannel: { people: [{ id: String(OTHER), name: 'М' }] } }); calls = [];
  try {
    await reel(); assert.equal(link()?.url, `https://panel.example.org/#reel/${project().id}`); calls = [];
    await reel('Смонтируй ролик про дорогу от Elaf Kinda', OTHER); assert.ok(buttons().length); assert.equal(buttons().some((b) => b.url?.includes('#reel/')), false, 'у приглашённого нет входа в панель');
  } finally { patchConfig({ panel: { publicUrl: '' } }); }
});
test('/voice: шесть проб, выбранный голос читает ролики канала', needFf, async () => {
  await say({ text: '/voice' });
  assert.equal(calls.filter((c) => c.method === 'sendAudio').length, 6);
  await press('V:Kore');
  assert.deepEqual(config().tgChannel.reelVoice, { provider: 'gemini', gemini: { voice: 'Kore' } });
  await press('V:Чужой'); assert.equal(config().tgChannel.reelVoice.gemini.voice, 'Kore');
  calls = [];
  const p = await reel();
  assert.match(texts(), /Читает: Gemini, Kore/); assert.doesNotMatch(texts(), /Голос пока временный/);
  assert.deepEqual(project(p).voice, {}, 'голос канала в ролик не записываем: сменят — сменится и он');
});
test('немое видео: предлагать живой звук нечего', needFf, async () => {
  plan = PLAN({ sound: 'place', scenes: [scene({ say: 'Идём прямо.' })] });
  await say(video('mute', { caption: 'Сделай ролик про дорогу' }));
  assert.equal(ch.reelOf(last()).sound, 'voice');
  assert.equal(button(/Живой звук/), undefined);
});

// ---------- панель ----------
const routes = [];
channelRoutes((method, pattern, fn) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn }), (status, message) => Object.assign(new Error(message), { status }));
async function api(url, body, method = body === undefined ? 'GET' : 'POST') {
  const u = new URL(url, 'http://x');
  for (const r of routes) { const m = r.method === method && r.re.exec(u.pathname); if (m) return r.fn(u.searchParams, m.groups || {}, body); }
  throw new Error(`нет адреса ${url}`);
}
const load = async (file, name) => ({ name, id: (await api(`/api/tg-channel/material?for=reel&name=${encodeURIComponent(name)}`, Readable.from([fs.readFileSync(file)]))).id });
async function until(fn, ms = 20000) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(40); } return fn(); }
const state = () => api('/api/tg-channel');

test('панель: ролик со своим текстом, правка, смена голоса; одобренный пост пересобрать нельзя', needFf, async () => {
  await assert.rejects(api('/api/tg-channel/reel', { files: [], words: 'ролик' }), /Выберите видео или фото/);
  plan = PLAN({ scenes: [scene({}), scene({ asset: 2 })].map(({ say: _, ...s }, i) => ({ ...s, lines: [i + 1] })) });
  const sent = [await load(files.walk, 'дорога.mp4'), await load(files.room, 'вход.jpg')];
  const r = await api('/api/tg-channel/reel', { files: sent, words: 'дорога от Elaf Kinda', speech: 'Это вход. Это дорога.', script: '' });
  assert.ok(r.reel);
  assert.equal((await state()).reels[0].busy, true, 'видно, что собирается');
  const p = await until(async () => (await state()).coming[0]);
  assert.equal(spoken[0], 'Это вход. Это дорога.');
  assert.equal((await state()).reels.length, 0);
  assert.match(p.video.url, /\?v=1$/); assert.match(p.video.poster, /poster\/\d+\?v=1$/); assert.equal(p.reel.sound, 'place'); assert.deepEqual(p.hard, []);
  await api(`/api/tg-channel/post/${p.id}/revise`, { part: 'reel', words: 'начни с дороги' });
  const busy = (await state()).coming[0];
  assert.equal(busy.reel.busy, true); assert.match(busy.hard.join(), /пересобирается/, 'пока собирается новая версия, старую не выпустить');
  await assert.rejects(api(`/api/tg-channel/post/${p.id}/approve`, { v: p.v }));
  const p2 = await until(async () => { const x = (await state()).coming[0]; return !x.reel.busy && x.v !== p.v && x; });
  assert.match(p2.video.url, /\?v=2$/);
  await api(`/api/tg-channel/post/${p.id}/approve`, { v: p2.v });
  await assert.rejects(api(`/api/tg-channel/reel/${p2.reel.id}/retry`, {}), /неактуален/);
  assert.ok(fs.existsSync(ch.reelOf(last()).file), 'готовый файл одобренного поста цел');
});
test('панель: ролик не собрался — видно почему и что нажать; убрали — файлов не осталось', needFf, async () => {
  voiceFail = Object.assign(new Error('Gemini просит подождать'), { code: 'voice_wait' });
  await api('/api/tg-channel/reel', { files: [await load(files.walk, 'дорога.mp4')], words: 'дорога' });
  const r = await until(async () => { const x = (await state()).reels[0]; return x && !x.busy && x; });
  assert.match(r.error, /просит подождать/); assert.equal(r.ways.place, true); assert.equal(r.ways.drop, true);
  const dir = path.dirname(studio.getProject(r.id).assets[0].file);
  await api(`/api/tg-channel/reel/${r.id}/drop`, {});
  assert.equal((await state()).reels.length, 0); assert.equal(fs.existsSync(dir), false);
});
test('панель: уроки — предложенный решают кнопкой, свой записывают, лишний убирают', needFf, async () => {
  await reel();
  plan = (o) => (o.schema.properties.lesson ? learned() : PLAN());
  const p0 = (await state()).coming[0];
  await api(`/api/tg-channel/post/${p0.id}/revise`, { part: 'reel', words: 'начни с Харама' });
  const p = await until(async () => { const x = (await state()).coming[0]; return x.reel.lessons.length && x; });
  assert.equal(p.reel.lessons[0].text, 'Начинай ролик с Харама'); assert.deepEqual((await state()).lessons, []);
  await api(`/api/tg-channel/lesson/${p.reel.lessons[0].id}/keep`, {});
  await api('/api/tg-channel/lesson', { text: 'Меньше надписей' });
  await assert.rejects(api('/api/tg-channel/lesson', { text: 'меньше надписей.' }), /уже есть/); await assert.rejects(api('/api/tg-channel/lesson', { text: ' ' }), /словами/);
  const s = await state();
  assert.deepEqual(s.lessons.map((l) => l.text), ['Начинай ролик с Харама', 'Меньше надписей']); assert.equal(s.coming[0].reel.lessons.length, 0);
  await api(`/api/tg-channel/lesson/${s.lessons[0].id}/drop`, {});
  assert.deepEqual((await state()).lessons.map((l) => l.text), ['Меньше надписей']);
});
test('панель: выбор голоса; без ключа Gemini — понятная подсказка', async () => {
  const v = (await state()).voice;
  assert.equal(v.chosen, false); assert.equal(v.samples.length, 6);
  await assert.rejects(api('/api/tg-channel/voice-samples', {}), /ключ Gemini/);
  await assert.rejects(api('/api/tg-channel/voice', { provider: 'elevenlabs' }), /Студия/);
  await api('/api/tg-channel/voice', { provider: 'gemini', voice: 'Achird' });
  assert.equal((await state()).voice.voice, 'Achird');
});
