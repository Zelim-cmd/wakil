// Подключение ИИ. Один вход — ask(): Вакилю всё равно, кто отвечает.
//  claude-code — Claude по подписке (Pro/Max) через установленный Claude Code, без ключа;
//  codex       — ChatGPT по подписке (Plus/Pro) через установленный Codex CLI, без ключа;
//  anthropic   — Claude по ключу API;
//  openai, gemini, openrouter, deepseek, custom — любой сервис, совместимый с OpenAI, по ключу.
// Сообщения клиентов — чужой текст. Поэтому ИИ запускается без инструментов: он не может
// читать файлы, выполнять команды или ходить в интернет — только написать ответ.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { config, paths, log, patchConfig } from '../config.mjs';
import { insert, all } from '../db.mjs';

export const PRESETS = {
  'claude-code': { name: 'Claude — по подписке (Claude Code)', model: 'sonnet', smartModel: 'opus', subscription: true },
  codex: { name: 'ChatGPT — по подписке (Codex)', model: '', smartModel: '', subscription: true },
  anthropic: { name: 'Claude — по ключу API', baseUrl: 'https://api.anthropic.com', model: 'claude-sonnet-5-5', smartModel: 'claude-opus-5-5', keyUrl: 'https://console.anthropic.com/settings/keys' },
  openai: { name: 'OpenAI — по ключу API', baseUrl: 'https://api.openai.com/v1', model: 'gpt-5-mini', smartModel: 'gpt-5', keyUrl: 'https://platform.openai.com/api-keys' },
  // бесплатный ключ: Flash входит в бесплатный уровень (ai.google.dev/pricing, декабрь 2026); Pro бесплатно не всегда — поэтому и для «умных» задач Flash
  // backupModels — если основная модель перегружена (503) или у неё кончился бесплатный лимит (он у Google на каждую модель свой)
  gemini: { name: 'Google Gemini — по ключу', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', model: 'gemini-3.8-flash', smartModel: 'gemini-3.8-flash', keyUrl: 'https://aistudio.google.com/apikey',
    backupModels: ['gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite'] },
  openrouter: { name: 'OpenRouter — по ключу', baseUrl: 'https://openrouter.ai/api/v1', model: 'anthropic/claude-sonnet-4.5', smartModel: 'anthropic/claude-opus-4.1', keyUrl: 'https://openrouter.ai/keys' },
  deepseek: { name: 'DeepSeek — по ключу', baseUrl: 'https://api.deepseek.com/v1', model: 'deepseek-chat', smartModel: 'deepseek-chat', keyUrl: 'https://platform.deepseek.com/api_keys' },
  custom: { name: 'Другой сервис, совместимый с OpenAI', baseUrl: '', model: '', smartModel: '' },
};

// ---------- очередь: одновременно не больше N запросов к ИИ ----------
let running = 0;
const waiting = [];
async function slot(fn) {
  const limit = Math.max(1, Number(config().ai.concurrency) || 2);
  if (running >= limit) await new Promise((r) => waiting.push(r));
  running++;
  try { return await fn(); } finally { running--; const next = waiting.shift(); if (next) next(); }
}

/** Для проверок: подменить ИИ своим обработчиком ({system, prompt, schema, images, model}) → {ok, data|text}. */
let mock = null;
export function setMockAi(fn) { mock = fn; }

// ---------- несколько ИИ: порядок, переключение при лимите ----------
// Задачи, в которых есть переписка клиентов или их данные. Их получают только ИИ с отметкой «можно переписку клиентов»;
// ответ клиенту (reply) — и остальные, но только когда у отмеченных кончился лимит (так решил владелец, чтобы клиент не ждал).
export const CLIENT_PURPOSES = new Set(['reply', 'analyze', 'review', 'study', 'generalize', 'analyst', 'teach']);
export const PURPOSE_LABEL = { reply: 'ответы клиентам', analyze: 'разбор переписки', review: 'разбор дня', study: 'изучение стиля', generalize: 'уроки из исправлений',
  analyst: 'аналитик', teach: 'чат-учитель', supplier: 'поставщики', status: 'текст статуса', document: 'документы', studio: 'Студия', test: 'проверка связи' };

/** Список ИИ по порядку. Старые настройки (один ИИ) — список из одного. */
export function aiList() {
  const cfg = config().ai;
  const list = Array.isArray(cfg.list) && cfg.list.length ? cfg.list
    : [{ id: 'main', type: cfg.provider, model: cfg.model, smartModel: cfg.smartModel, apiKey: cfg.apiKey, baseUrl: cfg.baseUrl, clients: true, enabled: true }];
  return list.map((e, i) => ({ ...e, id: String(e.id || `ai${i + 1}`), name: e.name || PRESETS[e.type]?.name || e.type, clients: e.clients !== false, enabled: e.enabled !== false }));
}

