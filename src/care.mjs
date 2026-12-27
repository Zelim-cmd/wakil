// Забота о клиентах, которые ждут (только там, где работает новый бот, — persona.newBot):
//  • владелец вёл чат сам и замолчал, а клиент ждёт — бот отвечает сам (нажал «Отвечу сам» или выбрал «Черновик мне» — готовит черновик);
//  • сообщение осталось без ответа (перезапуск, сбой отправки) — бот пробует ещё раз;
//  • обещали «ответит лично», а ответа нет — одно напоминание владельцу и список «Ждут вашего ответа» утром и вечером;
//  • клиент получил варианты и замолчал — черновик мягкого напоминания, тоже по кнопке.
import { config, log } from './config.mjs';
import { get, all, insert, update, addEvent, kvGet, kvSet } from './db.mjs';
import { ask } from './ai/providers.mjs';
import { getContact, recentMessages, contactLabel, unanswered, CHANNEL_LABEL } from './store.mjs';
import { newBot, buildSystemNew, reviewReply, ownerName } from './persona.mjs';
import { splitReply } from './text.mjs';
import { notifyOwner } from './notify.mjs';
import { telegramReady, showClientDraft } from './telegram.mjs';
import { liveQuestions, remindQuestions } from './asks.mjs';
import { rates, ratesOld, ratesHuman } from './calendar.mjs';

const agent = () => import('./agent.mjs');   // agent.mjs сам зовёт нас — поэтому поздний импорт
const MIN = 60000, HOUR = 3600000, DAY = 86400000;
const ccfg = () => config().care || {};
const num = (v, d) => (Number.isFinite(Number(v)) ? Number(v) : d);

// ======================= черновики =======================
export const getClientDraft = (id) => get('SELECT * FROM client_drafts WHERE id = ?', id) || null;
export const pendingClientDrafts = () => all("SELECT * FROM client_drafts WHERE status = 'pending' ORDER BY id");
export const contactDraft = (contactId) => get("SELECT * FROM client_drafts WHERE contact_id = ? AND status = 'pending' ORDER BY id DESC LIMIT 1", contactId) || null;
const STATUS = { sent: '✅ Отправлено', skipped: '✖️ Не отправлял', expired: '⌛ Устарел', failed: '⚠️ Не отправилось' };

