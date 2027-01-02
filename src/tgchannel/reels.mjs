// Ролики канала: материал владельца → Студия монтирует и озвучивает → пост, где ролик стоит первым.
// Проект Студии (target = 'channel') хранит исходники, задание и сценарий; пост знает только готовый файл и слова, которые в нём есть.
// Пока ролик собирается, остальные посты доступны: общую очередь ИИ канала занимаем только на текст поста.
import fs from 'node:fs';
import path from 'node:path';
import { patchConfig, log } from '../config.mjs';
import { all, run, insert } from '../db.mjs';
import { createProject, getProject, addAsset, addClip, buildProject, studyProject, inLine, isBuilding, isChannelReel, setChannelSide, setBrief, setPost, deleteProject, MAX_ASSETS } from '../studio/index.mjs';
import { keepClip, pickClips, listClips, countUse, printOf, placesOf, placeNames, placesAsked, onlyNew } from '../studio/clips.mjs';
import { parseBrief, planTexts } from '../studio/channelplan.mjs';
import { listLessons, lessonOffers, offerLesson } from '../studio/lessons.mjs';
import { stripTags } from '../studio/text.mjs';
import { roadMinutes, stamp } from '../studio/road.mjs';
import { drawCover } from './cover.mjs';
import { REEL_SUBTITLES, REEL_VIDEO, reelTitles, minutes } from './reelart.mjs';
import { voiceCfg, ttsStatus, GEMINI_VOICES, geminiVoiceLabel } from '../studio/tts.mjs';
import { readMaterial, materialText, hearVideo, dropFiles } from './material.mjs';
import { OWN, READY, AI_FAIL, GONE, channelCfg, getPost, reelOf, aboutReel, factsOf, hotelsIn, checkSaid, bannedLine, compose, readyText, alone, noteEvent, coverName, roadOf } from './posts.mjs';

// ---------- голос канала ----------
/** Чем читать ролики канала. Пока владелец не выбрал голос на слух, читает первый голос Gemini. */
export const reelVoice = () => (voiceChosen() ? channelCfg().reelVoice : { provider: 'gemini' });
export const voiceChosen = () => !!channelCfg().reelVoice?.provider;
export function voiceName(over = reelVoice()) {
  const v = voiceCfg(over);
  return { gemini: `Gemini, ${geminiVoiceLabel(v.gemini.voice)}`, elevenlabs: `ElevenLabs, ${v.elevenlabs.voiceName || 'голос не выбран'}`, openai: `OpenAI, ${v.openai.voice}`, system: 'голос компьютера' }[v.provider] || v.provider;
}
/** Постоянный голос канала. voice — только для Gemini; у остальных голос настраивают в Студии. */
export function setReelVoice({ provider = 'gemini', voice = '' } = {}) {
  if (!['gemini', 'elevenlabs', 'openai', 'system'].includes(provider)) return { ok: false, error: 'нет такого голоса' };
  if (provider === 'gemini' && !GEMINI_VOICES.some((v) => v.id === voice)) return { ok: false, error: 'нет такого голоса' };
  const st = ttsStatus({ provider });
  if (provider !== 'gemini' && !st.ready) return { ok: false, error: `${st.error}. Настройте его на странице «Студия → Голос»` };
  patchConfig({ tgChannel: { reelVoice: { provider, ...(provider === 'gemini' ? { gemini: { voice } } : {}) } } });
  return { ok: true, name: voiceName() };
}

