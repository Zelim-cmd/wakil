// Единая инструкция владельца — одна страница с условиями работы вместо десятков уроков.
//  • действует только одобренный текст; новый вариант ждёт кнопки владельца («Принять» / «Не надо») в Telegram или панели;
//  • уроки, которые вошли в инструкцию (absorbed), новому боту больше не показываем. Старый бот читает их, пока отвечает
//    остальным клиентам; когда новый включат для всех — уйдут в архив (archiveAbsorbed);
//  • длинное указание владельца («Ты помощник…», целая страница) идёт сюда, а не режется на короткие уроки.
import { all, run, kvGet, kvSet, addEvent } from './db.mjs';
import { ask } from './ai/providers.mjs';
import { config } from './config.mjs';

const KEY = 'instruction', DRAFT = 'instruction_draft', OLD = 'instruction_history', GONE = 'instruction_archived';
export const LONG_TEXT = 700;   // длиннее — это уже инструкция, а не урок

export const getInstruction = () => kvGet(KEY, null);
export const getInstructionDraft = () => kvGet(DRAFT, null);
export const instructionText = () => getInstruction()?.text || '';

/** Уроки, которых в инструкции ещё нет: для нового бота. add и drop — «на пробу», до кнопки «Применить» (behavior.mjs). */
export function lessonsAfterInstruction({ add = [], drop = [] } = {}) {
  const done = new Set([...(getInstruction()?.absorbed || []), ...drop.map(Number)]);
  const active = all("SELECT * FROM lessons WHERE status = 'active' ORDER BY id").filter((l) => !done.has(l.id)).concat(add);
  const rules = active.filter((l) => l.kind !== 'example').map((l) => `• ${l.text}`);
  const fixes = active.filter((l) => l.kind === 'example').slice(-10).map((l) => l.text);
  return [rules.join('\n'), fixes.length ? `Как владелец исправлял ответы:\n${fixes.join('\n~~~\n')}` : ''].filter(Boolean).join('\n\n');
}

const activeRuleIds = () => all("SELECT id FROM lessons WHERE status = 'active' AND kind != 'example' ORDER BY id").map((l) => l.id);

/** Сохранить вариант на одобрение. absorb — номера уроков, которые в него вошли. */
export function saveInstructionDraft(text, { absorb = activeRuleIds(), notes = '' } = {}) {
  const t = String(text || '').trim();
  if (!t) throw new Error('Пустая инструкция');
  const d = { text: t.slice(0, 20000), absorb, notes: String(notes || '').slice(0, 1500), at: Date.now() };
  kvSet(DRAFT, d);
  return d;
}
export function approveInstruction(text = null) {
  const d = getInstructionDraft();
  if (!d) return { ok: false, error: 'Нового варианта инструкции нет' };
  const cur = getInstruction();
  if (cur) kvSet(OLD, [...kvGet(OLD, []), cur].slice(-10));
  kvSet(KEY, { text: String(text || d.text).trim(), absorbed: [...new Set([...(cur?.absorbed || []), ...d.absorb])], at: Date.now() });
  kvSet(DRAFT, null);
  // вошедшие уроки больше не предлагаем: предложенные — в архив сразу, действующие — когда новый бот уже отвечает всем
  for (const id of d.absorb || []) run("UPDATE lessons SET status = 'archived' WHERE id = ? AND status = 'proposed'", Number(id));
  if (config().behavior.rollout === 'all') archiveAbsorbed();
  addEvent('instruction', null, { size: d.text.length });
  return { ok: true };
}
export function dropInstructionDraft() { kvSet(DRAFT, null); return { ok: true }; }
/** Владелец правит действующий текст в панели. */
export function editInstruction(text) {
  const cur = getInstruction();
  const t = String(text || '').trim();
  if (!t) throw new Error('Пустая инструкция');
  if (cur) kvSet(OLD, [...kvGet(OLD, []), cur].slice(-10));
  kvSet(KEY, { text: t.slice(0, 20000), absorbed: cur?.absorbed || [], at: Date.now() });
}
/** Вернуть прошлый вариант. */
export function restoreInstruction() {
  const old = kvGet(OLD, []);
  const prev = old.pop();
  if (!prev) return { ok: false, error: 'Прошлого варианта нет' };
  kvSet(OLD, old); kvSet(KEY, { ...prev, at: Date.now() });
  return { ok: true };
}
/** Новый бот включён для всех: вошедшие уроки — в архив, чтобы не путали. */
export function archiveAbsorbed() {
  const done = (getInstruction()?.absorbed || []).filter((id) => Number(run("UPDATE lessons SET status = 'archived' WHERE id = ? AND status = 'active'", id).changes));
  kvSet(GONE, [...new Set([...kvGet(GONE, []), ...done])]);
  return done.length;
}
/** Клиентам снова отвечает прежний бот: он живёт на уроках, поэтому возвращаем их из архива. */
export function unarchiveAbsorbed() {
  const n = kvGet(GONE, []).filter((id) => Number(run("UPDATE lessons SET status = 'active' WHERE id = ? AND status = 'archived'", id).changes)).length;
  kvSet(GONE, []);
  return n;
}

