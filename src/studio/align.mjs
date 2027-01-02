// Когда звучит каждое слово диктора. Субтитры, подписи и смена кадров держатся на этом времени.
// Голос, который мы сами заказали, слушает распознаватель Google и отвечает, на какой секунде какое слово.
// Слова при этом берём из сценария: распознаватель может услышать «Гранд» как «грант», а на экране должно стоять написанное.
import fs from 'node:fs';
import { log } from '../config.mjs';
import { insert } from '../db.mjs';
import { geminiKey, sameSpeech } from '../voice.mjs';
import { runFf } from './ffmpeg.mjs';

const URL = 'https://generativelanguage.googleapis.com/v1beta/interactions', MODEL = 'gemini-transcribe-1';
const sec = (x) => { const n = typeof x === 'object' && x ? Number(x.seconds || 0) + Number(x.nanos || 0) / 1e9 : Number(String(x ?? '').replace(/s$/, '')); return Number.isFinite(n) ? n : NaN; };

/** Ответ Google → [{ text, start, end }]. */
export function readHeard(j) {
  return (j?.steps || []).flatMap((s) => s.content || []).flatMap((c) => c.annotations || []).filter((a) => a.type === 'word_info')
    .map((a) => ({ text: String(a.text || ''), start: sec(a.start_offset), end: sec(a.end_offset) })).filter((w) => w.text.trim() && w.end >= w.start && w.start >= 0);
}
let mock = null;
/** Для проверок: что «услышал» распознаватель. */
export function setMockHeard(fn) { mock = fn; }
export const hearMocked = () => !!mock;
/** Слова с настоящим временем или null: нет ключа, нет связи, лимит. */
export async function hearWords(wav) {
  if (mock) return mock(wav);
  const e = geminiKey();
  if (!e) return null;
  const small = `${wav}.hear.mp3`, started = Date.now();
  let error = '';
  try {
    await runFf(['-y', '-i', wav, '-ac', '1', '-ar', '24000', '-b:a', '64k', small], { timeoutMs: 60000 });
    const r = await fetch(URL, {
      method: 'POST', signal: AbortSignal.timeout(90000), headers: { 'content-type': 'application/json', 'x-goog-api-key': e.apiKey },
      body: JSON.stringify({ model: MODEL, store: false, input: [{ type: 'audio', data: fs.readFileSync(small).toString('base64'), mime_type: 'audio/mp3' }], generation_config: { transcription_config: { mode: { type: 'verbatim', timestamp_granularities: ['word'] } } } }),
    });
    if (!r.ok) { error = `${r.status === 429 ? 'limit' : 'error'}: ${r.status}`; log('Студия: время слов не узнал —', r.status, (await r.text().catch(() => '')).replaceAll(e.apiKey, '***').slice(0, 200)); return null; }
    const words = readHeard(await r.json());
    if (!words.length) error = 'error: empty';
    return words.length ? words : null;
  } catch (err) { error = `error: ${err.message}`.slice(0, 200); log('Студия: время слов не узнал —', err.message); return null; } finally {
    fs.rmSync(small, { force: true });
    try { insert('ai_calls', { at: started, purpose: 'tts', provider: e.name || 'Gemini', model: MODEL, ms: Date.now() - started, ok: error ? 0 : 1, error }); } catch {}
  }
}

