// Новые цены и сведения об отелях: из прайса или слов владельца. Сразу ничего не меняем:
//  • новый прайс заменяет цены только на свои даты, остальные периоды в карточке остаются;
//  • владелец видит «было — стало» (Telegram и панель) и нажимает «Верно» — только тогда бот называет новые цены;
//  • числа проверяет код: ни одна цена из нового прайса не должна потеряться, ни одна не должна появиться из ниоткуда.
import crypto from 'node:crypto';
import { log } from './config.mjs';
import { get, all, insert, update, addEvent } from './db.mjs';
import { ask, patient } from './ai/providers.mjs';
import { findHotel, saveHotel, CITY_LABEL } from './knowledge.mjs';
import { numbersIn, norm } from './text.mjs';

const isDate = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));
const parse = (s) => { try { return JSON.parse(s || '{}') || {}; } catch { return {}; } };
const LABEL = { prices: 'Цены', prices_until: 'Цены верны до', distance: 'До Харама', area: 'Район', stars: 'Звёзды', city: 'Город', description: 'Описание', private_note: 'Заметка для вас', active: 'Показывать клиентам', map_url: 'Карта', room_size: '«Номер» — на сколько человек' };
const FIELDS = Object.keys(LABEL);
/** Числа, похожие на цену: без дней, лет и мелочи. */
const money = (t) => new Set([...numbersIn(t)].filter((n) => n >= 50 && !(n >= 2024 && n <= 2035)));

const MERGE = {
  type: 'object',
  properties: {
    prices: { type: 'string', description: 'Полный текст цен карточки после обновления' },
    prices_until: { type: ['string', 'null'], description: 'Последний день, на который в тексте есть цена, ГГГГ-ММ-ДД' },
  },
  required: ['prices', 'prices_until'],
};
/** Объединить старые цены карточки с новыми. → { prices, prices_until, problem } */
export async function mergePrices(name, old, fresh, { oldUntil = '', freshUntil = '' } = {}) {
  const was = String(old || '').trim(), neu = String(fresh || '').trim();
  const later = [oldUntil, freshUntil].filter(isDate).sort().at(-1) || '';
  if (!was) return { prices: neu, prices_until: freshUntil || '', problem: '' };
  if (!neu || norm(was) === norm(neu)) return { prices: was, prices_until: later, problem: '' };
  const check = (text) => {
    const now = money(text), known = new Set([...money(was), ...money(neu)]);
    return { lost: [...money(neu)].filter((n) => !now.has(n)), alien: [...now].filter((n) => !known.has(n)) };
  };
  let extra = '';
  for (let i = 0; i < 2; i++) {
    const r = await patient(() => ask({
      purpose: 'teach', smart: true, schema: MERGE, timeoutMs: 240000,
      system: `Ты обновляешь цены в карточке отеля. Есть старый текст цен и новый прайс. Собери один текст.
• Новый прайс заменяет цены ТОЛЬКО на те даты (и тот город, тип номера, питание), которые в нём есть. Старые строки про эти же даты убери.
• Всё остальное из старого текста перепиши слово в слово: другие периоды, условия, примечания.
• Старый период пересекается с новым частично — сократи даты старого так, чтобы они не спорили.
• Каждую цену из нового прайса сохрани точно. Ничего не считай, не округляй и не добавляй.
• Одна строка — один вариант. Периоды по порядку дат.`,
      prompt: `ОТЕЛЬ: ${name}\n\nСТАРЫЙ ТЕКСТ${oldUntil ? ` (верен до ${oldUntil})` : ''}:\n${was}\n\nНОВЫЙ ПРАЙС${freshUntil ? ` (верен до ${freshUntil})` : ''}:\n${neu}${extra}`,
    }));
    if (!r.ok) return { prices: null, problem: `ИИ не ответил: ${r.message}` };
    const text = String(r.data?.prices || '').trim();
    const c = check(text);
    if (text && !c.lost.length && !c.alien.length) return { prices: text, prices_until: isDate(r.data.prices_until) ? r.data.prices_until : later, problem: '' };
    extra = `\n\nВ прошлый раз ошибка:${c.lost.length ? ` потеряны новые цены ${c.lost.join(', ')};` : ''}${c.alien.length ? ` появились цены, которых нет ни там ни там: ${c.alien.join(', ')};` : ''} исправь.`;
  }
  return { prices: null, problem: 'Не смог сам аккуратно объединить старые и новые цены — поправьте карточку вручную' };
}

