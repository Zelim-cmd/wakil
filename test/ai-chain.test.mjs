// Несколько ИИ: порядок владельца, переключение при лимите, переписка клиентов — только «доверенным» ИИ.
// Настоящие ИИ не вызываются: исполнители подменены через setRunner.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-ai-'));
process.env.WAKIL_DATA = DIR;

const { loadConfig, patchConfig, publicConfig, config, paths } = await import('../src/config.mjs');
const db = await import('../src/db.mjs');
const ai = await import('../src/ai/providers.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const LIST = [
  { id: 'gpt', type: 'codex', name: 'ChatGPT', clients: true, enabled: true },
  { id: 'gem', type: 'gemini', name: 'Gemini', apiKey: 'AIzaSECRET1234', clients: false, enabled: true },
];
let calls = [];
let behave = {};   // id → 'ok' | 'limit' | 'auth' | 'timeout'
const ask = (purpose) => ai.ask({ purpose, system: 's', prompt: 'p' });

before(() => {
  loadConfig();
  db.openDb(paths.db);
  ai.setMockAi(null);
  ai.setRunner(globalThis.__runner = async (e, o) => {
    calls.push({ id: e.id, purpose: o.purpose });
    const b = behave[e.id] || 'ok';
    if (b === 'ok') return { ok: true, text: `ответ от ${e.id}` };
    if (b === 'fast') return { ok: false, code: 'limit', brief: true, message: 'exceeded retry limit, last status: 429 Too Many Requests' };
    return { ok: false, code: b, message: b === 'limit' ? "You've hit your usage limit" : b };
  });
});
beforeEach(() => {
  patchConfig({ ai: { list: LIST } });
  ai.resetCooldown();
  calls = []; behave = {};
  db.run('DELETE FROM events');
});
after(async () => { ai.setRunner(null); await sleep(100); db.closeDb(); fs.rmSync(DIR, { recursive: true, force: true }); setTimeout(() => process.exit(0), 50); });

const ownerNotes = () => db.all("SELECT data FROM events WHERE type = 'notify'").map((r) => JSON.parse(r.data).text);

test('старые настройки (один ИИ) работают как список из одного', () => {
  patchConfig({ ai: { list: [], provider: 'codex', model: '' } });
  const l = ai.aiList();
  assert.equal(l.length, 1);
  assert.equal(l[0].type, 'codex');
  assert.equal(l[0].clients, true);
});

test('ответ клиенту — первым по списку ИИ с доступом к переписке', async () => {
  const r = await ask('reply');
  assert.ok(r.ok);
  assert.equal(r.provider, 'ChatGPT');
  assert.deepEqual(calls.map((c) => c.id), ['gpt']);
  const row = db.get('SELECT provider, ok FROM ai_calls ORDER BY id DESC LIMIT 1');
  assert.equal(row.provider, 'ChatGPT');
});

test('фоновые задачи (поставщики) — сначала бесплатный ИИ без доступа к переписке', async () => {
  const r = await ask('supplier');
  assert.equal(r.provider, 'Gemini');
  assert.deepEqual(calls.map((c) => c.id), ['gem']);
});

test('кончился лимит подписки: ответ клиенту пишет Gemini, владельцу — одно предупреждение, потом ChatGPT пропускаем', async () => {
  behave.gpt = 'limit';
  const r1 = await ask('reply');
  assert.ok(r1.ok);
  assert.equal(r1.provider, 'Gemini');
  assert.deepEqual(calls.map((c) => c.id), ['gpt', 'gem']);
  await sleep(50);
  const notes = ownerNotes();
  assert.equal(notes.length, 1);
  assert.match(notes[0], /ChatGPT.*кончился лимит/);
  // следующий ответ — сразу к запасному, без лишнего обращения к ChatGPT
  calls = [];
  const r2 = await ask('reply');
  assert.equal(r2.provider, 'Gemini');
  assert.deepEqual(calls.map((c) => c.id), ['gem']);
  await sleep(50);
  assert.equal(ownerNotes().length, 1, 'второй раз владельцу не пишем');
  const st = ai.aiStatus().find((x) => x.id === 'gpt');
  assert.equal(st.reason, 'limit');
  assert.ok(st.pausedUntil > Date.now());
});

