// Вопросы владельцу по ходу разговора. Бот ответил клиенту всё, что знает, а недостающее спрашивает у владельца в Telegram:
//  • один вопрос — одно сообщение; тот же вопрос другими словами второй раз не шлём;
//  • владелец отвечает текстом или голосом — бот сам передаёт ответ клиенту своими словами и запоминает (если это годится всем);
//  • скидка и другие решения для одного человека в память не идут.
// Реквизиты: ИИ их не видит. Клиент готов платить → владельцу кнопки «Отправить реквизиты», текст уходит как есть.
import { config, log } from './config.mjs';
import { get, all, insert, update, addEvent } from './db.mjs';
import { ask } from './ai/providers.mjs';
import { getContact, recentMessages, contactLabel, addMessage, CHANNEL_LABEL } from './store.mjs';
import { buildSystemNew, reviewReply, priceSources, ownerName } from './persona.mjs';
import { addLesson } from './learning.mjs';
import { notifyOwner } from './notify.mjs';
import { redact } from './study.mjs';
import { similarity, splitReply, numbersIn } from './text.mjs';
import { TOPICS } from './duties.mjs';

const agent = () => import('./agent.mjs');   // agent.mjs сам зовёт нас — поэтому поздний импорт
const HOUR = 3600000, DAY = 86400000;
/** Решения для одного клиента: передаём, но в общие знания не записываем. */
const PERSONAL = new Set(['discount', 'complaint', 'group', 'urgent']);

export const getQuestion = (id) => get('SELECT * FROM questions WHERE id = ?', id) || null;
/** Вопросы, которых клиент ждёт прямо сейчас. */
export const liveQuestions = (contactId = null) => (contactId
  ? all("SELECT * FROM questions WHERE contact_id = ? AND live = 1 AND status = 'open' ORDER BY id", contactId)
  : all("SELECT * FROM questions WHERE live = 1 AND status = 'open' ORDER BY id DESC LIMIT 100"));

const TEST_ASK = '❓ Спросил бы вас в Telegram';
const label = (topic) => TOPICS[topic]?.label || 'Вопрос';
/** Что уже спрошено по этому чату. В пробном чате вопросов владельцу нет — смотрим по пометкам в переписке. */
export const askedAlready = (c) => (c.channel === 'test'
  ? all("SELECT text FROM messages WHERE contact_id = ? AND author = 'system' AND text LIKE ? ORDER BY id DESC LIMIT 5", c.id, `${TEST_ASK}%`).map((m) => { const [, about = '', text = ''] = /^ \(([^)]*)\): «([\s\S]*)»$/.exec(m.text.slice(TEST_ASK.length)) || []; return { text, topic: Object.keys(TOPICS).find((k) => TOPICS[k].label === about) || 'unknown' }; }).reverse()
  : liveQuestions(c.id));

export const who = (c) => `${contactLabel(c)} (${CHANNEL_LABEL[c.channel] || c.channel}${c.phone ? ', +' + c.phone : ''})`;
/** Карточка вопроса для Telegram и панели. */
export function questionCard(q, c = getContact(q.contact_id)) {
  const hint = q.topic === 'discount' ? 'Ответьте на это сообщение: сколько готовы уступить или итоговую цену. Передам клиенту сам.' : 'Ответьте на это сообщение текстом или голосом: передам клиенту сам и запомню.';
  return `❓ ${q.topic && TOPICS[q.topic] ? TOPICS[q.topic].label : 'Вопрос'} — ${c ? who(c) : 'клиент'}\n\n${q.text}${c?.summary ? `\n\nО чём речь: ${c.summary}` : ''}\n\n↩️ ${hint}`;
}

/** Бот не знает — спросить владельца. → id вопроса или null, если это уже спрошено. */
export async function askOwner(c, { question, topic = 'unknown' } = {}) {
  const text = redact(String(question || '').trim()).slice(0, 600);
  if (!c?.id || text.length < 5) return null;
  if (!TOPICS[topic]) topic = 'unknown';
  if (askedAlready(c).some((q) => q.text === text || ((!q.topic || q.topic === topic) && similarity(q.text, text) >= 0.55))) return null;
  if (c.channel === 'test') {
    addMessage({ contactId: c.id, dir: 'out', author: 'system', text: `${TEST_ASK} (${label(topic)}): «${text}»`, at: Date.now() });
    return null;
  }
  const id = insert('questions', { contact_id: c.id, text, topic, live: 1, at: Date.now() });
  addEvent('ask_owner', c.id, { id, topic });
  await notifyOwner('question', questionCard(getQuestion(id), getContact(c.id)), c.id, { questionId: id, topic });
  return id;
}
export function ignoreQuestion(id) { update('questions', id, { status: 'ignored', live: 0, answered_at: Date.now() }); }
/** Владелец ответил клиенту сам — ждать ответа на вопросы этого чата больше нечего. */
export function closeQuestions(contactId, note = 'вы ответили клиенту сами') {
  for (const q of liveQuestions(contactId)) update('questions', q.id, { status: 'answered', live: 0, answer: note, answered_at: Date.now() });
}