// ---------- правила канала для Студии ----------
const briefWords = (p) => p.brief.words || [];
/** Сколько заняла дорога на видео с часами: программа проверила, что оно без склеек, и это такой же факт, как слова владельца. */
const roadFact = (sec) => `Дорога до Харама на видео владельца снята без перерыва и заняла ${minutes(sec)}, это примерно ${roadMinutes({ sec })} мин.`;
/** Файлы владельца и то, что говорят в его видео: отсюда берём факты и по этому же сверяем числа. stock = false — без кадров со склада: о каком отеле ролик, решают не они. */
const docsOf = (p, stock = true) => [p.brief.docs, ...p.assets.filter((a) => a.seen?.speech && (stock || !a.clip)).map((a) => `Речь в видео «${a.name}» (расшифровала программа, возможны ошибки): «${a.seen.speech}»`), p.result?.road && roadFact(p.result.road)].filter(Boolean).join('\n\n');
const hotelsFor = (p) => hotelsIn(briefWords(p), docsOf(p, false));
/** Отель, о котором ролик. Отелей несколько или ни одного — null: чужие кадры не подмешиваем. */
const theHotel = (p) => { const [h, more] = hotelsFor(p); return more ? null : h || null; };
/** Последние ролики, которые владелец одобрил: по ним ИИ видит, какая подача ему подходит. */
const approvedReels = (not) => all("SELECT s.id FROM studio_projects s JOIN tg_posts t ON t.id = s.post_id WHERE s.target = 'channel' AND s.id != ? AND t.status IN ('approved', 'publishing', 'published') ORDER BY t.id DESC LIMIT 3", not)
  .map(({ id }) => getProject(id)).filter((x) => x.plan?.scenes).map((x) => ({ hook: x.plan.hook, seconds: Math.round(x.result?.duration || 0), sound: x.plan.sound, scenes: x.plan.scenes.map((s) => ({ say: stripTags(s.say), text: s.text || '' })) }));
const STOCK = 6;                                                // столько кадров со склада предлагаем в один ролик
/** Чего нет в присланном, а на складе у этого отеля есть. При правке — только то, о чём попросили. */
async function moreShots(p) {
  const h = theHotel(p), words = briefWords(p).join('\n'), ask = p.plan ? p.brief.pending?.feedback || '' : words, want = placesAsked(ask);
  if (!h || onlyNew(words) || (p.plan ? !want.length : p.brief.stock || p.assets.some((a) => a.clip)) || !listClips(h.id).length) return [];
  try {
    const fresh = [];
    for (const a of p.assets) if (!a.clip) fresh.push({ ...a, print: await printOf(a) });
    return pickClips(h.id, { want, fresh, have: p.plan ? [] : fresh.flatMap((a) => placesOf(a.seen)), skip: p.assets.map((a) => a.clip).filter(Boolean), max: Math.min(p.plan ? 2 : STOCK, MAX_ASSETS - p.assets.length) });
  } catch (e) { log('Канал: склад кадров —', e.message); return []; }
}
const saidCheck = (p, plan) => { const docs = docsOf(p); return checkSaid(planTexts(plan), { own: plan.mine || [], hotels: hotelsFor(p), words: briefWords(p), material: [docs, plan.road && roadFact(plan.road.sec)].filter(Boolean).join('\n') }); };
setChannelSide({
  more: moreShots,
  // ручной редактор
  locked: (p) => {
    const post = p.post_id ? getPost(p.post_id) : null;
    if (writing.has(p.id)) return 'Бот пишет текст поста к этому ролику, подождите минуту';
    if (!p.post_id || post?.status === 'pending') return '';
    return post?.status === 'approved' ? 'Пост с этим роликом уже одобрен. Нажмите под ним «Снять» на странице «Канал», тогда ролик можно править' : 'Этот ролик уже вышел или пост с ним убрали';
  },
  notes: (p, plan) => { const r = saidCheck(p, plan); return [...r.hard, ...r.soft, ...r.own].map((x) => x[0].toUpperCase() + x.slice(1)); },
  shelf: (p) => { const h = theHotel(p); return h ? listClips(h.id) : []; },
  build: (id) => buildReel(id, { edit: true }),
  voice: () => reelVoice(),
  hear: hearVideo,
  art: {
    subtitles: REEL_SUBTITLES, video: REEL_VIDEO, titles: reelTitles,
    /** Обложка «Арка»: заголовок ролика, под ним отель и город. Отелей несколько или ни одного - только заголовок. */
    cover: (p, plan, photo, out) => {
      const list = hotelsFor(p), h = list.length === 1 ? list[0] : null, c = channelCfg(), name = h ? coverName(h.name) : '', city = h?.city === 'madinah' ? 'Медин' : 'Мекк';
      return drawCover({ view: 'reel', title: plan.hook, sub: !h ? '' : plan.hook.toLowerCase().includes(name.toLowerCase()) ? `Отель в ${city}е` : `${name}, ${city}а`, photo, brand: c.title || c.name || 'Отели Харамейн' }, out);
    },
  },
  context: (p) => {
    const hotels = hotelsFor(p), c = channelCfg(), docs = docsOf(p);
    return { docs, lessons: listLessons(), approved: approvedReels(p.id), facts: hotels.map((h) => factsOf(h).slice(0, 1500)).join('\n\n'), channel: { name: c.title || c.name || 'Отели Харамейн', voice: c.voice || '', rules: c.rules || '' }, banned: bannedLine,
      check: (plan) => { const r = saidCheck(p, plan); return [...r.hard, ...r.soft]; } };
  },
});

