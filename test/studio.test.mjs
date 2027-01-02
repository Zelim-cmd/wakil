// Студия: текст озвучки и субтитры, раскладка по времени, сведение звука, расписание, ElevenLabs (подменён),
// монтаж настоящим ffmpeg (в уменьшенном размере), Telegram-бот Студии и публикация в Instagram (подменены).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-studio-'));
process.env.WAKIL_DATA = DIR;
const { loadConfig, patchConfig, config, paths } = await import('../src/config.mjs');
const db = await import('../src/db.mjs');
const { setMockAi } = await import('../src/ai/providers.mjs');
const text = await import('../src/studio/text.mjs');
const render = await import('../src/studio/render.mjs');
const plan = await import('../src/studio/plan.mjs');
const tts = await import('../src/studio/tts.mjs');
const ff = await import('../src/studio/ffmpeg.mjs');
const studio = await import('../src/studio/index.mjs');
const bot = await import('../src/studio/bot.mjs');
const ig = await import('../src/studio/instagram.mjs');
const { saveHotel } = await import('../src/knowledge.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 60000) { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(50); } return fn(); }
const HAS_FF = !!ff.ffmpegPath();
const realFetch = globalThis.fetch;
let fetchMock = null;
let server, port;

before(async () => {
  loadConfig();
  patchConfig({ business: { name: 'Умра-Сервис', timezone: 'Asia/Riyadh' }, studio: { enabled: true, telegram: { token: 'STUDIO', bindCode: 'st123' }, voice: { provider: 'system' } } });
  db.openDb(paths.db);
  globalThis.fetch = async (url, opts) => (fetchMock && (await fetchMock(String(url), opts))) || realFetch(url, opts);
  server = http.createServer((req, res) => ig.servePublic(req, res));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  port = server.address().port;
  studio.setRenderScale(0.25);
  ig.setPollMs(20);
});
after(async () => { bot.stopStudioBot(); server.close(); globalThis.fetch = realFetch; await sleep(100); db.closeDb(); fs.rmSync(DIR, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });

const json = (obj, status = 200) => new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });

// ======================= текст =======================
test('озвучка: словарь произношения, теги интонации, паузы; субтитры — как написано', () => {
  const dict = text.parseDictionary('Swissôtel = Свиссотель\nаль-Харам = аль Харам');
  const r = text.prepareSpeech(['[warmly] Swissôtel — у аль-Харам.', '[pause] Цены от 1450 SAR!'], { tags: 'break', dict });
  assert.equal(r.ttsText, 'Свиссотель — у аль Харам. <break time="0.6s" /> Цены от 1450 SAR!');
  assert.deepEqual(r.words.map((w) => w.text), ['Swissôtel —', 'у', 'аль-Харам.', 'Цены', 'от', '1450', 'SAR!']);
  assert.deepEqual(r.words.map((w) => w.part), [0, 0, 0, 1, 1, 1, 1]);
  assert.equal(r.ttsText.slice(r.words[0].a, r.words[0].b).startsWith('Свиссотель'), true);
  const keep = text.prepareSpeech(['[excited] Привет!'], { tags: 'keep' });
  assert.equal(keep.ttsText, '[excited] Привет!', 'для v3/v4 теги остаются');
  assert.equal(text.prepareSpeech(['[sighs] Ну [pause] вот'], { tags: 'drop' }).ttsText, 'Ну … вот', 'остальным сервисам теги не отправляем');
  assert.equal(text.stripTags('[warmly] Привет , мир [pause]'), 'Привет, мир');
});

test('время слов: по паузам в речи, по порядку, внутри звука', () => {
  const r = text.prepareSpeech(['Первая фраза здесь.', 'Вторая фраза.'], {});
  const al = text.estimateAlignment(r.ttsText, 4, [[0, 0.2], [1.9, 2.4], [3.8, 4]]);
  const w = text.wordTimes(r.words, al);
  for (let i = 1; i < w.length; i++) assert.ok(w[i].start >= w[i - 1].start, 'по порядку');
  assert.ok(w[0].start >= 0.15 && w.at(-1).end <= 3.85, 'внутри речи');
  assert.ok(w[2].end <= 2.0 && w[3].start >= 2.3, 'граница фраз притянута к паузе');
});

