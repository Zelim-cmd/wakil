// Ручной редактор ролика: счёт времени и кадра, голос из записей, сохранение правки и сборка ровно по ней.
// Монтирует настоящий ffmpeg в уменьшенном размере; ИИ, голос и Telegram подменены. Данные выдуманные.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-edit-'));
process.env.WAKIL_DATA = DIR;
const { loadConfig, patchConfig, paths } = await import('../src/config.mjs');
const db = await import('../src/db.mjs');
const { setMockAi } = await import('../src/ai/providers.mjs');
const { runFf, probe, ffmpegStatus } = await import('../src/studio/ffmpeg.mjs');
const studio = await import('../src/studio/index.mjs');
const edit = await import('../src/studio/edit.mjs');
const cp = await import('../src/studio/channelplan.mjs');
const tts = await import('../src/studio/tts.mjs');
const { matchWords, setMockHeard } = await import('../src/studio/align.mjs');
const { studioRoutes } = await import('../src/studio/web.mjs');
await import('../src/tgchannel/reels.mjs');
const M = await import('../web/reelmath.mjs');

const FF = ffmpegStatus().ready, needFf = { skip: FF ? false : 'нет ffmpeg' }, files = {}, sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let spoken = [], aiCalls = 0;
const near = (a, b, d = 0.02, text = '') => assert.ok(Math.abs(a - b) <= d, `${text} ${a} ≈ ${b}`);
/** Запись голоса: каждое слово 0,4 с. */
const rec = (text, part = 0) => { const words = text.split(' ').map((t, i) => ({ text: t, part, start: 0.2 + i * 0.4, end: 0.5 + i * 0.4 })); return { words, duration: 0.4 + words.length * 0.4 }; };

