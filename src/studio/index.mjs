// Студия: ролики из видео, фото и текста владельца — для Instagram и для Telegram-канала (target = 'channel').
// Путь ролика: черновик (материалы и задание) → сценарий (ИИ) → озвучка → монтаж → «готов» (вам на одобрение)
// → очередь по расписанию или «опубликовать сейчас» → опубликован (собираем статистику, ИИ учится на ней).
// Ролик канала кончается на «готов»: дальше он живёт в посте (src/tgchannel/reels.mjs), в очередь Instagram не попадает.
import fs from 'node:fs';
import path from 'node:path';
import { config, paths, log } from '../config.mjs';
import { get, all, insert, update, run, kvGet, kvSet } from '../db.mjs';
import { probe, toJpeg, contactSheet, thumb, ffmpegStatus, runFf } from './ffmpeg.mjs';
import { voiceCfg, pickModelPublic, modelHasTags } from './tts.mjs';
import { speak } from './voicebank.mjs';
import { buildTimeline, renderReel, telegramCopy } from './render.mjs';
import { writePlan, pastResults, fullCaption } from './plan.mjs';
import { writeReelPlan } from './channelplan.mjs';
import { watchAssets, reviewReel, startOf, inShot, sameProblem } from './watch.mjs';
import { forgetOffers } from './lessons.mjs';
import { linkFile } from './clips.mjs';
import { pieceOf } from '../../web/reelmath.mjs';
import { publishReel, reelInsights } from './instagram.mjs';
import { PUBLISH_DEFAULTS, SUB_DEFAULTS, VIDEO_DEFAULTS } from './defaults.mjs';

export const STATUS_LABEL = { draft: 'Черновик', working: 'Делаю', ready: 'Готов — ждёт вас', queued: 'В очереди', publishing: 'Публикую', published: 'Опубликован', error: 'Ошибка' };
const JSON_FIELDS = { notes: [], assets: [], plan: null, voice: {}, result: {}, insights: {}, brief: {} };
export const MAX_ASSETS = 30;                                   // столько ИИ смотрит за раз; в редакторе к ним можно добавить ещё
export const MAX_UPLOAD = 1024 * 1024 * 1024;

const sc = () => config().studio || {};
let renderScale = 1;
/** Для проверок: монтировать в уменьшенном размере (быстрее). */
export function setRenderScale(x) { renderScale = x; }
const pubCfg = () => ({ ...PUBLISH_DEFAULTS, ...(sc().publish || {}) });
export const dirOf = (id) => path.join(paths.studio, `p${id}`);
export const voiceDir = (id) => path.join(dirOf(id), 'voice');

function row(p) {
  if (!p) return null;
  const out = { ...p };
  for (const [k, def] of Object.entries(JSON_FIELDS)) { try { out[k] = JSON.parse(p[k] ?? 'null') ?? def; } catch { out[k] = def; } }
  return out;
}
export const getProject = (id) => row(get('SELECT * FROM studio_projects WHERE id = ?', Number(id)));
export function listProjects({ limit = 60, target = 'instagram' } = {}) { return all('SELECT * FROM studio_projects WHERE target = ? ORDER BY id DESC LIMIT ?', target, limit).map(row); }
export const isChannelReel = (p) => p?.target === 'channel';
const NOT_IG = 'Этот ролик сделан для Telegram-канала, в Instagram он не уходит';
let channelSide = null;
/** Правила канала (tgchannel/reels.mjs): { voice(p), hear(файл) → слова из видео, art: { subtitles, video, titles, cover(p, plan, кадр, куда) } — вид ролика, context(p) → { facts, docs, channel, check, banned, lessons, approved }, more(p) → кадры со склада, которых не хватает ролику. Для редактора: locked(p) → почему править нельзя или '', notes(p, plan) → что сказать о словах, shelf(p) → кадры со склада, build(id) → собрать и поставить в пост }. */
export function setChannelSide(o) { channelSide = o; }
export const channelRules = () => channelSide;
function save(id, patch) {
  const p = { ...patch, updated_at: Date.now() };
  for (const k of Object.keys(JSON_FIELDS)) if (k in p) p[k] = JSON.stringify(p[k]);
  update('studio_projects', Number(id), p);
  return getProject(id);
}

// ---------- события (их слушает Telegram-бот Студии) ----------
const listeners = new Set();
export function onStudioEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); }
function emit(type, project, extra = {}) { for (const fn of listeners) { try { const r = fn({ type, project, ...extra }); r?.catch?.((e) => log('Студия: событие', type, e.message)); } catch (e) { log('Студия: событие', type, e.message); } } }