test('субтитры: экранчики без висящих предлогов, подсветка слова, заголовок, подписи, без эмодзи', () => {
  const words = ['Мечтаете', 'остановиться', 'с', 'видом', 'на', 'Каабу?'].map((t, i) => ({ text: t, start: i * 0.5, end: i * 0.5 + 0.4, part: 0 }));
  const ch = text.chunkWords(words, { perLine: 3, maxChars: 30 });
  assert.ok(ch.every((c) => !/^(с|на)$/.test(c.at(-1).text) || c === ch.at(-1)), 'предлог не в конце экранчика');
  const ass = text.buildAss({ words, hook: { text: 'Вид на Каабу 🕋', start: 0, end: 2 }, captions: [{ text: '50 м {до} Харама', start: 1, end: 2 }], outro: { text: 'Пишите | в Direct', start: 2.5, end: 3 }, style: { highlight: '#FF0000' } });
  assert.match(ass, /Style: Hook,Montserrat ExtraBold/);
  assert.match(ass, /Hook,,0,0,0,,\{\\fad\(150,250\)\}ВИД НА КААБУ$/m, 'эмодзи убраны, заглавные');
  assert.match(ass, /\{\\c&H000000FF\}МЕЧТАЕТЕ/, 'текущее слово — цветом подсветки');
  assert.match(ass, /50 м \(до\) Харама/, 'фигурные скобки не ломают субтитры');
  assert.match(ass, /Пишите\\Nв Direct/);
  assert.equal(text.assColor('#112233', 0), '&H00332211');
});

// ======================= раскладка и звук =======================
test('раскладка: сцена длится, пока звучит её фраза; сцена без голоса — заданные секунды', () => {
  const words = [
    { text: 'А', part: 0, start: 0.3, end: 0.8 }, { text: 'Б', part: 0, start: 0.9, end: 1.6 },
    { text: 'В', part: 2, start: 2.0, end: 2.6 }, { text: 'Г', part: 3, start: 3.0, end: 3.5 },
  ];
  const tl = render.buildTimeline([{ asset: 1 }, { asset: 2, seconds: 2 }, { asset: 3 }, { asset: 4 }], words, 4, { outroSec: 2 });
  const [s0, s1, s2, s3] = tl.scenes;
  assert.ok(s0.voice.from <= 0.3 && Math.abs(s0.voice.to - 2.05) < 1e-6, 'после фразы — небольшой хвост');
  assert.equal(s1.voice, null); assert.equal(s1.dur, 2);
  assert.equal(s2.voice.to, s3.voice.from, 'соседние фразы — без разрыва в голосе');
  assert.ok(Math.abs(s3.dur - (Math.max(1.2, s3.voice.to - s3.voice.from) + 2)) < 1e-6, 'концовка добавлена к последней сцене (сцена не короче 1,2 с)');
  assert.ok(Math.abs(tl.total - tl.scenes.reduce((s, x) => s + x.dur, 0)) < 1e-9);
  const w0 = tl.words.find((w) => w.text === 'В');
  assert.ok(Math.abs(w0.start - (s2.start + 2.0 - s2.voice.from)) < 1e-9, 'время слов — по ролику');
});