/** Карточка черновика для владельца. */
export function clientDraftCard(d) {
  const c = getContact(d.contact_id);
  const lastIn = d.kind === 'reply' ? all("SELECT text, media_kind, unclear FROM messages WHERE contact_id = ? AND dir = 'in' AND id <= ? ORDER BY id DESC LIMIT 1", d.contact_id, d.last_in_id || 1e12)[0] : null;
  const said = lastIn ? lastIn.text || (lastIn.media_kind === 'audio' ? '[голосовое, не разобрал]' : '[вложение]') : '';
  const head = `${d.kind === 'followup' ? '💬 Клиент замолчал — мягко напомнить?' : '✍️ Клиент ждёт ответа — черновик'}\n${c ? `${contactLabel(c)} (${CHANNEL_LABEL[c.channel] || c.channel}${c.phone ? ', +' + c.phone : ''})` : 'клиент удалён'}`;
  const tail = d.status === 'pending' ? 'Отправить? Или ответьте на это сообщение — клиенту уйдёт ваш текст.' : `${STATUS[d.status] || d.status}${d.note ? ` — ${d.note}` : ''}`;
  return `${head}${said ? `\n\nКлиент: «${said.slice(0, 400)}»` : d.about ? `\n${d.about}` : ''}\n\nОтвет:\n${d.text}\n\n${tail}`;
}
async function announce(id, fresh = true) {
  if (telegramReady()) { await showClientDraft(id).catch((e) => log('Черновик клиенту: Telegram —', e.message)); return; }
  if (!fresh) return;
  const d = getClientDraft(id);
  if (d) await notifyOwner('client_draft', `${clientDraftCard(d)}\n\n(Кнопка «Отправить» — в панели, в чате клиента.)`, d.contact_id).catch(() => {});
}
/** Предложить черновик. На один чат — один ждущий. Пустой текст — отвечать не нужно, владельца не дёргаем. */
export async function proposeClientDraft(c, { text, about = '', lastInId = 0, kind = 'reply' }) {
  text = String(text || '').trim();
  if (!text) return null;
  const old = contactDraft(c.id);
  if (old) { update('client_drafts', old.id, { text: text.slice(0, 3000), about: String(about).slice(0, 300), last_in_id: lastInId, kind }); await announce(old.id, false); return old.id; }
  const id = insert('client_drafts', { contact_id: c.id, kind, text: text.slice(0, 3000), about: String(about).slice(0, 300), last_in_id: lastInId, status: 'pending', created_at: Date.now() });
  addEvent('client_draft', c.id, { id, kind });
  await announce(id);
  return id;
}
function close(id, status, note = '', patch = {}) {
  update('client_drafts', id, { status, note: String(note).slice(0, 300), decided_at: Date.now(), ...patch });
  announce(id, false).catch(() => {});
}
/** Черновик уже не к месту: клиент написал ещё, владелец ответил сам, чат стал личным. */
export function expireClientDrafts(contactId, note = '') {
  for (const d of all("SELECT id FROM client_drafts WHERE contact_id = ? AND status = 'pending'", contactId)) close(d.id, 'expired', note);
}
export function skipClientDraft(id) {
  const d = getClientDraft(id);
  if (!d || d.status !== 'pending') return { ok: false, error: 'Уже неактуально' };
  close(id, 'skipped');
  return { ok: true };
}
/** Владелец нажал «Отправить» или прислал свой текст. Уходит от его имени. */
export async function sendClientDraft(id, ownText = null) {
  const d = getClientDraft(id);
  if (!d) return { ok: false, error: 'Черновика уже нет' };
  if (d.status !== 'pending') return { ok: false, error: d.status === 'sent' ? 'Уже отправлено' : 'Уже неактуально' };
  const text = String(ownText ?? d.text).trim();
  if (!text) return { ok: false, error: 'Пустой текст' };
  // закрываем до отправки, чтобы двойное нажатие не отправило дважды
  update('client_drafts', id, { status: 'sent', decided_at: Date.now(), text: text.slice(0, 3000), note: ownText != null ? 'ваш текст' : '' });
  const { sendAsOwner } = await agent();
  const r = await sendAsOwner(d.contact_id, text);
  if (!r.ok) { update('client_drafts', id, { status: 'pending', decided_at: null, note: String(r.error || '').slice(0, 300) }); return { ok: false, error: r.error }; }
  announce(id, false).catch(() => {});
  const c = getContact(d.contact_id);
  return { ok: true, name: c ? contactLabel(c) : 'клиенту' };
}
/** «Короче», «спроси про даты» — переписать по словам владельца и показать снова. */
export async function reviseClientDraft(id, instruction) {
  const d = getClientDraft(id);
  const c = d && getContact(d.contact_id);
  if (!c || d.status !== 'pending') return { ok: false, error: 'Черновик уже неактуален' };
  const { buildPromptNew, todayLine } = await agent();
  const msgs = recentMessages(c.id, 30);
  const r = await ask({
    purpose: 'reply', schema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
    system: `${buildSystemNew({ now: todayLine() })}\n\n=== СЕЙЧАС ТЫ ТОЛЬКО ПЕРЕПИСЫВАЕШЬ ЧЕРНОВИК ===\nВерни JSON { text } — новый текст клиенту от первого лица за ${ownerName()}. Сделай так, как просит владелец; цену или условие, которые он назвал сейчас, писать можно.`,
    prompt: `${buildPromptNew(c, msgs, { draft: true })}\n\nЧЕРНОВИК:\n${d.text}\n\nВЛАДЕЛЕЦ ПРОСИТ: ${instruction}`,
  });
  if (!r.ok) return { ok: false, error: r.message };
  const text = splitReply(reviewReply(r.data?.text, { msgs }).text).join('\n\n');
  if (!text) return { ok: false, error: 'ИИ вернул пустой текст' };
  update('client_drafts', id, { text: text.slice(0, 3000) });
  return { ok: true };
}

// ======================= каждую минуту =======================
function localNow() {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: config().business.timezone || 'Asia/Riyadh', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date()).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: Number(p.hour) % 24 };
}
const RETRY = [3, 10, 30]; // минуты: когда пробуем ответить ещё раз
/** Что бот пропустил до включения (или до смены номеров проверки), не трогаем: на старое отвечает владелец. */
function careSince() {
  const key = `${config().behavior.rollout}|${config().behavior.testPhones}`;
  const cur = kvGet('care_since', null);
  if (cur?.key === key) return cur.at;
  kvSet('care_since', { key, at: Date.now() });
  return Date.now();
}
// WhatsApp даёт время с точностью до секунды: ответ и новый вопрос в одну секунду различает unanswered() по порядку
const waiting = (since) => all(`SELECT * FROM contacts c WHERE channel != 'test' AND imported = 0 AND kind IN ('', 'client') AND mode != 'owner' AND last_in_at > ? AND last_in_at >= COALESCE(last_out_at, 0)
  AND EXISTS (SELECT 1 FROM messages m WHERE m.contact_id = c.id AND m.dir = 'in' AND m.id > c.handled_id) ORDER BY last_in_at LIMIT 200`, since).filter(newBot);