// ---------- новый ролик ----------
/** Можно ли смонтировать: нужны видео или фото, которые мы можем открыть. */
export const canCut = (i) => (i.kind === 'photo' || i.kind === 'video') && !!i.file;
const low = (s) => { const t = String(s || '').trim().replace(/\.$/, ''); return /^[А-ЯЁ][а-яё]/.test(t) ? t[0].toLowerCase() + t.slice(1) : t; };
/** Разложить присланное: кадры в проект, текст из файлов — в факты. Файлы переезжают в папку ролика. */
async function takeIn(id, items) {
  const cut = items.filter(canCut), rest = items.filter((i) => !cut.includes(i) && i.kind !== 'photo' && i.kind !== 'video'), big = items.filter((i) => i.kind === 'video' && !i.file), notes = [];
  if (big.length) notes.push(`${big.length > 1 ? 'Видео больше 20 МБ не вошли' : 'Видео больше 20 МБ не вошло'}: Telegram такие боту не отдаёт. Загрузите через панель, страница «Канал».`);
  let docs = '', speech = '', script = '';
  if (rest.length) {
    const got = await readMaterial(rest);
    if (!got.ok && got.code) return { ok: false, error: AI_FAIL[got.code] || got.error, items: [...cut, ...big, ...got.items] };
    // владелец кнопкой сказал, что это за текст: диктору или сценарий. Остальное — факты
    const as = (role) => got.items.filter((i) => i.role === role).map((i) => (i.kind === 'text' ? i.text : String(i.read || '').replace(/^Файл «[^\n]*»:\n/, '')).trim()).filter(Boolean).join('\n');
    speech = as('speech'); script = as('script');
    docs = materialText(got.items.filter((i) => !['speech', 'script'].includes(i.role))); notes.push(...(got.notes || []));
  }
  let added = 0;
  for (const i of cut) {
    const left = MAX_ASSETS - getProject(id).assets.length;
    if (left <= 0) { notes.push(`В один ролик помещается ${MAX_ASSETS} файлов, остальные не взял.`); dropFiles(cut.slice(cut.indexOf(i))); break; }
    try { await addAsset(id, i.file, { name: path.extname(i.name || '') ? i.name : path.basename(i.file) }); added++; } catch (e) { notes.push(`Не взял: ${e.message}`); dropFiles([i]); }
  }
  return { ok: true, docs, speech, script, notes, added };
}
/**
 * Ролик из материала. → { ok, id: пост, reel } | { ok: false, error, code?, reel?, items? }
 * reel — проект уже создан и всё хранит сам: повторить можно по его номеру. items — проект не создан, материал цел.
 * clips — собрать из кадров со склада (идея ролика или просьба без файлов).
 */