const cooldown = new Map();      // id → { until, code } — ИИ временно пропускаем (кончился лимит, не вошли)
// busy — сервис перегружен (503): ненадолго; limit — кончился лимит; auth — нет входа или неверный ключ
const COOL_MS = { limit: 30 * 60000, auth: 15 * 60000, missing: 15 * 60000, busy: 3 * 60000 };
const WHY = { limit: 'кончился лимит', auth: 'не выполнен вход или неверный ключ', missing: 'программа не найдена' };
const cooled = (e) => (cooldown.get(e.id)?.until || 0) > Date.now();
export function aiStatus() {
  return aiList().map((e) => { const c = cooldown.get(e.id); return { id: e.id, name: e.name, type: e.type, enabled: e.enabled, clients: e.clients, pausedUntil: c && c.until > Date.now() ? c.until : 0, reason: c && c.until > Date.now() ? c.code : '' }; });
}
export function resetCooldown(id) { if (id) { cooldown.delete(String(id)); told.delete(String(id)); } else { cooldown.clear(); told.clear(); } }

/**
 * Сохранить список ИИ из панели. Ключи приходят скрытыми («••••1234») — тогда берём прежний ключ этого же ИИ.
 * Первый ИИ с доступом к переписке клиентов записывается и в старые поля (на случай возврата к старой версии).
 */
export function saveAiList(input) {
  const prev = new Map(aiList().map((e) => [e.id, e]));
  const used = new Set();
  const list = [];
  for (const [i, raw] of (Array.isArray(input) ? input : []).entries()) {
    const type = String(raw?.type || '');
    if (!PRESETS[type]) throw Object.assign(new Error(`Неизвестный вид ИИ: ${type}`), { status: 400 });
    let id = String(raw.id || '').replace(/[^\w-]/g, '').slice(0, 40) || `ai${Date.now().toString(36)}${i}`;
    while (used.has(id)) id += 'x';
    used.add(id);
    const old = prev.get(id);
    let apiKey = String(raw.apiKey ?? '').trim();
    if (apiKey.startsWith('••••') || (!apiKey && raw.keepKey)) apiKey = old?.apiKey || '';
    const effort = ['low', 'medium', 'high'].includes(raw.effort) ? raw.effort : '';
    list.push({
      id, type, name: String(raw.name || '').trim().slice(0, 60) || PRESETS[type].name,
      model: String(raw.model || '').trim(), smartModel: String(raw.smartModel || '').trim(),
      apiKey: PRESETS[type].subscription ? '' : apiKey, baseUrl: String(raw.baseUrl || '').trim(),
      effort, clients: raw.clients !== false, enabled: raw.enabled !== false,
      // запасные модели этого ИИ: не задано — по умолчанию (PRESETS), [] — без запасных
      ...(Array.isArray(raw.backupModels) ? { backupModels: raw.backupModels.map((m) => String(m).trim()).filter(Boolean).slice(0, 4) } : {}),
    });
  }
  if (!list.length) throw Object.assign(new Error('Нужен хотя бы один ИИ'), { status: 400 });
  const first = list.find((e) => e.clients && e.enabled) || list[0];
  patchConfig({ ai: { list, provider: first.type, model: first.model, smartModel: first.smartModel, apiKey: first.apiKey, baseUrl: first.baseUrl } });
  for (const id of prev.keys()) if (!used.has(id)) resetCooldown(id);
  return aiList();
}

/** Расход ИИ: сколько запросов, по каким задачам и каким ИИ, сколько ошибок. */
export function aiUsage(hours = 24) {
  const rows = all('SELECT purpose, provider, ok, error FROM ai_calls WHERE at >= ?', Date.now() - hours * 3600000);
  const by = (key) => {
    const m = new Map();
    for (const r of rows) {
      const k = r[key] || '—';
      const x = m.get(k) || { key: k, label: key === 'purpose' ? PURPOSE_LABEL[k] || k : k, calls: 0, ok: 0, limit: 0, auth: 0, other: 0 };
      x.calls++;
      if (r.ok) x.ok++;
      else { const code = String(r.error || '').split(':')[0]; if (code === 'limit') x.limit++; else if (code === 'auth') x.auth++; else x.other++; }
      m.set(k, x);
    }
    return [...m.values()].sort((a, b) => b.calls - a.calls);
  };
  return { hours, total: rows.length, ok: rows.filter((r) => r.ok).length, byPurpose: by('purpose'), byProvider: by('provider') };
}

const told = new Map();           // id → когда последний раз писали владельцу об этом ИИ (не чаще раза в 3 часа)
async function tellOwner(id, text) {
  if (Date.now() - (told.get(id) || 0) < 3 * 3600000) return;
  told.set(id, Date.now());
  try { const { notifyOwner } = await import('../notify.mjs'); await notifyOwner('info', text); } catch {}
}