/** Больше двух ответов сразу не готовим: ChatGPT на пачку запросов отвечает отказом, и живые клиенты ждут. */
const PER_TICK = 2;
async function answerMissed(now, a) {
  const tries = kvGet('care_tries', {});
  const since = Math.max(careSince(), now - num(config().behavior.answerOldHours, 12) * HOUR);
  let changed = false, started = 0;
  for (const c of waiting(since)) {
    if (started >= PER_TICK) break;              // остальные — через минуту
    if (a.isBusy(c.id)) continue;
    const active = a.botActiveFor(c);
    if (!active && !a.draftAllowed(c)) continue;
    const pend = unanswered(recentMessages(c.id, 20));
    if (!pend.length) continue;
    const wait = (now - pend.at(-1).at) / MIN;
    const t = tries[c.id]?.msg === pend.at(-1).id ? tries[c.id] : { msg: pend.at(-1).id, n: 0, at: 0 };
    // чат ведёт владелец — даём ему время ответить самому; иначе бот уже должен был ответить
    const leads = !active && c.mode !== 'draft';
    if (leads ? wait < num(ccfg().draftAfterMin, 15) : wait < RETRY[0]) continue;
    if (t.n >= RETRY.length || (t.n && now - t.at < RETRY[t.n] * MIN)) continue;
    tries[c.id] = { msg: t.msg, n: t.n + 1, at: now }; changed = true; started++;
    // владелец замолчал: бот подхватывает разговор сам. «Отвечу сам» — значит сам: тогда только черновик
    const resume = leads && !(c.hold_until > now);
    if (!leads) log('Без ответа', Math.round(wait), 'мин — отвечаю ещё раз, чат', c.id);
    a.think(c.id, resume ? { resume: true } : { draft: !active }).catch((e) => log('Повтор ответа:', e));
    if (tries[c.id].n === RETRY.length && active) {
      update('contacts', c.id, { attention: 1, attention_reason: 'Ответ клиенту не отправляется — проверьте WhatsApp' });
      await notifyOwner('handoff', `⚠️ Не получается отправить ответ клиенту: ${contactLabel(c)}. Проверьте, подключён ли WhatsApp, или ответьте сами.`, c.id);
    }
  }
  for (const k of Object.keys(tries)) if (now - tries[k].at > 2 * DAY) { delete tries[k]; changed = true; }
  if (changed) kvSet('care_tries', tries);
}

async function remind(now, hour) {
  if (hour >= 7 || hour < 1) await remindQuestions(now, num(ccfg().remindAfterMin, 30));
  // «Решено» или ответ владельца снимают обещание
  for (const c of all('SELECT id FROM contacts WHERE promised_at > 0 AND attention = 0')) update('contacts', c.id, { promised_at: 0, reminded_at: 0 });
  if (hour >= 1 && hour < 7) return; // ночью не будим: напомним в 7
  const after = num(ccfg().remindAfterMin, 30);
  if (!after) return;
  for (const c of all("SELECT * FROM contacts WHERE promised_at > 0 AND promised_at < ? AND reminded_at = 0 AND attention = 1 AND channel != 'test' LIMIT 20", now - after * MIN).filter(newBot)) {
    update('contacts', c.id, { reminded_at: now });
    await notifyOwner('remind', `⏰ Клиент ждёт вашего ответа ${ago(now - c.promised_at)}: ${contactLabel(c)} (${CHANNEL_LABEL[c.channel]}${c.phone ? ', +' + c.phone : ''})\n${c.attention_reason}${c.summary ? `\n${c.summary}` : ''}`, c.id);
  }
}
const ago = (ms) => (ms < 90 * MIN ? `${Math.round(ms / MIN)} мин` : ms < 2 * DAY ? `${Math.round(ms / HOUR)} ч` : `${Math.round(ms / DAY)} дн.`);

