// «Научить бота»: владелец говорит своими словами, что поменять, — в панели, помощнику в Telegram или кнопкой «Не так» под ответом.
// Ничего не меняется сразу: бот показывает, как понял, и ответы «сейчас» и «станет». Действует только после «Применить», можно отменить.
// То же с предложениями из ежедневного разбора: без кнопки ни одно не включится.
import { config, patchConfig, log } from './config.mjs';
import { get, all, insert, update, addEvent, kvGet, kvSet } from './db.mjs';
import { ask, patient } from './ai/providers.mjs';
import { getContact, contactLabel, CHANNEL_LABEL } from './store.mjs';
import { addLesson, setLessonStatus } from './learning.mjs';
import { instructionText } from './instruction.mjs';
import { TOPICS, MODES, cleanDuties, duty, dutiesNow, setDuties } from './duties.mjs';
import { redact } from './study.mjs';
import { same } from './text.mjs';
import { notifyOwner } from './notify.mjs';

/** Манера: что можно менять словами и какие бывают значения. */
export const MANNER = {
  length: { label: 'Длина ответов', options: { short: 'коротко', normal: 'средне', detailed: 'подробно' } },
  emoji: { label: 'Смайлики', options: { none: 'без смайликов', few: 'редко', many: 'можно, один' } },
  insha: { label: '«Ин ша Аллах»', options: { never: 'не писать', rare: 'обещание или надежда', free: 'где уместно' } },
  address: { label: '«Брат», «сестра»', options: { never: 'не писать', mirror: 'вслед за клиентом', often: 'можно «брат»' } },
  pace: { label: 'Темп', options: { fast: 'быстро, секунды', human: 'как человек, 20–60 с', slow: 'не спеша, 1–3 мин' } },
  questions: { label: 'Вопросов за раз, не больше', options: { 1: '1', 2: '2', 3: '3' } },
  maxParts: { label: 'Сообщений подряд, не больше', options: { 1: '1', 2: '2', 3: '3' } },
  banned: { label: 'Никогда не писать' },
};
const nullable = (o, description) => ({ type: ['string', 'null'], enum: [...Object.keys(o), null], description });
/** Изменения поведения в ответе ИИ — общие для чата с владельцем и кнопки «Не так». */
export const CHANGE_PROPS = {
  lessons: { type: 'array', items: { type: 'object', properties: { kind: { type: 'string', enum: ['rule', 'faq'] }, text: { type: 'string' } }, required: ['kind', 'text'] } },
  retire_lessons: { type: 'array', items: { type: 'integer' }, description: 'Номера правил, которые владелец просит отменить или которые спорят с его новыми словами' },
  duties: { type: 'array', description: 'Кто решает по теме: только если владелец сказал об этом. Иначе пустой список', items: { type: 'object', properties: { topic: { type: 'string', enum: Object.keys(TOPICS) }, mode: { type: 'string', enum: Object.keys(MODES), description: 'self — бот сам, ask — спрашивает владельца и сам передаёт ответ, owner — передаёт разговор владельцу' } }, required: ['topic', 'mode'] } },
  manner: {
    type: ['object', 'null'], description: 'Настройки манеры, если владелец просит их поменять. Не меняются — null',
    properties: {
      ...Object.fromEntries(Object.entries(MANNER).filter(([, m]) => m.options).map(([k, m]) => [k, nullable(m.options, `${m.label}: ${Object.entries(m.options).map(([v, t]) => `${v} — ${t}`).join(', ')}`)])),
      banned_add: { type: 'array', items: { type: 'string' }, description: 'Слова и фразы, которые бот больше не должен писать' },
    },
    required: ['length', 'emoji', 'insha', 'address', 'pace', 'questions', 'maxParts', 'banned_add'],
  },
};
/** Что действует сейчас — чтобы ИИ видел, что менять. */
export function behaviorContext() {
  const lessons = all("SELECT id, text FROM lessons WHERE status = 'active' AND kind != 'example' ORDER BY id");
  const p = config().persona;
  return `КТО РЕШАЕТ СЕЙЧАС:
${Object.entries(dutiesNow()).map(([k, m]) => `${k} (${TOPICS[k].label}): ${m} — ${TOPICS[k].ui[m]}`).join('\n')}
Всегда решает владелец (это не меняется): подтвердить бронь, отправить реквизиты, подтвердить деньги, клиент просит живого человека.

МАНЕРА СЕЙЧАС: ${Object.entries(MANNER).filter(([, m]) => m.options).map(([k, m]) => `${k} = ${p[k]} (${m.options[p[k]] || ''})`).join('; ')}. Не пишет: ${p.banned || '—'}.

ДЕЙСТВУЮЩИЕ ПРАВИЛА (номер: текст):
${lessons.map((l) => `${l.id}: ${l.text}`).join('\n') || '(нет)'}
${instructionText() ? `\nЕДИНАЯ ИНСТРУКЦИЯ (новое правило важнее неё):\n${instructionText()}` : ''}`;
}