const PASS = {
  type: 'object',
  properties: {
    reply: { type: 'string', description: 'Сообщение клиенту с ответом владельца. Пустая строка — если это клиенту уже не нужно' },
    remember: { type: 'string', description: 'Что запомнить для всех будущих клиентов: «Вопрос: … Ответ: …», без имён и данных клиента. Ответ только для этого человека, на один день или одну бронь — пустая строка' },
  },
  required: ['reply', 'remember'],
};
/**
 * Владелец ответил на вопрос. → { ok, sent, remembered, lessonId, note } или { ok: false, error, asIs } —
 * asIs: ИИ не смог, владельцу предлагаем отправить его текст как есть.
 */
export async function passAnswer(id, answer) {
  const q = getQuestion(id);
  const text = String(answer || '').trim();
  if (!q) return { ok: false, error: 'Такого вопроса уже нет' };
  if (!text) return { ok: false, error: 'Пустой ответ' };
  if (q.status === 'answered' && q.live === 0 && q.passed) return { ok: false, error: 'На этот вопрос вы уже ответили, клиент ответ получил' };
  const c = getContact(q.contact_id);
  // старый вопрос (клиент его уже не ждёт) — просто запоминаем
  if (!q.live || !c || c.channel === 'test') return remember(q, text, `Вопрос: ${q.text}\nОтвет: ${text}`);
  const a = await agent();
  const release = await a.holdChat(c.id);
  try {
    const msgs = recentMessages(c.id, 40);
    const compose = (extra = '') => ask({
      purpose: 'reply', schema: PASS,
      system: `${buildSystemNew({ now: a.todayLine() })}\n\n=== СЕЙЧАС ТЫ ПЕРЕДАЁШЬ ОТВЕТ ВЛАДЕЛЬЦА ===\nВерни JSON { reply, remember }. reply — короткое сообщение клиенту на его языке: только то, что ответил ${ownerName()}, твоими словами, со всеми числами и условиями без изменений; ничего от себя не добавляй и не смягчай. Можно закончить одним шагом дальше (подходит? оформляем?). Не здоровайся заново и не пиши «${ownerName()} сказал».`,
      prompt: `${a.buildPromptNew(c, msgs, {})}\n\nТЫ СПРОСИЛ ВЛАДЕЛЬЦА: ${q.text}\nОН ОТВЕТИЛ: ${text}${extra}`,
    });
    let r = await compose();
    const missing = (reply) => [...numbersIn(text)].filter((n) => n >= 10 && !numbersIn(reply).has(n));
    if (r.ok && r.data?.reply && missing(r.data.reply).length) r = await compose(`\n\nВ прошлый раз ты потерял числа: ${missing(r.data.reply).join(', ')}. Верни их.`);
    if (!r.ok) return { ok: false, error: `ИИ сейчас не отвечает: ${r.message}`, asIs: { contactId: c.id, text } };
    const chk = reviewReply(r.data?.reply, { msgs, sources: [...priceSources(msgs), text] });
    if (chk.text && (chk.strange.length || missing(chk.text).length)) return { ok: false, error: 'Не смог точно передать ваш ответ своими словами', asIs: { contactId: c.id, text } };
    let sent = '';
    if (chk.text) {
      for (const part of splitReply(chk.text, 2)) {
        const s = await a.deliver(getContact(c.id), part);
        if (!s.ok) return { ok: false, error: `Клиенту не отправилось: ${s.error}`, asIs: { contactId: c.id, text } };
        sent += (sent ? '\n' : '') + part;
      }
    }
    update('questions', q.id, { passed: sent.slice(0, 2000) });
    const left = getContact(c.id);
    if (left?.attention && !liveQuestions(c.id).filter((x) => x.id !== q.id).length && similarity(left.attention_reason, q.text) > 0.5) update('contacts', c.id, { attention: 0, attention_reason: '', promised_at: 0 });
    return { ...remember(q, text, PERSONAL.has(q.topic) ? '' : redact(String(r.data?.remember || ''))), sent, name: contactLabel(c) };
  } finally { release(); }
}
function remember(q, answer, text) {
  update('questions', q.id, { status: 'answered', live: 0, answer: answer.slice(0, 2000), answered_at: Date.now() });
  const lessonId = text.trim() ? addLesson({ kind: 'faq', text: text.trim(), source: 'owner', contactId: q.contact_id }) : null;
  addEvent('owner_answer', q.contact_id, { id: q.id, remembered: !!lessonId });
  return { ok: true, sent: '', remembered: lessonId ? text.trim() : '', lessonId };
}

