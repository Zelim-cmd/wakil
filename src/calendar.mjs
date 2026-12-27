// Ночи, выходные, Рамадан и курс: считаем кодом, чтобы ИИ не ошибался в арифметике дат.
import { config, patchConfig } from './config.mjs';

const DAY = 86400000;
const isDate = (s) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const ms = (iso) => Date.parse(`${iso}T00:00:00Z`);
const iso = (t) => new Date(t).toISOString().slice(0, 10);
const human = (s, year = false) => new Date(ms(s)).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC', ...(year ? { year: 'numeric' } : {}) }).replace(' г.', '');
const WD = ['воскресенье', 'понедельник', 'вторник', 'среда', 'четверг', 'пятница', 'суббота'];
export const plural = (n, one, few, many) => { const a = Math.abs(n) % 100, b = a % 10; return a > 10 && a < 20 ? many : b === 1 ? one : b >= 2 && b <= 4 ? few : many; };
const nightsWord = (n) => `${n} ${plural(n, 'ночь', 'ночи', 'ночей')}`;
const weekend = () => { const w = config().business.weekend; return Array.isArray(w) && w.length ? w.map(Number) : [4, 5]; };
const ramadan = () => { const r = config().business.ramadan || {}; return isDate(r.from) && isDate(r.lastFrom) && isDate(r.to) ? r : null; };

/** Ночи поездки: каждая — дата вечера заезда. */
export function nightsOf(checkIn, checkOut) {
  if (!isDate(checkIn) || !isDate(checkOut)) return [];
  const n = Math.round((ms(checkOut) - ms(checkIn)) / DAY);
  return n > 0 && n <= 120 ? Array.from({ length: n }, (_, i) => iso(ms(checkIn) + i * DAY)) : [];
}
export const isWeekend = (d) => weekend().includes(new Date(ms(d)).getUTCDay());

/** «5 ночей: будни — 3, выходные — 2 (14, 15 января)» + сколько из них в Рамадане. */
export function nightsLine(checkIn, checkOut) {
  const nights = nightsOf(checkIn, checkOut);
  if (!nights.length) return '';
  const r = ramadan();
  const last = r ? nights.filter((d) => d >= r.lastFrom && d < r.to) : [];
  const nightly = nights.filter((d) => !last.includes(d)), off = nightly.filter(isWeekend);
  const parts = [`${human(checkIn)} — ${human(checkOut)}: ${nightsWord(nights.length)}`];
  if (nightly.length) parts.push(`${last.length ? `По ночам — ${nightly.length}: ` : ''}по тарифу будней — ${nightly.length - off.length}, по тарифу выходных — ${off.length}${off.length && off.length <= 8 ? ` (${off.map((d) => human(d)).join(', ')})` : ''}`);
  if (last.length) { const all = nightsOf(r.lastFrom, r.to).length; parts.push(`Из последних 10 ночей Рамадана попадает ${last.length === all ? 'весь пакет' : `${last.length} — это часть пакета`}`); }
  return parts.join('. ');
}

const MONTHS = ['январ', 'феврал', 'март', 'апрел', 'ма[йея]', 'июн', 'июл', 'август', 'сентябр', 'октябр', 'ноябр', 'декабр'];
/** Даты поездки из слов клиента: «с 12 по 17 февраля», «20 января на 6 ночей», «26.01–30.01». Не уверены — null. */
export function datesIn(text, now = Date.now()) {
  const t = String(text || '').toLowerCase(), today = iso(now);
  const month = (s) => MONTHS.findIndex((m) => new RegExp(`^${m}`).test(s)) + 1;
  const day = (d, m, y) => {
    if (!m || m > 12 || d < 1 || d > 31) return '';
    const mk = (year) => { const s = `${year}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`; return isDate(s) && iso(ms(s)) === s ? s : ''; };
    if (y) return mk(y < 100 ? 2000 + y : y);
    const s = mk(Number(today.slice(0, 4)));
    return s && s < today ? mk(Number(today.slice(0, 4)) + 1) : s;      // без года — ближайшая будущая
  };
  const M = `(${MONTHS.join('|')})[а-я]*`, found = [];
  const re = new RegExp(`(\\d{1,2})(?:-?го|-?е)?(?:\\s*(?:[-–—]|по|до)\\s*(\\d{1,2})(?:-?го|-?е)?)?\\s+${M}(?:\\s+(20\\d{2}))?|(?<!\\d)(\\d{1,2})\\.(\\d{1,2})(?:\\.(20\\d{2}|\\d{2}))?(?![\\d.]*\\d)`, 'g');
  for (const m of t.matchAll(re)) {
    if (m[3]) { const mo = month(m[3]), y = Number(m[4]) || 0; found.push(day(Number(m[1]), mo, y)); if (m[2]) found.push(day(Number(m[2]), mo, y)); }
    else found.push(day(Number(m[5]), Number(m[6]), Number(m[7]) || 0));
  }
  const n = Number(/(?<!\d)(\d{1,2})\s*(?:ноч|сут)/.exec(t)?.[1]) || 0;
  if (!found.length || found.length > 2 || found.some((x) => !x)) return null;
  let [from, to] = found;
  if (!to && n) to = iso(ms(from) + n * DAY);
  if (to && to < from) to = `${Number(to.slice(0, 4)) + 1}${to.slice(4)}`;
  const len = nightsOf(from, to).length;
  return len && len <= 62 && (!n || found.length < 2 || n === len) ? { from, to } : null;
}