export async function makeReel({ items = [], clips = [], words = [], author = '', onStart = null } = {}) {
  const said = words.map((w) => String(w).trim()).filter(Boolean);
  if (!clips.length && !items.some(canCut)) return { ok: false, items, error: nothing(items) };
  const own = said.map((w) => READY.exec(w)?.[1]).find(Boolean) || '', about = said.filter((w) => !READY.test(w)), b = parseBrief(about);
  const p = createProject({ target: 'channel', via: 'channel', author, prompt: b.wish, brief: { ...b, words: about, postText: own, docs: '', notes: [], ...(clips.length ? { stock: true } : {}), pending: { feedback: '' } } });
  const got = await takeIn(p.id, items);
  if (!got.ok) { deleteProject(p.id); return got; }
  for (const c of clips) addClip(p.id, c);
  if (!got.added && !clips.length) { deleteProject(p.id); return { ok: false, items: [], error: `ни один файл не открылся. ${got.notes.join(' ')}` }; }
  const speech = [b.speech, got.speech].filter(Boolean).join('\n'), script = [b.script, got.script].filter(Boolean).join('\n');
  setBrief(p.id, { docs: got.docs, notes: got.notes, speech, script, words: [...about, got.speech, got.script].filter(Boolean) });
  await onStart?.(p.id);
  return buildReel(p.id);
}
// ---------- склад кадров ----------
const nothing = (items) => (items.some((i) => i.kind === 'video') ? 'видео больше 20 МБ Telegram мне не отдаёт. Загрузите его в панели, страница «Канал»' : 'для ролика нужны видео или фото');
/** Присланное, которого на складе ещё нет. */
const newShots = (p) => p.assets.filter((a) => !a.clip && a.seen?.moments?.length && !(p.brief.kept || []).includes(a.n));
/** У какого отеля положить кадр. На входе или в лобби вывеска другого отеля — не верим словам и кладём без отеля; на дороге чужие вывески обычны. */
function shelfOf(a, h) {
  const shown = hotelsIn([], a.seen.moments.filter((m) => ['entrance', 'lobby', 'room', 'breakfast'].includes(m.place)).map((m) => m.seen).join('\n'));
  return h ? (shown.length && !shown.some((x) => x.id === h.id) ? 0 : h.id) : shown.length === 1 ? shown[0].id : 0;
}
/** Разложить кадры проекта по складу. → { clips: новые, same: сколько уже было, bad: сколько плохих, failed } */
async function putShots(id) {
  const p = getProject(id), h = theHotel(p), shown = new Set((p.plan?.scenes || []).map((s) => s.asset)), out = { clips: [], same: 0, bad: 0, failed: [] };
  for (const a of newShots(p)) {
    try {
      const r = await keepClip(a, { hotelId: shelfOf(a, h), author: p.author, used: shown.has(a.n) });
      if (r.state === 'new') out.clips.push(r.clip); else out[r.state]++;
    } catch (e) { if (e.code === 'full') throw e; log('Канал: кадр на склад —', e.message); out.failed.push(a.name); }
    setBrief(id, { kept: [...(getProject(id).brief.kept || []), a.n] });
  }
  return out;
}
/** Ролик уже в посте: считаем, что взято со склада, и кладём туда новое. Большое видео ужимается минуты, поэтому владелец этого не ждёт. */
function shelve(id) {
  const p = getProject(id), counted = p.brief.counted || [], took = [...new Set((p.plan?.scenes || []).map((s) => p.assets[s.asset - 1]?.clip).filter((c) => c && !counted.includes(c)))];
  if (took.length) { countUse(took); setBrief(id, { counted: [...counted, ...took] }); }
  if (!newShots(p).length) return;
  setBrief(id, { keeping: true });
  inLine(async () => {
    try { await putShots(id); } catch (e) { log('Канал: склад кадров —', e.message); if (e.code === 'full') noteEvent({ type: 'stock_full', author: p.author, message: e.message }); }
    if (getProject(id)) setBrief(id, { keeping: false });
  }).catch((e) => log('Канал: склад кадров —', e.message));
}
/** Просто положить на склад, без ролика: так сдают съёмку по списку. → { ok, stored: { clips, same, bad, failed, notes } } */
export async function storeShots({ items = [], words = [], author = '', onStart = null } = {}) {
  if (!items.some(canCut)) return { ok: false, items, error: nothing(items).replace('для ролика нужны', 'на склад можно положить только') };
  const p = createProject({ target: 'channel', via: 'channel', author, prompt: 'Кадры на склад', brief: { store: true, words: words.map((w) => String(w).trim()).filter(Boolean), docs: '', notes: [] } });
  const got = await takeIn(p.id, items);
  if (!got.ok) { deleteProject(p.id); return got; }
  if (!got.added) { deleteProject(p.id); return { ok: false, items: [], error: `ни один файл не открылся. ${got.notes.join(' ')}` }; }
  setBrief(p.id, { docs: got.docs, notes: got.notes });
  await onStart?.(p.id);
  return putAway(p.id);
}
async function putAway(id) {
  try {
    return await studyProject(id, async (p, notes, step) => {
      if (!p.assets.some((a) => a.seen?.moments?.length)) throw new Error('ИИ не смог посмотреть кадры, попробуйте ещё раз');
      step('кладу на склад');
      const r = await putShots(id);
      deleteProject(id);
      return { ok: true, stored: { ...r, notes: [...(p.brief.notes || []), ...notes] } };
    });
  } catch (e) { return { ok: false, reel: id, store: true, code: e.code || '', error: low(e.message) }; }
}

