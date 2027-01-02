// Озвучка роликов.
//  gemini     — голос Google Gemini по общему ключу из «Подключения → ИИ»: бесплатно в пределах дневного лимита,
//               интонацию задаём словами. Весь ролик читаем одним запросом: голос ровный и лимит цел;
//  elevenlabs — самый живой голос (ключ API, от $6 в месяц): сотни голосов, можно говорить голосом владельца,
//               эмоциональность/стиль/скорость, теги интонации [warmly] [excited] [pause] у моделей v3/v4,
//               метки времени каждого символа — субтитры точно совпадают с речью;
//  openai     — gpt-4o-mini-tts: интонацию задаём словами (ключ API OpenAI с балансом);
//  system     — голос, встроенный в компьютер (Mac — Milena, Windows — голос системы): бесплатно, звучит как робот.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import { config, paths, log } from '../config.mjs';
import { insert } from '../db.mjs';
import { geminiKey } from '../voice.mjs';
import { prepareSpeech, parseDictionary, mapAlignment, estimateAlignment, wordTimes } from './text.mjs';
import { audioDuration, silences, runFf } from './ffmpeg.mjs';
import { hearWords, hearMocked, matchWords } from './align.mjs';
import { VOICE_DEFAULTS } from './defaults.mjs';
import { findBin } from '../sysbin.mjs';
export { VOICE_DEFAULTS };

export const VOICE_PROVIDERS = {
  gemini: 'Google Gemini — бесплатно, по ключу из «Подключения → ИИ»',
  elevenlabs: 'ElevenLabs — самый живой голос, платно',
  openai: 'OpenAI — интонация словами',
  system: 'Голос компьютера — бесплатно, но звучит как робот',
};
export const OPENAI_VOICES = ['coral', 'sage', 'ash', 'ballad', 'verse', 'alloy', 'echo', 'fable', 'nova', 'onyx', 'shimmer', 'marin', 'cedar'];
const EL = 'https://api.elevenlabs.io';

export function voiceCfg(over = {}) {
  const v = config().studio?.voice || {};
  const m = (a, b) => ({ ...a, ...(b || {}) });
  const base = { ...VOICE_DEFAULTS, ...v, gemini: m(VOICE_DEFAULTS.gemini, v.gemini), elevenlabs: m(VOICE_DEFAULTS.elevenlabs, v.elevenlabs), openai: m(VOICE_DEFAULTS.openai, v.openai), system: m(VOICE_DEFAULTS.system, v.system) };
  return { ...base, ...over, gemini: m(base.gemini, over.gemini), elevenlabs: m(base.elevenlabs, over.elevenlabs), openai: m(base.openai, over.openai), system: m(base.system, over.system) };
}

// ---------- ElevenLabs ----------
async function el(pathname, { method = 'GET', body, key, raw = false, form = null, timeoutMs = 60000 } = {}) {
  const r = await fetch(EL + pathname, {
    method, signal: AbortSignal.timeout(timeoutMs),
    headers: { 'xi-api-key': key, ...(body ? { 'content-type': 'application/json' } : {}) },
    body: form || (body ? JSON.stringify(body) : undefined),
  });
  if (!r.ok) {
    const t = await r.text().catch(() => '');
    let msg = t;
    try { const j = JSON.parse(t); msg = j.detail?.message || j.detail?.status || (typeof j.detail === 'string' ? j.detail : '') || j.message || t; } catch {}
    const e = new Error(r.status === 401 ? 'ElevenLabs: неверный ключ API' : /quota|credits|limit/i.test(msg) ? `ElevenLabs: кончился лимит знаков (${msg.slice(0, 160)})` : `ElevenLabs ${r.status}: ${String(msg).slice(0, 300)}`);
    e.status = r.status; e.body = t; throw e;
  }
  return raw ? Buffer.from(await r.arrayBuffer()) : r.json();
}