/**
 * По каким ИИ идти и в каком порядке для этой задачи (порядок задаёт владелец в панели).
 * Фоновые задачи (поставщики, документы, Студия) — сначала ИИ без доступа к переписке (обычно бесплатный ключ), потом остальные.
 */
export function chainFor(purpose) {
  const list = aiList().filter((e) => e.enabled);
  if (!CLIENT_PURPOSES.has(purpose)) return [...list.filter((e) => !e.clients), ...list.filter((e) => e.clients)].map((e) => ({ e, reserve: false }));
  const ok = list.filter((e) => e.clients).map((e) => ({ e, reserve: false }));
  const reserve = purpose === 'reply' ? list.filter((e) => !e.clients).map((e) => ({ e, reserve: true })) : [];
  return [...ok, ...reserve];
}

/** Модели этого ИИ по порядку: выбранная, потом запасные (только у ИИ по ключу). */
export function modelsFor(e, smart = false) {
  const preset = PRESETS[e.type] || {};
  const main = (smart ? e.smartModel || e.model : e.model) || (smart ? preset.smartModel : preset.model) || '';
  if (preset.subscription) return [main];
  const backups = Array.isArray(e.backupModels) ? e.backupModels : preset.backupModels || [];
  return [main, ...backups.filter((m) => m && m !== main)].slice(0, 5);
}

async function runModel(e, o, model) {
  const preset = PRESETS[e.type] || {};
  const cfg = { ...config().ai, apiKey: e.apiKey || '', baseUrl: e.baseUrl || '' };
  let r;
  if (e.type === 'claude-code') r = await runClaude({ ...o, model });
  // Codex: ответы клиентам и «умные» задачи — обычное «средне»; разбор чатов, поставщики и прочий фон — «мало» (экономит лимит)
  else if (e.type === 'codex') r = await runCodex({ ...o, model, effort: e.effort || (o.smart || o.purpose === 'reply' || o.purpose === 'teach' ? 'medium' : 'low') });
  else if (e.type === 'anthropic') r = await runAnthropic({ ...o, model, cfg, preset });
  else r = await runOpenAI({ ...o, model, cfg, preset });
  if (r.ok && o.schema && r.data === undefined) {
    const data = parseJson(r.text);
    if (data === undefined) return { ok: false, code: 'format', message: 'ИИ ответил не в том формате: ' + String(r.text).slice(0, 200), model };
    r.data = data;
  }
  return { ...r, model };
}

/**
 * Один ИИ: выбранная модель; если она перегружена, у неё кончился лимит или её нет — запасные модели этого же ИИ.
 * Неверный ключ, долгий ответ — сразу ошибка (запасные модели тут не помогут).
 */
async function runOne(e, o) {
  if (runnerOverride) return runnerOverride(e, o);
  const models = modelsFor(e, o.smart);
  let first = null;
  for (const [i, model] of models.entries()) {
    const r = await runModel(e, o, model);
    if (r.ok) return i ? { ...r, note: `основная модель ${models[0]} ${{ busy: 'сейчас перегружена', limit: 'исчерпала лимит', notfound: 'недоступна' }[first.code] || 'не ответила'}` } : r;
    if (!first) first = r;
    if (i === 0 && !['busy', 'limit', 'notfound'].includes(r.code)) return r;
  }
  return models.length > 1 ? { ...first, message: `${first.message} (запасные модели тоже не ответили: ${models.slice(1).join(', ')})` } : first;
}

/**
 * Спросить ИИ.
 * @param {{purpose:string, system:string, prompt:string, schema?:object, images?:{path:string,mime:string}[], smart?:boolean, timeoutMs?:number, maxTokens?:number}} o
 *   images: картинки, а для Claude — и PDF (mime application/pdf)
 * @returns {Promise<{ok:true, data?:any, text:string} | {ok:false, code:string, message:string}>}
 *   code: auth (не вошли / неверный ключ) | limit (кончился лимит подписки) | missing (программа не установлена) | timeout | format | error
 */