/** Правила счёта ночей для ИИ. */
export function calendarRules(now = Date.now()) {
  const w = weekend();
  const out = [`• Выходные ночи — ${w.map((d) => WD[d]).join(' и ')} (ночь с ${w.map((d) => ['воскресенья', 'понедельника', 'вторника', 'среды', 'четверга', 'пятницы', 'субботы'][d] + ' на ' + ['понедельник', 'вторник', 'среду', 'четверг', 'пятницу', 'субботу', 'воскресенье'][d]).join(', с ')}). Ближайшие: ${upcomingWeekends(now)}. Остальные ночи — будни.`,
    '• Дата, которая стоит и в конце одного периода прайса, и в начале следующего, относится к следующему. Ночь выезда не считается.'];
  const r = ramadan();
  if (r && now < ms(r.to)) out.push(`• Рамадан ${r.from.slice(0, 4)}: ${human(r.from)} — ${human(r.to)}. Первые 20 ночей (${human(r.from)} — ${human(r.lastFrom)}) продаются по ночам: любые даты, любое число ночей — просто сложи ночи. Не говори, что отели не делят.`,
    `• Последние 10 ночей Рамадана (${human(r.lastFrom)} — ${human(r.to)}) — только пакетом целиком. Поделить на 5 и 5 можно только там, где в карточке есть такая цена. Нужна часть этих ночей — скажи об этом и предложи весь пакет или отели, где 5 и 5 есть.`,
    '• Поездка захватывает и первые 20, и последние 10 ночей — цена первых ночей плюс пакет.');
  return out.join('\n');
}
function upcomingWeekends(now, days = 75) {
  const start = ms(iso(now)), byMonth = new Map();
  for (let i = 0; i < days; i++) {
    const d = iso(start + i * DAY);
    if (!isWeekend(d)) continue;
    const m = new Date(ms(d)).toLocaleDateString('ru-RU', { month: 'long', timeZone: 'UTC' });
    byMonth.set(m, [...(byMonth.get(m) || []), Number(d.slice(8))]);
  }
  return [...byMonth].map(([m, d]) => `${m} — ${d.join(', ')}`).join('; ');
}

// ---------- курс рубля и USDT ----------
export const rates = () => { const r = config().business.rates || {}; return { rub: Number(r.rub) || 0, usdt: Number(r.usdt) || 0, at: Number(r.at) || 0 }; };
export const ratesOld = (now = Date.now()) => { const r = rates(); return !!(r.rub || r.usdt) && now - r.at > 7 * DAY; };
const num = (n) => String(n).replace('.', ',');
export function setRates({ rub, usdt }) {
  const ok = (v, lo, hi) => { const n = Number(String(v ?? '').replace(',', '.')); if (v === undefined || v === '' || v === null) return undefined; if (n === 0) return 0; if (!(n >= lo && n <= hi)) throw new Error('Проверьте курс: число похоже на ошибку'); return n; };
  const next = { rub: ok(rub, 1, 500), usdt: ok(usdt, 1, 20) };
  patchConfig({ business: { rates: { ...Object.fromEntries(Object.entries(next).filter(([, v]) => v !== undefined)), at: Date.now() } } });
  return rates();
}
export const ratesHuman = (r = rates()) => [r.rub && `1 риял = ${num(r.rub)} ₽`, r.usdt && `1 USDT = ${num(r.usdt)} рияла`].filter(Boolean).join(', ');
/** Курс словами владельца: «22,5», «рубль 22.5, usdt 3.75». */
export function parseRates(text) {
  const t = String(text || '').toLowerCase().replace(/(?<!\d)1\s*(риял|риал|sar|usdt|доллар)/g, '$1').replace(/,(?=\d)/g, '.');
  const n = [...t.matchAll(/\d+(?:\.\d+)?/g)].map((m) => ({ v: Number(m[0]), before: t.slice(Math.max(0, m.index - 24), m.index), after: t.slice(m.index + m[0].length, m.index + m[0].length + 8) }));
  const usdt = n.find((x) => /usdt|доллар|тезер/.test(x.before) && x.v < 20)?.v;
  const rub = n.find((x) => x.v !== usdt && x.v >= 8 && x.v <= 500)?.v;
  return { rub, usdt };
}
/** Правило о рублях и USDT для ИИ. */
export function ratesRules() {
  const r = rates();
  return `• Цены называй в риялах.${ratesHuman(r) ? ` Просят в рублях или USDT — переведи по курсу владельца: ${ratesHuman(r)}. Пиши «примерно» и добавь: точный курс — в день оплаты.` : ' Просят в рублях или USDT — скажи, что сумму посчитаем по курсу в день оплаты; просят точнее — ask_owner (topic = terms).'}`;
}