const parse = (s, d) => { try { return JSON.parse(s) ?? d; } catch { return d; } };
const view = (p) => p && { ...p, changes: parse(p.changes, {}), examples: parse(p.examples, []), undo: parse(p.undo, null) };
export const getProposal = (id) => view(get('SELECT * FROM proposals WHERE id = ?', Number(id)));
export const listProposals = (limit = 30) => all("SELECT * FROM proposals WHERE status IN ('preparing', 'pending') OR (status = 'applied' AND decided_at > ?) ORDER BY id DESC LIMIT ?", Date.now() - 30 * 86400000, limit).map(view);

/** Оставить только то, что действительно меняется. */
function cleanChanges(raw = {}) {
  const out = { lessons: [], retire: [], duties: {}, persona: {} };
  const active = all("SELECT id, text FROM lessons WHERE status = 'active' AND kind != 'example'");
  for (const l of raw.lessons || []) {
    const text = String(l?.text || '').trim().slice(0, 2000);
    if (text && !active.some((x) => x.text === text) && !out.lessons.some((x) => x.text === text)) out.lessons.push({ kind: l.kind === 'faq' ? 'faq' : 'rule', text });
  }
  out.retire = [...new Set((raw.retire_lessons || raw.retire || []).map(Number))].filter((id) => active.some((x) => x.id === id));
  const duties = Array.isArray(raw.duties) ? Object.fromEntries(raw.duties.map((d) => [d?.topic, d?.mode])) : raw.duties;
  for (const [k, v] of Object.entries(cleanDuties(duties))) if (duty(k) !== v) out.duties[k] = v;
  const p = config().persona, m = raw.manner || raw.persona || {};
  for (const [k, f] of Object.entries(MANNER)) if (f.options && m[k] !== null && m[k] !== undefined && Object.hasOwn(f.options, m[k]) && String(p[k]) !== String(m[k])) out.persona[k] = /^\d$/.test(m[k]) ? Number(m[k]) : m[k];
  const has = String(p.banned || '').split(/[,\n;]+/).map((x) => x.trim()).filter(Boolean);
  const more = (m.banned_add || []).map((x) => String(x).trim()).filter((x) => x && !has.some((y) => y.toLowerCase() === x.toLowerCase()));
  if (more.length) out.persona.banned = [...has, ...more].join(', ');
  else if (typeof m.banned === 'string' && m.banned !== p.banned) out.persona.banned = m.banned;
  return out;
}
const empty = (c) => !c.lessons.length && !c.retire.length && !Object.keys(c.duties).length && !Object.keys(c.persona).length;
/** Непринятое изменение — «на пробу» для composeReply. */
export const trialOf = (p) => p && { persona: p.changes.persona || {}, duties: p.changes.duties || {}, add: p.changes.lessons || [], drop: p.changes.retire || [] };

/**
 * Предложить изменение. → id или null, если менять нечего. Примеры готовятся в фоне, потом — карточка с кнопкой «Применить».
 * notify — прислать готовую карточку в Telegram.
 */
