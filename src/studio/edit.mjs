// Ручной редактор ролика (страница панели web/reel.js): что показать владельцу, как сохранить его правку и собрать ролик ровно по ней.
// ИИ здесь не участвует: кадры, слова и переходы выбирает человек. Диктор читает только новые слова (voicebank.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { log } from '../config.mjs';
import { runFf, thumb } from './ffmpeg.mjs';
import { stripTags } from './text.mjs';
import { MOTION } from './plan.mjs';
import { loadVoice, recordPhrases, voiceFile, voiceKey } from './voicebank.mjs';
import { getProject, setBrief, setPlan, dirOf, voiceDir, voiceFor, lookOf, introOf, introSec, drawIntro, rememberPlan, isBuilding, isChannelReel, buildProject, channelRules, inLine, addAsset, addClip, MAX_ASSETS } from './index.mjs';
import { transitionOf, MAX_TRANS, MIN_TRANS, MAX_HOLD, MAX_ZOOM, bare, wordsOf } from '../../web/reelmath.mjs';

export const MAX_SCENES = 60, MAX_EDIT_ASSETS = MAX_ASSETS + 15;
const flat = (s) => String(s ?? '').replace(/\s+/g, ' ').trim();
const num = (x, lo, hi, d) => (x === null || x === undefined || x === '' || !Number.isFinite(Number(x)) ? d : Math.round(Math.max(lo, Math.min(hi, Number(x))) * 1000) / 1000);
const color = (x) => (/^#[0-9a-f]{6}$/i.test(String(x || '')) ? String(x).toUpperCase() : undefined);
/** Оставить только заданные поля. */
const given = (o) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

// ---------- правка владельца ----------
/** Почему этот ролик сейчас править нельзя; '' — можно. */
export function lockedWhy(p) {
  if (!p) return 'Такого ролика нет';
  if (isBuilding(p.id) || p.status === 'working') return 'Ролик сейчас собирается';
  if (!p.plan?.scenes?.length) return 'Ролик ещё не собран: сначала нужен первый вариант';
  if (!p.assets.some((a) => fs.existsSync(a.file))) return 'Исходные видео и фото этого ролика уже удалены';
  if (isChannelReel(p)) return channelRules()?.locked?.(p) || '';
  return { queued: 'Ролик стоит в очереди. Снимите его с очереди на странице «Студия», тогда его можно править', publishing: 'Ролик сейчас публикуется', published: 'Ролик уже опубликован' }[p.status] || '';
}
function cleanScene(s, assets) {
  const asset = Math.round(Number(s?.asset)), a = assets[asset - 1];
  if (!a) return null;
  const film = a.kind === 'video', say = flat(s.say).slice(0, 1500), kind = transitionOf(s.enter?.kind) ? s.enter.kind : '';
  return given({
    asset, from: film ? num(s.from, 0, Math.max(0, a.duration - 0.3), 0) : 0, to: film ? num(s.to, 0, a.duration, null) : null, seconds: say ? num(s.seconds, 0.5, 20, null) : num(s.seconds, 0.5, 20, 3), say,
    text: flat(s.text).slice(0, 120) || null, sub: typeof s.sub === 'string' ? flat(s.sub).slice(0, 1500) : undefined, hold: num(s.hold, 0, MAX_HOLD, 0) || undefined,
    motion: MOTION.includes(s.motion) ? s.motion : 'zoom_in', keep_sound: s.keep_sound !== false, shot: film && Array.isArray(s.shot) && num(s.shot[1], 0, a.duration, 0) - num(s.shot[0], 0, a.duration, 0) > 0.3 ? [num(s.shot[0], 0, a.duration, 0), num(s.shot[1], 0, a.duration, 0)] : undefined, volume: film ? num(s.volume, 0, 100, undefined) : undefined, speed: film && num(s.speed, 0.5, 3, 1) !== 1 ? num(s.speed, 0.5, 3, 1) : undefined,
    zoom: num(s.zoom, 1, MAX_ZOOM, undefined), x: num(s.x, 0, 1, undefined), y: num(s.y, 0, 1, undefined), back: ['field', 'blur'].includes(s.back) ? s.back : undefined,
    enter: kind ? { kind, sec: num(s.enter.sec, MIN_TRANS, MAX_TRANS, 0.35) } : undefined, shows: typeof s.shows === 'string' ? flat(s.shows).slice(0, 120) : undefined, clock: !!s.clock && film, mine: true,
  });
}
/** Настройки субтитров: только то, что владелец поменял. */
const cleanSubs = (s) => given({
  enabled: typeof s?.enabled === 'boolean' ? s.enabled : undefined, size: num(s?.size, 40, 160, undefined), margin: num(s?.margin, 0, 60, undefined), position: ['bottom', 'middle', 'top'].includes(s?.position) ? s.position : undefined,
  color: color(s?.color), highlight: color(s?.highlight), shift: num(s?.shift, -2, 2, undefined), uppercase: typeof s?.uppercase === 'boolean' ? s.uppercase : undefined, preset: ['highlight', 'plain', 'box', 'karaoke'].includes(s?.preset) ? s.preset : undefined, maxChars: num(s?.maxChars, 10, 40, undefined), perLine: num(s?.perLine, 1, 8, undefined),
});
const has = (stream, part) => { for (let i = 0; i + part.length <= stream.length; i++) if (part.every((w, k) => w === stream[i + k])) return true; return false; };
/**
 * Чьи слова в правке: всё, что владелец написал сам, — его решение; что осталось от ИИ, проверяем по-прежнему.
 * Границы фраз он мог подвинуть, поэтому сравниваем не строки, а слова подряд.
 */
export function ownTexts(old, plan) {
  const mine = [...(old?.mine || [])].sort((a, b) => b.length - a.length), his = (t) => !bare(mine.reduce((x, o) => x.split(o).join(' '), t));
  const said = (old?.scenes || []).map((s) => stripTags(s.say)).filter(Boolean), stream = (list) => list.flatMap((t) => wordsOf(t).map(bare)), ai = stream(said.filter((t) => !his(t))), own = stream(said.filter(his));
  const marks = new Set([old?.hook, ...(old?.scenes || []).flatMap((s) => [s.text, s.sub])].filter((t) => t && !his(t)));
  const byAi = (t, voice) => { if (marks.has(t)) return true; const w = wordsOf(t).map(bare); return voice && w.length > 0 && has(ai, w) && !has(own, w); };
  return [...new Set([...plan.scenes.flatMap((s) => [[stripTags(s.say), true], [s.sub, true], [s.text, false]]), [plan.hook, false]].filter(([t, voice]) => t && !byAi(t, voice)).map(([t]) => t))];
}
/** Правка из панели → сценарий, по которому можно монтировать. Чего редактор не знает, берём из прежнего сценария. */
export function cleanPlan(p, raw) {
  const old = p.plan || {}, scenes = (Array.isArray(raw?.scenes) ? raw.scenes : []).slice(0, MAX_SCENES).map((s) => cleanScene(s, p.assets)).filter(Boolean);
  if (!scenes.length) throw new Error('В ролике не осталось ни одного кадра');
  const voice = scenes.some((s) => s.say), says = scenes.map((s) => stripTags(s.say)).filter(Boolean), photo = Math.round(Number(raw.photo?.asset));
  const plan = { ...old, scenes, hook: flat(raw.hook).slice(0, 90), sound: voice ? 'voice' : 'place', cover: num(raw.cover, 0, scenes.length - 1, 0), manual: true, notes: [], questions: [], subs: cleanSubs(raw.subs) };
  plan.photo = p.assets[photo - 1] ? { asset: photo, ...(num(raw.photo.at, 0, p.assets[photo - 1].duration || 0, undefined) !== undefined ? { at: num(raw.photo.at, 0, p.assets[photo - 1].duration || 0, 0) } : {}) } : null;
  if (!plan.photo) delete plan.photo;
  delete plan.intro; delete plan.introSec;
  if (['cover', 'plate', 'none'].includes(raw.intro)) plan.intro = raw.intro;
  if (num(raw.introSec, 0.6, 5, undefined)) plan.introSec = num(raw.introSec, 0.6, 5, 1.4);
  // часы дороги считают настоящее время видео: они живут, только пока эти кадры стоят подряд
  const on = scenes.map((s, i) => (s.clock ? i : -1)).filter((i) => i >= 0), road = old.road;
  delete plan.road;
  if (road && on.length && on.length === on.at(-1) - on[0] + 1 && on.every((i) => scenes[i].asset === road.asset)) plan.road = { ...road, a: on[0], b: on.at(-1) };
  else for (const i of on) scenes[i].clock = false;
  // текст теперь такой: попросит словами «поменяй кадр» — ИИ прочитает его слово в слово
  if (voice && (old.whole || says.join(' ') !== (old.scenes || []).map((s) => stripTags(s.say)).filter(Boolean).join(' '))) Object.assign(plan, { speech: says.join('\n'), speechFrom: p.brief.speech, whole: true });
  plan.mine = ownTexts(old, plan);
  return plan;
}

// ---------- лёгкие копии для просмотра в панели ----------
const viewDir = (id) => path.join(dirOf(id), 'edit');
const nameOf = (a) => path.basename(a.file).replace(/\.[^.]+$/, '').replace(/[^\w-]/g, '_');
/** Лента кадров видео: сколько их, через сколько секунд и какого размера. */
export function stripOf(a) {
  const n = Math.max(1, Math.min(60, Math.ceil(a.duration / 0.5))), ar = a.width && a.height ? a.width / a.height : 9 / 16;
  return { n, step: a.duration / n, h: 96, w: Math.max(2, Math.round((96 * ar) / 2) * 2) };
}
const viewFile = (id, a) => path.join(viewDir(id), a.kind === 'video' ? `${nameOf(a)}.mp4` : `${nameOf(a)}.jpg`), stripFile = (id, a) => path.join(viewDir(id), `${nameOf(a)}-strip.jpg`);
const preparing = new Set();
async function makeView(id, a) {
  const out = viewFile(id, a), part = path.join(viewDir(id), `part-${path.basename(out)}`);
  fs.mkdirSync(viewDir(id), { recursive: true });
  if (a.kind !== 'video') { await thumb(a.file, part, 1280); fs.renameSync(part, out); return; }
  // частые опорные кадры: перемотка в редакторе должна отвечать сразу
  if (!fs.existsSync(out)) {
    await runFf(['-y', '-i', a.file, '-vf', 'scale=720:720:force_original_aspect_ratio=decrease:force_divisible_by=2,fps=30,format=yuv420p', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '28', '-g', '15', ...(a.hasAudio ? ['-c:a', 'aac', '-b:a', '64k', '-ac', '1'] : ['-an']), '-movflags', '+faststart', part], { timeoutMs: 20 * 60000 });
    fs.renameSync(part, out);
  }
  const s = stripOf(a), strip = stripFile(id, a), half = path.join(viewDir(id), `part-${path.basename(strip)}`);
  await runFf(['-y', '-i', out, '-an', '-vf', `fps=${(1 / s.step).toFixed(5)}:start_time=0:round=near,scale=${s.w}:${s.h},setsar=1,tile=${s.n}x1`, '-frames:v', '1', '-q:v', '5', half], { timeoutMs: 5 * 60000 });
  fs.renameSync(half, strip);
}
const ready = (id, a) => fs.existsSync(viewFile(id, a)) && (a.kind !== 'video' || fs.existsSync(stripFile(id, a)));
/** Подготовить копии, которых ещё нет: по одной, в общей очереди с монтажом. */
function prepare(p) {
  for (const a of p.assets) {
    const key = `${p.id}:${nameOf(a)}`;
    if (preparing.has(key) || ready(p.id, a) || !fs.existsSync(a.file)) continue;
    preparing.add(key);
    inLine(() => (getProject(p.id)?.assets.some((x) => x.file === a.file) ? makeView(p.id, a) : null)).catch((e) => log('Редактор: копия для просмотра —', e.message)).finally(() => preparing.delete(key));
  }
}
/** Файл редактора по имени: копия для просмотра, лента, обложка или запись голоса. */
export function editFile(id, name) {
  const safe = path.basename(String(name || '')), voice = /^voice-([\w-]+)\.mp3$/.exec(safe);
  if (voice) return voiceFile(voiceDir(id), voice[1]);
  const f = path.join(viewDir(id), safe);
  return /^[\w-]+\.(?:mp4|jpg)$/.test(safe) && !safe.startsWith('part-') && fs.existsSync(f) ? f : '';
}

// ---------- что видит редактор ----------
const bankOf = (p, plan) => loadVoice(voiceDir(p.id), voiceKey(voiceFor(p, plan).full)).map((e) => ({ id: e.id, duration: e.duration, words: e.words }));
const notesOf = (p, plan) => (isChannelReel(p) ? channelRules()?.notes?.(p, plan) || [] : []);
export function editState(id) {
  const p = getProject(id), locked = lockedWhy(p);
  if (!p) return null;
  if (!p.plan?.scenes) return { id: p.id, title: p.title, channel: isChannelReel(p), busy: isBuilding(p.id), step: p.step, locked };
  if (!locked) prepare(p);
  const look = lookOf(p, {}), file = (name) => `/api/studio/edit/${p.id}/file/${name}`, draft = p.brief.draft;
  return {
    id: p.id, title: p.title || p.plan.hook || 'Ролик', channel: isChannelReel(p), post: p.post_id || 0, busy: isBuilding(p.id), step: p.step, error: p.status === 'error' ? p.error : '', locked, version: p.result?.version || 0, seconds: p.result?.duration || 0,
    plan: p.plan, draft: draft?.version === (p.result?.version || 0) ? draft.plan : null, draftAt: draft?.at || 0, notes: notesOf(p, draft?.plan || p.plan),
    assets: p.assets.map((a) => ({ n: a.n, name: a.name, kind: a.kind, duration: a.duration, width: a.width, height: a.height, hasAudio: !!a.hasAudio, clip: a.clip || 0, about: a.seen?.what || a.note || '', shots: a.seen?.shots || [], moments: (a.seen?.moments || []).map((m) => ({ from: m.from, to: m.to, seen: m.seen, bad: m.quality === 'bad', ad: !!m.ad })),
      ready: ready(p.id, a), lost: !fs.existsSync(a.file), view: fs.existsSync(viewFile(p.id, a)) ? file(path.basename(viewFile(p.id, a))) : '', strip: a.kind === 'video' && fs.existsSync(stripFile(p.id, a)) ? { url: file(path.basename(stripFile(p.id, a))), ...stripOf(a) } : null })),
    bank: bankOf(p, p.plan).map((e) => ({ ...e, url: file(`voice-${e.id}.mp3`) })),
    look: { subtitles: look.subtitles, video: { fill: look.video.fill, field: look.video.field || '#000000', motion: look.video.motion !== false, transition: look.video.transition, transitionSec: look.video.transitionSec, origVolume: look.video.origVolume, origVolumeNoVoice: look.video.origVolumeNoVoice }, plates: !!look.titles, intro: introOf(p, { ...p.plan, intro: undefined }), introSec: introSec(p.plan) },
    cover: p.cover && fs.existsSync(p.cover) ? `/api/studio/file/${p.id}/cover?v=${path.basename(p.cover)}` : '', video: p.video && fs.existsSync(p.video) ? `/api/studio/file/${p.id}/video?v=${path.basename(p.video)}` : '',
    past: (p.brief.past || []).map((x) => ({ at: x.at, by: x.by, seconds: x.seconds, scenes: x.plan.scenes.length })), room: Math.max(0, MAX_EDIT_ASSETS - p.assets.length),
  };
}
function open(id, version) {
  const p = getProject(id), why = lockedWhy(p);
  if (why) throw new Error(why);
  if (version !== undefined && Number(version) !== (p.result?.version || 0)) throw new Error('Этот ролик за это время пересобрали. Обновите страницу, чтобы увидеть новую версию');
  return p;
}
/** Сохранить незаконченную правку; plan = null — забыть её. */
export function saveDraft(id, raw, version) {
  const p = open(id, version), plan = raw ? cleanPlan(p, raw) : null;
  setBrief(id, { draft: plan ? { at: Date.now(), version: p.result?.version || 0, plan } : null });
  return { ok: true, notes: notesOf(p, plan || p.plan) };
}
/** Прошлая версия сценария — как незаконченная правка: собирать или нет, решает владелец. */
export function pastPlan(id, at) {
  const p = open(id), x = (p.brief.past || []).find((v) => v.at === Number(at));
  if (!x) throw new Error('Этой версии уже нет');
  return { plan: x.plan };
}
/** Озвучить фразы сейчас, не дожидаясь сборки. */
const speaking = new Set();
export async function sayPhrases(id, says, version) {
  const p = open(id, version), list = (Array.isArray(says) ? says : []).map((s) => flat(s).slice(0, 1500)).filter((s) => wordsOf(s).length).slice(0, MAX_SCENES);
  if (!list.length) throw new Error('Нет слов для диктора');
  if (speaking.has(p.id)) throw new Error('Диктор ещё читает, подождите');
  speaking.add(p.id);
  const work = path.join(viewDir(id), `say-${Date.now()}`);
  fs.mkdirSync(work, { recursive: true });
  try { await recordPhrases({ dir: voiceDir(id), work, says: list, over: voiceFor(p, p.plan).full }); } finally { speaking.delete(p.id); fs.rmSync(work, { recursive: true, force: true }); }
  return editState(id).bank;
}
/** Нарисовать обложку с новым заголовком или кадром, чтобы увидеть её до сборки. */
export async function tryCover(id, raw) {
  const p = open(id);
  if (!isChannelReel(p)) throw new Error('У роликов для Instagram обложка — это кадр ролика');
  const plan = cleanPlan(p, raw), name = `cover-${Date.now()}`, work = path.join(viewDir(id), `w-${name}`);
  for (const f of fs.existsSync(viewDir(id)) ? fs.readdirSync(viewDir(id)) : []) if (/^cover-\d+\.jpg$/.test(f)) fs.rmSync(path.join(viewDir(id), f), { force: true });
  try { await inLine(() => drawIntro(p, plan, work, path.join(viewDir(id), `${name}.jpg`))); } finally { fs.rmSync(work, { recursive: true, force: true }); }
  return { url: `/api/studio/edit/${p.id}/file/${name}.jpg` };
}
export async function addFile(id, tmp, name) { open(id); await addAsset(id, tmp, { name, max: MAX_EDIT_ASSETS }); return editState(id); }
export const shelfClips = (id) => { const p = getProject(id), used = new Set((p?.assets || []).map((a) => a.clip).filter(Boolean)); return (isChannelReel(p) ? channelRules()?.shelf?.(p) || [] : []).filter((c) => !used.has(c.id)); };
export function takeClip(id, clip) {
  const p = open(id), c = shelfClips(id).find((x) => x.id === Number(clip));
  if (!c) throw new Error('Этого кадра на складе уже нет');
  if (p.assets.length >= MAX_EDIT_ASSETS) throw new Error(`В одном ролике не больше ${MAX_EDIT_ASSETS} материалов`);
  addClip(id, c, MAX_EDIT_ASSETS);
  return editState(id);
}
/** Собрать ролик по правке. Прежний сценарий остаётся в «Прошлых версиях». */
export function buildEdited(id, raw, version) {
  const p = open(id, version), plan = cleanPlan(p, raw), lost = plan.scenes.find((s) => !fs.existsSync(p.assets[s.asset - 1].file));
  if (!plan.hook && introOf(p, plan) === 'cover') throw new Error('Напишите заголовок для обложки или выберите «Без обложки»');
  if (lost) throw new Error(`Файл «${p.assets[lost.asset - 1].name}» потерялся: поставьте вместо него другой кадр`);
  setPlan(id, plan, { past: rememberPlan(p, p.result?.manual ? 'you' : 'ai'), draft: null, pending: '', check: false });
  const job = isChannelReel(p) ? channelRules().build(id) : buildProject(id, { replan: false });
  job.catch((e) => log('Редактор: сборка —', e.message));
  return { ok: true };
}