// ---------- черновик ----------
export function createProject({ prompt = '', via = 'panel', target = 'instagram', author = '', brief = {} } = {}) {
  const id = insert('studio_projects', { status: 'draft', prompt: String(prompt).slice(0, 4000), via, target, author, brief: JSON.stringify(brief), created_at: Date.now(), updated_at: Date.now() });
  fs.rmSync(dirOf(id), { recursive: true, force: true });       // номер мог освободиться: чужих кадров и голоса в новом ролике быть не должно
  fs.mkdirSync(path.join(dirOf(id), 'in'), { recursive: true });
  return getProject(id);
}
/** Черновик, в который складываются новые материалы (последний несобранный). */
export function currentDraft(via) {
  return row(get(`SELECT * FROM studio_projects WHERE status = 'draft' AND target != 'channel' ${via ? 'AND via = ?' : ''} ORDER BY id DESC LIMIT 1`, ...(via ? [via] : [])));
}
export function addNote(id, text) {
  const p = getProject(id);
  if (!p) throw new Error('Нет такого ролика');
  const t = String(text || '').trim();
  if (!t) return p;
  if (!p.prompt) return save(id, { prompt: t.slice(0, 4000) });
  return save(id, { notes: [...p.notes, t.slice(0, 2000)].slice(-30) });
}
export function setBrief(id, patch) { return save(id, { brief: { ...getProject(id).brief, ...patch } }); }
/** Сценарий, который владелец настроил в редакторе. */
export function setPlan(id, plan, brief = {}) { return save(id, { plan, brief: { ...getProject(id).brief, ...brief } }); }
export function setPost(id, postId) { return save(id, { post_id: Number(postId) }); }
export function setPrompt(id, prompt) { return save(id, { prompt: String(prompt || '').slice(0, 4000) }); }

const MEDIA_EXT = /\.(mp4|mov|m4v|webm|mkv|avi|3gp|jpe?g|png|webp|heic|heif|bmp|gif|tiff?)$/i;
export function mediaProblem(name) {
  if (!MEDIA_EXT.test(name || '')) return 'Это не видео и не фото. Пришлите MP4/MOV или JPG/PNG/HEIC.';
  return '';
}