export async function ask(o) {
  if (mock) return askMock(o);
  const chain = chainFor(o.purpose);
  if (!chain.length) return { ok: false, code: 'auth', message: CLIENT_PURPOSES.has(o.purpose) ? 'Нет ИИ, которому можно доверить переписку клиентов (Подключения → ИИ)' : 'Не подключён ни один ИИ' };
  // ИИ на паузе (лимит) пропускаем; если на паузе все — пробуем того, у кого пауза кончится раньше
  let todo = chain.filter((x) => !cooled(x.e));
  if (!todo.length) todo = [...chain].sort((a, b) => cooldown.get(a.e.id).until - cooldown.get(b.e.id).until).slice(0, 1);
  let last = null;
  const limited = new Set(chain.filter((x) => cooled(x.e) && cooldown.get(x.e.id).code === 'limit').map((x) => x.e.id));
  for (const { e, reserve } of todo) {
    // запасной ИИ для ответа клиенту — только если у всех основных кончился лимит
    if (reserve && !chain.filter((x) => !x.reserve).every((x) => limited.has(x.e.id))) continue;
    const started = Date.now();
    const res = await slot(async () => { try { return await runOne(e, o); } catch (err) { return { ok: false, code: 'error', message: err.message || String(err) }; } });
    try {
      insert('ai_calls', { at: started, purpose: o.purpose || '', provider: e.name, model: res.model || '', ms: Date.now() - started, ok: res.ok ? 1 : 0, error: res.ok ? '' : `${res.code}: ${res.message}`.slice(0, 500) });
    } catch {}
    if (res.ok) {
      if (cooldown.has(e.id)) cooldown.delete(e.id);
      return { ...res, provider: e.name };
    }
    log('ИИ ошибка', o.purpose, e.name, res.code, res.message);
    last = res;
    if (COOL_MS[res.code]) {
      const was = cooldown.get(e.id);
      cooldown.set(e.id, { until: Date.now() + COOL_MS[res.code], code: res.code });
      if (res.code === 'limit') limited.add(e.id);
      // «перегружен» — дело минут, владельца не беспокоим
      if (WHY[res.code] && (!was || was.until < Date.now())) {
        const next = chain.find((x) => x.e.id !== e.id && !cooled(x.e));
        tellOwner(e.id, `⚠️ ИИ «${e.name}»: ${WHY[res.code]}. ${next ? `Пока работаю через «${next.e.name}», к «${e.name}» вернусь сам.` : 'Других ИИ нет — добавьте запасной в «Подключения → ИИ».'}`);
      }
    }
  }
  return last || { ok: false, code: 'limit', message: 'Все ИИ сейчас недоступны' };
}

async function askMock(o) {
  const started = Date.now();
  const res = await slot(async () => {
    try {
      const r = await mock({ ...o, model: '' });
      if (r.ok && o.schema && r.data === undefined) {
        const data = parseJson(r.text);
        if (data === undefined) return { ok: false, code: 'format', message: 'ИИ ответил не в том формате' };
        r.data = data;
      }
      return r;
    } catch (e) { return { ok: false, code: 'error', message: e.message || String(e) }; }
  });
  try { insert('ai_calls', { at: started, purpose: o.purpose || '', provider: 'mock', model: '', ms: Date.now() - started, ok: res.ok ? 1 : 0, error: res.ok ? '' : `${res.code}: ${res.message}`.slice(0, 500) }); } catch {}
  return res;
}

/** Для проверок: прогнать настоящую цепочку ИИ с подменёнными исполнителями. */
export function setRunner(fn) { runnerOverride = fn; }
let runnerOverride = null;

/** Достаём JSON из ответа, даже если ИИ обернул его в ```json … ``` или добавил слова. */
export function parseJson(text) {
  if (text == null) return undefined;
  if (typeof text === 'object') return text;
  const s = String(text).trim();
  try { return JSON.parse(s); } catch {}
  const fence = s.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) { try { return JSON.parse(fence[1]); } catch {} }
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a >= 0 && b > a) { try { return JSON.parse(s.slice(a, b + 1)); } catch {} }
  return undefined;
}

const schemaHint = (schema) =>
  `\n\nОТВЕТ: верни только JSON-объект без пояснений и без \`\`\`, строго по этой схеме:\n${JSON.stringify(schema)}`;

// ---------- поиск программ ----------
function findBin(name, explicit) {
  if (explicit && fs.existsSync(explicit)) return explicit;
  const home = os.homedir();
  const win = process.platform === 'win32';
  const exts = win ? ['.exe', '.cmd', '.bat', ''] : [''];
  const dirs = [
    ...(process.env.PATH || '').split(path.delimiter),
    path.join(home, '.local', 'bin'),
    path.join(home, '.claude', 'local'),
    path.join(home, '.npm-global', 'bin'),
    '/opt/homebrew/bin', '/usr/local/bin',
    win ? path.join(process.env.APPDATA || '', 'npm') : '',
  ].filter(Boolean);
  for (const d of dirs) for (const e of exts) {
    const p = path.join(d, name + e);
    try { if (fs.statSync(p).isFile()) return p; } catch {}
  }
  return null;
}