test('сведение: голос на своём месте, фон под голосом приглушён', () => {
  const rate = 8000;
  const voice = { rate, ch: [new Float32Array(rate * 2).fill(0.5)] };
  const orig = { rate, ch: [new Float32Array(rate * 4).fill(0.2), new Float32Array(rate * 4).fill(0.2)] };
  const out = path.join(DIR, 'mix.wav');
  render.mixAudio({ T: 4, orig, voice, voiced: [{ start: 1, voice: { from: 0, to: 1 } }], origVol: 1, rate, out });
  const m = render.readWav(out);
  assert.ok(Math.abs(m.ch[0][Math.round(0.3 * rate)] - 0.2) < 0.02, 'до голоса — фон как есть');
  const mid = m.ch[0][Math.round(1.5 * rate)];
  assert.ok(mid > 0.5 && mid < 0.62, `под голосом фон тише: ${mid}`);
  assert.ok(Math.abs(m.ch[0][Math.round(3.5 * rate)] - 0.2) < 0.03, 'после — фон вернулся');
});

test('сценарий ИИ: неверные номера материалов отброшены, хэштеги в порядке, теги убраны, если голос их не понимает', () => {
  const p = plan.normalizePlan({ title: 'Т', hook: 'Х', scenes: [{ asset: 1, say: '[warmly] Привет', motion: 'spin' }, { asset: 9, say: 'нет' }], hashtags: ['умра', '#мекка', 'отель мекка'], caption: 'Текст', cover: 5, questions: [] }, 2, false);
  assert.equal(p.scenes.length, 1);
  assert.equal(p.scenes[0].say, 'Привет');
  assert.equal(p.scenes[0].motion, 'zoom_in');
  assert.deepEqual(p.hashtags, ['#умра', '#мекка', '#отельмекка']);
  assert.equal(p.cover, 0);
  assert.equal(plan.fullCaption('Текст', p.hashtags), 'Текст\n\n#умра #мекка #отельмекка');
});

test('расписание: ближайшее свободное время по часовому поясу, не больше N в день', () => {
  patchConfig({ studio: { publish: { times: '10:00, 19:00', maxPerDay: 1 } } });
  const now = Date.UTC(2026, 11, 1, 8, 0); // 11:00 по Мекке
  const at = studio.nextSlot(now);
  assert.equal(new Date(at).toISOString(), '2026-12-01T16:00:00.000Z', '19:00 по Мекке');
  db.insert('studio_projects', { status: 'queued', scheduled_at: at, created_at: now });
  const next = studio.nextSlot(now);
  assert.equal(new Date(next).toISOString(), '2026-12-02T07:00:00.000Z', 'день занят — завтра в 10:00');
  db.run("DELETE FROM studio_projects WHERE status = 'queued'");
  patchConfig({ studio: { publish: { maxPerDay: 2 } } });
});

// ======================= ElevenLabs (подменён) =======================
test('ElevenLabs: модель с русским, настройки голоса, теги для v3, метки времени → субтитры', { skip: !HAS_FF && 'нет ffmpeg' }, async () => {
  const wav = path.join(DIR, 'el.wav');
  await ff.runFf(['-y', '-f', 'lavfi', '-i', 'sine=f=220:d=1.5', '-ac', '1', wav]);
  const audio = fs.readFileSync(wav).toString('base64');
  const calls = [];
  fetchMock = async (url, opts) => {
    if (!url.startsWith('https://api.elevenlabs.io')) return null;
    calls.push({ url, body: opts?.body ? JSON.parse(opts.body) : null, key: opts?.headers?.['xi-api-key'] });
    if (url.endsWith('/v1/models')) return json([{ model_id: 'eleven_v3', name: 'Eleven v3', can_do_text_to_speech: true, languages: [{ language_id: 'ru' }] }, { model_id: 'eleven_multilingual_v2', can_do_text_to_speech: true, languages: [{ language_id: 'ru' }] }]);
    if (url.includes('/with-timestamps')) {
      const t = JSON.parse(opts.body).text;
      const chars = [...t];
      return json({ audio_base64: audio, alignment: { characters: chars, character_start_times_seconds: chars.map((_, i) => i * 0.05), character_end_times_seconds: chars.map((_, i) => i * 0.05 + 0.05) } });
    }
    return json({ detail: { message: 'unexpected' } }, 500);
  };
  try {
    const r = await tts.synthesize(['[warmly] Привет, мир.'], path.join(DIR, 'eltest'), { provider: 'elevenlabs', elevenlabs: { apiKey: 'k-el', voiceId: 'v1', voiceName: 'Аиша', stability: 0.3, speed: 1.5, tags: true } });
    const req = calls.find((c) => c.url.includes('/with-timestamps'));
    assert.equal(req.key, 'k-el');
    assert.equal(req.body.model_id, 'eleven_v3', 'выбрана лучшая модель с русским');
    assert.equal(req.body.text, '[warmly] Привет, мир.', 'теги интонации оставлены');
    assert.equal(req.body.voice_settings.speed, 1.2, 'скорость в пределах 0,7–1,2');
    assert.equal(req.body.voice_settings.stability, 0.5, 'для v3 стабильность — 0 / 0,5 / 1');
    assert.equal(req.body.language_code, 'ru');
    assert.equal(r.timed, true);
    assert.deepEqual(r.words.map((w) => w.text), ['Привет,', 'мир.']);
    assert.ok(Math.abs(r.words[0].start - 9 * 0.05) < 1e-6, 'время слова — из меток ElevenLabs');
    assert.equal(r.voice, 'Аиша');
    assert.ok(fs.existsSync(r.file));
  } finally { fetchMock = null; }
});