/** Добавить материал (файл переносится в папку ролика). */
export async function addAsset(id, src, { name = '', note = '', move = true, max = MAX_ASSETS } = {}) {
  const p = getProject(id);
  if (!p) throw new Error('Нет такого ролика');
  if (p.assets.length >= max) throw new Error(`В одном ролике не больше ${max} материалов`);
  const n = p.assets.length + 1;
  const dir = path.join(dirOf(id), 'in');
  fs.mkdirSync(dir, { recursive: true });
  const ext = (path.extname(name || src) || '.bin').toLowerCase();
  let file = path.join(dir, `${String(n).padStart(2, '0')}${ext}`);
  if (move) { try { fs.renameSync(src, file); } catch { fs.copyFileSync(src, file); fs.rmSync(src, { force: true }); } } else fs.copyFileSync(src, file);
  // HEIC (фото с iPhone) ffmpeg не всегда открывает — сначала в JPEG (на Mac — sips, на Linux — libheif)
  if (/\.(heic|heif)$/i.test(file)) {
    const jpg = file.replace(/\.[^.]+$/, '.jpg');
    try { await toJpeg(file, jpg); } catch { fs.rmSync(file, { force: true }); throw new Error(`${name || 'фото'}: формат HEIC не открылся — пришлите JPG (на iPhone: Настройки → Камера → Форматы → «Наиболее совместимый»)`); }
    fs.rmSync(file, { force: true });
    file = jpg;
  }
  let info;
  try { info = await probe(file); } catch (e) { fs.rmSync(file, { force: true }); throw new Error(`${name || 'файл'}: не открылся (${e.message})`); }
  if (info.kind === 'audio') { fs.rmSync(file, { force: true }); throw new Error('Это звук, а не видео или фото'); }
  if (info.kind === 'image' && !/\.(jpe?g|png)$/i.test(file)) {
    const jpg = file.replace(/\.[^.]+$/, '.jpg');
    await toJpeg(file, jpg);
    fs.rmSync(file, { force: true });
    file = jpg;
    info = { ...info, ...(await probe(jpg)) };
  }
  if (info.kind === 'video' && info.duration > 15 * 60) { fs.rmSync(file, { force: true }); throw new Error('Видео длиннее 15 минут — обрежьте и пришлите нужный кусок'); }
  const fresh = getProject(id); // пока файл проверялся, могли прийти другие
  const asset = { n: fresh.assets.length + 1, file, name: String(name || path.basename(file)).slice(0, 120), note: String(note || '').slice(0, 500), kind: info.kind, duration: Math.round(info.duration * 100) / 100, width: info.width, height: info.height, hasAudio: info.hasAudio };
  return save(id, { assets: [...fresh.assets, asset] });
}
/** Кадр со склада: он уже проверен и просмотрен. Файл общий, поэтому места не занимает и уцелеет, даже если со склада его уберут. */
export function addClip(id, c, max = MAX_ASSETS) {
  const p = getProject(id), n = p.assets.length + 1;
  if (n > max) return p;
  const file = path.join(dirOf(id), 'in', `${String(n).padStart(2, '0')}-s${c.id}${path.extname(c.file)}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.rmSync(file, { force: true });
  linkFile(c.file, file);
  return save(id, { assets: [...p.assets, { n, file, name: c.name || path.basename(file), note: '', kind: c.kind, duration: c.duration, width: c.width, height: c.height, hasAudio: c.hasAudio, seen: c.seen, clip: c.id, came: c.created_at }] });
}
export function removeAsset(id, n) {
  const p = getProject(id);
  const a = p.assets.find((x) => x.n === Number(n));
  if (a) fs.rmSync(a.file, { force: true });
  return save(id, { assets: p.assets.filter((x) => x.n !== Number(n)).map((x, i) => ({ ...x, n: i + 1 })), plan: null, brief: { ...p.brief, past: [], draft: null } });
}

// ---------- сборка ----------
let chain = Promise.resolve();
const building = new Set();
export function isBuilding(id) { return building.has(Number(id)); }
/** Тяжёлая работа в общей очереди с монтажом: два ffmpeg сразу слабый сервер не потянет. */
export function inLine(fn) { const job = chain.then(fn); chain = job.catch(() => {}); return job; }
/** Посмотреть материал без ролика (кадры на склад). then(p, notes, step) — что сделать с просмотренным. */
export function studyProject(id, then) {
  id = Number(id);
  building.add(id);
  save(id, { status: 'working', step: 'жду очереди', error: '' });
  const step = (s) => emit('progress', save(id, { step: s }));
  return inLine(async () => {
    try { const { p, notes } = await lookAt(id, step); return await then(p, notes, step); } catch (e) {
      log('Студия: материал', id, '—', e.message);
      save(id, { status: 'error', step: '', error: String(e.message || e).slice(0, 600), result: { fail: e.code || 'other' } });
      throw e;
    }
  }).finally(() => building.delete(id));
}

/** Картинки для ИИ: фото — уменьшенное, видео — лист из 6–9 кадров с временем. */
async function aiImages(p) {
  const dir = path.join(dirOf(p.id), 'ai');
  fs.mkdirSync(dir, { recursive: true });
  const out = [];
  for (const a of p.assets) {
    const f = path.join(dir, `a${a.n}-${path.basename(a.file).replace(/\.[^.]+$/, '')}.jpg`);
    if (!fs.existsSync(f)) {
      if (a.kind === 'image') await thumb(a.file, f);
      else await contactSheet(a.file, a.duration, f, { n: a.duration > 45 ? 9 : 6 });
    }
    out.push({ path: f, mime: 'image/jpeg' });
  }
  return out;
}

/** Ролик канала: до сценария подробно посмотреть и послушать материал. Что уже видели, второй раз не смотрим. */
async function lookAt(id, step) {
  const p = getProject(id);
  const notes = await watchAssets({ assets: p.assets, dir: path.join(dirOf(id), 'ai'), hear: channelSide?.hear, onStep: step,
    onSeen: (n, seen) => save(id, { assets: getProject(id).assets.map((a) => (a.n === p.assets[n - 1].n ? { ...a, seen } : a)) }) });
  return { p: getProject(id), notes };
}
/** Кадр для обложки из исходника, без надписей: какой выбрал ИИ, а не выбрал - из первой сцены. Из соседних кадров видео берём самый резкий: на ходу часть смазана. */
async function coverFrame(plan, assets, dir) {
  const s = plan.scenes[Math.min(plan.cover || 0, plan.scenes.length - 1)], a = assets[(plan.photo || s).asset - 1];
  if (a.kind !== 'video') return a.file;
  const want = plan.photo?.at ?? (plan.photo ? 0 : s.from ?? 0) + 1.5, [lo, hi] = inShot(want, 0, a)?.shot || [0, a.duration], from = Math.max(lo, Math.min(want, a.duration - 0.3) - 1), long = Math.max(0.3, Math.min(2, hi - from)), out = path.join(dir, 'frame.jpg');
  await runFf(['-y', '-ss', from.toFixed(2), '-t', long.toFixed(2), '-i', a.file, '-vf', 'fps=4,scale=480:-2', '-q:v', '4', path.join(dir, 'near%d.jpg')], { timeoutMs: 60000 });
  const near = fs.readdirSync(dir).filter((f) => /^near\d+\.jpg$/.test(f)).map((f) => ({ k: Number(f.match(/\d+/)[0]) - 1, size: fs.statSync(path.join(dir, f)).size })).sort((x, y) => y.size - x.size);
  await runFf(['-y', '-ss', (from + (near[0]?.k || 0) / 4).toFixed(2), '-i', a.file, '-frames:v', '1', '-q:v', '2', out], { timeoutMs: 60000 });
  return out;
}
/** Нарисовать обложку «Арка», с которой ролик начинается. */
export async function drawIntro(p, plan, dir, file) {
  fs.mkdirSync(dir, { recursive: true });
  await channelSide.art.cover(p, plan, await coverFrame(plan, p.assets, dir), file);
  return file;
}
/** С чего начинается ролик: 'cover' — обложка (канал), 'plate' — заголовок плашкой поверх первого кадра, 'none' — сразу кадр. */
export const introOf = (p, plan) => (['plate', 'none'].includes(plan?.intro) || !isChannelReel(p) ? (plan?.intro === 'none' ? 'none' : 'plate') : 'cover');
export const introSec = (plan) => Math.max(0.6, Math.min(5, Number(plan?.introSec) || 1.4));
/** Как выглядит ролик: субтитры, поля, переходы. То же самое показывает редактор. */
export function lookOf(p, plan) {
  const art = isChannelReel(p) ? channelSide?.art : null, own = { ...(sc().video || {}), ...(isChannelReel(p) ? { music: { enabled: false }, logo: {}, outroText: '', origVolumeNoVoice: 100 } : {}), ...(art?.video || {}) };
  return { video: { ...VIDEO_DEFAULTS, ...own }, subtitles: { ...SUB_DEFAULTS, ...(art?.subtitles || sc().subtitles || {}), ...(plan?.subs || {}) }, titles: art?.titles };
}
/** Каким голосом читать этот ролик: свой голос ролика, потом голос канала, и тон из сценария. */
export function voiceFor(p, plan, voice = null) {
  const filled = (v) => (v && Object.keys(v).length ? v : null), own = voice ? filled(voice) : filled(p.voice), over = own || (isChannelReel(p) && channelSide?.voice(p)) || {}, tone = (isChannelReel(p) && plan?.voiceStyle) || '';
  return { own, over, full: tone ? { ...over, tone: `${voiceCfg(over).tone} ${tone}` } : over };   // voice = {} — вернуть обычный голос
}
/**
 * ИИ смотрит готовый ролик сам, до владельца, и один раз исправляет то, что может. Прежняя версия цела, пока новая не окажется лучше.
 * → { cut, self: { fixed, left, fail, unsure } } — это увидит владелец: что исправлено и что осталось.
 */
async function selfCheck(id, first, { shoot, plan: common, step }) {
  const p = getProject(id), side = channelSide.context(p), whats = (list) => [...new Set(list.map((x) => x.what))];
  const look = (cut, old = []) => reviewReel({ file: cut.r.file, duration: cut.r.duration, timeline: cut.r.timeline, plan: cut.plan, assets: p.assets, brief: p.brief, facts: side.facts, docs: side.docs, lessons: side.lessons, old, field: channelSide.art?.video?.field, dir: path.join(dirOf(id), 'ai') });
  let found, next;
  step('проверяю готовый ролик');
  try { found = await look(first); } catch (e) { log('Студия: самопроверка —', e.message); return { cut: first, self: { fixed: [], left: [], fail: e.message } }; }
  const todo = found.filter((x) => x.canFix);
  if (!todo.length) return { cut: first, self: { fixed: [], left: whats(found) } };
  try {
    step('исправляю то, что нашёл');
    const plan = await writeReelPlan({ ...common, ...side, brief: { ...p.brief, sound: first.plan.sound }, previous: first.plan, feedback: '', learn: false, review: todo });
    if (side.check(plan).length > side.check(first.plan).length) throw new Error('в новом сценарии ошибок больше');
    next = await shoot({ ...plan, notes: [...new Set([...first.plan.notes, ...plan.notes])], questions: first.plan.questions }, 2);
  } catch (e) { log('Студия: исправить ролик не вышло —', e.message); return { cut: first, self: { fixed: [], left: whats(found) } }; }
  step('проверяю ещё раз');
  let again;
  try { again = await look(next, found); } catch (e) { log('Студия: вторая проверка —', e.message); return { cut: next, self: { fixed: whats(todo), left: whats(found.filter((x) => !x.canFix)), unsure: true } }; }
  // ошибка, которую заметили только сейчас, но сцена та же, что и была: она есть в обеих версиях
  const key = (plan, i) => JSON.stringify(i < 0 ? ['обложка', plan.hook, plan.photo] : [i ? '' : plan.hook, plan.scenes[i]]), same = new Set([-1, ...first.plan.scenes.keys()].map((i) => key(first.plan, i)));
  const missed = again.filter((x) => !x.old && same.has(key(next.plan, x.scene - 1)));
  log(`Студия: ролик #${id}, проверка: было ${found.length + missed.length}, стало ${again.length}`);
  // стало не лучше — показываем прежнюю версию и честно говорим, что в ней не так
  if (again.length >= found.length + missed.length) return { cut: first, self: { fixed: [], left: whats([...found, ...missed]) } };
  return { cut: next, self: { fixed: whats(found.filter((x, i) => !again.some((y) => y.old === i + 1 || sameProblem(x, y)))), left: whats(again) } };
}

export async function voiceTagsOk(over = {}) {
  const c = voiceCfg(over);
  if (c.provider !== 'elevenlabs' || c.elevenlabs.tags === false) return false;
  return modelHasTags(await pickModelPublic(c.elevenlabs));
}

/**
 * Собрать ролик. replan — заново написать сценарий (с учётом feedback); иначе — только переозвучить и смонтировать.
 * Если сценарий поправил сам владелец в редакторе (plan.manual), монтируем ровно его, а диктор читает только новые слова.
 * @returns {Promise<object>} проект
 */
export function buildProject(id, { feedback = '', replan = true, voice = null } = {}) {
  id = Number(id);
  if (building.has(id)) return Promise.resolve(getProject(id));
  const p0 = getProject(id);
  if (!p0) return Promise.reject(new Error('Нет такого ролика'));
  if (!p0.assets.length) return Promise.reject(new Error('Нет материалов: пришлите хотя бы одно видео или фото'));
  building.add(id);
  save(id, { status: 'working', step: 'жду очереди', error: '' });
  emit('progress', getProject(id));
  const job = chain.then(() => runBuild(id, { feedback, replan, voice })).finally(() => building.delete(id));
  chain = job.catch(() => {});
  return job;
}

/** Владелец недоволен самим голосом: прежнюю запись не берём. */
const ABOUT_VOICE = /голос|интонац|перечита|переозвуч|произнос|произнё|ударени|читает|читай/iu;
const MAX_PAST = 5;
/** Запомнить прежний сценарий, чтобы к нему можно было вернуться. */
export const rememberPlan = (p, by = 'ai') => (p.plan?.scenes && p.video ? [{ at: Date.now(), by, seconds: p.result?.duration || 0, plan: p.plan }, ...(p.brief.past || [])].slice(0, MAX_PAST) : p.brief.past || []);

async function runBuild(id, { feedback, replan, voice }) {
  const step = (s) => { const p = save(id, { step: s }); emit('progress', p); };
  const t0 = Date.now();
  try {
    let p = getProject(id);
    const reel = isChannelReel(p), { own, over: voiceOver } = voiceFor(p, null, voice);
    let plan = p.plan;
    const hand = !replan && !!plan?.manual;                     // сценарий настроил владелец: собираем ровно его
    const tagsOk = await voiceTagsOk(voiceOver), common = async (images) => ({ notes: p.notes, assets: p.assets, images, tagsOk });
    if (replan || !plan) {
      const seen = reel ? await lookAt(id, step) : { p, notes: [] };
      p = seen.p;
      // чего нет в присланном, возьмём со склада того же отеля
      if (reel) for (const c of await channelSide?.more?.(p) || []) p = addClip(id, c);
      step(feedback ? 'переписываю сценарий' : reel ? 'пишу сценарий' : 'смотрю материалы и пишу сценарий');
      const images = await aiImages(p);
      const past = pastResults(listProjects({ limit: 40 }).filter((x) => x.status === 'published').map((x) => ({ ...x, hook: x.plan?.hook, duration: x.result?.duration })));
      if (reel) {
        const { lesson, ...fresh } = await writeReelPlan({ ...(await common(images)), ...channelSide?.context(p), brief: p.brief, previous: plan, feedback, learn: !!p.brief.pending?.learn });
        p = save(id, { brief: { ...p.brief, past: rememberPlan(p), draft: null } });
        plan = { ...fresh, notes: [...seen.notes, ...fresh.notes] };
        // check — ролик по этому сценарию ИИ ещё не проверил; lesson — предложим запомнить, когда ролик будет готов
        p = save(id, { brief: { ...p.brief, check: true, lesson: lesson ? { ...lesson, by: p.brief.pending?.by || '' } : p.brief.lesson || null } });
      } else plan = await writePlan({ prompt: p.prompt, notes: p.notes, assets: p.assets, images, previous: feedback && plan ? plan : null, feedback, past, tagsOk });
      p = save(id, { plan, title: plan.title, brief: { ...p.brief, pending: '' } });
    }
    const work = path.join(dirOf(id), 'work'), outDir = path.join(dirOf(id), 'out');
    fs.rmSync(work, { recursive: true, force: true });
    fs.mkdirSync(outDir, { recursive: true });
    /** Озвучить и смонтировать. Слова те же — голос второй раз не тратим: он записан. */
    const again = !reel && !replan && !hand;                    // «Переозвучить» в Студии: владелец хочет услышать другое прочтение
    const shoot = async (plan, take = 1) => {
      const dir = path.join(work, String(take)), says = plan.scenes.map((s) => s.say);
      fs.mkdirSync(dir, { recursive: true });
      const speech = says.some(Boolean) ? await speak({ dir: voiceDir(id), work: dir, says, over: voiceFor(p, plan, voice).full, patch: hand, fresh: take === 1 && (again || ABOUT_VOICE.test(feedback)), onSay: () => step('озвучиваю') }) : null;
      step('монтирую');
      if (reel && !hand) {
        // теперь точно известно, сколько звучит каждая сцена: не даём ей заехать на тёмное место или на соседний план
        const long = buildTimeline(plan.scenes, speech?.words || [], speech?.duration || 0).scenes;
        plan = { ...plan, scenes: plan.scenes.map((s, i) => (p.assets[s.asset - 1]?.kind === 'video' && !s.clock && !s.mine ? { ...s, shot: undefined, ...startOf(s.from ?? 0, long[i].dur + 0.6, p.assets[s.asset - 1]) } : s)) };
      }
      const stamp = Date.now(), look = lookOf(p, plan);
      let intro = null, start = introOf(p, plan);
      // обложка не нарисовалась - ролик всё равно нужен: заголовок тогда встанет плашкой в начале
      if (start === 'cover') try { intro = { file: await drawIntro(p, plan, dir, path.join(dir, 'cover.jpg')), seconds: introSec(plan) }; } catch (e) { log('Студия: обложка ролика —', e.message); start = 'plate'; }
      const r = await renderReel({
        scenes: plan.scenes, assets: p.assets, speech, hook: start === 'none' ? '' : plan.hook, outro: reel ? '' : (sc().video?.outroText || '').trim() || plan.outro || '',
        subtitles: look.subtitles, video: resolveMedia(look.video), intro, road: plan.road || null, titles: look.titles,
        cover: plan.cover, workDir: dir, outFile: path.join(outDir, `reel-${stamp}.mp4`), scale: renderScale, maxMb: reel ? 46 : 0,   // канал: Telegram берёт до 50 МБ, а уменьшать готовый ролик — терять качество
        onStep: (s) => step('монтирую: ' + s),
      });
      if (speech?.lost) plan = { ...plan, notes: [...(plan.notes || []), `Диктор, похоже, пропустил слова: «${speech.lost}». Послушайте это место: в редакторе фразу можно прочитать заново.`] };
      if (reel && speech && !speech.timed && speech.provider !== 'system') plan = { ...plan, notes: [...(plan.notes || []), 'Когда звучит каждое слово, в этот раз посчитал примерно: Google не ответил. Если субтитры спешат или отстают, соберите ролик ещё раз в редакторе.'] };
      return { plan, r, speech, stamp };
    };
    let cut = await shoot(plan), self = hand ? null : p.result?.self || null;
    if (reel && p.brief.check && channelSide) {
      ({ cut, self } = await selfCheck(id, cut, { shoot, step, plan: await common(await aiImages(p)) }));
      if (cut.plan !== plan) { plan = cut.plan; p = save(id, { plan, title: plan.title }); }
    }
    const { r, speech, stamp } = cut;
    plan = cut.plan;
    step('готовлю для Telegram');
    const preview = await telegramCopy(r.file, path.join(outDir, `reel-${stamp}-tg.mp4`));
    // старые версии ролика больше не нужны
    for (const f of fs.readdirSync(outDir)) if (!f.includes(String(stamp))) fs.rmSync(path.join(outDir, f), { force: true });
    fs.rmSync(work, { recursive: true, force: true });
    // кадров короче, чем слов: картинка в конце сцены стоит. Владельцу об этом скажем
    const frozen = r.timeline.scenes.filter((x) => { const s = plan.scenes[x.i], a = p.assets[s.asset - 1]; return a?.kind === 'video' && !s.clock && pieceOf(a, s, x.dur).stuck > 0.5; }).length;
    const keepCaption = !replan && p.caption && p.result?.captionEdited;
    p = save(id, {
      plan, status: 'ready', step: '', error: '', video: r.file, preview, cover: r.cover,
      caption: keepCaption ? p.caption : fullCaption(plan.caption, plan.hashtags),
      voice: reel ? own || {} : voiceOver, brief: { ...p.brief, check: false },
      result: { ...(keepCaption ? { captionEdited: true } : {}), duration: Math.round(r.duration * 10) / 10, coverMs: r.coverMs, chars: speech?.chars || 0, provider: speech?.provider || '', model: speech?.model || '', voiceName: speech?.voice || '', timed: !!speech?.timed, frozen, sound: plan.sound || '', ...(hand ? { manual: true } : {}), ...(plan.road ? { road: plan.road.sec } : {}), ...(self ? { self } : {}), notes: plan.notes || [], questions: plan.questions || [], seconds: Math.round((Date.now() - t0) / 1000), version: (p.result?.version || 0) + 1 },
    });
    log(`Студия: ролик #${id} готов (${Math.round(r.duration)} с, собран за ${Math.round((Date.now() - t0) / 1000)} с)`);
    emit('ready', p);
    if (!reel && pubCfg().mode === 'auto') queueProject(id);
    return p;
  } catch (e) {
    log('Студия: ролик', id, 'не собрался —', e.message);
    const p0 = getProject(id), p = save(id, { status: 'error', step: '', error: String(e.message || e).slice(0, 600), result: { ...p0.result, fail: e.code || 'other' } });
    emit('error', p);
    throw e;
  }
}

export function setCaption(id, caption) {
  const p = getProject(id);
  return save(id, { caption: String(caption || '').slice(0, 2200), result: { ...p.result, captionEdited: true } });
}

/** Путь к музыке и логотипу для монтажа (в настройках хранится только имя файла; «*» или пусто — случайный трек). */
export function resolveMedia(video) {
  const v = structuredClone(video || {});
  const musicDir = path.join(paths.studio, 'music');
  if (v.music?.enabled) {
    let files = [];
    try { files = fs.readdirSync(musicDir).filter((f) => /\.(mp3|m4a|aac|wav|ogg|flac)$/i.test(f)); } catch {}
    const want = path.basename(String(v.music.file || ''));
    const pick = want && want !== '*' && files.includes(want) ? want : files[Math.floor(Math.random() * files.length)];
    v.music.file = pick ? path.join(musicDir, pick) : '';
  } else if (v.music) v.music.file = '';
  if (v.logo?.file) v.logo.file = path.join(paths.studio, 'brand', path.basename(v.logo.file));
  return v;
}

// ---------- публикация и очередь ----------
let publishing = Promise.resolve();
export function publishProject(id) {
  id = Number(id);
  const p = getProject(id);
  if (isChannelReel(p)) return Promise.reject(new Error(NOT_IG));
  if (!p?.video || !fs.existsSync(p.video)) return Promise.reject(new Error('Ролик ещё не собран'));
  if (p.status === 'published') return Promise.reject(new Error('Этот ролик уже опубликован'));
  if (p.status === 'publishing') return Promise.reject(new Error('Ролик уже публикуется'));
  save(id, { status: 'publishing', step: 'публикую', error: '' });
  emit('progress', getProject(id));
  const job = publishing.then(async () => {
    try {
      const c = pubCfg();
      const r = await publishReel({ file: p.video, caption: p.caption, coverMs: p.result?.coverMs || 0, shareToFeed: c.shareToFeed, aiLabel: c.aiLabel, onStep: (s) => { save(id, { step: s }); emit('progress', getProject(id)); } });
      const done = save(id, { status: 'published', step: '', published_at: Date.now(), scheduled_at: null, ig_media_id: r.id, permalink: r.permalink });
      emit('published', done);
      return done;
    } catch (e) {
      const back = save(id, { status: 'ready', step: '', scheduled_at: null, error: `Не опубликовалось: ${e.message}` });
      emit('publish_error', back, { message: e.message });
      throw e;
    }
  });
  publishing = job.catch(() => {});
  return job;
}

/** Момент «HH:MM в часовом поясе компании» в указанный день (UTC-миллисекунды). */
function zonedTime(y, mo, d, hh, mm, tz) {
  const guess = Date.UTC(y, mo, d, hh, mm);
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' }).formatToParts(new Date(guess)).map((x) => [x.type, x.value]));
  const asIf = Date.UTC(Number(parts.year), Number(parts.month) - 1, Number(parts.day), Number(parts.hour) % 24, Number(parts.minute));
  return guess - (asIf - guess);
}
/** Следующее свободное время публикации по расписанию. */
export function nextSlot(now = Date.now()) {
  const c = pubCfg();
  const tz = config().business.timezone || 'Asia/Riyadh';
  const times = String(c.times || '10:00').split(/[,;\s]+/).map((t) => /^(\d{1,2})[:.](\d{2})$/.exec(t.trim())).filter(Boolean).map((m) => [Number(m[1]) % 24, Number(m[2]) % 60]).sort((a, b) => a[0] * 60 + a[1] - (b[0] * 60 + b[1]));
  if (!times.length) times.push([10, 0]);
  const taken = all("SELECT scheduled_at, published_at FROM studio_projects WHERE target != 'channel' AND status IN ('queued','publishing','published') AND COALESCE(scheduled_at, published_at) > ?", now - 2 * 86400000);
  const dayKey = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(ms));
  const perDay = {};
  for (const t of taken) { const k = dayKey(t.scheduled_at || t.published_at); perDay[k] = (perDay[k] || 0) + 1; }
  const busy = new Set(taken.filter((t) => t.scheduled_at).map((t) => Math.round(t.scheduled_at / 60000)));
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: tz }).format(new Date(now)).split('-').map(Number);
  for (let d = 0; d < 60; d++) {
    for (const [hh, mm] of times) {
      const at = zonedTime(today[0], today[1] - 1, today[2] + d, hh, mm, tz);
      if (at < now + 5 * 60000) continue;
      if ((perDay[dayKey(at)] || 0) >= Math.max(1, Number(c.maxPerDay) || 2)) continue;
      if (busy.has(Math.round(at / 60000))) continue;
      return at;
    }
  }
  return now + 86400000;
}
export function queueProject(id, at = null) {
  const p = getProject(id);
  if (isChannelReel(p)) throw new Error(NOT_IG);
  if (!p?.video) throw new Error('Ролик ещё не собран');
  if (p.status === 'published') throw new Error('Уже опубликован');
  const when = at || nextSlot();
  const q = save(id, { status: 'queued', scheduled_at: when, error: '' });
  emit('queued', q);
  return q;
}
export function unqueueProject(id) { return save(id, { status: 'ready', scheduled_at: null }); }