const bare = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, '');
/** Насколько слово сценария похоже на услышанное: 0…1. */
function alike(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  if (/^\d+$/.test(a) || /^\d+$/.test(b)) return 0;
  const same = sameSpeech(a, b), head = a.slice(0, 4) === b.slice(0, 4) && Math.min(a.length, b.length) >= 4 ? 0.7 : 0;
  return Math.max(same, head);
}
const BRACKET = /^[("«]*\(|\)[.,!?…:;»"]*$/u;
/**
 * Положить услышанное время на слова сценария. words: [{ text, part, a, b }] из prepareSpeech, spoken(слово) — как оно звучит (после словаря).
 * Слово в скобках, которое диктор не прочитал, помечаем mute: на экран его не выводим.
 * @returns {{ words: {text,part,start,end,mute?}[], share: number, lost: string }|null} share — доля узнанного, lost — что диктор, похоже, пропустил
 */
export function matchWords(words, heard, duration, spoken = (w) => w.text) {
  const n = words.length, m = heard.length;
  if (!n || !m) return null;
  const A = words.map((w) => bare(spoken(w))), B = heard.map((w) => bare(w.text)), SKIP = -0.35, W = m + 1;
  // обычное выравнивание двух рядов: слово к слову или пропуск с одной стороны
  const best = new Float64Array((n + 1) * W), move = new Uint8Array((n + 1) * W);
  for (let i = 1; i <= n; i++) { best[i * W] = i * SKIP; move[i * W] = 1; }
  for (let j = 1; j <= m; j++) { best[j] = j * SKIP; move[j] = 2; }
  for (let i = 1; i <= n; i++) for (let j = 1; j <= m; j++) {
    const s = alike(A[i - 1], B[j - 1]), pair = best[(i - 1) * W + j - 1] + (s >= 0.5 ? s : -0.9), up = best[(i - 1) * W + j] + SKIP, left = best[i * W + j - 1] + SKIP, k = i * W + j;
    if (pair >= up && pair >= left) { best[k] = pair; move[k] = s >= 0.5 ? 3 : 4; } else if (up >= left) { best[k] = up; move[k] = 1; } else { best[k] = left; move[k] = 2; }
  }
  const hit = new Array(n).fill(-1);
  for (let i = n, j = m; i > 0 || j > 0;) { const k = move[i * W + j]; if (k === 3) hit[i - 1] = j - 1; if (k >= 3) { i--; j--; } else if (k === 1) i--; else j--; }
  const size = (i) => Math.max(1, A[i].length), all = A.reduce((s, _, i) => s + size(i), 0), share = hit.reduce((s, h, i) => s + (h >= 0 ? size(i) : 0), 0) / all;
  const out = words.map((w, i) => ({ text: w.text, part: w.part, start: hit[i] >= 0 ? heard[hit[i]].start : NaN, end: hit[i] >= 0 ? heard[hit[i]].end : NaN })), lost = [];
  for (let i = 0; i < n; i++) {
    if (hit[i] >= 0) continue;
    let k = i; while (k + 1 < n && hit[k + 1] < 0) k++;
    // не узнанные слова делят время между узнанными соседями; если рядом есть что-то услышанное — берём его границы
    const jFrom = i > 0 ? hit[i - 1] + 1 : 0, jTo = k + 1 < n ? hit[k + 1] - 1 : m - 1;
    const from = jTo >= jFrom ? heard[jFrom].start : i > 0 ? out[i - 1].end : 0, to = jTo >= jFrom ? heard[jTo].end : k + 1 < n ? heard[hit[k + 1]].start : Math.min(duration, from);
    const chars = Array.from({ length: k - i + 1 }, (_, x) => size(i + x)), sum = chars.reduce((x, y) => x + y, 0), room = Math.max(0, to - from);
    const said = words.slice(i, k + 1), skipped = jTo < jFrom && room < sum * 0.03;
    let at = from;
    for (let x = i; x <= k; x++) { const d = (room * chars[x - i]) / sum; out[x].start = at; out[x].end = at + d; at += d; if (skipped) out[x].mute = true; }
    if (skipped && !(BRACKET.test(said[0].text) && BRACKET.test(said.at(-1).text)) && sum > 3) lost.push(said.map((w) => w.text).join(' '));
    i = k;
  }
  // время не идёт назад и не стоит на месте
  let last = 0;
  for (const w of out) { w.start = Math.max(last, w.start); w.end = Math.max(w.start + (w.mute ? 0 : 0.05), w.end); last = w.start; }
  return { words: out, share, lost: lost.join(' … ') };
}