test('ElevenLabs v4: свой адрес «диалога», иначе модель не отвечает', { skip: !HAS_FF && 'нет ffmpeg' }, async () => {
  const wav = path.join(DIR, 'el4.wav'), calls = [];
  await ff.runFf(['-y', '-f', 'lavfi', '-i', 'sine=f=220:d=1.5', '-ac', '1', wav]);
  fetchMock = async (url, opts) => {
    if (!url.startsWith('https://api.elevenlabs.io')) return null;
    calls.push({ url, body: JSON.parse(opts.body) });
    const chars = [...JSON.parse(opts.body).inputs[0].text];
    return json({ audio_base64: fs.readFileSync(wav).toString('base64'), alignment: { characters: chars, character_start_times_seconds: chars.map((_, i) => i * 0.05), character_end_times_seconds: chars.map((_, i) => i * 0.05 + 0.05) } });
  };
  try {
    const r = await tts.synthesize(['Привет, мир.'], path.join(DIR, 'el4test'), { provider: 'elevenlabs', elevenlabs: { apiKey: 'k-el', voiceId: 'v1', model: 'eleven_v4' } });
    assert.match(calls[0].url, /\/v1\/text-to-dialogue\/with-timestamps/);
    assert.deepEqual(calls[0].body.inputs, [{ text: 'Привет, мир.', voice_id: 'v1' }]);
    assert.equal(r.timed, true);
  } finally { fetchMock = null; }
});