let modelsCache = { key: '', at: 0, list: [] };
/** Модели ElevenLabs, которые говорят по-русски. */
export async function elevenModels(key = voiceCfg().elevenlabs.apiKey) {
  if (!key) throw new Error('Нет ключа ElevenLabs');
  if (modelsCache.key === key && Date.now() - modelsCache.at < 86400000 && modelsCache.list.length) return modelsCache.list;
  const j = await el('/v1/models', { key });
  const list = (Array.isArray(j) ? j : j.models || []).filter((m) => m.can_do_text_to_speech !== false)
    .map((m) => ({ id: m.model_id, name: m.name || m.model_id, ru: (m.languages || []).some((l) => /^ru/i.test(l.language_id || l)), maxChars: m.maximum_text_length_per_request || 0, tags: /v3|v4/.test(m.model_id) }));
  modelsCache = { key, at: Date.now(), list };
  return list;
}
const MODEL_ORDER = ['eleven_v4', 'eleven_v3', 'eleven_multilingual_v2', 'eleven_flash_v2_5'];
async function pickModel(c) {
  if (c.model && c.model !== 'auto') return c.model;
  try {
    const list = await elevenModels(c.apiKey);
    for (const id of MODEL_ORDER) if (list.some((m) => m.id === id && m.ru)) return id;
  } catch {}
  return 'eleven_multilingual_v2';
}
export const modelHasTags = (id) => /v3|v4/.test(String(id || ''));

export async function elevenVoices(key = voiceCfg().elevenlabs.apiKey) {
  const j = await el('/v2/voices?page_size=100&sort=name', { key });
  return (j.voices || []).map((v) => ({ id: v.voice_id, name: v.name, category: v.category, preview: v.preview_url || '', labels: v.labels || {}, langs: (v.verified_languages || []).map((l) => l.language).filter(Boolean) }));
}
/** Голоса из общей библиотеки ElevenLabs: по умолчанию русские. */
export async function elevenLibrary({ q = '', gender = '', age = '', language = 'ru', page = 0 } = {}, key = voiceCfg().elevenlabs.apiKey) {
  const p = new URLSearchParams({ page_size: '30', page: String(page) });
  if (language) p.set('language', language);
  if (q) p.set('search', q);
  if (gender) p.set('gender', gender);
  if (age) p.set('age', age);
  const j = await el('/v1/shared-voices?' + p, { key });
  return { hasMore: !!j.has_more, voices: (j.voices || []).map((v) => ({ id: v.voice_id, owner: v.public_owner_id, name: v.name, gender: v.gender, age: v.age, accent: v.accent, useCase: v.use_case, descr: v.descriptive || v.description || '', preview: v.preview_url || '', language: v.language })) };
}
export async function elevenAddShared(owner, voiceId, name, key = voiceCfg().elevenlabs.apiKey) {
  const j = await el(`/v1/voices/add/${encodeURIComponent(owner)}/${encodeURIComponent(voiceId)}`, { method: 'POST', key, body: { new_name: String(name || 'Голос').slice(0, 60) } });
  return { id: j.voice_id || voiceId };
}
/** Свой голос по записи 1–3 минуты (Instant Voice Cloning, есть с тарифа Starter). */
export async function elevenClone(name, files, key = voiceCfg().elevenlabs.apiKey) {
  const fd = new FormData();
  fd.append('name', String(name || 'Мой голос').slice(0, 60));
  fd.append('remove_background_noise', 'true');
  fd.append('labels', JSON.stringify({ language: 'ru' }));
  for (const f of files) fd.append('files', new Blob([fs.readFileSync(f)]), path.basename(f));
  const j = await el('/v1/voices/add', { method: 'POST', key, form: fd, timeoutMs: 180000 });
  return { id: j.voice_id, needsVerification: !!j.requires_verification };
}
export async function elevenUsage(key = voiceCfg().elevenlabs.apiKey) {
  const j = await el('/v1/user/subscription', { key });
  return { tier: j.tier, used: j.character_count, limit: j.character_limit, resetAt: (j.next_character_count_reset_unix || 0) * 1000, canClone: !!j.can_use_instant_voice_cloning };
}

