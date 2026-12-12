// Озвучка роликов.
//  elevenlabs — самый живой голос (ключ API, от $6 в месяц): сотни голосов, можно говорить голосом владельца,
//               эмоциональность/стиль/скорость, теги интонации [warmly] [excited] [pause] у моделей v3/v4,
//               метки времени каждого символа — субтитры точно совпадают с речью;
//  openai     — gpt-4o-mini-tts: интонацию задаём словами (ключ API OpenAI с балансом);
//  system     — голос, встроенный в компьютер (Mac — Milena, Windows — голос системы): бесплатно, звучит как робот.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { config, log } from '../config.mjs';
import { prepareSpeech, parseDictionary, mapAlignment, estimateAlignment, wordTimes } from './text.mjs';
import { audioDuration, silences, runFf } from './ffmpeg.mjs';
import { VOICE_DEFAULTS } from './defaults.mjs';
import { findBin } from '../sysbin.mjs';
export { VOICE_DEFAULTS };

export const VOICE_PROVIDERS = {
  elevenlabs: 'ElevenLabs — самый живой голос (рекомендую)',
  openai: 'OpenAI — интонация словами',
  system: 'Голос компьютера — бесплатно, но звучит как робот',
};
export const OPENAI_VOICES = ['coral', 'sage', 'ash', 'ballad', 'verse', 'alloy', 'echo', 'fable', 'nova', 'onyx', 'shimmer', 'marin', 'cedar'];
const EL = 'https://api.elevenlabs.io';

export function voiceCfg(over = {}) {
  const v = config().studio?.voice || {};
  const m = (a, b) => ({ ...a, ...(b || {}) });
  const base = { ...VOICE_DEFAULTS, ...v, elevenlabs: m(VOICE_DEFAULTS.elevenlabs, v.elevenlabs), openai: m(VOICE_DEFAULTS.openai, v.openai), system: m(VOICE_DEFAULTS.system, v.system) };
  return { ...base, ...over, elevenlabs: m(base.elevenlabs, over.elevenlabs), openai: m(base.openai, over.openai), system: m(base.system, over.system) };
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
    throw new Error('На сервере нет голоса: установите RHVoice (sudo apt install rhvoice rhvoice-russian) или выберите ElevenLabs / OpenAI');
  }
  throw new Error('Голоса компьютера на этой системе нет — выберите ElevenLabs или OpenAI');
}

let mockTts = null;
/** Для проверок: подменить озвучку ({ttsText, prepared}, outBase) → {file, alignment?}. */
export function setMockTts(fn) { mockTts = fn; }

/**
 * Озвучить сценарий.
 * @param {string[]} parts текст по сценам (с тегами интонации)
 * @param {object} [over] настройки поверх сохранённых (другой голос для одного ролика)
 * @returns {Promise<{file:string, duration:number, words:{text,part,start,end}[], provider:string, model:string, voice:string, chars:number}>}
 */
export async function synthesize(parts, outBase, over = {}) {
  const c = voiceCfg(over);
  const dict = parseDictionary(c.dictionary);
  const text = { ttsByTags: (tags) => prepareSpeech(parts, { tags, dict }) };
  let r, provider = c.provider;
  if (mockTts) r = await mockTts(text, outBase);
  else if (provider === 'elevenlabs') r = await synthEleven(text, c.elevenlabs, outBase);
  else if (provider === 'openai') r = await synthOpenAI(text, c.openai, c.tone, outBase);
  else { provider = 'system'; r = await synthSystem(text, c.system, outBase); }
  const prepared = r.prepared || text.ttsByTags('drop');
  // в WAV 48 кГц — дальше монтажу проще и точнее
  const wav = outBase + '.voice.wav';
  await runFf(['-y', '-i', r.file, '-ac', '1', '-ar', '48000', wav], { timeoutMs: 120000 });
  if (r.file !== wav) fs.rmSync(r.file, { force: true });
  const duration = await audioDuration(wav);
  let align;
  if (r.alignment?.characters?.length) align = mapAlignment(prepared.ttsText, r.alignment.characters, r.alignment.character_start_times_seconds, r.alignment.character_end_times_seconds);
  else align = estimateAlignment(prepared.ttsText, duration, await silences(wav).catch(() => []));
  const voice = provider === 'elevenlabs' ? c.elevenlabs.voiceName || c.elevenlabs.voiceId : provider === 'openai' ? c.openai.voice : r.model;
  return { file: wav, duration, words: wordTimes(prepared.words, align), provider, model: r.model || '', voice, chars: r.chars || 0, timed: !!r.alignment };
}

/** Какая модель ElevenLabs будет выбрана (для «auto» — лучшая с русским). */
export const pickModelPublic = (c) => pickModel(c);

/** Готова ли озвучка: есть ли ключ и выбран ли голос. */
export function ttsStatus() {
  const c = voiceCfg();
  if (c.provider === 'elevenlabs') {
    const e = !c.elevenlabs.apiKey ? 'нет ключа ElevenLabs' : !c.elevenlabs.voiceId ? 'не выбран голос' : '';
    return { provider: c.provider, ready: !e, error: e, voice: c.elevenlabs.voiceName || '' };
  }
  if (c.provider === 'openai') return { provider: c.provider, ready: !!c.openai.apiKey, error: c.openai.apiKey ? '' : 'нет ключа OpenAI', voice: c.openai.voice };
  const lin = process.platform === 'linux' ? linuxTts() : null;
  const ok = process.platform === 'darwin' || process.platform === 'win32' || !!(lin && (lin.rhvoice || lin.espeak));
  return { provider: 'system', ready: ok, error: ok ? '' : lin ? 'на сервере нет голоса: установите RHVoice (sudo apt install rhvoice rhvoice-russian)' : 'на этой системе нет встроенного голоса', voice: c.system.voice || 'по умолчанию' };
}