export function createProposal({ words = '', understood = '', changes = {}, source = 'panel', messageId = null, better = '', notify = false }) {
  const c = cleanChanges(changes);
  if (empty(c)) return null;
  if (better) c.better = better;
  // ежедневный разбор не должен предлагать то, что уже предлагали
  if (source === 'review' && c.lessons.every((l) => all("SELECT changes FROM proposals WHERE created_at > ?", Date.now() - 120 * 86400000).some((p) => (parse(p.changes, {}).lessons || []).some((x) => same(x.text, l.text, 0.6))))) return null;
  const id = insert('proposals', { words: redact(String(words)).slice(0, 3000), understood: String(understood).slice(0, 2000), changes: JSON.stringify(c), source, message_id: messageId, created_at: Date.now() });
  addEvent('proposal', null, { id, source });
  preparing.set(id, prepare(id, notify).catch((e) => log('Пример к правилу:', e.message)).finally(() => preparing.delete(id)));
  return id;
}
const preparing = new Map();
/** Дождаться примеров (для проверок и Telegram). */
export const proposalReady = (id) => preparing.get(id) || Promise.resolve();

const CASES = { type: 'object', properties: { cases: { type: 'array', items: { type: 'string' }, description: 'Ровно два сообщения клиента' } }, required: ['cases'] };
async function prepare(id, notify) {
  const p = getProposal(id);
  let examples = [];
  try { examples = await makeExamples(p); } catch (e) { log('Пример к правилу:', e.message); }
  if (getProposal(id)?.status !== 'preparing') return;
  update('proposals', id, { examples: JSON.stringify(examples), status: 'pending' });
  if (notify) await notifyOwner('proposal', proposalText(getProposal(id)), null, { proposalId: id });
}
async function makeExamples(p) {
  const { composeReply } = await import('./agent.mjs');
  const trial = trialOf(p);
  const reply = async (c, msgs, pending, t) => { const r = await patient(() => composeReply(c, msgs, pending, { purpose: 'exam', trial: t })); return r.ok ? r.text || '(решил не отвечать)' : ''; };
  const m = p.message_id ? get('SELECT * FROM messages WHERE id = ?', p.message_id) : null;
  if (m) {   // «Не так» под ответом: пример — тот же разговор
    const msgs = all('SELECT * FROM messages WHERE contact_id = ? AND id < ? ORDER BY id DESC LIMIT 20', m.contact_id, m.id).reverse();
    const pending = []; for (let i = msgs.length - 1; i >= 0 && msgs[i].dir === 'in'; i--) pending.unshift(msgs[i]);
    const c = getContact(m.contact_id);
    if (c && pending.length) return [{ client: redact(pending.map((x) => x.text || '[вложение]').join('\n')).slice(0, 600), before: m.text, after: await reply({ ...c, id: 0 }, msgs, pending, trial) }].filter((x) => x.after);
  }
  const r = await patient(() => ask({
    purpose: 'teach', schema: CASES,
    system: 'Владелец агентства отелей Мекки и Медины меняет поведение ИИ-помощника, который отвечает клиентам. Придумай два коротких настоящих сообщения клиента в WhatsApp, на ответах на которые это изменение будет хорошо видно. Живой язык, без имён и телефонов, по-русски. Если изменение про конкретный отель, даты или тему — сообщение должно быть об этом.',
    prompt: `ИЗМЕНЕНИЕ:\n${changeLines(p).join('\n')}\n\nСЛОВА ВЛАДЕЛЬЦА:\n${p.words}`,
  }));
  const cases = (r.ok ? r.data?.cases || [] : []).map((x) => String(x).trim()).filter(Boolean).slice(0, 2);
  const now = Date.now();
  const out = [];
  for (const text of cases) {     // по два запроса сразу, не больше: на пачку ChatGPT отвечает отказом
    const msg = { id: 1, contact_id: 0, dir: 'in', author: 'client', text, media_kind: '', media_path: '', at: now - 20000 };
    const c = { id: 0, channel: 'test', name: '', stage: 'new', created_at: now, facts: '{}', memory: '', notes: '', lang: '', mode: 'bot', kind: '' };
    const [before, after] = await Promise.all([reply(c, [msg], [msg], null), reply(c, [msg], [msg], trial)]);
    if (before && after) out.push({ client: text, before, after });
  }
  return out;
}