async function synthEleven(text, c, outBase) {
  const key = c.apiKey;
  if (!key) throw new Error('Нет ключа ElevenLabs — впишите его в «Студия → Голос»');
  if (!c.voiceId) throw new Error('Не выбран голос ElevenLabs — выберите его в «Студия → Голос»');
  let model = await pickModel(c);
  const settings = (m) => ({
    stability: /v3/.test(m) ? [0, 0.5, 1].reduce((a, b) => (Math.abs(b - c.stability) < Math.abs(a - c.stability) ? b : a), 0.5) : Number(c.stability),
    similarity_boost: Number(c.similarity), style: Number(c.style), use_speaker_boost: !!c.speakerBoost,
    speed: Math.max(0.7, Math.min(1.2, Number(c.speed) || 1)),
  });
  const body = (m, txt) => ({ text: txt, model_id: m, voice_settings: settings(m), ...(/multilingual_v2/.test(m) ? {} : { language_code: 'ru' }) });
  const tryOnce = async (m, txt, withTs) => {
    const q = '?output_format=mp3_44100_128';
    // Eleven v4 отвечает только по адресу «диалога»: там один голос — просто диалог из одной реплики
    if (/v4/.test(m)) {
      const talk = { inputs: [{ text: txt, voice_id: c.voiceId }], model_id: m, language_code: 'ru', settings: { stability: settings('v3').stability } };
      if (!withTs) return { audio: await el(`/v1/text-to-dialogue${q}`, { method: 'POST', key, body: talk, raw: true, timeoutMs: 180000 }), alignment: null };
      const j = await el(`/v1/text-to-dialogue/with-timestamps${q}`, { method: 'POST', key, body: talk, timeoutMs: 180000 });
      return { audio: Buffer.from(j.audio_base64 || '', 'base64'), alignment: j.alignment || j.normalized_alignment || null };
    }
    if (withTs) {
      const j = await el(`/v1/text-to-speech/${encodeURIComponent(c.voiceId)}/with-timestamps${q}`, { method: 'POST', key, body: body(m, txt), timeoutMs: 180000 });
      return { audio: Buffer.from(j.audio_base64 || '', 'base64'), alignment: j.alignment || j.normalized_alignment || null };
    }
    return { audio: await el(`/v1/text-to-speech/${encodeURIComponent(c.voiceId)}${q}`, { method: 'POST', key, body: body(m, txt), raw: true, timeoutMs: 180000 }), alignment: null };
  };
  let res;
  const txt = text.ttsByTags(modelHasTags(model) && c.tags !== false ? 'keep' : 'break');
  try { res = await tryOnce(model, txt.ttsText, true); }
  catch (e) {
    if (!(e.status >= 400 && e.status < 500) || e.status === 401 || /лимит/.test(e.message)) throw e;
    log('Студия: ElevenLabs с метками времени не вышло —', e.message, '— пробую без них');
    try { res = await tryOnce(model, txt.ttsText, false); }
    catch (e2) {
      if (!(e2.status >= 400 && e2.status < 500) || e2.status === 401 || model === 'eleven_multilingual_v2') throw e2;
      log('Студия: модель', model, 'не подошла —', e2.message, '— беру eleven_multilingual_v2');
      model = 'eleven_multilingual_v2';
      const t2 = text.ttsByTags('break');
      res = { ...(await tryOnce(model, t2.ttsText, true)), prepared: t2 };
    }
  }
  const prepared = res.prepared || txt;
  const file = outBase + '.mp3';
  fs.writeFileSync(file, res.audio);
  return { file, prepared, alignment: res.alignment, model, chars: prepared.ttsText.length };
}