/** Запуск программы; на Windows .cmd-файлы запускаются через оболочку (аргументы при этом в кавычках). */
function runProcess(bin, args, { input, timeoutMs, env, cwd }) {
  return new Promise((resolve) => {
    const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
    const q = (a) => `"${String(a).replace(/"/g, '\\"')}"`;
    let child;
    try {
      child = shell
        ? spawn(q(bin), args.map(q), { shell: true, env, cwd, windowsHide: true })
        : spawn(bin, args, { env, cwd, windowsHide: true });
    } catch (e) { return resolve({ code: -1, stdout: '', stderr: e.message, spawnError: e }); }
    let stdout = '', stderr = '', done = false;
    const timer = setTimeout(() => { if (!done) { try { child.kill('SIGTERM'); } catch {} finish(-2); } }, timeoutMs);
    const finish = (code, spawnError) => { if (done) return; done = true; clearTimeout(timer); resolve({ code, stdout, stderr, spawnError }); };
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (e) => finish(-1, e));
    child.on('close', (code) => finish(code));
    child.stdin.on('error', () => {});
    if (input != null) child.stdin.end(input); else child.stdin.end();
  });
}

function classify(text) {
  const t = String(text || '');
  if (/usage limit|rate.?limit|limit reached|out of (extra )?usage|quota|429|too many requests|лимит/i.test(t)) return 'limit';
  if (/not logged in|please run \/login|login|invalid api key|unauthori[sz]ed|401|authentication|auth/i.test(t)) return 'auth';
  return 'error';
}

/** Картинка или PDF целиком (PDF читают только Claude Code и API Anthropic — сканы, таблицы). */
function claudeBlock(img) {
  const data = fs.readFileSync(img.path).toString('base64');
  if (img.mime === 'application/pdf') return { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } };
  return { type: 'image', source: { type: 'base64', media_type: img.mime || 'image/jpeg', data } };
}
/** Может ли выбранный ИИ прочитать PDF сам (нужно для сканов без текста). */
export function canReadPdf(purpose = 'document') {
  if (mock) return true;
  const chain = chainFor(purpose);
  return chain.length > 0 && chain.every((x) => ['claude-code', 'anthropic'].includes(x.e.type));
}

function workDir() { fs.mkdirSync(paths.aiWork, { recursive: true }); return paths.aiWork; }
const tmpName = (ext) => path.join(workDir(), `${Date.now()}-${crypto.randomBytes(4).toString('hex')}${ext}`);

// ---------- Claude Code (подписка) ----------
const CLAUDE_OPTIONAL = ['--setting-sources', '--strict-mcp-config', '--permission-prompts', '--disable-slash-commands', '--no-session-persistence'];

async function runClaude({ system, prompt, schema, images = [], model, timeoutMs = 240000 }) {
  const bin = findBin('claude', config().ai.claudePath);
  if (!bin) return { ok: false, code: 'missing', message: 'Claude Code не найден. Установите его и войдите в свой аккаунт (см. инструкцию в README).' };
  const sysFile = tmpName('.txt');
  fs.writeFileSync(sysFile, system);
  const content = [];
  for (const img of images) {
    try { content.push(claudeBlock(img)); } catch {}
  }
  content.push({ type: 'text', text: prompt });
  const input = JSON.stringify({ type: 'user', message: { role: 'user', content } }) + '\n';
  const env = { ...process.env };
  // только подписка: ключи API и следы родительской сессии Claude Code не передаём
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_SSE_PORT']) delete env[k];
  const build = (minimal) => {
    const a = ['-p'];
    if (model) a.push('--model', model);
    if (!minimal) a.push('--setting-sources', '', '--strict-mcp-config', '--permission-prompts', 'none', '--disable-slash-commands', '--no-session-persistence');
    a.push('--tools', '', '--system-prompt-file', sysFile, '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose');
    // на Windows через оболочку JSON-схему в аргументе не передать — тогда просим формат словами
    const shell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
    if (schema && !shell) a.push('--json-schema', JSON.stringify(schema));
    return a;
  };
  try {
    let r = await runProcess(bin, build(false), { input, timeoutMs, env, cwd: workDir() });
    if (/unknown option|unrecognized|unexpected argument/i.test(r.stderr) && CLAUDE_OPTIONAL.some((f) => r.stderr.includes(f))) {
      r = await runProcess(bin, build(true), { input, timeoutMs, env, cwd: workDir() });
    }
    if (r.code === -2) return { ok: false, code: 'timeout', message: 'Claude долго не отвечал' };
    if (r.spawnError) return { ok: false, code: 'missing', message: r.spawnError.message };
    let result = null;
    for (const line of r.stdout.split('\n')) {
      if (!line.trim()) continue;
      try { const m = JSON.parse(line); if (m.type === 'result') result = m; } catch {}
    }
    if (!result) return { ok: false, code: classify(r.stderr + r.stdout), message: (r.stderr || r.stdout || 'нет ответа').slice(-500) };
    if (result.is_error || result.subtype !== 'success') {
      const msg = String(result.result || result.subtype || 'ошибка');
      return { ok: false, code: result.api_error_status === 429 ? 'limit' : classify(msg), message: msg.slice(0, 500) };
    }
    const text = typeof result.result === 'string' ? result.result : JSON.stringify(result.result);
    return { ok: true, text, data: schema ? (result.structured_output ?? parseJson(text)) : undefined };
  } finally {
    fs.rm(sysFile, { force: true }, () => {});
  }
}