test('слишком много запросов сразу: клиенту отвечает запасной, владельца не тревожим, ChatGPT вернётся через пару минут', async () => {
  assert.ok(ai.tooFast('ERROR: exceeded retry limit, last status: 429 Too Many Requests'));
  assert.ok(!ai.tooFast("You've hit your usage limit. 429"));
  behave.gpt = 'fast';
  assert.equal((await ask('exam')).ok, false);
  assert.equal(ai.aiStatus().find((x) => x.id === 'gpt').pausedUntil, 0, 'экзамен не отключает ИИ клиентам');
  assert.equal((await ask('reply')).provider, 'Gemini');
  const until = ai.aiStatus().find((x) => x.id === 'gpt').pausedUntil;
  assert.ok(until > Date.now() && until < Date.now() + 3 * 60000);
  await sleep(50);
  assert.equal(ownerNotes().length, 0);
});

test('разбор переписки клиента бесплатному ИИ не уходит даже при лимите подписки', async () => {
  behave.gpt = 'limit';
  for (const purpose of ['analyze', 'review', 'study', 'teach']) {
    ai.resetCooldown(); calls = [];
    const r = await ask(purpose);
    assert.equal(r.ok, false, purpose);
    assert.deepEqual(calls.map((c) => c.id), ['gpt'], purpose);
  }
});

test('ChatGPT просто долго думал (не лимит) — переписку клиента Gemini не получает', async () => {
  behave.gpt = 'timeout';
  const r = await ask('reply');
  assert.equal(r.ok, false);
  assert.equal(r.code, 'timeout');
  assert.deepEqual(calls.map((c) => c.id), ['gpt']);
});

test('у Gemini лимит — фоновая задача уходит к ChatGPT', async () => {
  behave.gem = 'limit';
  const r = await ask('supplier');
  assert.equal(r.provider, 'ChatGPT');
  assert.deepEqual(calls.map((c) => c.id), ['gem', 'gpt']);
});

test('порядок задаёт владелец: два ИИ с доступом к переписке — идём сверху вниз, выключенный пропускаем', async () => {
  patchConfig({ ai: { list: [
    { id: 'off', type: 'anthropic', name: 'Выключен', apiKey: 'k', clients: true, enabled: false },
    { id: 'claude', type: 'claude-code', name: 'Claude', clients: true, enabled: true },
    { id: 'gpt', type: 'codex', name: 'ChatGPT', clients: true, enabled: true },
  ] } });
  behave.claude = 'auth';
  const r = await ask('reply');
  assert.equal(r.provider, 'ChatGPT');
  assert.deepEqual(calls.map((c) => c.id), ['claude', 'gpt']);
});

test('нет ни одного ИИ, которому можно переписку клиентов — понятная ошибка', async () => {
  patchConfig({ ai: { list: [{ id: 'gem', type: 'gemini', apiKey: 'k', clients: false }] } });
  const r = await ask('analyze');
  assert.equal(r.ok, false);
  assert.match(r.message, /переписку клиентов/);
  assert.equal(calls.length, 0);
});

test('панель: ключи скрыты, при сохранении скрытый ключ остаётся прежним', () => {
  const pub = publicConfig({ list: ai.aiList() }).list;
  const gem = pub.find((e) => e.id === 'gem');
  assert.equal(gem.apiKey, '••••1234');
  assert.ok(!JSON.stringify(publicConfig()).includes('AIzaSECRET1234'));
  // владелец поменял порядок и добавил второй ключ Gemini
  ai.saveAiList([gem, pub.find((e) => e.id === 'gpt'), { type: 'gemini', name: 'Gemini 2', apiKey: 'AIzaSECOND5678', clients: false }]);
  const l = config().ai.list;
  assert.deepEqual(l.map((e) => e.type), ['gemini', 'codex', 'gemini']);
  assert.equal(l[0].apiKey, 'AIzaSECRET1234');
  assert.equal(l[2].apiKey, 'AIzaSECOND5678');
  assert.ok(l[2].id && l[2].id !== 'gem');
  // старые поля — первый ИИ с доступом к переписке (на случай возврата к старой версии)
  assert.equal(config().ai.provider, 'codex');
  assert.throws(() => ai.saveAiList([]), /хотя бы один/);
  assert.throws(() => ai.saveAiList([{ type: 'nope' }]), /Неизвестный/);
});