/** Что именно изменится — строками. */
export function changeLines(p) {
  const c = p.changes, now = p.undo || {};
  const old = (id) => get('SELECT text FROM lessons WHERE id = ?', id)?.text || `№${id}`;
  return [
    ...(c.lessons || []).map((l) => `Новое правило: «${l.text}»`),
    ...(c.retire || []).map((id) => `Больше не действует: «${old(id)}»`),
    ...Object.entries(c.duties || {}).map(([k, v]) => `${TOPICS[k].label}: ${MODES[(now.duties || {})[k] || duty(k)]} → ${MODES[v]} (${TOPICS[k].ui[v]})`),
    ...Object.entries(c.persona || {}).map(([k, v]) => `${MANNER[k]?.label || k}: ${MANNER[k]?.options?.[v] || v}`),
  ];
}
export function proposalText(p) {
  const head = p.source === 'review' ? `💡 Предлагаю научиться\n${p.words}` : `🧠 Понял так: ${p.understood || 'меняю правило'}`;
  return [head, `\nИзменю:\n${changeLines(p).map((x) => `• ${x}`).join('\n')}`,
    ...(p.examples || []).map((e) => `\n👤 ${e.client}\n\nСейчас: ${e.before}\n\nСтанет: ${e.after}`),
    p.examples?.length ? '' : '\n(Пример ответа подготовить не получилось.)',
    '\nНачнёт действовать после «Применить». Понял не так? Ответьте на это сообщение, как надо.'].filter(Boolean).join('\n');
}

export function applyProposal(id) {
  const p = getProposal(id);
  if (!p || !['pending', 'preparing'].includes(p.status)) return { ok: false, error: p?.status === 'applied' ? 'Уже применено' : 'Это предложение уже неактуально' };
  const c = p.changes, undo = { lessons: [], retired: [], duties: {}, persona: {} };
  for (const l of c.lessons || []) { const lid = addLesson({ kind: l.kind, text: l.text, source: p.source === 'review' ? 'review' : 'teach' }); if (lid) { undo.lessons.push(lid); setLessonStatus(lid, 'active'); } }
  for (const lid of c.retire || []) { const l = get('SELECT status FROM lessons WHERE id = ?', lid); if (l?.status === 'active') { undo.retired.push(lid); setLessonStatus(lid, 'rejected'); } }
  for (const k of Object.keys(c.duties || {})) undo.duties[k] = duty(k);
  if (Object.keys(undo.duties).length) setDuties(c.duties);
  for (const k of Object.keys(c.persona || {})) undo.persona[k] = config().persona[k];
  if (Object.keys(undo.persona).length) patchConfig({ persona: c.persona });
  if (p.message_id && c.better) update('messages', p.message_id, { corrected: c.better });
  update('proposals', p.id, { status: 'applied', undo: JSON.stringify(undo), decided_at: Date.now() });
  if (testTrialId() === p.id) setTestTrial(0);
  addEvent('proposal_applied', null, { id: p.id });
  return { ok: true };
}
export function undoProposal(id) {
  const p = getProposal(id);
  if (p?.status !== 'applied' || !p.undo) return { ok: false, error: 'Отменять нечего' };
  for (const lid of p.undo.lessons || []) setLessonStatus(lid, 'rejected');
  for (const lid of p.undo.retired || []) setLessonStatus(lid, 'active');
  if (Object.keys(p.undo.duties || {}).length) setDuties(p.undo.duties);
  if (Object.keys(p.undo.persona || {}).length) patchConfig({ persona: p.undo.persona });
  update('proposals', p.id, { status: 'skipped', decided_at: Date.now() });
  addEvent('proposal_undone', null, { id: p.id });
  return { ok: true };
}
export function skipProposal(id) {
  const p = getProposal(id);
  if (p && ['pending', 'preparing'].includes(p.status)) update('proposals', p.id, { status: 'skipped', decided_at: Date.now() });
  if (testTrialId() === Number(id)) setTestTrial(0);
  return { ok: true };
}
/** Перезапуск во время подготовки примеров — готовим заново. */
export function resumeProposals() { for (const p of all("SELECT id FROM proposals WHERE status = 'preparing'")) if (!preparing.has(p.id)) preparing.set(p.id, prepare(p.id, false).catch(() => {}).finally(() => preparing.delete(p.id))); }

// ---------- пробный чат с ещё не принятым изменением ----------
export const testTrialId = () => Number(kvGet('test_trial', 0)) || 0;
export function setTestTrial(id) { kvSet('test_trial', Number(id) || 0); }
export function testTrial() { const p = testTrialId() ? getProposal(testTrialId()) : null; return p && ['pending', 'preparing'].includes(p.status) ? trialOf(p) : null; }