/** Клиент ждёт, а владелец не ответил на вопрос — одно напоминание. Каждую минуту из care.mjs. */
export async function remindQuestions(now, afterMin) {
  if (!afterMin) return;
  for (const q of all("SELECT * FROM questions WHERE live = 1 AND status = 'open' AND reminded_at = 0 AND at < ? LIMIT 10", now - afterMin * 60000)) {
    const c = getContact(q.contact_id);
    update('questions', q.id, { reminded_at: now });
    if (!c || c.imported || now - q.at > DAY) continue;
    await notifyOwner('question', `⏰ Клиент всё ещё ждёт ответа\n${questionCard(q, c)}`, c.id, { questionId: q.id, topic: q.topic });
  }
  // двое суток без ответа — уже не живой разговор: остаётся в списке вопросов, но клиенту сам не уйдёт
  for (const q of all("SELECT id FROM questions WHERE live = 1 AND status = 'open' AND at < ?", now - 2 * DAY)) update('questions', q.id, { live: 0 });
}

// ---------- срочно и группа: владелец сразу видит, бот ведёт дальше ----------
export async function alertOwner(c, kind, text) {
  if (c.channel === 'test') {
    const mark = `🔴 Сразу написал бы вам: ${text}`;
    if (!get("SELECT id FROM messages WHERE contact_id = ? AND author = 'system' AND text = ? AND at > ?", c.id, mark, Date.now() - DAY)) addMessage({ contactId: c.id, dir: 'out', author: 'system', text: mark, at: Date.now() });
    return;
  }
  if (get("SELECT id FROM events WHERE contact_id = ? AND type = 'alert' AND data LIKE ? AND at > ?", c.id, `%"${kind}"%`, Date.now() - DAY)) return;
  addEvent('alert', c.id, { kind });
  await notifyOwner('alert', `🔴 ${text}\n${who(c)}${c.summary ? `\n${c.summary}` : ''}\n\nОтвечаю сам. Хотите вести разговор вы — нажмите «Отвечу сам».`, c.id);
}

// ---------- реквизиты ----------
export const requisites = () => (Array.isArray(config().business.requisites) ? config().business.requisites : []).filter((r) => String(r?.text || '').trim()).map((r, i) => ({ i, name: String(r.name || `Вариант ${i + 1}`).trim(), text: String(r.text).trim() }));
export async function askRequisites(c) {
  if (c.channel === 'test') { addMessage({ contactId: c.id, dir: 'out', author: 'system', text: '💳 Клиент готов платить: вам в Telegram пришли бы кнопки «Отправить реквизиты».', at: Date.now() }); return; }
  if (get("SELECT id FROM events WHERE contact_id = ? AND type = 'wants_requisites' AND at > ?", c.id, Date.now() - 6 * HOUR)) return;
  addEvent('wants_requisites', c.id, {});
  const list = requisites();
  await notifyOwner('requisites', `💳 Клиент готов платить и ждёт реквизиты\n${who(c)}${c.summary ? `\n${c.summary}` : ''}\n\n${list.length ? 'Наличие подтверждено? Нажмите, какие реквизиты отправить.' : 'Реквизиты в панели ещё не сохранены («Поведение бота» → «Оплата и курс»). Ответьте на это сообщение реквизитами: уйдут клиенту как есть.'}`, c.id, { requisites: list.map((r) => ({ i: r.i, name: r.name })) });
}
/** Владелец нажал кнопку. Текст уходит дословно, ИИ его не видел. */
export async function sendRequisites(contactId, index) {
  const c = getContact(contactId), r = requisites()[Number(index)];
  if (!c || !r) return { ok: false, error: !c ? 'Клиента уже нет' : 'Этих реквизитов уже нет в панели' };
  const { deliver } = await agent();
  const s = await deliver(c, r.text, { author: 'owner' });
  if (!s.ok) { log('Реквизиты не ушли:', s.error); return { ok: false, error: s.error }; }
  addEvent('requisites_sent', c.id, { name: r.name });
  return { ok: true, name: r.name, to: contactLabel(c) };
}