const SCHEMA = {
  type: 'object',
  properties: {
    instruction: { type: 'string', description: 'Полный новый текст инструкции' },
    changes: { type: 'array', items: { type: 'string' }, description: 'Что добавлено или изменено — коротко, по пунктам' },
    conflicts: { type: 'array', items: { type: 'string' }, description: 'Где указания спорят и что выбрано' },
    left_out: { type: 'array', items: { type: 'string' }, description: 'Что из слов владельца не вошло и почему; обычно пусто' },
  },
  required: ['instruction', 'changes', 'conflicts', 'left_out'],
};
/** Собрать новый вариант: действующая инструкция + уроки + свежие слова владельца. Действовать начнёт после одобрения. */
export async function composeInstruction(ownerText = '') {
  const lessons = lessonsAfterInstruction();
  const pendingDraft = getInstructionDraft()?.text || '';
  const r = await ask({
    purpose: 'teach', smart: true, schema: SCHEMA, timeoutMs: 420000,
    system: `Ты редактируешь инструкцию для ИИ-помощника, который отвечает клиентам агентства (отели в Мекке и Медине). Собери ОДИН понятный текст на страницу: короткие строки, разделы, обычный русский язык.
Правила:
• Ничего из слов владельца не теряй: каждое условие, число, срок, исключение и готовая фраза должны остаться. Повторы объедини.
• Новые слова владельца важнее старых. Если указания спорят — оставь новое и назови спор в conflicts.
• Ничего не добавляй от себя.
• Конкретные цены отелей в инструкцию не вписывай: их место — в карточках отелей. Перечисли такие цены в left_out.
• Не пиши о стиле JSON, полях и устройстве программы.`,
    prompt: `ДЕЙСТВУЮЩАЯ ИНСТРУКЦИЯ:\n${pendingDraft || instructionText() || '(нет)'}\n\nУРОКИ, КОТОРЫЕ НАДО ВКЛЮЧИТЬ:\n${lessons || '(нет)'}\n\nНОВЫЕ СЛОВА ВЛАДЕЛЬЦА (дословно):\n${ownerText || '(нет)'}`,
  });
  if (!r.ok) return { ok: false, error: r.message };
  const list = (t, a) => (a?.length ? `${t}\n${a.map((x) => `• ${x}`).join('\n')}` : '');
  const notes = [list('Изменил:', r.data.changes), list('Указания спорили:', r.data.conflicts), list('Не вошло:', r.data.left_out)].filter(Boolean).join('\n\n');
  return { ok: true, draft: saveInstructionDraft(r.data.instruction, { notes }) };
}