before(async () => {
  loadConfig(); db.openDb(paths.db);
  patchConfig({ studio: { enabled: true, publish: { mode: 'approve' }, video: { outroText: '' } }, tgChannel: { title: 'Пробный канал' } });
  studio.setRenderScale(0.25);
  setMockAi(async () => { aiCalls++; return { ok: false, error: 'ИИ здесь не нужен' }; });
  tts.setMockTts(async (t, outBase) => {
    const prepared = t.ttsByTags('drop'), file = `${outBase}.src.wav`;
    spoken.push(prepared.ttsText);
    await runFf(['-y', '-f', 'lavfi', '-i', `sine=f=200:d=${(prepared.words.length * 0.3 + 0.4).toFixed(2)}`, '-ac', '1', file]);
    return { file, prepared, alignment: null, model: 'mock', chars: prepared.ttsText.length };
  });
  if (!FF) return;
  files.red = path.join(DIR, 'red.mp4'); files.blue = path.join(DIR, 'blue.jpg'); files.green = path.join(DIR, 'green.jpg');
  await Promise.all([
    runFf(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:s=180x320:r=30:d=6', '-f', 'lavfi', '-i', 'sine=f=330:d=6', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', files.red]),
    runFf(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=blue:s=270x480', '-frames:v', '1', files.blue]),
    runFf(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=green:s=640x360', '-frames:v', '1', files.green]),
  ]);
});
after(async () => { await studio.inLine(async () => {}); db.closeDb(); fs.rmSync(DIR, { recursive: true, force: true }); });
beforeEach(() => { spoken = []; aiCalls = 0; });

// ---------- счёт без монтажа ----------
test('время слов: наши слова, услышанное время; пропущенное диктором названо', () => {
  const words = 'Отель стоит рядом с мечетью'.split(' ').map((text) => ({ text, part: 0 })), heard = [['отель', 0.5, 0.9], ['стоит', 1, 1.3], ['рядам', 1.4, 1.8], ['с', 1.9, 2], ['мечетью', 2.1, 2.8]].map(([text, start, end]) => ({ text, start, end }));
  const m = matchWords(words, heard, 3);
  assert.deepEqual(m.words.map((w) => w.text), words.map((w) => w.text), 'слова как в тексте, а не как услышаны');
  near(m.words[0].start, 0.5); near(m.words[4].start, 2.1); near(m.words[2].start, 1.4, 0.15);
  const long = 'Отель стоит рядом с мечетью цена четыре тысячи риалов за ночь'.split(' ').map((text) => ({ text, part: 0 }));
  assert.match(matchWords(long, heard, 3).lost, /цена четыре тысячи риалов/);
});
test('голос из записей: фразы меняются местами, режутся и склеиваются, диктор второй раз не нужен', () => {
  const bank = [rec('Это вход в отель. Здесь холл, диваны, чай. Дорога ровная.')];
  const swap = M.composeVoice(bank, ['Дорога ровная.', 'Это вход в отель.']);
  assert.deepEqual(swap.missing, []); assert.equal(swap.cuts.length, 2);
  assert.ok(swap.cuts[0].from > swap.cuts[1].from && swap.cuts[0].at < swap.cuts[1].at);
  const whole = M.composeVoice(bank, ['Это вход', 'в отель. Здесь холл, диваны, чай. Дорога ровная.']);
  near(whole.cuts[0].to, whole.cuts[1].from, 1e-9, 'соседние куски — без щели'); near(whole.cuts[1].at, whole.cuts[0].to - whole.cuts[0].from, 1e-9);
  assert.deepEqual(M.composeVoice(bank, ['Здесь холл, чай. Дорога ровная.']).missing, [], 'убрали слово между запятыми — вырезаем');
  const fresh = M.composeVoice(bank, ['Это вход в отель.', 'Совсем новая фраза.']);
  assert.deepEqual(fresh.missing, [1]); assert.ok(fresh.words.filter((w) => w.part === 1).every((w) => w.guess));
});
test('кадр держится после слов; переход не съедает короткий кадр', () => {
  const v = M.composeVoice([rec('Вот башня. Идём дальше.')], ['Вот башня.', 'Идём дальше.']), plain = M.buildTimeline([{}, {}], v.words, v.duration), held = M.buildTimeline([{ hold: 1.5 }, {}], v.words, v.duration);
  near(held.scenes[0].dur - plain.scenes[0].dur, 1.5); near(held.words[2].start - plain.words[2].start, 1.5, 0.02, 'следующие слова ждут');
  near(held.words[0].start, plain.words[0].start);
  const j = M.joinsOf([{}, { enter: { kind: 'circle', sec: 1.5 } }, { enter: { kind: 'cut' } }, {}], [3, 0.5, 2, 2], { transition: 'fade', transitionSec: 0.35 });
  assert.deepEqual(j.map((x) => x.kind), ['cut', 'circle', 'cut', 'fade']); assert.ok(j[1].sec <= 0.45); assert.equal(j[2].sec, 0);
});
test('субтитры: свой текст встаёт на время слов, пустой — на кадре тихо', () => {
  const v = M.composeVoice([rec('Отель стоит в пяти минутах. Вход справа.')], ['Отель стоит в пяти минутах.', 'Вход справа.']);
  const own = M.subtitleWords(v.words, [{ sub: 'Отель стоит в 5 минутах' }, { sub: '' }]);
  assert.deepEqual(own.map((w) => w.text), ['Отель', 'стоит', 'в', '5', 'минутах']); near(own[4].start, v.words[4].start); near(own[3].start, v.words[3].start);
  assert.equal(M.subtitleWords(v.words, [{}, {}]).length, 7);
});
test('камера: во весь экран без полей, целиком — без обрезки; медленное видео не кончается раньше кадра', () => {
  const wide = { kind: 'image', width: 1600, height: 900 }, full = M.sizeOf(wide).full, box = (z, s = {}) => M.placeOf(wide, M.cameraOf(wide, { zoom: z, motion: 'none', ...s }).from);
  const a = box(full, { x: 1 }); assert.ok(a.left <= 1e-6 && a.left + a.width >= 1 - 1e-6 && a.top <= 1e-6 && a.top + a.height >= 1 - 1e-6, 'даже у самого края полей нет');
  const b = box(1); near(b.width, 1, 1e-6); assert.ok(b.height < 0.4); near(b.top, (1 - b.height) / 2, 1e-6);
  const film = { kind: 'video', duration: 4 };
  assert.deepEqual(M.pieceOf(film, { from: 1, speed: 2 }, 1), { from: 1, len: 2, speed: 2, stuck: 0 });
  assert.equal(M.pieceOf(film, { from: 3.5 }, 2).from, 2, 'до конца не хватает — начинаем раньше');
  assert.ok(M.pieceOf(film, {}, 10).stuck > 1);
});

test('кусок видео не перескакивает на соседний план', async () => {
  const w = await import('../src/studio/watch.mjs'), a = { kind: 'video', duration: 12, seen: { moments: [], shots: [3, 4.5, 4.7, 9] } };
  assert.deepEqual(w.shotsIn(a).map((x) => [x.from, x.to]), [[0, 3], [3, 4.5], [4.7, 9], [9, 12]], 'мелькание короче 0,7 с не считаем');
  assert.deepEqual(w.startOf(1.5, 2.5, a), { from: 0.44, shot: [0, 2.94] }, 'не хватает секунд — начинаем раньше');
  assert.deepEqual(w.startOf(2.8, 1, a), { from: 3.04, shot: [3.04, 4.44] }, 'самый конец плана значит следующий');
  const s = w.startOf(3.5, 4, a), piece = M.pieceOf(a, s, 4);
  assert.deepEqual(s, { from: 3.04, shot: [3.04, 4.44] });
  assert.ok(piece.from + piece.len <= 4.45 && piece.stuck > 1, 'план короткий — картинка стоит, но чужое место не покажем');
  assert.match(w.badPiece({ from: 3.5 }, a, 4), /план длится всего 1,4 с/);
  assert.equal(w.badPiece({ from: 5 }, a, 4), '');
  assert.deepEqual(w.startOf(5, 3, { ...a, seen: { moments: [] } }), { from: 5 }, 'склеек нет — границ нет');
});
test('распознаватель не ответил — в следующий раз слушаем ту же запись, диктора не зовём', needFf, async () => {
  const { speak } = await import('../src/studio/voicebank.mjs'), dir = path.join(DIR, 'bank'), go = (n) => speak({ dir, work: path.join(DIR, `say${n}`), says: ['Это вход в отель.', 'А это уютный холл.'], over: { provider: 'gemini' } });
  const first = await go(1);
  assert.equal(first.timed, false); assert.ok(first.chars > 0);
  setMockHeard(() => 'это вход в отель а это уютный холл'.split(' ').map((text, i) => ({ text, start: 0.1 + i * 0.25, end: 0.3 + i * 0.25 })));
  try {
    const second = await go(2);
    assert.equal(second.chars, 0, 'голос второй раз не тратим'); assert.equal(second.timed, true);
    const d = second.words[1].start - second.words[0].start;
    near(d, 0.25); near(second.words[2].start - second.words[1].start, 0.25);
    setMockHeard(() => assert.fail('время уже известно')); await go(3);
  } finally { setMockHeard(null); }
});

test('число с пробелом в субтитрах не рвётся', () => {
  const show = (t) => M.chunkWords(rec(t).words, { perLine: 3, maxChars: 18 }).map((c) => c.map((w) => w.text).join(' ').replaceAll('\u00a0', '_'));
  assert.deepEqual(show('Большой уютный номер 2 700 риалов.'), ['Большой уютный', 'номер', '2_700 риалов.'], 'цена и риалы вместе');
  assert.deepEqual(show('Всего 1 200 000 риалов'), ['Всего', '1_200_000 риалов']);
  assert.deepEqual(show('В 2027 году 15 минут'), ['В 2027 году', '15 минут']);
});

test('в перечислении у каждой вещи своя фраза', () => {
  const t = 'К услугам гостей ресторан, большая кофейня, супермаркет, парикмахерская, прачечная, зона отдыха с диванами, а также парковка.';
  assert.deepEqual(cp.splitLines(t), ['К услугам гостей ресторан,', 'большая кофейня,', 'супермаркет,', 'парикмахерская,', 'прачечная,', 'зона отдыха с диванами,', 'а также парковка.']);
});

// ---------- чьи слова и что дошло от страницы ----------
test('кадр без слов посреди предложения берёт часть фразы, диктор не замолкает', () => {
  const go = (...list) => cp.fillGaps({ mine: [], scenes: list.map(([asset, say, o]) => ({ asset, say, ...o })) }, true), text = (p) => p.scenes.map((s) => `${s.asset}:${s.say}`);
  const a = go([1, 'парикмахерская, прачечная,'], [2, ''], [3, 'диваны с удобными спинками и большим арабским шатром,'], [4, ''], [5, 'а также парковка.']);
  assert.deepEqual(text(a), ['1:парикмахерская,', '2:прачечная,', '3:диваны с удобными спинками', '4:и большим арабским шатром,', '5:а также парковка.']);
  assert.ok(a.mine.includes('прачечная,'), 'это по-прежнему слова владельца');
  assert.deepEqual(text(go([1, 'Это вход.'], [2, ''], [3, 'Это холл.'])), ['1:Это вход.', '2:', '3:Это холл.'], 'между предложениями пауза уместна');
  assert.deepEqual(text(go([1, 'Здесь'], [2, ''], [3, 'чай.'])), ['1:Здесь', '3:чай.'], 'делить нечего — кадр убран');
  assert.deepEqual(text(go([1, 'Холл, чай, диваны,', { hold: 1 }], [2, ''], [3, ''], [4, 'двор.'])), ['1:Холл,', '2:чай,', '3:диваны,', '4:двор.']);
});
test('ИИ не добавляет чисел; владелец в правке пишет сам — его слова отличаем от слов ИИ', () => {
  assert.deepEqual(cp.inventedIn('Ночь 4000 риалов, 5 минут', ['5 минут пешком', '2 700 риалов']), cp.inventedIn('4000', ['5', '2700']));
  const old = { hook: 'Хук ИИ', mine: ['Отель стоит 2 700 риалов.'], scenes: [{ say: 'Отель стоит 2 700 риалов.', text: 'Подпись ИИ' }, { say: 'Фраза от ИИ про завтрак.' }] };
  const own = edit.ownTexts(old, { hook: 'Хук ИИ', scenes: [{ say: 'Отель стоит', text: 'Подпись ИИ' }, { say: '2 700 риалов. Фраза от ИИ' }, { say: 'про завтрак.', text: 'Моя подпись' }, { say: 'Мои новые слова.' }] });
  assert.ok(own.includes('Отель стоит') && own.includes('Моя подпись') && own.includes('Мои новые слова.'));
  assert.ok(!own.includes('Хук ИИ') && !own.includes('Подпись ИИ') && !own.includes('про завтрак.'));
});
test('правка со страницы: лишнее отброшено, значения в пределах', () => {
  const p = { assets: [{ n: 1, kind: 'video', duration: 6 }, { n: 2, kind: 'image', duration: 0 }], plan: { scenes: [], road: { asset: 1, a: 0, b: 1, minutes: 5 } }, brief: {} };
  const x = edit.cleanPlan(p, { scenes: [{ asset: 1, from: 99, speed: 50, hold: 100, say: ' Раз  два. ', enter: { kind: 'чужой' }, clock: true, evil: 1, volume: 300 }, { asset: 9, say: 'нет такого' }, { asset: 2, seconds: 0, zoom: 99, enter: { kind: 'doors', sec: 9 }, motion: 'rm -rf', sub: '' }], intro: 'чужое', subs: { size: 9999, color: 'url(x)', highlight: '#aabbcc' } });
  assert.equal(x.scenes.length, 2);
  assert.deepEqual([x.scenes[0].from, x.scenes[0].speed, x.scenes[0].hold, x.scenes[0].say, x.scenes[0].enter, x.scenes[0].evil, x.scenes[0].volume], [5.7, 3, 6, 'Раз два.', undefined, undefined, 100]);
  assert.deepEqual([x.scenes[1].seconds, x.scenes[1].zoom, x.scenes[1].enter, x.scenes[1].motion, x.scenes[1].sub], [0.5, 5, { kind: 'doors', sec: 1.5 }, 'zoom_in', '']);
  assert.deepEqual(x.subs, { size: 160, highlight: '#AABBCC' }); assert.equal(x.intro, undefined); assert.deepEqual([x.road.a, x.road.b], [0, 0]); assert.equal(x.manual, true);
  assert.throws(() => edit.cleanPlan(p, { scenes: [{ asset: 9 }] }), /ни одного кадра/);
});

// ---------- весь путь ----------
const routes = [];
studioRoutes((method, p, fn) => routes.push({ method, re: new RegExp(`^${p.replace(/:(\w+)/g, '(?<$1>[^/]+)')}$`), fn }), (code, text) => Object.assign(new Error(text), { code }));
async function api(url, body, method = body === undefined ? 'GET' : 'POST') { const u = new URL(url, 'http://x'); for (const r of routes) { const m = r.method === method && r.re.exec(u.pathname); if (m) return r.fn(u.searchParams, m.groups || {}, body); } throw new Error(`нет адреса ${url}`); }
const until = async (fn, ms = 30000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await fn(); if (v) return v; await sleep(40); } throw new Error('не дождались'); };
const built = (id, v) => until(() => { const p = studio.getProject(id); if (p.status === 'error') throw new Error(p.error); return p.status === 'ready' && p.result.version >= v && !studio.isBuilding(id) && p; });
/** Какой цвет в середине кадра: r, g или b. */
test('картинка замирает на своём плане, а не на первом кадре соседнего', needFf, async () => {
  const { renderReel } = await import('../src/studio/render.mjs'), two = path.join(DIR, 'two.mp4'), out = path.join(DIR, 'held.mp4');
  await runFf(['-v', 'error', '-y', '-f', 'lavfi', '-i', 'color=red:s=180x320:r=30:d=2', '-f', 'lavfi', '-i', 'color=green:s=180x320:r=30:d=2', '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', two]);
  const a = { kind: 'video', file: two, duration: 4, width: 180, height: 320, hasAudio: false, seen: { moments: [], shots: [2] } }, { startOf } = await import('../src/studio/watch.mjs');
  await renderReel({ scenes: [{ asset: 1, say: '', seconds: 4, ...startOf(0.5, 4, a) }], assets: [a], speech: null, hook: '', outro: '', video: {}, subtitles: {}, workDir: path.join(DIR, 'held'), outFile: out, scale: 0.25 });
  assert.deepEqual(await Promise.all([0.5, 2.5, 3.8].map((x) => colorAt(out, x))), ['r', 'r', 'r']);
});
test('ролик для канала сразу влезает в Telegram', async () => {
  const { rateFor } = await import('../src/studio/render.mjs'), mb = (sec) => ((rateFor(sec, 46) + 192) * (sec + 2)) / 8388.608;
  assert.equal(rateFor(20, 46), 10000, 'короткому хватает полного качества');
  for (const sec of [40, 77, 97, 130]) assert.ok(mb(sec) <= 46.1, `${sec} с: ${mb(sec).toFixed(1)} МБ`);
  assert.equal(rateFor(600, 46), 2500);
});
async function colorAt(file, at) { const out = path.join(DIR, `c-${Math.random().toString(36).slice(2)}.rgb`); await runFf(['-v', 'error', '-y', '-ss', at.toFixed(3), '-i', file, '-frames:v', '1', '-vf', 'crop=20:20,scale=1:1', '-pix_fmt', 'rgb24', '-f', 'rawvideo', out]); const [r, g, b] = fs.readFileSync(out); return r > g + 40 && r > b + 40 ? 'r' : b > r + 40 && b > g + 40 ? 'b' : g > r + 20 && g > b + 20 ? 'g' : `${r},${g},${b}`; }
/** Ролик, который уже собрал бот. */
async function ready({ channel = true } = {}) {
  const p = studio.createProject({ prompt: 'проба', via: channel ? 'channel' : 'panel', target: channel ? 'channel' : '' });
  for (const k of ['red', 'blue', 'green']) { const f = path.join(DIR, `${Date.now()}-${k}${path.extname(files[k])}`); fs.copyFileSync(files[k], f); await studio.addAsset(p.id, f, { name: k }); }
  if (channel) { const post = db.insert('tg_posts', { rubric: 'own', hotel_ids: '[]', title: 'Проба', text: 'Проба', rows: '[]', words: '[]', questions: '[]', material: JSON.stringify({ items: [{ kind: 'video', name: 'ролик.mp4', reel: p.id, said: [], shown: [], notes: [] }], notes: [] }), author: '', status: 'pending', created_at: Date.now() }); db.run('UPDATE studio_projects SET post_id = ? WHERE id = ?', post, p.id); }
  studio.setPlan(p.id, { title: 'Проба', hook: 'Проба отеля', idea: '', sound: 'voice', cover: 0, caption: '', hashtags: [], notes: [], questions: [], scenes: [{ asset: 1, from: 0, say: 'Это вход в отель.', text: 'Вход', motion: 'none', keep_sound: true }, { asset: 2, say: 'Это наш номер.', text: null, motion: 'none' }] }, { check: false });
  await studio.buildProject(p.id, { replan: false });
  return built(p.id, 1);
}
test('редактор в ролике канала: правка сохраняется, голос не тратится, ролик собран ровно по ней', needFf, async () => {
  const p = await ready(), v = p.result.version, url = `/api/studio/edit/${p.id}`;
  assert.equal(spoken.length, 1);
  let s = await until(async () => { const x = await api(url); return x.assets.every((a) => a.ready) && x; });
  assert.equal(s.locked, ''); assert.equal(s.channel, true); assert.equal(s.bank.length, 1); assert.equal(s.draft, null); assert.ok(s.assets[0].strip.n > 3 && s.assets[1].view);
  assert.ok(edit.editFile(p.id, path.basename(s.assets[0].view))); assert.ok(edit.editFile(p.id, `voice-${s.bank[0].id}.mp3`)); assert.equal(edit.editFile(p.id, '../../../wakil.db'), '');
  // меняем картинки местами, держим кадр, добавляем немой кадр и переходы
  const [a, b] = s.plan.scenes, plan = { ...s.plan, intro: 'none', scenes: [{ ...a, asset: 2, hold: 1 }, { ...b, asset: 1, from: 2, enter: { kind: 'cut' } }, { asset: 3, seconds: 2, say: '', zoom: 3, motion: 'none', enter: { kind: 'circle', sec: 0.6 } }] };
  assert.equal((await api(`${url}/draft`, { plan, version: v })).ok, true);
  s = await api(url); assert.equal(s.draft.scenes.length, 3); assert.equal(studio.getProject(p.id).plan.scenes.length, 2, 'до сборки ролик прежний');
  await assert.rejects(async () => api(`${url}/draft`, { plan, version: v + 5 }), /пересобрали/);
  await api(`${url}/build`, { plan, version: v });
  await assert.rejects(async () => api(`${url}/build`, { plan, version: v }), /собирается/);
  const q = await built(p.id, v + 1);
  assert.equal(spoken.length, 1, 'слова те же — диктор не нужен'); assert.equal(aiCalls, 0, 'ИИ в правке не участвует'); assert.equal(q.result.manual, true); assert.equal(q.brief.draft, null); assert.equal(q.brief.past.length, 1);
  // на экране то, что посчитал редактор
  const voice = M.composeVoice(s.bank, plan.scenes.map((x) => x.say)), tl = M.buildTimeline(q.plan.scenes, voice.words, voice.duration, { outroSec: 0.4 }), info = await probe(q.video);
  near(info.duration, tl.total, 0.07, 'длина'); near(q.result.duration, tl.total, 0.07);
  const cut = tl.scenes[1].start, end = tl.scenes[2].start;
  assert.deepEqual(await Promise.all([cut - 0.1, cut + 0.1, end - 0.5, end + 0.5].map((x) => colorAt(q.video, x))), ['b', 'r', 'r', 'g'], 'кадры сменились вовремя');
  // прошлая версия открывается как черновик
  s = await api(url); assert.equal(s.past.length, 1); assert.equal(s.past[0].by, 'ai');
  assert.equal((await api(`${url}/past`, { at: s.past[0].at })).plan.scenes[0].asset, 1);
  assert.throws(() => edit.pastPlan(p.id, 1), /уже нет/);
});
test('новые слова диктор читает отдельно; обложка видна до сборки; новый материал добавляется', needFf, async () => {
  const p = await ready(), v = p.result.version, url = `/api/studio/edit/${p.id}`;
  let s = await api(url);
  const plan = { ...s.plan, hook: 'Новый заголовок', scenes: [s.plan.scenes[0], { ...s.plan.scenes[1], say: 'Это люкс с видом.' }] };
  assert.deepEqual(M.composeVoice(s.bank, plan.scenes.map((x) => x.say)).missing, [1]);
  const { bank } = await api(`${url}/say`, { says: ['Это люкс с видом.'], version: v });
  assert.deepEqual(spoken.slice(1), ['Это люкс с видом.']); assert.deepEqual(M.composeVoice(bank, plan.scenes.map((x) => x.say)).missing, []);
  const c = await api(`${url}/cover`, { plan }); assert.ok(edit.editFile(p.id, path.basename(c.url))); assert.equal(studio.getProject(p.id).plan.hook, 'Проба отеля');
  const up = await api(`${url}/upload?name=${encodeURIComponent('ещё.jpg')}`, Readable.from([fs.readFileSync(files.green)])); assert.equal(up.assets.length, 4);
  await api(`${url}/build`, { plan, version: v }); const q = await built(p.id, v + 1);
  assert.equal(spoken.length, 2, 'при сборке заново не читали'); assert.equal(q.plan.hook, 'Новый заголовок');
  await assert.rejects(async () => api(`${url}/say`, { says: ['[pause]'], version: q.result.version }), /Нет слов/);
});
test('редактор у ролика Instagram: субтитры и переходы свои, обложка — кадр', needFf, async () => {
  const p = await ready({ channel: false }), url = `/api/studio/edit/${p.id}`, s = await api(url), v = s.version;
  assert.equal(s.channel, false); assert.deepEqual(s.notes, []);
  await assert.rejects(async () => api(`${url}/cover`, { plan: s.plan }), /Instagram/);
  await api(`${url}/build`, { plan: { ...s.plan, subs: { enabled: false }, scenes: s.plan.scenes.map((x) => ({ ...x, enter: { kind: 'slide', sec: 0.5 } })) }, version: v });
  const q = await until(() => { const x = studio.getProject(p.id); return x.status === 'ready' && !studio.isBuilding(p.id) && x.plan.manual && x; });
  assert.equal(q.plan.scenes[1].enter.kind, 'slide'); assert.equal(q.plan.subs.enabled, false); assert.equal(spoken.length, 1);
});
test('править нельзя: нет ролика, исходники удалены, пост уже вышел', needFf, async () => {
  assert.match(edit.lockedWhy(null), /нет/);
  const p = await ready();
  db.run("UPDATE tg_posts SET status = 'published' WHERE id = ?", p.post_id);
  assert.ok(edit.lockedWhy(studio.getProject(p.id)), 'вышедший пост не переделывают'); assert.throws(() => edit.saveDraft(p.id, p.plan), Error);
  db.run("UPDATE tg_posts SET status = 'pending' WHERE id = ?", p.post_id); assert.equal(edit.lockedWhy(studio.getProject(p.id)), '');
  for (const a of p.assets) fs.rmSync(a.file, { force: true });
  assert.match(edit.lockedWhy(studio.getProject(p.id)), /удалены/);
});