// ---------- Codex (подписка ChatGPT) ----------
// Отключаем у Codex всё, кроме ответа текстом: команды, браузер, плагины, поиск.
const CODEX_OFF = ['shell_tool', 'unified_exec', 'apps', 'browser_use', 'browser_use_external', 'computer_use', 'image_generation',
  'multi_agent', 'plugins', 'remote_plugin', 'skill_search', 'tool_suggest', 'code_mode_host', 'in_app_browser', 'hooks', 'goals', 'shell_snapshot'];

async function runCodex({ system, prompt, schema, images = [], model, effort = 'low', timeoutMs = 300000 }) {
  const bin = findBin('codex', config().ai.codexPath);
  if (!bin) return { ok: false, code: 'missing', message: 'Codex не найден. Установите его и войдите через свой аккаунт ChatGPT (см. README).' };
  const out = tmpName('.out.txt');
  const schemaFile = schema ? tmpName('.schema.json') : null;
  if (schemaFile) fs.writeFileSync(schemaFile, JSON.stringify(strictSchema(schema)));
  let noEffort = false;
  const build = (off) => {
    const a = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral', '--ignore-rules', '--ignore-user-config', '--color', 'never', '-C', workDir()];
    for (const f of off) a.push('--disable', f);
    a.push('-c', 'web_search="disabled"');
    // меньше «размышлений» — меньше расход лимита подписки (для ответов клиентам хватает low)
    if (effort && !noEffort) a.push('-c', `model_reasoning_effort="${effort}"`);
    if (model) a.push('-m', model);
    if (schemaFile) a.push('--output-schema', schemaFile);
    for (const img of images) if (img.mime !== 'application/pdf') a.push('-i', img.path);
    a.push('-o', out, '-');
    return a;
  };
  const input = `${system}\n\nУ тебя нет инструментов: ничего не выполняй и не читай файлы, только напиши ответ.\n\n=====\n\n${prompt}`;
  try {
    let r = await runProcess(bin, build(CODEX_OFF), { input, timeoutMs, cwd: workDir(), env: process.env });
    if (r.code !== 0 && /reasoning_effort|reasoning effort/i.test(r.stderr)) { noEffort = true; r = await runProcess(bin, build(CODEX_OFF), { input, timeoutMs, cwd: workDir(), env: process.env }); }
    // старая или новая версия Codex может не знать часть названий — тогда отключаем только главное
    if (r.code !== 0 && /unknown feature|invalid value|unrecognized|not a valid feature/i.test(r.stderr)) {
      r = await runProcess(bin, build(['shell_tool', 'unified_exec']), { input, timeoutMs, cwd: workDir(), env: process.env });
    }
    if (r.code === -2) return { ok: false, code: 'timeout', message: 'ChatGPT долго не отвечал' };
    if (r.spawnError) return { ok: false, code: 'missing', message: r.spawnError.message };
    let text = '';
    try { text = fs.readFileSync(out, 'utf8').trim(); } catch {}
    if (r.code !== 0 || !text) {
      const err = (r.stderr + '\n' + r.stdout).split('\n').filter((l) => /error|limit|login|auth/i.test(l)).slice(-3).join(' ') || r.stderr.slice(-400);
      return { ok: false, code: classify(err), message: err.slice(0, 500) || 'нет ответа' };
    }
    return { ok: true, text };
  } finally {
    fs.rm(out, { force: true }, () => {});
    if (schemaFile) fs.rm(schemaFile, { force: true }, () => {});
  }
}

/** Схема для строгого режима OpenAI/Codex: у каждого объекта все поля обязательны и лишних нет. */
export function strictSchema(s) {
  if (Array.isArray(s)) return s.map(strictSchema);
  if (!s || typeof s !== 'object') return s;
  const o = { ...s };
  if (o.properties) {
    o.properties = Object.fromEntries(Object.entries(o.properties).map(([k, v]) => [k, strictSchema(v)]));
    o.required = Object.keys(o.properties);
    o.additionalProperties = false;
  }
  if (o.items) o.items = strictSchema(o.items);
  return o;
}