test('Gemini: запрос и ответ, интонация отдельно от текста, лимиты, запасная модель, без ключа', { skip: !HAS_FF && 'нет ffmpeg' }, async () => {
  const wav = path.join(DIR, 'gem.wav'), calls = [];
  await ff.runFf(['-y', '-f', 'lavfi', '-i', 'sine=f=220:d=2', '-ac', '1', wav]);
  const sound = () => json({ steps: [{ type: 'thought' }, { type: 'model_output', content: [{ type: 'audio', mime_type: 'audio/wav', data: fs.readFileSync(wav).toString('base64') }] }] });
  // распознаватель слышит почти то же: «иди» вместо «идём», а времена — настоящие
  const hw = (text, a, b) => ({ type: 'word_info', text, start_offset: `${a}s`, end_offset: `${b}s` });
  const heard = { steps: [{ type: 'model_output', content: [{ type: 'text', text: '…', annotations: [hw('Привет', 0.1, 0.5), hw('мир', 0.6, 0.9), hw('идем', 1.4, 1.6), hw('в', 1.62, 1.7), hw('Харам', 1.72, 1.98)] }] }] };
  let answers = [sound];
  fetchMock = async (url, opts) => {
    if (!url.startsWith('https://generativelanguage.googleapis.com')) return null;
    const body = JSON.parse(opts.body);
    if (body.model === 'gemini-transcribe-1') return json(heard);
    calls.push({ url, key: opts.headers['x-goog-api-key'], body });
    return (answers.length > 1 ? answers.shift() : answers[0])();
  };
  const go = () => tts.synthesize(['Привет, мир.', '[pause] Идём в Харам.'], path.join(DIR, 'gemtest'), { provider: 'gemini', tone: 'Спокойно', gemini: { voice: 'Kore' } });
  const limit = (message) => () => json({ error: { message } }, 429);
  tts.setVoiceWait(0);
  const before = config().ai;
  try {
    patchConfig({ ai: { list: [] } });
    await assert.rejects(go(), (e) => e.code === 'voice_key' && /Подключения/.test(e.message));
    assert.equal(calls.length, 0, 'без ключа никуда не ходим');
    patchConfig({ ai: { list: [{ id: 'g', type: 'gemini', name: 'Gemini', apiKey: 'TEST-KEY', enabled: true }] } });
    const r = await go(), c = calls[0], part = c.body.input[0].content[0];
    assert.equal(c.key, 'TEST-KEY'); assert.ok(!c.url.includes('TEST-KEY'), 'ключ не в адресе');
    assert.equal(c.body.store, false, 'просим не хранить');
    assert.equal(part.text, 'Привет, мир. <short pause> Идём в Харам.');
    assert.match(part.annotations[0].style, /Спокойно/);
    assert.equal(c.body.generation_config.speech_config[0].voice, 'Kore');
    assert.equal(r.voice, 'Kore'); assert.equal(r.provider, 'gemini');
    assert.deepEqual(r.words.map((w) => w.text), ['Привет,', 'мир.', 'Идём', 'в', 'Харам.']);
    assert.deepEqual(r.words.map((w) => w.start), [0.1, 0.6, 1.4, 1.62, 1.72], 'время — то, что услышал распознаватель, а слова — наши');
    assert.equal(r.timed, true);
    // лимит на день: повторять бесполезно
    calls.length = 0; answers = [limit('Quota exceeded: requests per day')];
    await assert.rejects(go(), (e) => e.code === 'voice_day' && /завтра/.test(e.message));
    assert.equal(calls.length, 1);
    // просят подождать: ждём и повторяем сами
    calls.length = 0; answers = [limit('Please retry in 12.5s'), sound];
    assert.equal((await go()).provider, 'gemini'); assert.equal(calls.length, 2);
    calls.length = 0; answers = [limit('Please retry in 12.5s')];
    await assert.rejects(go(), (e) => e.code === 'voice_wait'); assert.equal(calls.length, 3);
    // модели больше нет — тот же голос у запасной
    calls.length = 0; answers = [() => json({ error: { message: 'model not found' } }, 404), sound];
    assert.match((await go()).model, /lite/); assert.equal(calls[1].body.generation_config.speech_config[0].voice, 'Kore');
    calls.length = 0; answers = [() => json({ error: { message: 'API key not valid: TEST-KEY' } }, 400)];
    await assert.rejects(go(), (e) => e.code === 'voice_key' && !/TEST-KEY/.test(e.message));
    assert.ok(db.get("SELECT COUNT(*) c FROM ai_calls WHERE purpose = 'tts'").c >= 8, 'расход виден в панели');
    // пробы голосов: шесть, второй раз не записываем
    calls.length = 0; answers = [sound];
    const got = [], list = await tts.makeVoiceSamples((v) => got.push(v.id));
    assert.equal(list.length, 6); assert.equal(got.length, 6); assert.equal(calls.length, 6);
    assert.equal(list.filter((v) => v.sex === 'f').length, 3);
    assert.ok(list.every((v) => fs.existsSync(v.file)));
    await tts.makeVoiceSamples(); assert.equal(calls.length, 6);
  } finally { fetchMock = null; tts.setVoiceWait(1); patchConfig({ ai: before }); }
});