// ---------- OpenAI ----------
async function synthOpenAI(text, c, tone, outBase) {
  if (!c.apiKey) throw new Error('Нет ключа OpenAI для озвучки — впишите его в «Студия → Голос»');
  const prepared = text.ttsByTags('drop');
  const mini = /4o|gpt-/.test(c.model);
  const speedNote = Number(c.speed) > 1.05 ? ' Темп чуть быстрее обычного.' : Number(c.speed) < 0.95 ? ' Темп чуть медленнее обычного.' : '';
  const r = await fetch('https://api.openai.com/v1/audio/speech', {
    method: 'POST', signal: AbortSignal.timeout(180000),
    headers: { 'content-type': 'application/json', authorization: `Bearer ${c.apiKey}` },
    body: JSON.stringify({ model: c.model || 'gpt-4o-mini-tts', voice: c.voice || 'coral', input: prepared.ttsText, response_format: 'mp3', ...(mini ? { instructions: `Говори по-русски. ${tone || ''}${speedNote}`.trim() } : { speed: Number(c.speed) || 1 }) }),
  });
  if (!r.ok) { const t = await r.text().catch(() => ''); throw new Error(r.status === 401 ? 'OpenAI: неверный ключ' : /quota|billing|insufficient/i.test(t) ? 'OpenAI: нет денег на балансе API' : `OpenAI ${r.status}: ${t.slice(0, 200)}`); }
  const file = outBase + '.mp3';
  fs.writeFileSync(file, Buffer.from(await r.arrayBuffer()));
  return { file, prepared, alignment: null, model: c.model, chars: prepared.ttsText.length };
}

