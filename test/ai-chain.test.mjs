// Несколько ИИ: порядок владельца, переключение при лимите, переписка клиентов — только «доверенным» ИИ.
// Настоящие ИИ не вызываются: исполнители подменены через setRunner.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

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
  ai.setRunner(async (e, o) => {
    calls.push({ id: e.id, purpose: o.purpose });
    const b = behave[e.id] || 'ok';
    if (b === 'ok') return { ok: true, text: `ответ от ${e.id}` };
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