export function deleteProject(id) {
  run('DELETE FROM studio_projects WHERE id = ?', Number(id));
  forgetOffers(id);
  fs.rmSync(dirOf(id), { recursive: true, force: true });
}

export function fmtWhen(ms) {
  const tz = config().business.timezone || 'Asia/Riyadh';
  return new Intl.DateTimeFormat('ru-RU', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).format(new Date(ms));
}

// ---------- расписание: очередь, статистика, уборка ----------
let ticking = false;
export async function studioTick() {
  if (ticking) return;
  ticking = true;
  try {
    const due = get("SELECT id FROM studio_projects WHERE status = 'queued' AND target != 'channel' AND scheduled_at <= ? ORDER BY scheduled_at LIMIT 1", Date.now());
    if (due) publishProject(due.id).catch(() => {}); // не ждём: публикация идёт до 15 минут
    // статистика опубликованных за 30 дней — раз в 6 часов
    if (Date.now() - (kvGet('studio_insights_at', 0) || 0) > 6 * 3600000) {
      kvSet('studio_insights_at', Date.now());
      for (const p of all("SELECT id, ig_media_id FROM studio_projects WHERE status = 'published' AND target != 'channel' AND ig_media_id != '' AND published_at > ?", Date.now() - 30 * 86400000)) {
        try { const ins = await reelInsights(p.ig_media_id); if (ins) save(p.id, { insights: ins }); } catch (e) { log('Студия: статистика', p.id, e.message); break; }
      }
    }
    // исходники опубликованных роликов — через keepDays дней
    const keep = Math.max(1, Number(pubCfg().keepDays) || 30);
    for (const p of all("SELECT id FROM studio_projects WHERE status = 'published' AND published_at < ?", Date.now() - keep * 86400000)) {
      for (const sub of ['in', 'ai', 'work', 'voice', 'edit']) fs.rmSync(path.join(dirOf(p.id), sub), { recursive: true, force: true });
    }
    // брошенные пустые черновики старше недели
    for (const p of all("SELECT id, assets FROM studio_projects WHERE status = 'draft' AND target != 'channel' AND updated_at < ?", Date.now() - 7 * 86400000)) {
      if ((JSON.parse(p.assets || '[]') || []).length === 0) deleteProject(p.id);
    }
  } catch (e) { log('Студия: расписание', e.message); } finally { ticking = false; }
}

/** После перезапуска: то, что делалось, — честно отметить. */
export function recoverStudio() {
  run("UPDATE studio_projects SET status = 'error', step = '', error = 'Вакиль перезапускался во время сборки. Нажмите «Собрать заново»' WHERE status = 'working'");
  run("UPDATE studio_projects SET status = 'ready', step = '', error = 'Публикация прервалась перезапуском. Проверьте Instagram, прежде чем публиковать снова.' WHERE status = 'publishing'");
}

export function studioCounts() {
  const r = {};
  for (const x of all("SELECT status, COUNT(*) n FROM studio_projects WHERE target != 'channel' GROUP BY status")) r[x.status] = x.n;
  return r;
}
export { ffmpegStatus };
