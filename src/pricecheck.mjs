// Сверка цен в ответе клиенту, строка за строкой:
//  • сумма, расписанная в ответе («400 + 350 × 4 = …»), должна сходиться;
//  • цена рядом с названием отеля — только из карточки этого отеля, а не соседнего;
//  • назван размер номера — цена именно такого номера, а не самая низкая.
import { listHotels, hotelKey } from './knowledge.mjs';
import { unknownPrices, pricesIn, replyPrices, numbersIn } from './text.mjs';
import { nightsOf, isWeekend, plural } from './calendar.mjs';

const NUM = '(?:\\d{1,3}(?:[ \\u00a0\\u202f]\\d{3})+|\\d+(?:[.,]\\d+)?)';
const toNum = (s) => Number(String(s).replace(/[ \u00a0\u202f]/g, '').replace(/[.,](?=\d{3}(?!\d))/g, '').replace(',', '.')) || 0;
const human = (n) => String(Math.round(n * 100) / 100).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');

// ---------- арифметика ----------
/** «140 SAR × 4 ночи × 1 номер» → «140 × 4 × 1»: слова убираем, действия оставляем. */
const bare = (s) => String(s)
  .replace(/\d+\s*[-–‑]?\s*(?:местн|х\s+местн|звёзд|звезд)\p{L}*/giu, '  ')
  // «4 ночи по 310» — умножение, а «с 20 по 26 января» и «по курсу» — нет
  .replace(/(?<=(?:ноч|сут|номер|чел|гост)\p{L}*\s+)по(?=\s*\d)/giu, ' × ').replace(/(?<![\p{L}])по(?![\p{L}])/giu, ' ; ')
  .replace(/(?<=[\d\s)])[хx](?=\s*\d)/giu, ' × ').replace(/[*·]/g, ' × ')
  .replace(/[\p{L}$₽﷼][\p{L}\p{M}'’.-]*/gu, '  ').replace(/(?<=\d)\s*\/\s*(?!\d)/g, '  ');
const EXPR = new RegExp(`^\\s*${NUM}(?:\\s*[×+]\\s*${NUM})+\\s*$`);
/** «400 + 350 × 4» → 1800; не выражение — null. */
function calc(s) {
  const t = bare(s);
  if (!EXPR.test(t)) return null;
  const sum = t.split('+').reduce((a, part) => a + part.split('×').reduce((m, n) => m * toNum(n), 1), 0);
  const nums = (t.match(new RegExp(NUM, 'g')) || []).map(toNum);
  return nums.some((n) => n >= 20) ? { sum, nums, text: t.replace(/\s+/g, ' ').trim() } : null;
}
// пересчёт по курсу округляют, остальное должно сходиться до риала
const near = (a, b, line, nums) => Math.abs(a - b) <= (/руб|₽|usdt|\$|курс/i.test(line) || nums.some((n) => !Number.isInteger(n)) ? Math.max(1, b * 0.015) : 0.5);

/** Расписанные в ответе суммы, которые не сходятся. → [{ text, said, right }] */
export function wrongSums(reply) {
  const out = [];
  for (const line of String(reply || '').split('\n')) {
    // «1 500 SAR (340 + 290 × 4)»: перед скобкой итог, в скобке — из чего он сложился
    for (const m of line.matchAll(new RegExp(`(${NUM})\\s*[\\p{L}$₽﷼.]*\\s*\\(([^()]*)\\)`, 'gu'))) {
      const parts = m[2].split(/[;=]|,(?!\d)/).map(calc).filter(Boolean);
      if (!parts.length) continue;
      const said = toNum(m[1]), all = parts.reduce((a, p) => a + p.sum, 0);
      if (said < 20 || near(said, all, line, parts.flatMap((p) => p.nums)) || parts.some((p) => near(said, p.sum, line, p.nums))) continue;
      out.push({ text: parts.map((p) => p.text).join(' + '), said, right: all });
    }
    // «140 × 4 ночи = 560 SAR»
    const t = bare(line.replace(/\bэто\b/giu, '='));
    for (const m of t.matchAll(new RegExp(`(${NUM}(?:\\s*[×+]\\s*${NUM})+)\\s*[=≈]\\s*(${NUM})`, 'g'))) {
      const c = calc(m[1]), said = toNum(m[2]);
      if (c && said >= 20 && !near(said, c.sum, line, c.nums)) out.push({ text: c.text, said, right: c.sum });
    }
  }
  return out;
}

/** Все расписанные суммы куска текста: в скобках и перед «=». */
const sumsIn = (part) => {
  const inside = [...part.matchAll(/\(([^()]*)\)/g)].flatMap((m) => m[1].split(/[;=]|,(?!\d)/));
  const open = bare(part.replace(/\([^()]*\)/g, ' ; ')).match(new RegExp(`${NUM}(?:\\s*[×+]\\s*${NUM})+`, 'g')) || [];
  return [...inside, ...open].map(calc).filter(Boolean);
};

// ---------- какие отели названы в куске текста ----------
/** Короткие имена: полное и самое короткое начало, которое подходит только одному отелю («Anjum», «Elaf Qinwan»). */
function namesOf(hotels) {
  const rows = hotels.flatMap((h) => String(h.name).split('/').map((n) => ({ h, key: hotelKey(n) }))).filter((r) => r.key.length >= 4);
  const out = [];
  for (const { h, key } of rows) {
    out.push({ h, key });
    const words = key.split(' ');
    for (let i = 1; i < words.length; i++) {
      const start = words.slice(0, i).join(' ');
      if (start.length < 4 || rows.some((r) => r.h.id !== h.id && ` ${r.key} `.includes(` ${start} `))) continue;
      out.push({ h, key: start });
      break;
    }
  }
  return out.sort((a, b) => b.key.length - a.key.length);
}
function hotelsIn(text, names) {
  let t = ` ${hotelKey(text)} `;
  const found = new Map();
  for (const { h, key } of names) {
    if (!t.includes(` ${key} `)) continue;
    // одно слово латиницей должно быть именем, а не обычным словом: Address, а не address
    if (!key.includes(' ') && /^[a-z]/.test(key) && !new RegExp(`(?<![A-Za-z])${key[0].toUpperCase()}${key.slice(1)}(?![A-Za-z])`, 'i').test(text.replace(/(?<![A-Za-z])[a-z]+/g, ' '))) continue;
    found.set(h.id, h);
    t = t.replaceAll(` ${key} `, ' · ');
  }
  return [...found.values()];
}

// ---------- размер номера ----------
const WORDS = { двух: 2, трёх: 3, трех: 3, четырёх: 4, четырех: 4, пяти: 5, шести: 6 };
const AR = { ثنائي: 2, مزدوج: 2, ثلاثي: 3, رباعي: 4, خماسي: 5 };
const SIZE = /(\d)\s*[-–‑]?\s*(?:х\s*)?местн\p{L}*|(двух|тр[её]х|четыр[её]х|пяти|шести)местн\p{L}*|(ثنائي|مزدوج|ثلاثي|رباعي|خماسي)\p{L}*/giu;
const sizeOf = (m) => Number(m[1]) || WORDS[String(m[2] || '').toLowerCase()] || AR[m[3]] || 0;
export const sizesIn = (text) => new Set([...String(text || '').matchAll(SIZE)].map(sizeOf).filter(Boolean));

/** Карточка → цена: каким номерам она принадлежит. Цена без размера (или люкс, кровать, питание) — «любая». */
function bySize(prices) {
  const map = new Map();       // цена → Set размеров; 0 — без размера
  const put = (n, sizes) => { if (!map.has(n)) map.set(n, new Set()); for (const s of sizes) map.get(n).add(s); };
  const token = new RegExp(`${SIZE.source}|(?<!\\d)(\\d)\\s*(?:[-–]\\s*(\\d)\\s*)?(?:гост|чел)\\p{L}*|(люкс|полулюкс|апартамент|студи|улучш|вид|харам|доп|кроват|ифтар|сухур|завтрак|ужин|пансион|питани|вариант)\\p{L}*|(\\d[\\d \\u00a0\\u202f]*)\\s*(?:sar|сар|риал)`, 'giu');
  for (const line of String(prices || '').split('\n')) {
    let now = [0];
    for (const m of line.matchAll(token)) {
      if (m[7]) put(toNum(m[7]), now);
      else if (m[6]) now = [0];
      else if (m[4]) { const a = Number(m[4]), b = Number(m[5]) || a; now = Array.from({ length: Math.max(1, b - a + 1) }, (_, i) => a + i); }
      else now = [sizeOf(m)];
    }
  }
  return map;
}

// ---------- период прайса ----------
const MONTH = ['январ', 'феврал', 'март', 'апрел', 'ма', 'июн', 'июл', 'август', 'сентябр', 'октябр', 'ноябр', 'декабр'];
const monthOf = (s) => (/^\d+$/.test(s) ? Number(s) : MONTH.findIndex((m) => String(s).toLowerCase().startsWith(m)) + 1);
const PERIOD = new RegExp(`(\\d{1,2})(?:\\.(\\d{1,2})(?:\\.(\\d{4}))?|\\s+((?:${MONTH.join('|')})[а-я]*))?\\s*[-–—]\\s*(\\d{1,2})(?:\\.(\\d{1,2})(?:\\.(\\d{4}))?|\\s+((?:${MONTH.join('|')})[а-я]*)(?:\\s+(\\d{4}))?)`, 'gi');
/** Строки карточки, которые относятся к датам поездки. Строку без дат или с несколькими периодами оставляем. */
function forDates(card, dates) {
  if (!dates.length) return card;
  return String(card).split('\n').filter((line) => {
    const all = [...line.matchAll(PERIOD)];
    if (all.length !== 1) return true;
    const m = all[0], m2 = monthOf(m[6] || m[8]), m1 = monthOf(m[2] || m[4] || '') || m2;
    if (!m1 || !m2 || m1 > 12 || m2 > 12) return true;
    const y2 = Number(m[7] || m[9]) || Number(dates[0].slice(0, 4)) + (m1 > m2 && Number(dates[0].slice(5, 7)) >= m1 ? 1 : 0), y1 = Number(m[3]) || (m1 > m2 ? y2 - 1 : y2);
    const day = (y, mo, d) => `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    const from = day(y1, m1, m[1]), to = day(y2, m2, m[5]);
    return dates.some((d) => d >= from && d < to) || from === to;
  }).join('\n');
}

// ---------- будни и выходные ----------
/** Карточка → цена: 'будн', 'выходн' или 'любая' (одна на все дни, пакет, питание). */
function byDay(prices) {
  const map = new Map();
  const put = (n, kind) => { if (!map.has(n)) map.set(n, new Set()); map.get(n).add(kind); };
  const token = /(\d[\d \u00a0\u202f]*)\s*(?:sar|сар|ри[ая]л|реал|riyal)[^\s(,;.]*\s*(?:\((будн|выходн)([^)]*)\))?|(будн|выходн)\p{L}*(\s+и\s+(?:будн|выходн)\p{L}*)?|(?:доп|кроват|вид|ифтар|сухур|завтрак|ужин|пансион|питани|пакет|последн|весь)\p{L}*/giu;
  for (const line of String(prices || '').split('\n')) {
    let now = 'любая';
    for (const m of line.matchAll(token)) {
      if (m[1]) put(toNum(m[1]), m[2] ? (/будн|выходн/i.test(m[3]) ? 'любая' : m[2].toLowerCase()) : now);
      else now = m[4] && !m[5] ? m[4].toLowerCase() : 'любая';
    }
  }
  return map;
}
const only = (map, p, kind) => { const k = map.get(p); return !!k && k.size === 1 && k.has(kind); };
/** «290 × 4 + 340»: сходится ли число будних и выходных ночей с календарём. → '' или что не так. */
function wrongNights(expr, card, dates) {
  const n = dates.length, off = dates.filter(isWeekend).length, map = byDay(card);
  let all = 0, week = 0, end = 0;
  for (const part of expr.text.split('+')) {
    const nums = part.split('×').map(toNum), price = nums.filter((x) => map.has(x) && x >= 80).sort((a, b) => b - a)[0];
    if (!price) return '';
    const k = nums.reduce((a, x) => a * x, 1) / price;
    all += k;
    if (only(map, price, 'будн')) week += k;
    if (only(map, price, 'выходн')) end += k;
  }
  const rooms = all / n;
  if (!Number.isInteger(rooms) || (end <= off * rooms && week <= (n - off) * rooms)) return '';
  return `по тарифу будней — ${n - off} ${plural(n - off, 'ночь', 'ночи', 'ночей')}, по тарифу выходных — ${off}, а не как в «${expr.text}»`;
}

/** Итог без слагаемых: будний тариф умножен на все ночи, хотя среди них есть выходные (или наоборот). → '' или что не так. */
function flatRate(total, card, dates, rooms, explained) {
  const n = dates.length, off = dates.filter(isWeekend).length, map = byDay(card);
  if (n < 2 || !off || off === n || map.has(total)) return '';
  const Rs = rooms ? [Number(rooms)] : [1, 2, 3, 4, 5, 6, 7, 8];
  if (Rs.some((r) => map.get(total / n / r)?.has('любая'))) return '';
  const p = Rs.map((r) => total / n / r).find((x) => only(map, x, 'будн') || only(map, x, 'выходн'));
  return p && !explained() ? `${human(total)} — это ${human(p)} за каждую ночь, а по тарифу будней — ${n - off} ${plural(n - off, 'ночь', 'ночи', 'ночей')}, по тарифу выходных — ${off}` : '';
}

/**
 * Складывается ли итог из цен карточки, даже если бот не расписал его: будни и выходные, номера разного размера, питание на всех.
 * Неизвестно число ночей или номеров — пробуем правдоподобные.
 */
function adds(total, cards, { nights, rooms, guests, reply, dates }) {
  const all = [...new Set(cards.flatMap((c) => pricesIn(c)))], room = all.filter((n) => n >= 80), meal = all.filter((n) => n >= 20 && n <= 300);
  // будни и выходные складываем только для номера одного размера: 3-местный в будни + 4-местный в выходные — ошибка
  const sizes = bySize(cards.join('\n')), twin = (a, b) => [...(sizes.get(a) || [0])].some((s) => (sizes.get(b) || new Set([0])).has(s));
  const kinds = byDay(cards.join('\n')), weekdays = dates.length ? dates.filter((d) => !isWeekend(d)).length : -1;
  // даты известны — по тарифу будней не больше ночей, чем будней в календаре, и так же с выходными
  const on = (p, kind, k) => (only(kinds, p, kind) ? k : 0);
  const fits = (a, b, i, N) => weekdays < 0 || N !== dates.length || (on(a, 'будн', i) + on(b, 'будн', N - i) <= weekdays && on(a, 'выходн', i) + on(b, 'выходн', N - i) <= N - weekdays);
  const said = [...String(reply).matchAll(/(\d+)\s*ноч/giu)].map((m) => Number(m[1]));
  const Ns = [...new Set([nights, ...said].map(Number).filter((n) => n >= 1 && n <= 60))];
  const Rs = rooms ? [Number(rooms)] : [1, 2, 3, 4, 5, 6, 7, 8];
  for (const N of Ns) for (const a of room) {
    for (const R of Rs) {
      for (const b of room) if (twin(a, b)) for (let i = 1; i < N; i++) if (R * (a * i + b * (N - i)) === total && fits(a, b, i, N)) return true; // будни + выходные
      if (R > 1) for (const b of room) for (let i = 1; i < R; i++) if (N * (a * i + b * (R - i)) === total) return true;        // разные номера
      if (guests) for (const m of meal) if (N * (a * R + m * guests) === total) return true;                                   // номер + питание
    }
  }
  return false;
}

/** Сумма в рублях или USDT (или сам курс): пересчитываем обратно в риалы и ищем в карточке. */
function converted(v, part, known, now, rates, o) {
  if (!/руб|₽|usdt|\$|доллар/i.test(part)) return false;
  if (rates.some((r) => Math.abs(v - r) <= r * 0.01 || Math.abs(v - 1 / r) <= 0.01 / r)) return true;
  const ks = [...new Set([1, o.nights, o.rooms, o.nights * o.rooms, ...[...String(o.reply).matchAll(/(\d+)\s*ноч/giu)].map((m) => Number(m[1]))].filter(Boolean))];
  const prices = [...new Set(known.flatMap((c) => pricesIn(c)))], slack = Math.max(1, v * 0.015);
  return rates.some((r) => {
    if (prices.some((p) => ks.some((k) => Math.abs(p * k * r - v) <= slack))) return true;
    for (let s = Math.ceil((v - slack) / r), n = 0; s <= (v + slack) / r && n < 60; s++, n++) if (adds(s, now, o)) return true;
    return false;
  });
}

/**
 * Цены рядом с названием отеля, которых нет в его карточке, и цены номера другого размера.
 * extra — откуда ещё могла взяться сумма (слова клиента и владельца, инструкция); nights, rooms, guests — из заявки; rates — как в unknownPrices.
 * from, to — даты поездки: по ним проверяем, сколько ночей посчитано по тарифу выходных.
 * → { alien: ['Отель: 2 200'], size: ['Отель: 350 — цена 2-местного, 4-местный там 450'], days: ['Отель: по тарифу выходных — 1 ночь…'] }
 */
export function hotelPrices(reply, { extra = [], nights = 0, rooms = 0, guests = 0, rates = [], asked = '', from = '', to = '' } = {}) {
  const alien = [], size = [], days = [];
  const dates = nightsOf(from, to);
  const hotels = listHotels({ activeOnly: true });
  const names = namesOf(hotels);
  const small = [nights, rooms, guests, ...[...numbersIn(reply)].filter((n) => Number.isInteger(n) && n >= 2 && n <= 31)].map(Number).filter(Boolean);
  const agreed = new Set(extra.flatMap((x) => pricesIn(x).concat([...numbersIn(x)].filter((n) => n >= 80))));    // названо человеком: с этим не спорим
  const inReply = sizesIn(reply), wanted = inReply.size ? inReply : sizesIn(asked);
  for (const line of String(reply || '').split('\n')) {
    let near = [];
    for (const part of line.split(/(?<=[.!?؟;؛])\s+(?=[\p{Lu}\p{Lo}•—–-])/u)) {
      const here = hotelsIn(part, names);
      // следующее предложение той же строки — о том же отеле, если не о других вариантах
      if (here.length) near = here; else if (/друг|дешевл|дороже|вариант|other|cheaper|أخرى|أرخص/i.test(part)) near = [];
      const sums = replyPrices(part);
      if (!near.length || !sums.length) continue;
      const cards = near.map((h) => h.prices || ''), now = cards.map((c) => forDates(c, dates));
      const exprs = sumsIn(part), o = { nights: dates.length || nights, rooms, guests, reply, dates };
      const bad = unknownPrices(part, [...cards, ...extra], small, rates).filter((v) => !adds(v, now, o) && !converted(v, part, [...cards, ...extra], now, rates, o));
      // слагаемые в скобках — тоже цены: их не может не быть в карточке, даже если итог случайно сошёлся
      const parts = exprs.flatMap((e) => e.nums).filter((p) => p >= 80 && !sums.includes(p) && !exprs.some((e) => e.sum === p));
      bad.push(...[...new Set(parts)].filter((p) => unknownPrices(`${p} SAR`, [...cards, ...extra], small, rates).length && !adds(p, now, o)));
      if (bad.length) { alien.push(`${near.map((h) => h.name).join(', ')}: ${bad.map(human).join(', ')}`); continue; }
      // «от 4 ночей — тариф будней» и подобные оговорки прайса считает ИИ: здесь не спорим
      if (dates.length && near.length === 1 && !/от\s+\d+\s+ноч/i.test(cards[0])) {
        const wrong = exprs.length ? exprs.map((e) => wrongNights(e, now[0], dates)) : sums.filter((v) => !agreed.has(v)).map((v) => flatRate(v, now[0], dates, rooms, () => adds(v, now, o)));
        days.push(...wrong.filter(Boolean).map((x) => `${near[0].name}: ${x}`));
      }
      // цена взята из строки прайса про другие даты
      if (dates.length && near.length === 1 && now[0] !== cards[0]) {
        const here = numbersIn(now[0]), other = numbersIn(cards[0]);
        const old = [...new Set(exprs.flatMap((e) => e.nums))].filter((p) => p >= 80 && !agreed.has(p) && other.has(p) && !here.has(p));
        if (old.length) size.push(`${near[0].name}: ${old.map(human).join(', ')} — цена на другие даты`);
      }
      const need = sizesIn(part).size ? sizesIn(part) : wanted;
      if (near.length !== 1 || need.size !== 1) continue;
      const n = [...need][0], map = bySize(now[0]);
      const right = [...map].filter(([, s]) => s.has(n)).map(([p]) => p);
      if (!right.length) continue;
      const base = new Set([...sums, ...exprs.flatMap((c) => c.nums)]);
      const wrong = [...base].filter((p) => !agreed.has(p) && map.has(p) && !map.get(p).has(n) && !map.get(p).has(0));
      if (wrong.length) size.push(`${near[0].name}: ${wrong.map(human).join(', ')} — цена ${[...new Set(wrong.flatMap((p) => [...map.get(p)]))].join('- и ')}-местного, а ${n}-местный там ${right.map(human).join(', ')}`);
    }
  }
  return { alien, size, days };
}