// ---------- Google Gemini ----------
const GEMINI_URL = 'https://generativelanguage.googleapis.com/v1beta/interactions';
const GEMINI_SPARE = 'gemini-3.8-flash-lite-tts';
/** Голоса Gemini, которые предлагаем; остальные владельцу перебирать незачем. sample — попадает в пробы на выбор. */
export const GEMINI_VOICES = [
  { id: 'Charon', sex: 'm', about: 'мужской, низкий и спокойный', sample: true },
  { id: 'Iapetus', sex: 'm', about: 'мужской, ясный', sample: true },
  { id: 'Achird', sex: 'm', about: 'мужской, приветливый', sample: true },
  { id: 'Sulafat', sex: 'f', about: 'женский, тёплый', sample: true },
  { id: 'Kore', sex: 'f', about: 'женский, уверенный', sample: true },
  { id: 'Vindemiatrix', sex: 'f', about: 'женский, мягкий', sample: true },
  { id: 'Schedar', sex: 'm', about: 'мужской, ровный' },
  { id: 'Sadaltager', sex: 'm', about: 'мужской, знающий' },
  { id: 'Algieba', sex: 'm', about: 'мужской, мягкий' },
  { id: 'Achernar', sex: 'f', about: 'женский, нежный' },
  { id: 'Gacrux', sex: 'f', about: 'женский, зрелый' },
  { id: 'Aoede', sex: 'f', about: 'женский, лёгкий' },
];
export const geminiVoiceLabel = (id) => { const v = GEMINI_VOICES.find((x) => x.id === id); return v ? `${v.id} (${v.about})` : String(id || ''); };
/** Ошибка озвучки с причиной: по code бот предлагает подходящие кнопки. voice_day — лимит на сегодня, voice_wait — просят подождать, voice_key — ключ. */
const voiceError = (code, text) => Object.assign(new Error(text), { code });
let waitScale = 1;
/** Для проверок: не ждать по-настоящему. */
export function setVoiceWait(x) { waitScale = x; }
const wait = (sec) => new Promise((r) => setTimeout(r, sec * 1000 * waitScale));
/** Звук из ответа: последний кусок с типом audio. Приходит готовым WAV; голый PCM оборачиваем сами. */
function geminiAudio(j) {
  const parts = (j.steps || []).filter((s) => s.type === 'model_output').flatMap((s) => s.content || []).filter((c) => c.type === 'audio' && c.data);
  const last = parts.at(-1);
  if (!last) return null;
  const buf = Buffer.from(last.data, 'base64');
  if (!/L16|pcm/i.test(last.mime_type || '') || buf.toString('ascii', 0, 4) === 'RIFF') return buf;
  const rate = Number(/rate=(\d+)/.exec(last.mime_type)?.[1]) || 24000, h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + buf.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24); h.writeUInt32LE(rate * 2, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(buf.length, 40);
  return Buffer.concat([h, buf]);
}
async function synthGemini(text, c, tone, outBase) {
  const e = geminiKey();
  if (!e) throw voiceError('voice_key', 'нет ключа Gemini. Вставьте его в панели: «Подключения → ИИ»');
  const prepared = text.ttsByTags('angle'), voice = c.voice || VOICE_DEFAULTS.gemini.voice;
  const ask1 = async (model) => {
    const started = Date.now();
    let error = '';
    try {
      const r = await fetch(GEMINI_URL, {
        method: 'POST', signal: AbortSignal.timeout(240000), headers: { 'content-type': 'application/json', 'x-goog-api-key': e.apiKey },
        body: JSON.stringify({
          model, store: false,
          input: [{ type: 'user_input', content: [{ type: 'text', text: prepared.ttsText, annotations: [{ type: 'speech_metadata', style: `Native Russian narrator of a short video. ${tone || 'Calm, clear, warm.'}`.slice(0, 700) }] }] }],
          response_format: { type: 'audio' }, generation_config: { speech_config: [{ voice }] },
        }),
      });
      const body = await r.text();
      if (r.ok) {
        const audio = geminiAudio(JSON.parse(body));
        if (!audio || audio.length < 1000) { error = 'error: empty'; return { status: 200, empty: true }; }
        return { status: 200, audio };
      }
      error = `${r.status === 429 ? 'limit' : 'error'}: ${r.status}`;
      return { status: r.status, body: body.replaceAll(e.apiKey, '***') };
    } catch (err) { error = `error: ${err.message}`.slice(0, 200); return { status: 0, body: err.message }; } finally {
      try { insert('ai_calls', { at: started, purpose: 'tts', provider: e.name || 'Gemini', model, ms: Date.now() - started, ok: error ? 0 : 1, error }); } catch {}
    }
  };
  let model = c.model || VOICE_DEFAULTS.gemini.model;
  for (let i = 0; ; i++) {
    const r = await ask1(model);
    if (r.audio) {
      const file = outBase + '.gemini.wav';
      fs.writeFileSync(file, r.audio);
      return { file, prepared, alignment: null, model, chars: prepared.ttsText.length };
    }
    const why = String(r.body || '');
    if (/API[_ ]key/i.test(why) || r.status === 401 || r.status === 403) throw voiceError('voice_key', 'ключ Gemini не подходит. Проверьте его в панели: «Подключения → ИИ»');
    if (r.status === 429) {
      if (/per ?day|daily/i.test(why)) throw voiceError('voice_day', 'бесплатный лимит озвучки Gemini на сегодня закончился. Он обновится завтра');
      if (i >= 2) throw voiceError('voice_wait', 'Gemini просит подождать: слишком много озвучек подряд. Попробуйте через пару минут');
      const sec = Number(/retry (?:in|after)\D{0,5}(\d+)|"retryDelay"\s*:\s*"(\d+)/i.exec(why)?.slice(1).find(Boolean)) || 25;
      await wait(Math.min(60, sec + 1));
      continue;
    }
    // этой модели больше нет или она не приняла запрос — тот же голос у запасной
    if ((r.status === 400 || r.status === 404) && model !== GEMINI_SPARE) { log('Студия: Gemini', model, r.status, why.slice(0, 300)); model = GEMINI_SPARE; continue; }
    if ((r.empty || r.status === 0 || r.status >= 500) && i < 2) { await wait(6); continue; }
    log('Студия: Gemini не озвучил —', r.status, why.slice(0, 300));
    throw voiceError('voice_fail', r.status ? `Gemini не смог прочитать текст (ответ ${r.status})` : 'нет связи с Gemini');
  }
}

// ---------- пробы голосов: один и тот же текст, выбирают на слух ----------
export const SAMPLE_TEXT = 'Ассаламу алейкум! Сейчас мы выйдем из отеля и пройдём пешком до Харама. [short pause] Дорога ровная, по пути есть магазины и кафе. Перед намазом людей больше, поэтому выходите заранее.';
export const samplesDir = () => path.join(paths.studio, 'samples');
const sampleFile = (id, c) => path.join(samplesDir(), `gemini-${id}-${crypto.createHash('sha1').update([SAMPLE_TEXT, c.tone, c.gemini.model].join('|')).digest('hex').slice(0, 8)}.mp3`);
/** Пробы на выбор; file пустой — ещё не записана. */
export function voiceSamples() { const c = voiceCfg(); return GEMINI_VOICES.filter((v) => v.sample).map((v) => { const file = sampleFile(v.id, c); return { ...v, file: fs.existsSync(file) ? file : '' }; }); }
let sampling = null;
export const samplingNow = () => !!sampling;
/** Записать недостающие пробы, по одной. onOne — проба готова. Ошибка на середине: готовые остаются. */
export function makeVoiceSamples(onOne = null) {
  const job = (sampling || Promise.resolve()).catch(() => {}).then(async () => {
    fs.mkdirSync(samplesDir(), { recursive: true });
    const c = voiceCfg(), keep = new Set(GEMINI_VOICES.map((v) => path.basename(sampleFile(v.id, c))));
    for (const f of fs.readdirSync(samplesDir())) if (/^gemini-/.test(f) && !keep.has(f)) fs.rmSync(path.join(samplesDir(), f), { force: true });
    for (const v of voiceSamples()) {
      if (!v.file) {
        const file = sampleFile(v.id, c), r = await synthesize([SAMPLE_TEXT], path.join(samplesDir(), `new-${v.id}`), { provider: 'gemini', gemini: { voice: v.id } });
        try { await runFf(['-y', '-i', r.file, '-af', 'loudnorm=I=-16:TP=-1.5', '-ar', '44100', '-b:a', '128k', file + '.part.mp3'], { timeoutMs: 60000 }); fs.renameSync(file + '.part.mp3', file); } finally { fs.rmSync(r.file, { force: true }); }
        v.file = file;
      }
      await onOne?.(v);
    }
    return voiceSamples();
  });
  const mine = job.finally(() => { if (sampling === mine) sampling = null; });
  sampling = mine;
  return mine;
}

// ---------- голос компьютера ----------
function runCmd(bin, args, input) {
  return new Promise((resolve, reject) => {
    const ch = spawn(bin, args, { windowsHide: true });
    let err = '';
    ch.stderr.on('data', (d) => { err += d; });
    ch.on('error', reject);
    ch.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.slice(-300) || `код ${code}`))));
    if (input != null) ch.stdin.end(input); else ch.stdin.end();
  });
}
// Linux (сервер): RHVoice — живые русские голоса (пакеты rhvoice, rhvoice-russian), иначе робот espeak-ng
const RHVOICE_DIRS = ['/usr/share/RHVoice/voices', '/usr/local/share/RHVoice/voices', '/usr/share/rhvoice/voices'];
function rhvoiceVoices() {
  const out = [];
  for (const d of RHVOICE_DIRS) {
    let names = [];
    try { names = fs.readdirSync(d); } catch { continue; }
    for (const n of names) {
      try {
        const info = fs.readFileSync(path.join(d, n, 'voice.info'), 'utf8');
        if (/^language=Russian/m.test(info)) out.push(/^name=(.+)$/m.exec(info)?.[1].trim() || n);
      } catch {}
    }
  }
  // сначала женский голос Anna и мужской Aleksandr — они звучат лучше остальных
  const rank = (v) => ['Anna', 'Aleksandr-hq', 'Aleksandr', 'Elena', 'Irina'].indexOf(v) + 1 || 99;
  return [...new Set(out)].sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}