test('расход ИИ: считаем запросы и упоры в лимит по задачам и ИИ', async () => {
  db.run('DELETE FROM ai_calls');
  behave.gpt = 'limit';
  await ask('reply');
  await ask('supplier');
  const u = ai.aiUsage(24);
  assert.equal(u.total, 3);
  const gpt = u.byProvider.find((x) => x.key === 'ChatGPT');
  assert.equal(gpt.limit, 1);
  assert.equal(u.byPurpose.find((x) => x.key === 'reply').label, 'ответы клиентам');
});

// ---------- настоящий запрос по ключу: подменный сервер Gemini на этом компьютере ----------
async function fakeGemini(handler) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      const j = body ? JSON.parse(body) : {};
      seen.push({ url: req.url, model: j.model, key: req.headers['x-goog-api-key'] || req.headers.authorization || '' });
      const [code, out] = handler(req, j);
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(typeof out === 'string' ? out : JSON.stringify(out));
    });
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  return { base: `http://127.0.0.1:${srv.address().port}/v1beta/openai`, seen, close: () => srv.close() };
}
const BUSY = JSON.stringify([{ error: { code: 503, message: 'This model is currently experiencing high demand. Spikes in demand are usually temporary. Please try again later.', status: 'UNAVAILABLE' } }]);
const OK = { choices: [{ message: { content: '{"ok": true, "hello": "Ассаламу алейкум, брат"}' } }] };

test('Gemini перегружен (503): повтор, потом запасная модель того же ключа — ответ приходит, владельца не дёргаем', async () => {
  const g = await fakeGemini((req, j) => (j.model === 'gemini-3.8-flash' ? [503, BUSY] : [200, OK]));
  ai.setRunner(null); ai.setBusyRetryMs(0);
  try {
    patchConfig({ ai: { list: [{ id: 'g', type: 'gemini', apiKey: 'AIzaKEY', baseUrl: g.base, clients: false }] } });
    const r = await ai.testAi('g');
    assert.ok(r.ok, r.message);
    assert.equal(r.model, 'gemini-3.6-flash');
    assert.match(r.note, /gemini-3.8-flash сейчас перегружена/);
    assert.deepEqual(g.seen.map((x) => x.model), ['gemini-3.8-flash', 'gemini-3.8-flash', 'gemini-3.6-flash'], 'одна повторная попытка, потом запасная');
    const a = await ai.ask({ purpose: 'supplier', system: 's', prompt: 'p' });
    assert.ok(a.ok);
    await sleep(50);
    assert.equal(ownerNotes().length, 0);
  } finally { g.close(); ai.setRunner(globalThis.__runner); }
});