/** Собрать (или дособрать) ролик и показать его в посте. voice — другой голос только для этого ролика; edit — сценарий поправили в редакторе. */
export async function buildReel(id, { voice = null, sound = '', edit = false } = {}) {
  id = Number(id);
  let p = getProject(id);
  if (!isChannelReel(p)) return { ok: false, error: 'этого ролика уже нет' };
  if (isBuilding(id)) return { ok: false, busy: true, reel: id, error: 'этот ролик сейчас собирается, подождите' };
  if (p.brief.store) return putAway(id);
  // одобренный или вышедший пост держится за готовый файл: пересборка его бы стёрла
  if (p.post_id && getPost(p.post_id)?.status !== 'pending') return { ...GONE };
  if (sound) p = setBrief(id, { sound, pending: { feedback: sound === 'place' ? 'Сделай с живым звуком места, без диктора.' : 'Сделай с диктором.' } });
  const made = p.status === 'ready' && p.video && fs.existsSync(p.video) && !voice && !edit && !p.brief.pending;
  if (!made) {
    try { await buildProject(id, { feedback: p.plan ? p.brief.pending?.feedback || '' : '', replan: !!p.brief.pending || !p.plan, voice }); } catch (e) { return { ok: false, reel: id, post: p.post_id, code: e.code || '', error: low(e.message) }; }
  }
  return finish(id);
}
/** Что на самом деле попало в кадр: просили одно, а в ролик могло войти другое, и пост не должен обещать лишнего. */
const shownIn = (p) => [...new Set(p.plan.scenes.flatMap((s) => { const a = p.assets[s.asset - 1], from = s.from || 0, to = s.to || from + (s.seconds || 4); return (a?.seen?.moments || []).filter((m) => a.kind !== 'video' || (m.from < to && m.to > from)).map((m) => m.seen); }))].slice(0, 12);
/** Что показать в посте: файл и всё, что в нём сказано и написано. */
function reelItem(p) {
  const r = p.result || {}, notes = [...(p.brief.notes || []), ...(r.notes || []), ...(r.questions || [])];
  const self = r.self, list = (x) => x.join('; '), road = p.plan.road, h = theHotel(p);
  // владелец должен видеть, что в ролике не из сегодняшней съёмки: в отеле с тех пор могло что-то поменяться
  const old = [...new Set(p.plan.scenes.map((s) => p.assets[s.asset - 1]).filter((a) => a?.clip))];
  if (old.length) notes.push(`Со склада взял: ${old.map((a) => `${placeNames(placesOf(a.seen))} (прислано ${dayText(a.came)})`).join(', ')}.`);
  if (newShots(p).length) notes.push(h ? `Новые кадры сохраню на складе: отель ${h.name}.` : 'Новые кадры сохраню на складе. Какой это отель, не понял: выберите его в панели, на странице «Канал».');
  if (road) {
    notes.push(`На часах дороги ${minutes(road.sec)}: столько идёт ваше видео с ${stamp(road.from)} до ${stamp(road.to)}.`);
    // «5 минут пешком» в посте и «Дошли за 12 мин» в ролике рядом выглядят ошибкой: пусть владелец решит, что верно
    const [h, more] = hotelsFor(p), w = !more && roadOf(h), took = roadMinutes(road), [a, b = a] = w?.unit === 'мин' ? w.n.split('-').map(Number) : [];
    if (a && (took < a - 1 || took > b + 1)) notes.push(`В карточке отеля дорога ${w.n} мин, а на видео она заняла ${minutes(road.sec)}. Проверьте, что верно.`);
  }
  if (self?.fail) notes.push(`Сам проверить ролик не смог: ${low(self.fail)}. Посмотрите его внимательнее.`);
  else if (self) {
    if (self.fixed.length) notes.push(`Проверил ролик и сам исправил: ${list(self.fixed)}.${self.unsure ? ' Перепроверить не вышло, посмотрите внимательнее.' : ''}`);
    if (self.left.length) notes.push(`${self.fixed.length ? 'Осталось' : 'Проверил ролик. Сам исправить не смог'}: ${list(self.left)}.`);
    if (!self.fixed.length && !self.left.length) notes.push('Проверил ролик, ошибок не нашёл.');
  }
  if (r.manual) notes.push('Ролик собран по вашей правке в редакторе.');
  if (r.frozen) notes.push('Видео короче, чем слова: в конце сцены картинка стоит. Пришлите ещё видео или фото, и я переделаю.');
  if (r.sound !== 'place' && !voiceChosen()) notes.push('Голос пока временный. Послушать и выбрать свой: команда /voice.');
  return { kind: 'video', name: 'ролик.mp4', file: p.preview || p.video, ...(p.cover ? { cover: p.cover } : {}), width: 1080, height: 1920, seconds: Math.round(r.duration || 0), reel: p.id, version: r.version || 1, sound: r.sound || 'voice', voice: r.sound === 'place' ? '' : voiceName(Object.keys(p.voice || {}).length ? p.voice : reelVoice()), said: planTexts(p.plan), own: p.plan.mine || [], shown: shownIn(p), notes };
}
const FILES = 'файлы';                                          // под этим именем в посте лежит текст из файлов и видео
const writing = new Set();                                      // ролик готов, пишем текст поста
const dayText = (ms) => new Date(ms).toLocaleDateString('ru-RU', { timeZone: 'Europe/Moscow', day: 'numeric', month: 'long' });
const labelled = (b) => [b.wish && `Пожелание к ролику и посту: ${b.wish}`, b.speech && `Текст диктора в ролике: ${b.speech}`, b.script && `Сценарий ролика: ${b.script}`].filter(Boolean);
async function finish(id) { const r = await intoPost(id); if (r.ok) shelve(id); return r; }
async function intoPost(id) {
  const p = getProject(id), item = reelItem(p), b = p.brief, text = docsOf(p), docs = text ? [{ kind: 'text', name: FILES, read: text }] : [];
  /** Урок из правки предлагаем, когда новый ролик уже готов: видно, о чём речь. */
  const lesson = () => { if (!b.lesson) return null; setBrief(id, { lesson: null }); return offerLesson({ text: b.lesson.text, replaces: b.lesson.replaces, author: b.lesson.by, projectId: id }); };
  if (p.post_id) {
    const post = getPost(p.post_id), more = b.toPost || [];
    if (post?.status !== 'pending') return { ok: false, reel: id, error: 'новая версия готова, но пост за это время уже одобрили или убрали' };
    const m = { ...post.material, items: [item, ...docs, ...post.material.items.filter((i) => !i.reel && !(i.kind === 'text' && i.name === FILES))] };
    if (!run("UPDATE tg_posts SET material = ?, words = ?, error = '' WHERE id = ? AND status = 'pending'", JSON.stringify(m), JSON.stringify([...post.words, ...more]), post.id).changes) return GONE;
    setBrief(id, { toPost: [] });
    return { ok: true, id: post.id, reel: id, lesson: lesson() };
  }
  writing.add(id);
  return alone(async () => {
    const again = getProject(id);
    if (again?.post_id) return { ok: true, id: again.post_id, reel: id };          // нажали дважды: пост уже есть
    try {
      const words = labelled(b);
      const r = b.postText ? readyText(b.postText) : await compose({ rubric: OWN, hotels: hotelsFor(p), words, material: text, reel: aboutReel(item) });
      if (!r.ok) return { ok: false, reel: id, error: `ролик готов, а текст поста не написался: ${r.error}` };
      const post = insert('tg_posts', { rubric: OWN, hotel_ids: JSON.stringify(r.hotels.map((h) => h.id)), title: r.title, text: r.text, rows: JSON.stringify(r.rows), cover_title: r.cover_title, words: JSON.stringify(words), questions: JSON.stringify(r.questions),
        material: JSON.stringify({ items: [item, ...docs], notes: [] }), author: p.author, status: 'pending', slot: null, created_at: Date.now() });
      setPost(id, post);
      return { ok: true, id: post, reel: id };
    } catch (e) { log('Канал, пост к ролику:', e.message); return { ok: false, reel: id, error: `ролик готов, а текст поста не написался: ${low(e.message)}` }; }
  }).finally(() => writing.delete(id));
}