const linuxTts = () => ({ rhvoice: findBin('RHVoice-test'), espeak: findBin('espeak-ng') || findBin('espeak') });

export async function systemVoices() {
  if (process.platform === 'linux') {
    const t = linuxTts();
    return [...(t.rhvoice ? rhvoiceVoices() : []), ...(t.espeak ? ['espeak-ng (робот)'] : [])];
  }
  if (process.platform !== 'darwin') return [];
  return new Promise((resolve) => {
    const ch = spawn('/usr/bin/say', ['-v', '?']); let out = '';
    ch.stdout.on('data', (d) => { out += d; });
    ch.on('error', () => resolve([]));
    ch.on('close', () => resolve([...new Set(out.split('\n').filter((l) => /ru_RU/.test(l)).map((l) => l.replace(/\s+[a-z]{2,3}_[A-Z]{2,3}\s+#.*$/, '').trim()).filter(Boolean))]));
  });
}
async function synthSystem(text, c, outBase) {
  if (process.platform === 'darwin') {
    const prepared = text.ttsByTags('say');
    const voice = c.voice || (await systemVoices())[0] || 'Milena';
    const txtFile = outBase + '.txt';
    fs.writeFileSync(txtFile, prepared.ttsText);
    const aiff = outBase + '.aiff';
    await runCmd('/usr/bin/say', ['-v', voice, '-r', String(Math.round(Number(c.rate) || 180)), '-f', txtFile, '-o', aiff]);
    fs.rmSync(txtFile, { force: true });
    return { file: aiff, prepared, alignment: null, model: 'голос Mac: ' + voice.replace(/\s*\(.*\)\s*$/, ''), chars: 0 };
  }
  if (process.platform === 'win32') {
    const prepared = text.ttsByTags('drop');
    const txtFile = outBase + '.txt', wav = outBase + '.wav';
    fs.writeFileSync(txtFile, prepared.ttsText, 'utf8');
    const ps = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; $v = $s.GetInstalledVoices() | Where-Object { $_.VoiceInfo.Culture.Name -eq 'ru-RU' } | Select-Object -First 1; if ($v) { $s.SelectVoice($v.VoiceInfo.Name) }; $s.SetOutputToWaveFile('${wav.replace(/'/g, "''")}'); $s.Speak([IO.File]::ReadAllText('${txtFile.replace(/'/g, "''")}')); $s.Dispose()`;
    await runCmd('powershell', ['-NoProfile', '-Command', ps]);
    fs.rmSync(txtFile, { force: true });
    return { file: wav, prepared, alignment: null, model: 'Windows', chars: 0 };
  }
  if (process.platform === 'linux') {
    const prepared = text.ttsByTags('drop');
    const t = linuxTts();
    const voices = t.rhvoice ? rhvoiceVoices() : [];
    const want = c.voice && !/^espeak/i.test(c.voice) && voices.includes(c.voice) ? c.voice : /^espeak/i.test(c.voice || '') ? '' : voices[0];
    const wav = outBase + '.sys.wav';
    const rate = Number(c.rate) || 180;
    if (t.rhvoice && want) {
      // скорость: 180 слов в минуту — обычная (100 %)
      await runCmd(t.rhvoice, ['-p', want, '-r', String(Math.round(Math.max(50, Math.min(200, (rate / 180) * 100)))), '-o', wav], prepared.ttsText);
      return { file: wav, prepared, alignment: null, model: 'голос сервера: ' + want, chars: 0 };
    }
    if (t.espeak) {
      const txtFile = outBase + '.txt';
      fs.writeFileSync(txtFile, prepared.ttsText, 'utf8');
      try { await runCmd(t.espeak, ['-v', 'ru', '-s', String(Math.round(rate)), '-w', wav, '-f', txtFile]); } finally { fs.rmSync(txtFile, { force: true }); }
      return { file: wav, prepared, alignment: null, model: 'голос сервера: espeak-ng', chars: 0 };
    }
    throw new Error('На сервере нет голоса: установите RHVoice (sudo apt install rhvoice rhvoice-russian) или выберите Gemini, ElevenLabs или OpenAI');
  }
  throw new Error('Голоса компьютера на этой системе нет — выберите Gemini, ElevenLabs или OpenAI');
}

let mockTts = null;
/** Для проверок: подменить озвучку ({ttsText, prepared}, outBase) → {file, alignment?}. */
export function setMockTts(fn) { mockTts = fn; }

/**
 * Озвучить сценарий.
 * @param {string[]} parts текст по сценам (с тегами интонации)
 * @param {object} [over] настройки поверх сохранённых (другой голос для одного ролика)
 * @returns {Promise<{file:string, duration:number, words:{text,part,start,end}[], provider:string, model:string, voice:string, chars:number, timed:boolean, lost:string}>}
 *   timed — время слов настоящее, а не расчётное; lost — что диктор, похоже, пропустил
 */
export async function synthesize(parts, outBase, over = {}) {
  const c = voiceCfg(over);
  const dict = parseDictionary(c.dictionary);
  const text = { ttsByTags: (tags) => prepareSpeech(parts, { tags, dict }) };
  let r, provider = c.provider;
  if (mockTts) r = await mockTts(text, outBase);
  else if (provider === 'gemini') r = await synthGemini(text, c.gemini, c.tone, outBase);
  else if (provider === 'elevenlabs') r = await synthEleven(text, c.elevenlabs, outBase);
  else if (provider === 'openai') r = await synthOpenAI(text, c.openai, c.tone, outBase);
  else { provider = 'system'; r = await synthSystem(text, c.system, outBase); }
  const prepared = r.prepared || text.ttsByTags('drop');
  // в WAV 48 кГц — дальше монтажу проще и точнее
  const wav = outBase + '.voice.wav';
  await runFf(['-y', '-i', r.file, '-ac', '1', '-ar', '48000', wav], { timeoutMs: 120000 });
  if (r.file !== wav) fs.rmSync(r.file, { force: true });
  const duration = await audioDuration(wav);
  const voice = provider === 'gemini' ? c.gemini.voice : provider === 'elevenlabs' ? c.elevenlabs.voiceName || c.elevenlabs.voiceId : provider === 'openai' ? c.openai.voice : r.model;
  const out = { file: wav, duration, provider, model: r.model || '', voice, chars: r.chars || 0, timed: true, lost: '' };
  if (r.alignment?.characters?.length) return { ...out, words: wordTimes(prepared.words, mapAlignment(prepared.ttsText, r.alignment.characters, r.alignment.character_start_times_seconds, r.alignment.character_end_times_seconds)) };
  // сервис не сказал, когда какое слово: слушаем запись ещё раз; не вышло — считаем по паузам
  const heard = !mockTts || hearMocked() ? await hearWords(wav) : null, match = heard && matchWords(prepared.words, heard, duration, (w) => prepared.ttsText.slice(w.a, w.b));
  if (match && match.share >= 0.6) return { ...out, words: match.words, lost: match.lost };
  if (match) log(`Студия: голос услышан иначе (совпало ${Math.round(match.share * 100)}%), время слов считаю по паузам`);
  return { ...out, timed: false, words: wordTimes(prepared.words, estimateAlignment(prepared.ttsText, duration, await silences(wav).catch(() => []))) };
}

/** Какая модель ElevenLabs будет выбрана (для «auto» — лучшая с русским). */
export const pickModelPublic = (c) => pickModel(c);

/** Готова ли озвучка: есть ли ключ и выбран ли голос. */
export function ttsStatus(over = {}) {
  const c = voiceCfg(over);
  if (c.provider === 'gemini') { const ok = !!geminiKey(); return { provider: 'gemini', ready: ok, error: ok ? '' : 'нет ключа Gemini («Подключения → ИИ»)', voice: c.gemini.voice }; }
  if (c.provider === 'elevenlabs') {
    const e = !c.elevenlabs.apiKey ? 'нет ключа ElevenLabs' : !c.elevenlabs.voiceId ? 'не выбран голос' : '';
    return { provider: c.provider, ready: !e, error: e, voice: c.elevenlabs.voiceName || '' };
  }
  if (c.provider === 'openai') return { provider: c.provider, ready: !!c.openai.apiKey, error: c.openai.apiKey ? '' : 'нет ключа OpenAI', voice: c.openai.voice };
  const lin = process.platform === 'linux' ? linuxTts() : null;
  const ok = process.platform === 'darwin' || process.platform === 'win32' || !!(lin && (lin.rhvoice || lin.espeak));
  return { provider: 'system', ready: ok, error: ok ? '' : lin ? 'на сервере нет голоса: установите RHVoice (sudo apt install rhvoice rhvoice-russian)' : 'на этой системе нет встроенного голоса', voice: c.system.voice || 'по умолчанию' };
}