// ---------- понять слова владельца ----------
const UNDERSTAND = {
  type: 'object',
  properties: {
    understood: { type: 'string', description: 'Владельцу, 1–2 фразы: как ты понял и что теперь будет иначе' },
    better: { type: 'string', description: 'Как надо было ответить в этом случае, готовым сообщением клиенту. Нечего менять в самом ответе — пустая строка' },
    ...CHANGE_PROPS,
  },
  required: ['understood', 'better', 'lessons', 'retire_lessons', 'duties', 'manner'],
};
async function understand({ words, about = '' }) {
  return ask({
    purpose: 'teach', smart: true, schema: UNDERSTAND, timeoutMs: 240000,
    system: `Ты помогаешь владельцу агентства отелей Мекки и Медины настраивать ИИ-помощника, который отвечает клиентам. Владелец говорит обычными словами, что ему не нравится или что поменять. Переведи это в изменения:
• lessons — одно, реже два коротких общих правила в повелительном наклонении, без имён клиентов. Записывай только то, что сказал владелец, без своих догадок; числа и условия — точно его.
• Речь о том, кто решает по теме (сам, спросить, передать), — меняй duties, а не пиши правило. О длине, смайликах, словах — manner.
• retire_lessons — действующие правила, которые спорят с новыми словами.
• Правила о ценах только из карточек, о реквизитах и о том, что бронь подтверждает владелец, отменить нельзя: если просят это, объясни в understood и не меняй.

${behaviorContext()}`,
    prompt: `${about}СЛОВА ВЛАДЕЛЬЦА:\n${words}`,
  });
}
/** Владелец нажал «Не так» под ответом бота и сказал, что не понравилось или как надо было. */
export async function teachFromMessage(messageId, words, { source = 'chat', notify = false } = {}) {
  const m = get('SELECT * FROM messages WHERE id = ?', Number(messageId));
  if (!m || m.author !== 'bot') throw new Error('Исправлять можно только ответы бота');
  const text = String(words || '').trim();
  if (!text) throw new Error('Напишите, что не так или как надо было ответить');
  const before = all('SELECT * FROM messages WHERE contact_id = ? AND id < ? ORDER BY id DESC LIMIT 6', m.contact_id, m.id).reverse();
  const about = `РАЗГОВОР:\n${before.map((x) => `${x.author === 'client' ? 'Клиент' : x.author === 'owner' ? 'Владелец' : 'Бот'}: ${redact(x.text || '[вложение]')}`).join('\n')}\nБот ответил: ${m.text}\n\n`;
  const r = await understand({ words: text, about });
  if (!r.ok) throw new Error(`ИИ не ответил: ${r.message}`);
  const id = createProposal({ words: text, understood: r.data.understood, changes: r.data, better: r.data.better || '', source, messageId: m.id, notify });
  return { id, understood: r.data.understood };
}
/** «Понял не так»: прежнее предложение снимаем, понимаем заново. */
export async function reviseProposal(id, words, { notify = false } = {}) {
  const p = getProposal(id);
  if (!p || !['pending', 'preparing'].includes(p.status)) throw new Error('Это предложение уже неактуально');
  const r = await understand({ words, about: `РАНЬШЕ ВЛАДЕЛЕЦ СКАЗАЛ: ${p.words}\nТЫ ПОНЯЛ ТАК: ${p.understood}\n${changeLines(p).join('\n')}\nВладелец говорит, что это не то. Учти обе его фразы.\n\n` });
  if (!r.ok) throw new Error(`ИИ не ответил: ${r.message}`);
  const next = createProposal({ words: `${p.words}\n${words}`, understood: r.data.understood, changes: r.data, better: r.data.better || '', source: p.source === 'review' ? 'panel' : p.source, messageId: p.message_id, notify });
  skipProposal(id);
  return { id: next, understood: r.data.understood };
}
/** Для списка в панели: откуда предложение. */
export function proposalFrom(p) {
  if (!p.message_id) return '';
  const m = get('SELECT contact_id FROM messages WHERE id = ?', p.message_id), c = m && getContact(m.contact_id);
  return c ? `${contactLabel(c)} (${CHANNEL_LABEL[c.channel] || c.channel})` : '';
}