test('все модели перегружены: понятная ошибка, ИИ на короткой паузе (3 мин), владельцу не пишем', async () => {
  const g = await fakeGemini(() => [503, BUSY]);
  ai.setRunner(null); ai.setBusyRetryMs(0);
  try {
    patchConfig({ ai: { list: [{ id: 'g', type: 'gemini', apiKey: 'AIzaKEY', baseUrl: g.base, clients: false, backupModels: ['gemini-3.5-flash-lite'] }] } });
    const r = await ai.ask({ purpose: 'supplier', system: 's', prompt: 'p' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'busy');
    assert.match(r.message, /^503: This model is currently experiencing high demand/);
    assert.match(r.message, /запасные модели тоже не ответили: gemini-3.5-flash-lite/);
    const st = ai.aiStatus()[0];
    assert.equal(st.reason, 'busy');
    assert.ok(st.pausedUntil - Date.now() <= 3 * 60000 && st.pausedUntil > Date.now());
    await sleep(50);
    assert.equal(ownerNotes().length, 0);
  } finally { g.close(); ai.setRunner(globalThis.__runner); }
});

test('неверный ключ: запасные модели не перебираем, ошибка «нет входа»', async () => {
  const g = await fakeGemini(() => [400, { error: { code: 400, message: 'API key not valid. Please pass a valid API key.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } }]);
  ai.setRunner(null);
  try {
    patchConfig({ ai: { list: [{ id: 'g', type: 'gemini', apiKey: 'bad', baseUrl: g.base, clients: false }] } });
    const r = await ai.testAi('g');
    assert.equal(r.code, 'auth');
    assert.equal(g.seen.length, 1);
    assert.match(r.message, /API key not valid/);
  } finally { g.close(); ai.setRunner(globalThis.__runner); }
});

test('список моделей Gemini: только те, что пишут текст; советую — сверху; ключ берётся сохранённый', async () => {
  const m = (name, methods = ['generateContent', 'countTokens']) => ({ name: `models/${name}`, displayName: name, supportedGenerationMethods: methods });
  const g = await fakeGemini((req) => (req.url.startsWith('/v1beta/models') ? [200, { models: [
    m('gemini-2.5-flash'), m('gemini-embedding-2', ['embedContent']), m('gemini-3.8-flash-tts'), m('gemma-4-31b-it'),
    m('gemini-3.5-flash-lite'), m('gemini-3.8-flash'), m('gemini-3.6-flash'), m('gemini-3.8-live'),
  ] }] : [404, {}]));
  try {
    patchConfig({ ai: { list: [{ id: 'g', type: 'gemini', apiKey: 'AIzaSAVED', baseUrl: g.base, clients: false }] } });
    const r = await ai.listModels({ id: 'g', apiKey: '••••AVED' });
    assert.ok(r.ok, r.message);
    assert.deepEqual(r.models.map((x) => x.id), ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-2.5-flash']);
    assert.ok(r.models[0].recommended);
    assert.equal(g.seen[0].key, 'AIzaSAVED');
    assert.equal(g.seen[0].url.split('?')[0], '/v1beta/models');
    // новый ключ, ещё не сохранённый
    await ai.listModels({ type: 'gemini', apiKey: 'AIzaNEW', baseUrl: g.base });
    assert.equal(g.seen[1].key, 'AIzaNEW');
    // без ключа — просим вставить ключ
    const no = await ai.listModels({ type: 'openai' });
    assert.equal(no.ok, false);
    assert.match(no.message, /ключ/);
  } finally { g.close(); }
});

test('выбор запасных моделей сохраняется; пустой список — без запасных', () => {
  ai.saveAiList([{ id: 'g', type: 'gemini', apiKey: 'k', clients: false, backupModels: ['gemini-2.5-flash', ''] }, { id: 'c', type: 'codex', backupModels: ['x'] }]);
  const [g, c] = ai.aiList();
  assert.deepEqual(g.backupModels, ['gemini-2.5-flash']);
  assert.deepEqual(ai.modelsFor(g), ['gemini-3.8-flash', 'gemini-2.5-flash']);
  assert.deepEqual(ai.modelsFor(c), [''], 'у подписки запасных моделей нет');
  ai.saveAiList([{ id: 'g', type: 'gemini', apiKey: 'k', clients: false, backupModels: [] }]);
  assert.deepEqual(ai.modelsFor(ai.aiList()[0]), ['gemini-3.8-flash']);
  ai.saveAiList([{ id: 'g', type: 'gemini', apiKey: 'k', clients: false }]);
  assert.deepEqual(ai.modelsFor(ai.aiList()[0]), ['gemini-3.8-flash', 'gemini-3.6-flash', 'gemini-3.5-flash-lite', 'gemini-3.1-flash-lite']);
});

// ---------- остаток лимитов ----------
test('Gemini: свои запросы считаем по моделям; лимит в сутки узнаём из ошибки Google; вписанный владельцем — главнее', async () => {
  let n = 0;
  const QUOTA = { error: { code: 429, message: 'You exceeded your current quota', status: 'RESOURCE_EXHAUSTED', details: [
    { '@type': 'type.googleapis.com/google.rpc.QuotaFailure', violations: [{ quotaMetric: 'generativelanguage.googleapis.com/generate_content_free_tier_requests', quotaId: 'GenerateRequestsPerDayPerProjectPerModel-FreeTier', quotaDimensions: { model: 'gemini-3.8-flash' }, quotaValue: '250' }] },
    { '@type': 'type.googleapis.com/google.rpc.RetryInfo', retryDelay: '34s' },
  ] } };
  const g = await fakeGemini((req, j) => (j.model === 'gemini-3.8-flash' && ++n > 2 ? [429, QUOTA] : [200, { ...OK, usage: { total_tokens: 120 } }]));
  ai.setRunner(null); ai.setBusyRetryMs(0);
  try {
    db.run('DELETE FROM ai_quota');
    patchConfig({ ai: { list: [{ id: 'g', type: 'gemini', apiKey: 'AIzaKEY', baseUrl: g.base, clients: false, backupModels: ['gemini-3.6-flash'] }] } });
    for (let i = 0; i < 3; i++) assert.ok((await ai.ask({ purpose: 'supplier', system: 's', prompt: 'p' })).ok);
    const l = await ai.aiLimits('g');
    assert.equal(l.kind, 'models');
    const main = l.models.find((x) => x.model === 'gemini-3.8-flash');
    const backup = l.models.find((x) => x.model === 'gemini-3.6-flash');
    assert.equal(main.used, 2);
    assert.equal(main.tokens, 240);
    assert.equal(main.limit, 250, 'лимит взят из ошибки Google');
    assert.equal(main.limitFrom, 'google');
    assert.ok(main.exhausted, 'третий запрос упёрся в лимит');
    assert.equal(backup.used, 1, 'третий ответ дала запасная модель');
    assert.equal(backup.limit, 0);
    assert.equal(backup.left, null);
    assert.equal(main.resetAt, ai.quotaResetAt());
    // владелец вписал лимит из AI Studio
    ai.saveAiList([{ ...ai.aiList()[0], limits: { 'gemini-3.6-flash': 500, 'gemini-3.8-flash': 0 } }]);
    const l2 = await ai.aiLimits('g');
    const b2 = l2.models.find((x) => x.model === 'gemini-3.6-flash');
    assert.equal(b2.limit, 500);
    assert.equal(b2.left, 499);
    assert.equal(b2.limitFrom, 'owner');
    assert.equal(l2.models.find((x) => x.model === 'gemini-3.8-flash').limitFrom, 'google', 'ноль = не задан');
    const short = await ai.aiLimitsShort();
    assert.match(short.join('; '), /gemini-3.8-flash лимит исчерпан/);
    assert.match(short.join('; '), /gemini-3.6-flash осталось 499 из 500/);
  } finally { g.close(); ai.setRunner(globalThis.__runner); }
});

test('лимит Google «в минуту» не считается исчерпанием на сутки', async () => {
  const MIN = { error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'quota', details: [{ violations: [{ quotaId: 'GenerateRequestsPerMinutePerProjectPerModel-FreeTier', quotaValue: '10' }] }] } };
  const g = await fakeGemini(() => [429, MIN]);
  ai.setRunner(null);
  try {
    db.run('DELETE FROM ai_quota');
    patchConfig({ ai: { list: [{ id: 'g', type: 'gemini', apiKey: 'AIzaKEY', baseUrl: g.base, clients: false, backupModels: [] }] } });
    const r = await ai.ask({ purpose: 'supplier', system: 's', prompt: 'p' });
    assert.equal(r.code, 'limit');
    const m = (await ai.aiLimits('g')).models[0];
    assert.equal(m.exhausted, false);
    assert.equal(m.limit, 0);
  } finally { g.close(); ai.setRunner(globalThis.__runner); }
});

test('сутки Google кончаются в полночь по Калифорнии', () => {
  assert.equal(new Date(ai.quotaResetAt(Date.parse('2026-12-15T22:30:00Z'))).toISOString(), '2026-12-16T08:00:00.000Z');
  assert.equal(new Date(ai.quotaResetAt(Date.parse('2026-12-16T07:59:00Z'))).toISOString(), '2026-12-16T08:00:00.000Z');
  assert.equal(new Date(ai.quotaResetAt(Date.parse('2026-07-01T12:00:00Z'))).toISOString(), '2026-07-02T07:00:00.000Z', 'летом — 07:00 UTC');
});

test('ChatGPT по подписке: остаток спрашиваем у самого Codex (5 часов и неделя)', async () => {
  // поддельный codex: отвечает по протоколу app-server так же, как настоящий
  const bin = path.join(DIR, 'codex');
  fs.writeFileSync(bin, `#!/usr/bin/env node
const rl = require('readline').createInterface({ input: process.stdin });
const out = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
rl.on('line', (l) => {
  const j = JSON.parse(l);
  if (process.argv[2] !== 'app-server') return;
  if (j.method === 'initialize') out({ id: j.id, result: { userAgent: 'fake' } });
  if (j.method === 'account/rateLimits/read') out({ id: j.id, result: {
    rateLimits: { limitId: 'codex', planType: 'plus', primary: { usedPercent: 34, windowDurationMins: 300, resetsAt: 1797400000 }, secondary: { usedPercent: 12, windowDurationMins: 10080, resetsAt: 1797900000 } },
    rateLimitsByLimitId: null } });
});
`);
  fs.chmodSync(bin, 0o755);
  patchConfig({ ai: { codexPath: bin, list: [{ id: 'gpt', type: 'codex', name: 'ChatGPT', clients: true }] } });
  const l = await ai.aiLimits('gpt');
  assert.ok(l.ok, l.message);
  assert.equal(l.kind, 'windows');
  assert.equal(l.plan, 'plus');
  assert.deepEqual(l.buckets[0].windows.map((w) => [w.label, w.leftPercent, w.resetsAt]), [['5 часов', 66, 1797400000000], ['неделя', 88, 1797900000000]]);
  const short = await ai.aiLimitsShort();
  assert.deepEqual(short, ['ChatGPT: 5 часов — осталось 66%, неделя — осталось 88%']);
  patchConfig({ ai: { codexPath: '' } });
});

test('ответ Codex с несколькими лимитами и исчерпанием разбирается', () => {
  const r = ai.parseCodexLimits({ rateLimits: {}, rateLimitsByLimitId: {
    codex: { limitId: 'codex', primary: { usedPercent: 100, windowDurationMins: 300 }, rateLimitReachedType: 'rate_limit_reached' },
    codex_other: { limitName: 'GPT-5.5 Spark', primary: { usedPercent: 5, windowDurationMins: 10080 } },
  } });
  assert.equal(r.buckets.length, 2);
  assert.equal(r.buckets[0].reached, 'rate_limit_reached');
  assert.equal(r.buckets[0].windows[0].leftPercent, 0);
  assert.equal(r.buckets[1].name, 'GPT-5.5 Spark');
  assert.equal(r.buckets[1].windows[0].label, 'неделя');
});

test('фоновая работа, которой ответили «слишком часто», ждёт и повторяет, а клиентам ИИ не отключает', async () => {
  ai.setPatience(1);
  behave.gpt = 'fast'; behave.gem = 'fast';
  let n = 0;
  const r = await ai.patient(() => { if (++n === 3) behave = {}; return ask('teach'); });
  assert.ok(r.ok, 'третья попытка удалась');
  assert.equal(n, 3);
  behave = { gpt: 'fast', gem: 'fast' };
  await ask('teach');
  behave = {}; calls = [];
  const c = await ask('reply');
  assert.equal(c.provider, 'ChatGPT', 'клиенту отвечает основной ИИ, без паузы');
  // обычный отказ не повторяем: ждать нечего
  behave = { gpt: 'auth', gem: 'auth' }; n = 0;
  const bad = await ai.patient(() => { n++; return ask('teach'); });
  assert.equal(bad.ok, false);
  assert.equal(n, 1);
  assert.deepEqual(ownerNotes().filter((t) => /слишком/.test(t)), []);
});

test('ответ клиенту обгоняет фоновую работу в очереди', async () => {
  const order = []; let open; const gate = new Promise((r) => { open = r; });
  ai.setRunner(async (e, o) => { order.push(o.prompt); if (o.prompt.startsWith('держу')) await gate; return { ok: true, text: 'да' }; });
  const go = (purpose, prompt) => ai.ask({ purpose, system: 's', prompt });
  const all = [go('teach', 'держу 1'), go('teach', 'держу 2')];
  await sleep(10);
  all.push(go('document', 'прайс 1'), go('document', 'прайс 2'), go('reply', 'клиент 1'), go('reply', 'клиент 2'));
  await sleep(10); open(); await Promise.all(all);
  assert.deepEqual(order, ['держу 1', 'держу 2', 'клиент 1', 'клиент 2', 'прайс 1', 'прайс 2']);
  ai.setRunner(globalThis.__runner);
});