// ---------- правки ----------
const NO_VOICE = /(?:без|убери(?:те)?|не нужен|не надо)\s+(?:\p{L}+\s+)?(?:голос|диктор|озвучк)/iu, ABOUT_SOUND = /голос|диктор|озвуч|звук/iu;
/** Поправить ролик поста: словами, новым текстом или сценарием, новыми кадрами, сменой звука. */
export async function reviseReel(postId, { words = '', items = [], sound = '', author = '', onStart = null } = {}) {
  const post = getPost(postId), reel = reelOf(post);
  if (!post || post.status !== 'pending' || !reel) return { ...GONE, items };
  const p = getProject(reel.reel);
  if (!p?.assets.some((a) => fs.existsSync(a.file))) return { ok: false, items, error: 'исходники этого ролика уже удалены. Пришлите материал ещё раз, соберу новый' };
  if (isBuilding(p.id)) return { ok: false, busy: true, items, error: 'этот ролик сейчас собирается, подождите' };
  const b = parseBrief([words]), was = p.assets.length, said = String(words).trim();
  let docs = '', notes = [], added = 0;
  if (items.length) { const got = await takeIn(p.id, items); if (!got.ok) return got; ({ docs, notes, added } = got); b.speech = [b.speech, got.speech].filter(Boolean).join('\n'); b.script = [b.script, got.script].filter(Boolean).join('\n'); if (!added && !docs && !said) return { ok: false, items: [], error: notes.join(' ') || 'файлы не открылись' }; }
  const way = sound || (NO_VOICE.test(b.wish) ? 'place' : b.speech || ABOUT_SOUND.test(b.wish) ? '' : p.brief.sound || '');
  const feedback = [b.wish, b.speech && 'Владелец прислал новый текст для диктора: он дан по фразам.', b.script && 'Владелец прислал новый сценарий: собери ролик по нему.', added && `Владелец добавил материалы ${was + 1}${added > 1 ? `-${was + added}` : ''}: используй их.`,
    sound && (sound === 'place' ? 'Сделай с живым звуком места, без диктора.' : 'Сделай с диктором.')].filter(Boolean).join('\n') || 'Собери ещё раз, по-другому.';
  setBrief(p.id, { ...(b.speech ? { speech: b.speech } : {}), ...(b.script ? { script: b.script } : {}), docs: [p.brief.docs, docs].filter(Boolean).join('\n\n'), notes, sound: way, words: [...briefWords(p), said, ...(said.includes(b.speech) ? [] : [b.speech]), ...(said.includes(b.script) ? [] : [b.script])].filter(Boolean), toPost: [...(p.brief.toPost || []), ...[said, !said.includes(b.speech) && b.speech, !said.includes(b.script) && b.script].filter(Boolean).map((x) => `Про ролик: ${x}`)], pending: { feedback, learn: !!b.wish, by: author } });
  await onStart?.(p.id);
  return buildReel(p.id);
}
/** Уроки из правок этого ролика, про которые человек ещё не решил. */
export const reelLessons = (post) => { const reel = reelOf(post); return reel ? lessonOffers(reel.reel) : []; };
/** На какой звук можно сменить: 'place' — живой звук места (если он в съёмке есть), 'voice' — диктор, '' — не на что. */
export function otherSound(post) {
  const reel = reelOf(post);
  if (!reel) return '';
  return reel.sound === 'place' ? 'voice' : getProject(reel.reel)?.assets.some((a) => a.hasAudio) ? 'place' : '';
}
/** Этот ролик читает не постоянный голос канала: предлагаем вернуть его. */
export const spareVoice = (post) => { const reel = reelOf(post); return !!reel && reel.sound !== 'place' && Object.keys(getProject(reel.reel)?.voice || {}).length > 0; };
/** Чем помочь, когда ролик не собрался: какие кнопки предложить. */
export function reelWays(id, code = '') {
  const p = getProject(id);
  return { retry: !!p, system: /^voice_/.test(code) && ttsStatus({ provider: 'system' }).ready, place: /^voice_/.test(code) && !!p?.assets.some((a) => a.hasAudio), drop: !!p && !p.post_id };
}
/** Убрать ролик, который не стал постом. */
export function dropReel(id) {
  const p = getProject(id);
  if (!isChannelReel(p) || p.post_id) return { ok: false, error: 'этого ролика уже нет' };
  if (isBuilding(id)) return { ok: false, error: 'ролик сейчас собирается, подождите' };
  deleteProject(id);
  return { ok: true };
}
/** Не ролик, а съёмка, которую просто кладут на склад. */
export const isStoring = (id) => !!getProject(id)?.brief.store;
/** Идёт ли по ролику работа: сборка или текст поста. */
export const reelBusy = (id) => isBuilding(id) || writing.has(Number(id));
const short = (s) => (s.length > 60 ? `${s.slice(0, 60).replace(/\s+\S*$/, '')}…` : s);
/** Что сейчас собирается или не собралось — для панели. */
export const reelsInWork = () => all("SELECT id FROM studio_projects WHERE target = 'channel' AND (status IN ('working', 'error') OR (status = 'ready' AND post_id = 0)) ORDER BY id DESC LIMIT 20").map(({ id }) => getProject(id))
  .filter((p) => !p.post_id || getPost(p.post_id)?.status === 'pending')
  .map((p) => ({ id: p.id, post: p.post_id, title: p.title || short(p.prompt) || 'Ролик', author: p.author, busy: p.status === 'working' || reelBusy(p.id), edit: !!p.plan?.scenes?.length, step: writing.has(p.id) ? 'пишу текст поста' : p.step, error: p.status === 'error' ? p.error : p.status === 'ready' ? 'Ролик готов, а текста поста ещё нет' : '', code: p.status === 'error' ? p.result?.fail || '' : '', ways: reelWays(p.id, p.status === 'error' ? p.result?.fail : '') }));

/** После внезапной остановки: ролик собрался, а в пост встать не успел — ставим; не собрался — владельцу кнопка «Собрать заново». */
export async function recoverReels() {
  for (const { id } of all("SELECT id FROM studio_projects WHERE target = 'channel' AND status IN ('ready', 'error')")) {
    const p = getProject(id), post = p.post_id ? getPost(p.post_id) : null;
    if (p.brief.keeping) shelve(id);                            // не успели разложить по складу
    if (p.status === 'ready' && post?.status === 'pending' && reelOf(post)?.file !== (p.preview || p.video)) { await finish(id); continue; }
    if (p.post_id && post?.status !== 'pending') continue;
    if (p.brief.told || !(p.status === 'ready' ? !p.post_id : /перезапускался/.test(p.error))) continue;
    setBrief(id, { told: true });
    noteEvent({ type: 'reel_stopped', store: !!p.brief.store, reel: id, author: p.author, title: p.title, ways: reelWays(id) });
  }
}
