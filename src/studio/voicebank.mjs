// Голос ролика, который уже записан. Раньше запись удаляли после монтажа, и любая мелкая правка тратила лимит озвучки и меняла
// интонацию всего ролика. Теперь записи лежат в папке ролика: кадры можно менять местами, делить и удлинять, а диктора просим
// прочитать только новые слова.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { log } from '../config.mjs';
import { runFf } from './ffmpeg.mjs';
import { readWav, writeWav } from './render.mjs';
import { synthesize, voiceCfg } from './tts.mjs';
import { hearWords, matchWords } from './align.mjs';
import { composeVoice, wordsOf } from '../../web/reelmath.mjs';

const KEEP = 10, RATE = 48000;
const index = (dir) => path.join(dir, 'voice.json');
/** Чем читаем: другой голос или тон — другая запись. */
export function voiceKey(over = {}) {
  const c = voiceCfg(over), v = c[c.provider] || {};
  return crypto.createHash('sha1').update(JSON.stringify([c.provider, v.voice || v.voiceId || '', c.provider === 'elevenlabs' ? [v.stability, v.style, v.speed] : v.speed ?? v.rate ?? '', c.provider === 'system' ? '' : c.tone])).digest('hex').slice(0, 12);
}
function readIndex(dir) { try { return JSON.parse(fs.readFileSync(index(dir), 'utf8')); } catch { return []; } }
/** Записи этого голоса, свежие первыми: [{ id, key, file, mp3, words, duration, … }]. */
export function loadVoice(dir, key) { return readIndex(dir).filter((e) => e.key === key && fs.existsSync(path.join(dir, `${e.id}.wav`))).map((e) => ({ ...e, file: path.join(dir, `${e.id}.wav`) })); }
export const voiceFile = (dir, id) => { const f = path.join(dir, `${String(id).replace(/[^\w-]/g, '')}.mp3`); return fs.existsSync(f) ? f : ''; };
async function keep(dir, key, speech, more = {}) {
  fs.mkdirSync(dir, { recursive: true });
  const id = `v${Date.now().toString(36)}${crypto.randomBytes(2).toString('hex')}`, file = path.join(dir, `${id}.wav`);
  fs.copyFileSync(speech.file, file);
  // лёгкая копия для редактора в панели
  await runFf(['-y', '-i', file, '-ac', '1', '-b:a', '64k', path.join(dir, `${id}.mp3`)], { timeoutMs: 120000 });
  const entry = { id, key, duration: speech.duration, words: speech.words.map(({ text, start, end, mute }) => ({ text, start: Math.round(start * 1000) / 1000, end: Math.round(end * 1000) / 1000, ...(mute ? { mute } : {}) })), provider: speech.provider, model: speech.model, voice: speech.voice, timed: !!speech.timed, ...more };
  // самую длинную запись каждого голоса не выбрасываем, сколько бы фраз потом ни перечитали: на ней держится весь ролик
  const all = [entry, ...readIndex(dir)], main = new Set([...new Set(all.map((e) => e.key))].map((k) => all.filter((e) => e.key === k).sort((a, b) => b.words.length - a.words.length)[0])), left = all.filter((e, i) => i < KEEP || main.has(e));
  fs.writeFileSync(index(dir), JSON.stringify(left));
  for (const e of all.filter((x) => !left.includes(x))) for (const ext of ['wav', 'mp3']) fs.rmSync(path.join(dir, `${e.id}.${ext}`), { force: true });
  return { ...entry, file };
}
/** Склеить куски записей в один файл по раскладке composeVoice. */
function joinVoice(bank, plan, out) {
  const buf = new Float32Array(Math.max(1, Math.round((plan.duration + 0.5) * RATE))), src = new Map(), ramp = Math.round(0.008 * RATE);
  for (const c of plan.cuts) {
    if (!src.has(c.e)) src.set(c.e, readWav(bank[c.e].file).ch[0]);
    const s = src.get(c.e), a = Math.round(c.from * RATE), n = Math.min(s.length - a, Math.round((c.to - c.from) * RATE)), at = Math.round(c.at * RATE);
    for (let j = 0; j < n && at + j < buf.length; j++) buf[at + j] += s[a + j] * Math.min(1, j / ramp, (n - j) / ramp);
  }
  writeWav(out, [buf], RATE);
}
/** В прошлый раз распознаватель не ответил, и время слов посчитано по паузам: слушаем запись ещё раз. Диктор при этом не нужен. */
async function hearAgain(dir, e) {
  const heard = await hearWords(e.file), m = heard && matchWords(e.words, heard, e.duration);
  if (!m || m.share < 0.6) return e;
  const r = (x) => Math.round(x * 1000) / 1000, next = { ...e, timed: true, words: m.words.map((w) => ({ text: w.text, start: r(w.start), end: r(w.end), ...(w.mute ? { mute: true } : {}) })) };
  const { file, ...row } = next;
  fs.writeFileSync(index(dir), JSON.stringify(readIndex(dir).map((x) => (x.id === e.id ? row : x))));
  return next;
}
const letters = (says) => says.reduce((n, s) => n + wordsOf(s).join('').length, 0);