async function pool(list, n, fn) {
  const out = [];
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, list.length) }, async () => { while (i < list.length) { const k = i++; out[k] = await fn(list[k]); } }));
  return out;
}

/** Подготовить изменения. Ничего не применяет. → { batch, items: [строки hotel_updates], same: сколько без изменений } */
export async function proposeHotels(list, { source = '', documentId = null } = {}) {
  const batch = crypto.randomBytes(4).toString('hex');
  // один отель на нескольких страницах прайса — одна карточка
  const by = new Map();
  for (const h of list || []) {
    if (!h?.name) continue;
    const ex = findHotel(h.name);
    const key = ex ? `#${ex.id}` : norm(h.name);
    const prev = by.get(key);
    if (!prev) by.set(key, { ex, h: { ...h } });
    else {
      if (h.prices) prev.h.prices = [prev.h.prices, h.prices].filter(Boolean).join('\n');
      if (isDate(h.prices_until) && h.prices_until > (prev.h.prices_until || '')) prev.h.prices_until = h.prices_until;
      for (const [k, v] of Object.entries(h)) if (prev.h[k] === null || prev.h[k] === undefined) prev.h[k] = v;
    }
  }
  let same = 0;
  const rows = await pool([...by.values()], 2, async ({ ex, h }) => {
    const now = {};
    let problem = String(h.check || '').slice(0, 300);     // «что проверить» — пометка владельцу, применять не мешает
    for (const k of FIELDS) {
      const v = h[k];
      if (v === null || v === undefined || v === '' || k === 'prices' || k === 'prices_until') continue;
      if (ex && (k === 'description' || k === 'city') && ex[k]) continue;    // своё описание владельца не затираем
      if (ex && norm(String(k === 'active' ? !!ex[k] : ex[k] ?? '')) === norm(String(v))) continue;
      now[k] = v;
    }
    const until = isDate(h.prices_until) ? h.prices_until : '';
    if (h.prices) {
      const m = await mergePrices(ex?.name || h.name, ex?.prices, h.prices, { oldUntil: ex?.prices_until || '', freshUntil: until });
      problem = m.problem || problem;
      if (m.prices === null) now.fresh = String(h.prices);     // владельцу покажем, что пришло, но в карточку не запишем
      else {
        if (norm(m.prices) !== norm(ex?.prices)) now.prices = m.prices;
        if (m.prices_until && m.prices_until !== (ex?.prices_until || '')) now.prices_until = m.prices_until;
      }
    } else if (until && until !== (ex?.prices_until || '')) now.prices_until = until;
    if (!Object.keys(now).length) { same++; return null; }
    const was = ex ? Object.fromEntries(Object.keys(now).filter((k) => k !== 'fresh').map((k) => [k, ex[k] ?? ''])) : {};
    // то же самое уже ждёт кнопки — старое предложение заменяем новым
    if (ex) for (const u of all("SELECT id FROM hotel_updates WHERE hotel_id = ? AND status = 'pending'", ex.id)) update('hotel_updates', u.id, { status: 'skipped', decided_at: Date.now() });
    return insert('hotel_updates', { batch, source: String(source).slice(0, 200), document_id: documentId, hotel_id: ex?.id ?? null, name: ex?.name || String(h.name).slice(0, 120), was: JSON.stringify(was), now: JSON.stringify(now), problem, created_at: Date.now() });
  });
  const items = rows.filter(Boolean).map(getUpdate);
  if (items.length) { addEvent('hotel_updates', null, { batch, n: items.length }); log(`Изменения отелей ждут проверки: ${items.length}`); }
  return { batch, items, same };
}