/** Кто ждёт владельца: бот обещал ответ, или чат ведёт владелец, а последнее слово за клиентом. */
export function waitingList(now = Date.now()) {
  return all(`SELECT * FROM contacts WHERE channel != 'test' AND imported = 0 AND kind NOT IN ('supplier', 'personal') AND last_at > ?
    AND (attention = 1 OR EXISTS (SELECT 1 FROM questions q WHERE q.contact_id = contacts.id AND q.live = 1 AND q.status = 'open') OR (last_in_at >= COALESCE(last_out_at, 0) AND (paused_until > ? OR mode = 'draft') AND last_in_at < ?)) ORDER BY attention DESC, last_in_at LIMIT 100`, now - 14 * DAY, now, now - 30 * MIN).filter((c) => newBot(c) && (c.attention || liveQuestions(c.id).length || unanswered(recentMessages(c.id, 20)).length));
}
async function digest(now, t) {
  const hours = (Array.isArray(ccfg().digestHours) ? ccfg().digestHours : []).map(Number);
  const slot = `${t.day}-${t.hour}`;
  if (!hours.includes(t.hour) || kvGet('care_digest_slot') === slot) return;
  kvSet('care_digest_slot', slot);
  const list = waitingList(now);
  if (!list.length) return;
  const lines = list.slice(0, 15).map((c, i) => `${i + 1}. ${contactLabel(c)} — ${c.attention ? c.attention_reason : liveQuestions(c.id)[0] ? `вопрос вам: ${liveQuestions(c.id)[0].text}` : 'написал вам, ответа ещё нет'} (${ago(now - (c.promised_at || c.last_in_at || c.last_at))})`);
  await notifyOwner('waiting', `📋 Ждут вашего ответа: ${list.length}\n\n${lines.join('\n')}${list.length > 15 ? `\n…и ещё ${list.length - 15}` : ''}`, null, { contactIds: list.slice(0, 15).map((c) => c.id) });
}

/** Клиент получил варианты или цену и молчит сутки — один черновик мягкого напоминания. По одному за проход. */
async function followup(now, t, a) {
  const h = num(ccfg().followupHours, 24);
  if (!h || t.hour < 11 || t.hour >= 20) return;
  const cnt = kvGet('care_followups', { day: '', n: 0 });
  if (cnt.day === t.day && cnt.n >= num(ccfg().followupPerDay, 8)) return;
  const c = all(`SELECT * FROM contacts WHERE channel = 'waqr' AND imported = 0 AND kind IN ('', 'client') AND mode != 'owner' AND stage IN ('offer', 'deciding') AND attention = 0
    AND last_in_at BETWEEN ? AND ? AND last_out_at > last_in_at AND followup_at < last_in_at ORDER BY last_in_at DESC LIMIT 200`, now - (h + 72) * HOUR, now - h * HOUR)
    .filter((x) => newBot(x) && x.last_in_at > careSince() - DAY && !contactDraft(x.id) && !get("SELECT id FROM sourcings WHERE contact_id = ? AND status != 'closed'", x.id))[0];
  if (!c) return;
  update('contacts', c.id, { followup_at: now });
  const msgs = recentMessages(c.id, 30);
  const r = await ask({
    purpose: 'reply', schema: { type: 'object', properties: { reply: { type: 'string' } }, required: ['reply'] },
    system: `${buildSystemNew({ now: a.todayLine() })}\n\n=== СЕЙЧАС ТЫ ПИШЕШЬ ТОЛЬКО МЯГКОЕ НАПОМИНАНИЕ ===\nВерни JSON { reply }.`,
    prompt: a.buildPromptNew(c, msgs, { followup: true }),
  });
  if (!r.ok) return;
  const chk = reviewReply(r.data?.reply, { msgs });
  if (!chk.text || chk.strange.length) return;
  kvSet('care_followups', { day: t.day, n: (cnt.day === t.day ? cnt.n : 0) + 1 });
  await proposeClientDraft(c, { text: splitReply(chk.text).join('\n\n'), about: c.summary || '', lastInId: msgs.filter((m) => m.dir === 'in').at(-1)?.id || 0, kind: 'followup' });
}

/** Курс старше недели — раз в неделю спрашиваем владельца: ответ числом сразу меняет курс. */
export async function ratesReminder(now, t) {
  if (t.hour < 10 || t.hour >= 21 || !ratesOld(now) || now - kvGet('rates_asked', 0) < 7 * DAY) return;
  kvSet('rates_asked', now);
  await notifyOwner('rates', `💱 Курсу уже больше недели: ${ratesHuman(rates())}.\n\nПоменялся? Ответьте на это сообщение новым числом, например «22,5» для рубля или «рубль 22,5, USDT 3,75».`);
}

export async function careTick(now = Date.now()) {
  const t = localNow();
  const a = await agent();
  for (const d of all("SELECT id FROM client_drafts WHERE status = 'pending' AND created_at < ?", now - DAY)) close(d.id, 'expired', 'прошли сутки');
  for (const step of [() => answerMissed(now, a), () => remind(now, t.hour), () => digest(now, t), () => followup(now, t, a), () => ratesReminder(now, t)]) {
    try { await step(); } catch (e) { log('Забота о клиентах:', e); }
  }
}