// ======================= монтаж целиком =======================
async function makeMedia() {
  const dir = path.join(DIR, 'src');
  fs.mkdirSync(dir, { recursive: true });
  const v = path.join(dir, 'clip.mp4'), ph = path.join(dir, 'photo.jpg');
  await ff.runFf(['-y', '-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=30:d=3', '-f', 'lavfi', '-i', 'sine=f=330:d=3', '-c:v', 'libx264', '-preset', 'ultrafast', '-c:a', 'aac', '-shortest', v]);
  await ff.runFf(['-y', '-f', 'lavfi', '-i', 'testsrc=s=600x800', '-frames:v', '1', ph]);
  return { v, ph };
}
const PLAN = (o = {}) => ({ title: 'Swissôtel: вид на Каабу', idea: 'Показать вид из номера', hook: 'Вид на Каабу из номера',
  scenes: [{ asset: 2, from: null, to: null, seconds: null, say: 'Мечтаете о виде на Каабу?', text: null, motion: 'zoom_in', keep_sound: false },
    { asset: 1, from: 0.5, to: 2.5, seconds: null, say: 'Пятьдесят метров до Харама.', text: '50 м до Харама', motion: 'none', keep_sound: true }],
  outro: 'Пишите в Direct', caption: 'Отель у Харама 🕋', hashtags: ['#умра'], cover: 1, questions: [], ...o });

function mockVoice() {
  tts.setMockTts(async (t, outBase) => {
    const prepared = t.ttsByTags('drop');
    const file = outBase + '.src.wav';
    await ff.runFf(['-y', '-f', 'lavfi', '-i', `sine=f=200:d=${(prepared.words.length * 0.35 + 0.4).toFixed(2)}`, '-ac', '1', file]);
    return { file, prepared, alignment: null, model: 'mock', chars: prepared.ttsText.length };
  });
}

test('ролик целиком: сценарий ИИ → озвучка → монтаж → готов; правка пересобирает с учётом слов владельца', { skip: !HAS_FF && 'нет ffmpeg' }, async () => {
  saveHotel({ name: 'Swissotel Makkah', city: 'makkah', stars: 5, prices: 'от 1450 SAR', prices_until: '2099-01-01' });
  const { v, ph } = await makeMedia();
  const ai = [];
  setMockAi(async (o) => { ai.push(o); return { ok: true, data: PLAN(o.prompt.includes('ИЗМЕНИТЬ') ? { title: 'Короче', scenes: [PLAN().scenes[0]] } : {}) }; });
  mockVoice();
  const events = [];
  const off = studio.onStudioEvent((e) => events.push(e.type));
  let p = studio.createProject({ prompt: 'Ролик про Swissôtel, вид на Каабу', via: 'panel' });
  p = await studio.addAsset(p.id, v, { name: 'clip.mp4', move: false });
  p = await studio.addAsset(p.id, ph, { name: 'photo.jpg', move: false, note: 'вид из номера' });
  assert.equal(p.assets[0].kind, 'video'); assert.equal(p.assets[0].hasAudio, true); assert.equal(p.assets[1].kind, 'image');
  p = await studio.buildProject(p.id);
  assert.equal(p.status, 'ready', p.error);
  assert.equal(ai[0].images.length, 2, 'ИИ видит лист кадров видео и фото');
  assert.match(ai[0].prompt, /Материал 1: видео 0:03, горизонтальное, со звуком/);
  assert.match(ai[0].prompt, /подпись владельца: «вид из номера»/);
  assert.match(ai[0].system, /Swissotel Makkah/, 'ИИ знает карточки отелей');
  assert.match(ai[0].system, /Не используй квадратные скобки/, 'голос компьютера не понимает тегов');
  const info = await ff.probe(p.video);
  assert.equal(info.kind, 'video'); assert.equal(info.width, 270); assert.equal(info.height, 480);
  assert.ok(info.duration > 3 && info.duration < 9, `длина ${info.duration}`);
  assert.ok(fs.existsSync(p.cover));
  assert.equal(p.caption, 'Отель у Харама 🕋\n\n#умра');
  assert.ok(events.includes('progress') && events.includes('ready'));
  // правка
  const first = p.video;
  p = await studio.buildProject(p.id, { feedback: 'короче, только фото' });
  assert.equal(p.status, 'ready');
  assert.match(ai[1].prompt, /ПРОШЛАЯ ВЕРСИЯ СЦЕНАРИЯ[\s\S]*ВЛАДЕЛЕЦ ПРОСИТ ИЗМЕНИТЬ:\nкороче, только фото/);
  assert.equal(p.title, 'Короче');
  assert.equal(p.result.version, 2);
  assert.ok(!fs.existsSync(first), 'старая версия удалена');
  off();
});

