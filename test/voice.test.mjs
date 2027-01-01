// Расшифровка голосовых: два распознавателя Google сверяются, сбои и запасные пути. Google подменён, все фразы выдуманы.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-voice-'));
process.env.WAKIL_DATA = DIR;
const { loadConfig, patchConfig, paths } = await import('../src/config.mjs');
const db = await import('../src/db.mjs');
const V = await import('../src/voice.mjs');

const MAIN = 'gemini-3.5-flash-lite', SPARE = 'gemini-3.1-flash-lite', SECOND = 'gemini-transcribe-1';
const realFetch = globalThis.fetch;
let calls = [], answer = {};
const OGG = path.join(DIR, 'v.ogg');
const say = (o = {}) => ({ language: 'ru', text: '', russian: '', understood: true, ...o });
before(() => {
  loadConfig(); db.openDb(paths.db);
  patchConfig({ voice: { engine: 'gemini', cloudModel: MAIN }, ai: { list: [{ id: 'g', type: 'gemini', name: 'Gemini', apiKey: 'TEST', enabled: true }] } });
  fs.writeFileSync(OGG, 'OggS это не звук');
  globalThis.fetch = async (url, o) => {
    const model = /models\/([^:]+):/.exec(String(url))?.[1];
    calls.push({ model, body: JSON.parse(o.body) });
    let a = answer[model]; if (Array.isArray(a)) a = a.length > 1 ? a.shift() : a[0];
    if (a === undefined || typeof a === 'number') return new Response('{}', { status: a || 503 });
    if (a instanceof Error) throw a;
    return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: typeof a === 'string' ? a : JSON.stringify(a) }] } }] }));
  };
});
after(() => { globalThis.fetch = realFetch; db.closeDb(); fs.rmSync(DIR, { recursive: true, force: true }); });
beforeEach(() => { calls = []; answer = {}; });
const hear = () => V.transcribe(OGG, 'audio/ogg');
const models = () => calls.map((c) => c.model);

test('русская речь: оба распознавателя услышали одно и то же — текст принят', async () => {
  answer = { [MAIN]: say({ text: 'Здравствуйте, нужен двухместный номер с 3 по 9 мая' }), [SECOND]: 'Здравствуйте. Нужен двухместный номер с 3 по 9 мая.' };
  const r = await hear();
  assert.equal(r.ok, true); assert.equal(r.understood, true); assert.match(r.text, /двухместный/);
  assert.deepEqual(models(), [MAIN, SECOND]);
  const ask = calls[0].body.contents[0].parts[0].text;
  assert.match(ask, /по-чеченски/); assert.equal(calls[0].body.generationConfig.responseSchema.propertyOrdering[0], 'language', 'сначала язык, потом слова');
  assert.equal(calls[0].body.tools, undefined, 'ИИ без инструментов');
});

test('выдуманный русский текст: второй услышал другое — не разобрано, выдумку никому не показываем', async () => {
  answer = { [MAIN]: say({ text: 'Сосед купил зелёный трактор, приходите к обеду' }), [SECOND]: 'Xalqaro mehmonxona' };
  let r = await hear();
  assert.equal(r.understood, false); assert.equal(r.text, ''); assert.equal(r.meaning, '');
  answer[SECOND] = ''; r = await hear();
  assert.equal(r.understood, false, 'второй вообще не услышал слов');
  answer = { [MAIN]: say({ text: '40 яблок танцуют у реки за забором' }), [SECOND]: '40 ябал река за забором' };
  r = await hear();
  assert.equal(r.understood, false); assert.match(r.text, /за забором/, 'похоже наполовину — владельцу покажем как примерное');
});

test('чеченская речь: смысл только владельцу, второй раз не спрашиваем', async () => {
  answer = { [MAIN]: say({ language: 'ce', text: 'Отель хаза ю', russian: 'Отель хороший' }) };
  const r = await hear();
  assert.equal(r.understood, false); assert.equal(r.meaning, 'Отель хороший'); assert.deepEqual(models(), [MAIN]);
  assert.match(V.voiceTrouble(r), /Примерно: «Отель хороший»/);
});

test('приветствие, арабский и латиница не считаются расхождением', async () => {
  answer = { [MAIN]: say({ text: 'Ва алейкум ассалам ва рахматуллахи ва баракатух' }), [SECOND]: 'وعليكم السلام ورحمة الله وبركاته' };
  assert.equal((await hear()).understood, true);
  answer = { [MAIN]: say({ language: 'ar', text: 'أهلاً، عندك غرفة لشخصين؟', russian: 'Есть номер на двоих?' }), [SECOND]: 'اهلا عندك غرفه لشخصين' };
  assert.equal((await hear()).understood, true);
  answer = { [MAIN]: say({ text: 'Передайте в кассу синюю папку и два ключа' }), [SECOND]: 'Peredajte v kassu sinjuju papku i dva ključa' };
  assert.equal((await hear()).understood, true);
  // длинный повтор приветствий не подвешивает проверку
  const t = Date.now(); answer = { [MAIN]: say({ text: 'ассалам '.repeat(4000) + '!?x1' }), [SECOND]: 'ассалам '.repeat(4000) }; await hear();
  assert.ok(Date.now() - t < 1500);
});

test('второй распознаватель не ответил — остаётся первый, как раньше', async () => {
  answer = { [MAIN]: say({ text: 'Сколько стоит номер на троих?' }), [SECOND]: 429 };
  const r = await hear(); assert.equal(r.understood, true); assert.match(r.text, /на троих/);
  const row = db.get("SELECT * FROM ai_calls WHERE model = ? ORDER BY id DESC LIMIT 1", SECOND);
  assert.equal(row.ok, 0); assert.match(row.error, /limit: 429/);
});

test('Google перегружен: запасная модель, потом ещё раз основная', async () => {
  const ok = say({ text: 'Есть ли завтрак в отеле?' });
  answer = { [MAIN]: 503, [SPARE]: ok, [SECOND]: 'Есть ли завтрак в отеле' };
  assert.equal((await hear()).understood, true); assert.deepEqual(models(), [MAIN, SPARE, SECOND]);
  calls = []; answer = { [MAIN]: [503, ok], [SPARE]: new Error('timeout'), [SECOND]: 'Есть ли завтрак в отеле' };
  assert.equal((await hear()).understood, true); assert.deepEqual(models(), [MAIN, SPARE, MAIN, SECOND]);
});

test('облако молчит: распознаём отдельной программой, ошибка не роняет бота', async () => {
  const r = await hear(); // звук ненастоящий: программа честно отвечает, что не прочитала его
  assert.equal(r.ok, false); assert.ok(r.error); assert.deepEqual(models(), [MAIN, SPARE, MAIN]);
  assert.match(V.voiceTrouble(r), /Не смог разобрать/); assert.equal(V.voiceStatus().loading, false, 'в самом боте модель не загружалась');
});

test('sameSpeech: мера похожести', () => {
  assert.ok(V.sameSpeech('Цена 250 риалов за ночь', 'цена 250 риалов за ночь.') > 0.95);
  assert.ok(V.sameSpeech('Так, передайте в кассу синюю папку', 'Передайте кассу синюю папку') > 0.6);
  assert.ok(V.sameSpeech('Не забудь про полотенца вечером', 'Salom yaxshimisiz') < 0.3);
  assert.equal(V.sameSpeech('', ''), 0);
});