/**
 * Голос для сценария: знакомые фразы берём из записей, остальные просим прочитать.
 * says — слова по сценам; over — какой голос; fresh — прочитать всё заново; onSay — сейчас пойдём к диктору.
 * patch — правка в редакторе: читаем только новые фразы, остальной голос владелец уже слышал и он ему подходит.
 * Без patch новое слово — повод прочитать весь текст одним дыханием: так ровнее, а лимит тратится тот же.
 * @returns {Promise<{file, duration, words, provider, model, voice, chars, timed, lost}>}
 */
export async function speak({ dir, work, says, over = {}, fresh = false, patch = false, onSay = () => {} }) {
  const key = voiceKey(over);
  fs.mkdirSync(work, { recursive: true });
  let bank = fresh ? [] : loadVoice(dir, key), plan = composeVoice(bank, says), chars = 0, lost = '';
  if (plan.missing.length) {
    onSay();
    const need = plan.missing.map((i) => says[i]), all = !patch || letters(need) > letters(says) * 0.7;
    const made = await synthesize(all ? says : need, path.join(work, 'voice'), over);
    chars = made.chars; lost = made.lost || '';
    bank = [await keep(dir, key, made), ...bank];
    plan = composeVoice(bank, says);
    if (all && plan.missing.length) { log('Студия: запись голоса не сошлась с текстом по словам, беру её как есть'); return { ...made, chars, lost }; }
  }
  const rough = chars ? [] : [...new Set(plan.cuts.map((c) => c.e))].filter((i) => !bank[i].timed);
  if (rough.length) { for (const i of rough) bank[i] = await hearAgain(dir, bank[i]); plan = composeVoice(bank, says); }
  const out = path.join(work, 'speech.wav'), used = [...new Set(plan.cuts.map((c) => c.e))], first = bank[used[0]] || bank[0];
  joinVoice(bank, plan, out);
  const speech = { file: out, duration: plan.duration, words: plan.words, provider: first.provider, model: first.model, voice: first.voice, chars, timed: used.every((e) => bank[e].timed), lost };
  // голос собран из кусков — запоминаем его целиком: дальше кадры снова можно двигать без новых стыков
  if (used.length > 1) await keep(dir, key, speech);
  return speech;
}
/** Прочитать фразы отдельно (редактор: «озвучить и послушать», «прочитать заново»). */
export async function recordPhrases({ dir, work, says, over = {} }) {
  const made = await synthesize(says, path.join(work, 'phrase'), over);
  try { return await keep(dir, voiceKey(over), made); } finally { fs.rmSync(made.file, { force: true }); }
}