// ---------- по ключу API ----------
async function fetchJson(url, opts, timeoutMs) {
  const r = await fetch(url, { ...opts, signal: AbortSignal.timeout(timeoutMs) });
  const body = await r.text();
  if (!r.ok) {
    // Gemini на неверный ключ отвечает 400 API_KEY_INVALID, на лимит — 429 RESOURCE_EXHAUSTED, на перегрузку — 503 UNAVAILABLE
    const code = r.status === 401 || r.status === 403 || /API_KEY_INVALID|api key not valid|valid API key/i.test(body) ? 'auth'
      : r.status === 429 || /quota|credit|insufficient|RESOURCE_EXHAUSTED/i.test(body) ? 'limit'
      : [500, 502, 503, 504, 529].includes(r.status) || /overloaded|UNAVAILABLE|high demand/i.test(body) ? 'busy'
      : r.status === 404 || /NOT_FOUND|not found|does not exist/i.test(body) ? 'notfound' : 'error';
    // понятный текст вместо JSON: «503: This model is currently experiencing high demand…»
    let msg = '';
    try { const j = JSON.parse(body); const x = Array.isArray(j) ? j[0] : j; msg = x?.error?.message || x?.message || ''; } catch {}
    const e = new Error(`${r.status}: ${(msg || body).slice(0, 400)}`); e.code = code; e.status = r.status; e.body = body; throw e;
  }
  return JSON.parse(body);
}

async function runAnthropic({ system, prompt, schema, images = [], model, cfg, preset, timeoutMs = 180000, maxTokens = 4096 }) {
  if (!cfg.apiKey) return { ok: false, code: 'auth', message: 'Нет ключа API' };
  const content = [];
  for (const img of images) {
    try { content.push(claudeBlock(img)); } catch {}
  }
  content.push({ type: 'text', text: prompt + (schema ? schemaHint(schema) : '') });
  try {
    const j = await fetchJson(`${(cfg.baseUrl || preset.baseUrl).replace(/\/+$/, '')}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': cfg.apiKey, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model, max_tokens: maxTokens, system, messages: [{ role: 'user', content }] }),
    }, timeoutMs);
    const text = (j.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
    return { ok: true, text };
  } catch (e) {
    return { ok: false, code: e.name === 'TimeoutError' ? 'timeout' : e.code || 'error', message: e.message };
  }
}

let busyRetryMs = 2000;
/** Для проверок: без паузы перед повтором. */
export function setBusyRetryMs(ms) { busyRetryMs = ms; }

async function runOpenAI({ system, prompt, schema, images: allImages = [], model, cfg, preset, timeoutMs = 180000, maxTokens }) {
  const images = allImages.filter((i) => i.mime !== 'application/pdf');
  const base = (cfg.baseUrl || preset.baseUrl || '').replace(/\/+$/, '');
  if (!base) return { ok: false, code: 'error', message: 'Не указан адрес сервиса' };
  if (!cfg.apiKey && !/localhost|127\.0\.0\.1/.test(base)) return { ok: false, code: 'auth', message: 'Нет ключа API' };
  const parts = [];
  for (const img of images) {
    try { parts.push({ type: 'image_url', image_url: { url: `data:${img.mime || 'image/jpeg'};base64,${fs.readFileSync(img.path).toString('base64')}` } }); } catch {}
  }
  parts.push({ type: 'text', text: prompt + (schema ? schemaHint(schema) : '') });
  const body = { model, messages: [{ role: 'system', content: system }, { role: 'user', content: images.length ? parts : parts[parts.length - 1].text }] };
  const headers = { 'content-type': 'application/json', authorization: `Bearer ${cfg.apiKey}` };
  try {
    let j;
    const post = async (b) => {
      try { return await fetchJson(`${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(b) }, timeoutMs); }
      catch (e) {
        // перегрузка обычно на секунды — одна повторная попытка, потом запасная модель
        if (e.code !== 'busy') throw e;
        await new Promise((r) => setTimeout(r, busyRetryMs));
        return fetchJson(`${base}/chat/completions`, { method: 'POST', headers, body: JSON.stringify(b) }, timeoutMs);
      }
    };
    try {
      j = await post(schema ? { ...body, response_format: { type: 'json_object' } } : body);
    } catch (e) {
      if (!(schema && e.status === 400 && /response_format|json/i.test(e.body || ''))) throw e;
      j = await post(body);
    }
    return { ok: true, text: j.choices?.[0]?.message?.content || '' };
  } catch (e) {
    return { ok: false, code: e.name === 'TimeoutError' ? 'timeout' : e.code || 'error', message: e.message };
  }
}

// модели, которые не пишут текст (озвучка, картинки, векторы…) или плохо держат инструкцию — в выбор не показываем
const SKIP_MODEL = /embed|tts|live|audio|image|imagen|veo|aqa|transcri|robotics|translate|computer-use|gemma|learnlm|banana|lyria|whisper|dall-e|moderation|realtime|search-preview/i;