// ======================= Telegram-бот и публикация =======================
test('Telegram-бот Студии: материалы → задание → «Собрать» → ролик с кнопками → в очередь → публикация в Instagram', { skip: !HAS_FF && 'нет ffmpeg' }, async () => {
  const { v, ph } = await makeMedia();
  setMockAi(async () => ({ ok: true, data: PLAN() }));
  mockVoice();
  const tg = [];
  let mid = 500;
  const files = { 'photos/a.jpg': fs.readFileSync(ph), 'videos/b.mp4': fs.readFileSync(v) };
  bot.setStudioTelegramApi(async (method, params) => {
    tg.push({ method, params });
    if (method === 'getMe') return { id: 2, username: 'studio_test_bot' };
    if (method === 'getUpdates') { await sleep(30); return []; }
    if (method === 'getFile') return { file_path: params.file_id === 'PH' ? 'photos/a.jpg' : 'videos/b.mp4' };
    if (method === 'download') return files[params.file_path];
    if (/^send/.test(method)) return { message_id: mid++ };
    return true;
  });
  await bot.syncStudioBot();
  const OWNER = 4242;
  const msg = (o) => ({ update_id: mid++, message: { message_id: mid++, chat: { id: OWNER, type: 'private' }, from: { first_name: 'Хасан' }, ...o } });
  await bot.handleStudioUpdate({ update_id: 1, message: { message_id: 1, chat: { id: 999, type: 'private' }, text: '/start wrong' } });
  assert.equal(config().studio.telegram.ownerChatId, '', 'чужой код не подходит');
  await bot.handleStudioUpdate(msg({ text: '/start st123' }));
  assert.equal(config().studio.telegram.ownerChatId, String(OWNER));
  await bot.handleStudioUpdate(msg({ photo: [{ file_id: 'PH', file_size: 1000 }], caption: 'Ролик про вид на Каабу' }));
  await bot.handleStudioUpdate(msg({ video: { file_id: 'VD', file_size: 5000, file_name: 'b.mp4' } }));
  await bot.handleStudioUpdate(msg({ text: 'Акцент на семьи' }));
  await bot.handleStudioUpdate(msg({ video: { file_id: 'BIG', file_size: 30 * 1024 * 1024 } }));
  assert.match(tg.filter((c) => c.method === 'sendMessage').at(-1).params.text, /больше 20 МБ/);
  const draft = studio.currentDraft('telegram');
  assert.equal(draft.assets.length, 2);
  assert.equal(draft.prompt, 'Ролик про вид на Каабу');
  assert.deepEqual(draft.notes, ['Акцент на семьи']);
  // посторонний не управляет
  await bot.handleStudioUpdate({ update_id: 3, message: { message_id: 3, chat: { id: 999, type: 'private' }, photo: [{ file_id: 'PH' }] } });
  assert.equal(studio.currentDraft('telegram').assets.length, 2);
  // «Собрать»
  await bot.handleStudioUpdate({ update_id: mid++, callback_query: { id: 'c1', data: `b:${draft.id}`, from: { id: OWNER }, message: { message_id: 10, chat: { id: OWNER } } } });
  const video = await until(() => tg.find((c) => c.method === 'sendVideo'));
  assert.ok(video, 'ролик пришёл в Telegram');
  const buttons = JSON.stringify(video.params.buttons);
  for (const b of ['Опубликовать', 'В очередь', 'Изменить', 'Голос', 'Текст поста']) assert.ok(buttons.includes(b), b);
  assert.ok(tg.some((c) => c.method === 'editMessageText' || (c.method === 'sendMessage' && /⏳/.test(c.params.text))), 'видно, что делается');
  // в очередь
  await bot.handleStudioUpdate({ update_id: mid++, callback_query: { id: 'c2', data: `q:${draft.id}`, from: { id: OWNER }, message: { message_id: 11, chat: { id: OWNER } } } });
  assert.equal(studio.getProject(draft.id).status, 'queued');
  // публикация: Instagram (подменён) забирает видео по секретной ссылке
  patchConfig({ panel: { publicUrl: `http://127.0.0.1:${port}` }, channels: { instagram: { token: 'IGT', igUserId: '1784' } } });
  const igCalls = [];
  let fetchedBytes = 0, wrongToken = 0;
  fetchMock = async (url, opts) => {
    if (!url.startsWith('https://graph.instagram.com')) return null;
    const body = new URLSearchParams(opts?.body || '');
    igCalls.push({ url, body: Object.fromEntries(body) });
    if (url.endsWith('/1784/media') && opts.method === 'POST') {
      const r = await realFetch(body.get('video_url'));
      fetchedBytes = (await r.arrayBuffer()).byteLength;
      wrongToken = (await realFetch(body.get('video_url').replace(/v\/[a-f0-9]+/, 'v/' + '0'.repeat(36)))).status;
      return json({ id: 'C1' });
    }
    if (url.includes('/C1?')) return json({ status_code: 'FINISHED' });
    if (url.endsWith('/1784/media_publish')) return json({ id: 'M1' });
    if (url.includes('/M1?')) return json({ permalink: 'https://www.instagram.com/reel/abc/' });
    return json({ error: { message: 'unexpected' } }, 400);
  };
  try {
    await bot.handleStudioUpdate({ update_id: mid++, callback_query: { id: 'c3', data: `p:${draft.id}`, from: { id: OWNER }, message: { message_id: 12, chat: { id: OWNER } } } });
    const done = await until(() => studio.getProject(draft.id).status === 'published' && studio.getProject(draft.id));
    assert.equal(done.permalink, 'https://www.instagram.com/reel/abc/');
    const create = igCalls.find((c) => c.url.endsWith('/media'));
    assert.equal(create.body.media_type, 'REELS');
    assert.match(create.body.caption, /Отель у Харама/);
    assert.equal(create.body.is_ai_generated, 'true');
    assert.equal(fetchedBytes, fs.statSync(done.video).size, 'Instagram скачал ролик целиком');
    assert.equal(wrongToken, 404, 'чужая ссылка не работает');
    assert.equal((await realFetch(create.body.video_url)).status, 404, 'после публикации ссылка закрыта');
    await until(() => tg.some((c) => c.method === 'sendMessage' && /Опубликовано/.test(c.params.text)));
  } finally { fetchMock = null; }
});

test('монтаж на сервере уступает боту: самый низкий приоритет', async () => {
  const { ffCommand } = await import('../src/studio/ffmpeg.mjs');
  assert.deepEqual(ffCommand('/x/ffmpeg', 'darwin'), ['/x/ffmpeg', []]);
  if (process.platform === 'linux') assert.deepEqual(ffCommand('/x/ffmpeg'), ['/usr/bin/nice', ['-n', '19', '/x/ffmpeg']]);
});