const view = (u) => u && { ...u, was: parse(u.was), now: parse(u.now) };
export const getUpdate = (id) => view(get('SELECT * FROM hotel_updates WHERE id = ?', id));
export const pendingUpdates = (batch = null) => (batch
  ? all("SELECT * FROM hotel_updates WHERE batch = ? AND status = 'pending' ORDER BY id", batch)
  : all("SELECT * FROM hotel_updates WHERE status = 'pending' ORDER BY id DESC LIMIT 200")).map(view);

/** «Верно»: записать в карточку. Если карточку с тех пор меняли руками — не затираем, а говорим. */
export function applyUpdate(id) {
  const u = getUpdate(id);
  if (!u || u.status !== 'pending') return { ok: false, error: 'Уже решено' };
  const { fresh, ...patch } = u.now;
  if (fresh || !Object.keys(patch).length) return { ok: false, error: `${u.name}: ${u.problem || 'менять нечего'}` };
  const h = u.hotel_id ? get('SELECT * FROM hotels WHERE id = ?', u.hotel_id) : findHotel(u.name);
  if (u.hotel_id && !h) return { ok: false, error: `${u.name}: этой карточки уже нет` };
  if (h && patch.prices !== undefined && u.hotel_id && norm(h.prices) !== norm(u.was.prices)) return { ok: false, error: `${u.name}: цены в карточке с тех пор изменились — пришлите прайс ещё раз` };
  const hotelId = saveHotel(h ? { ...patch, id: h.id } : { name: u.name, active: 1, ...patch });
  update('hotel_updates', u.id, { status: 'applied', hotel_id: hotelId, decided_at: Date.now() });
  return { ok: true, name: u.name, isNew: !h };
}
export function skipUpdate(id) { update('hotel_updates', id, { status: 'skipped', decided_at: Date.now() }); }
export function applyBatch(batch) {
  const done = [], failed = [];
  for (const u of pendingUpdates(batch)) { const r = applyUpdate(u.id); if (r.ok) done.push(r.name); else failed.push(r.error); }
  if (done.length) addEvent('hotel_updates_applied', null, { batch, n: done.length });
  return { done, failed };
}
export function skipBatch(batch) { const list = pendingUpdates(batch); for (const u of list) skipUpdate(u.id); return list.length; }

/** Строки, которые ушли и пришли. */
export function linesDiff(was, now) {
  const split = (t) => String(t ?? '').split('\n').map((x) => x.trim()).filter(Boolean);
  const a = split(was), b = split(now), ka = new Set(a.map(norm)), kb = new Set(b.map(norm));
  return { minus: a.filter((x) => !kb.has(norm(x))), plus: b.filter((x) => !ka.has(norm(x))), kept: b.filter((x) => ka.has(norm(x))).length };
}
const show = (k, v) => (k === 'city' ? CITY_LABEL[v] || v : k === 'active' ? (v ? 'да' : 'нет') : String(v || '—'));
/** «Было — стало» одного отеля: для Telegram и панели. */
export function updateText(u) {
  const out = [`🏨 ${u.name}${u.hotel_id ? '' : ' — новый отель'}`];
  if (u.problem) out.push(`⚠️ ${u.problem}`);
  if (u.now.fresh) out.push(`Пришло в прайсе:\n${u.now.fresh}`);
  if (u.now.prices !== undefined) {
    const d = linesDiff(u.was.prices, u.now.prices);
    if (d.minus.length) out.push(`Было:\n${d.minus.map((x) => `− ${x}`).join('\n')}`);
    out.push(`${d.minus.length ? 'Стало' : 'Добавлю'}:\n${d.plus.map((x) => `+ ${x}`).join('\n') || '(строки только убраны)'}`);
    if (d.kept) out.push(`Остальные строки цен (${d.kept}) не меняются.`);
  }
  for (const k of FIELDS) if (k !== 'prices' && u.now[k] !== undefined) out.push(`${LABEL[k]}: ${u.hotel_id && u.was[k] ? `${show(k, u.was[k])} → ` : ''}${show(k, u.now[k])}`);
  return out.join('\n');
}