/**
 * Какие модели доступны этому ИИ — для выбора в панели. Ключ можно передать новый (ещё не сохранённый)
 * или скрытый «••••1234» — тогда берём сохранённый ключ этого ИИ по id.
 */
export async function listModels({ id, type, apiKey, baseUrl } = {}) {
  const saved = id ? aiList().find((x) => x.id === String(id)) : null;
  const t = type || saved?.type;
  const preset = PRESETS[t];
  if (!preset) return { ok: false, code: 'error', message: 'Неизвестный вид ИИ' };
  let key = String(apiKey ?? '').trim();
  if (!key || key.startsWith('••••')) key = saved?.apiKey || '';
  const base = String(baseUrl || saved?.baseUrl || preset.baseUrl || '').replace(/\/+$/, '');
  let models = [];
  try {
    if (t === 'claude-code') {
      models = [{ id: 'sonnet', name: 'Sonnet — быстро и умно' }, { id: 'opus', name: 'Opus — умнее, но медленнее и тратит больше лимита' }, { id: 'haiku', name: 'Haiku — самая быстрая' }];
    } else if (t === 'codex') {
      return { ok: true, models: [], note: 'Модель выбирает подписка ChatGPT. Нужна другая — впишите её название вручную.' };
    } else {
      if (!base) return { ok: false, code: 'error', message: 'Не указан адрес сервиса' };
      if (!key && !/localhost|127\.0\.0\.1/.test(base)) return { ok: false, code: 'auth', message: 'Сначала вставьте ключ' };
      if (t === 'gemini') {
        // родной список Google: в нём видно, какие модели умеют отвечать текстом
        const root = base.replace(/\/openai$/, '');
        let token = '', pages = 0;
        do {
          const j = await fetchJson(`${root}/models?pageSize=1000${token ? '&pageToken=' + encodeURIComponent(token) : ''}`, { headers: { 'x-goog-api-key': key } }, 30000);
          for (const m of j.models || []) {
            if ((m.supportedGenerationMethods || []).includes('generateContent')) models.push({ id: String(m.name || '').replace(/^models\//, ''), name: m.displayName || '' });
          }
          token = j.nextPageToken || '';
        } while (token && ++pages < 5);
      } else if (t === 'anthropic') {
        const j = await fetchJson(`${base}/v1/models?limit=100`, { headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01' } }, 30000);
        models = (j.data || []).map((m) => ({ id: m.id, name: m.display_name || '' }));
      } else {
        const j = await fetchJson(`${base}/models`, { headers: { authorization: `Bearer ${key}` } }, 30000);
        models = (j.data || []).map((m) => ({ id: String(m.id || '').replace(/^models\//, ''), name: m.name || '' }));
      }
    }
  } catch (e) {
    return { ok: false, code: e.name === 'TimeoutError' ? 'timeout' : e.code || 'error', message: e.message };
  }
  // рекомендованная и запасные — сверху, остальные — новые версии выше старых
  const top = [preset.model, ...(preset.backupModels || [])];
  const seen = new Set();
  models = models.filter((m) => m.id && !SKIP_MODEL.test(m.id) && !seen.has(m.id) && seen.add(m.id))
    .map((m) => ({ ...m, recommended: m.id === preset.model, backup: (preset.backupModels || []).includes(m.id) }))
    .sort((a, b) => {
      const ia = top.indexOf(a.id), ib = top.indexOf(b.id);
      if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      return b.id.localeCompare(a.id, 'en', { numeric: true });
    });
  return { ok: true, models };
}

/** Проверка подключения из панели: один ИИ по id или вся цепочка. */
export async function testAi(id) {
  const schema = { type: 'object', properties: { ok: { type: 'boolean' }, hello: { type: 'string' } }, required: ['ok', 'hello'] };
  if (id) {
    const e = aiList().find((x) => x.id === String(id));
    if (!e) return { ok: false, code: 'error', message: 'Нет такого ИИ' };
    const r = await slot(() => runOne(e, { purpose: 'test', system: 'Ты проверка связи.', prompt: 'Ответь JSON: {"ok": true, "hello": "<приветствие на русском, 3 слова>"}', schema, timeoutMs: 120000 }).catch((err) => ({ ok: false, code: 'error', message: err.message })));
    if (r.ok) cooldown.delete(e.id);
    return r.ok ? { ok: true, text: r.data?.hello || r.text, model: r.model || '', note: r.note || '' } : r;
  }
  const r = await ask({
    purpose: 'test', system: 'Ты проверка связи.', prompt: 'Ответь JSON: {"ok": true, "hello": "<приветствие на русском, 3 слова>"}',
    schema: { type: 'object', properties: { ok: { type: 'boolean' }, hello: { type: 'string' } }, required: ['ok', 'hello'] },
    timeoutMs: 120000,
  });
  return r.ok ? { ok: true, text: r.data?.hello || r.text } : r;
}
