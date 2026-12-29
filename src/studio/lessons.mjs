// Уроки для роликов канала: чему владелец научил монтажёра. Сам ИИ ничего не запоминает: он предлагает урок из правки,
// а в силу урок вступает только по кнопке «Запомнить» или когда человек записал его в панели.
import { all, get, insert, run } from '../db.mjs';

export const MAX_LESSONS = 30;
const clean = (s) => String(s || '').replace(/\s+/g, ' ').replace(/[—–]/g, '-').trim().slice(0, 200);
const same = (a, b) => { const n = (s) => String(s).toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim(); return n(a) === n(b); };

export const listLessons = () => all("SELECT id, text, author, created_at FROM studio_lessons WHERE status = 'on' ORDER BY id");
/** Уроки, про которые человек ещё не решил. */
export const lessonOffers = (projectId) => all("SELECT id, text, replaces FROM studio_lessons WHERE status = 'offer' AND project_id = ? ORDER BY id", Number(projectId)).map((l) => ({ ...l, instead: l.replaces ? get("SELECT text FROM studio_lessons WHERE id = ? AND status = 'on'", l.replaces)?.text || '' : '' }));
/** Предложить урок. null — такой уже есть или уже предлагали. */
export function offerLesson({ text, projectId, author = '', replaces = 0 }) {
  const t = clean(text);
  if (!t || listLessons().some((l) => same(l.text, t)) || lessonOffers(projectId).some((l) => same(l.text, t))) return null;
  const id = insert('studio_lessons', { text: t, project_id: Number(projectId), author, status: 'offer', replaces: Number(replaces) || 0, created_at: Date.now() });
  return lessonOffers(projectId).find((l) => l.id === id);
}
const full = () => (listLessons().length >= MAX_LESSONS ? { ok: false, error: `уроков уже ${MAX_LESSONS}. Уберите лишние, тогда запомню новый` } : null);
export function keepLesson(id) {
  const l = get("SELECT * FROM studio_lessons WHERE id = ? AND status = 'offer'", Number(id));
  if (!l) return { ok: false, error: 'это предложение уже неактуально' };
  // такой же урок уже приняли из другого ролика: второй не нужен
  if (listLessons().some((x) => same(x.text, l.text))) { run('DELETE FROM studio_lessons WHERE id = ?', l.id); return { ok: true, text: l.text }; }
  const old = l.replaces ? get("SELECT id FROM studio_lessons WHERE id = ? AND status = 'on'", l.replaces) : null;
  if (!old && full()) return full();
  if (old) run('DELETE FROM studio_lessons WHERE id = ?', old.id);
  run("UPDATE studio_lessons SET status = 'on' WHERE id = ?", l.id);
  return { ok: true, text: l.text };
}
export function addLesson(text, author = '') {
  const t = clean(text);
  if (t.length < 5) return { ok: false, error: 'напишите урок словами, например: «Начинай ролик с Харама»' };
  if (listLessons().some((l) => same(l.text, t))) return { ok: false, error: 'такой урок уже есть' };
  if (full()) return full();
  return { ok: true, id: insert('studio_lessons', { text: t, project_id: 0, author, status: 'on', replaces: 0, created_at: Date.now() }), text: t };
}
/** Убрать урок или отказаться от предложенного. */
export function dropLesson(id) {
  const l = get('SELECT text FROM studio_lessons WHERE id = ?', Number(id));
  if (!l) return { ok: false, error: 'этого урока уже нет' };
  run('DELETE FROM studio_lessons WHERE id = ?', Number(id));
  return { ok: true, text: l.text };
}
export const forgetOffers = (projectId) => run("DELETE FROM studio_lessons WHERE status = 'offer' AND project_id = ?", Number(projectId));
