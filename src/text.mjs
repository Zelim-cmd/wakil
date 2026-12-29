// Работа с текстом без ИИ: деление ответа на сообщения, «похоже / не похоже», испорченная расшифровка, «ин ша Аллах».

/** Ответ ИИ → отдельные сообщения. Разделитель --- клиент видеть не должен, где бы ИИ его ни поставил. */
export function splitReply(text, max = 6) {
  const parts = String(text || '').split(/\s*-{3,}\s*/).map((p) => p.trim()).filter(Boolean);
  if (parts.length <= max) return parts;
  return [...parts.slice(0, max - 1), parts.slice(max - 1).join('\n')];
}

/** Убрать разметку, которой в мессенджере не место. */
export function plain(text) {
  return String(text || '').replace(/\*\*(.+?)\*\*/gs, '$1').replace(/^#{1,6}\s+/gm, '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

export const norm = (t) => String(t || '').normalize('NFKC').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

// ---------- похожие тексты (уроки, вопросы, причины «позвать владельца») ----------
const STOP = new Set('и в во на с со к по за из от для не ли что это как или а но же бы у о об the a an of to in'.split(' '));
const stems = (t) => new Set(norm(t).split(' ').filter((w) => w && !STOP.has(w)).map((w) => (/^\d+$/.test(w) ? w : w.slice(0, 5))));
/** Насколько два текста об одном: 0…1. Окончания слов не важны. */
export function similarity(a, b) {
  const x = stems(a), y = stems(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return Math.max(both / (x.size + y.size - both), Math.min(x.size, y.size) >= 5 ? (both / Math.min(x.size, y.size)) * 0.8 : 0);
}
/** Одно и то же другими словами. Разные числа (цены, даты, номера) — уже не одно и то же. */
export function same(a, b, min = 0.55) {
  const nums = (t) => (norm(t).match(/\d+/g) || []).sort().join(',');
  return nums(a) === nums(b) && similarity(a, b) >= min;
}

// ---------- расшифровка голосового: понятная или мусор ----------
const HALLUCINATION = /субтитры (сделал|создавал|подогнал)|редактор субтитров|продолжение следует|dimatorzok|спасибо за просмотр|thanks? for watching|подписывайтесь на канал|اشتركوا في القناة|ترجمة نانسي/i;
/**
 * Whisper на незнакомом языке (чеченский и др.) не молчит, а выдумывает: зацикливается, уходит в английский или мешает алфавиты.
 * clientLang — язык, на котором человек обычно пишет текстом (если известен).
 */
export function looksGarbled(text, clientLang = '') {
  const t = String(text || '').trim();
  if ((t.match(/\p{L}/gu) || []).length < 2) return true;
  if (HALLUCINATION.test(t)) return true;
  if (/(\p{L})\1{6,}/u.test(t)) return true;
  const words = norm(t).split(' ').filter(Boolean);
  if (words.length >= 12 && new Set(words).size / words.length < 0.4) return true;
  // одна и та же фраза (1–8 слов) четыре раза подряд или длинная — три раза
  for (let n = 1; n <= 8; n++) {
    for (let i = 0; i + n * 3 <= words.length; i++) {
      const piece = words.slice(i, i + n).join(' ');
      let k = 1;
      while (words.slice(i + n * k, i + n * (k + 1)).join(' ') === piece) k++;
      if (k >= 4 || (k >= 3 && n >= 3)) return true;
    }
  }
  const count = (re) => (t.match(re) || []).length;
  const cyr = count(/\p{Script=Cyrillic}/gu), lat = count(/\p{Script=Latin}/gu), ara = count(/\p{Script=Arabic}/gu), all = cyr + lat + ara || 1;
  if ([cyr, lat, ara].filter((n) => n / all > 0.12).length === 3) return true;
  // человек пишет по-русски, а расшифровка целиком английская, урду или с казахскими буквами — это выдумка
  const ru = !clientLang || ['ru', 'ce', 'inh', 'av'].includes(clientLang);
  if (ru && lat / all > 0.85 && words.length >= 4) return true;
  if (ru && /[ٹڈڑےھگچپ]/.test(t)) return true;
  if (ru && (t.match(/[әғқңөұүһі]/gi) || []).length >= 3) return true;
  return false;
}

// ---------- «ин ша Аллах» ----------
const INSHA = /(?<![\p{L}])(?:ин\s*[-–]?\s*ш[аa]+\s*[-–]?\s*а?лл?[аa]х[ауъ]?|in\s*sha+\s*a?ll?ah|إن\s*شاء\s*الله|ان\s*شاء\s*الله)(?![\p{L}])/giu;
export const hasInsha = (t) => new RegExp(INSHA.source, 'iu').test(String(t || ''));
/** Убрать фразу, не оставив лишних запятых. keep — сколько первых упоминаний оставить. */
export function dropInsha(text, keep = 0) {
  let n = 0;
  return String(text || '').replace(new RegExp(`[ \\t]*[,(]?[ \\t]*${INSHA.source}[ \\t]*\\)?`, 'giu'), (m) => (n++ < keep ? m : ''))
    .replace(/^[ \t]*[,.!)]+[ \t]*/gm, '').replace(/[ \t]+([,.!?])/g, '$1').replace(/,(\s*[.!?])/g, '$1').replace(/([.!?])\s*,/g, '$1').replace(/[ \t]{2,}/g, ' ').trim();
}

// ---------- приветствие ----------
const HELLO = /^\s*(?:ас+[ао]?л+[аяе]м[ую]?\s*(?:у\s+)?[ау]?[ао]?л[аея][йи]кум|[ву][ау]\s*[ао]л[аея][йи]кум|с[ао]л[ая]м(?![\p{L}])|здравствуйте|добр(?:ый|ое|ой)\s+(?:день|утро|вечер|ночи)|привет|мир вам|السلام\s+عليكم|و\s*عليكم\s+السلام|hello|hi\b)/iu;
export const startsWithHello = (t) => HELLO.test(String(t || ''));
const SALAM = /^\s*(?:ас+[ао]?л+[аяе]м[ую]?\s*(?:у\s+)?[ау]?[ао]?л[аея][йи]кум|с[ао]л[ая]м(?![\p{L}])|السلام\s+عليكم|سلام\s+عليكم|as+al[ao]mu?\s*(?:u\s+)?[ao]?l[ae][iy]kum|salam(?![\p{L}]))/iu;
/** Человек поздоровался, а мы на это ещё не ответили: '' — нет, 'salam' — дал салам, 'hello' — другое приветствие. */
export function owedHello(pending, msgs) {
  const g = pending.filter((m) => m.dir !== 'out' && (startsWithHello(m.text) || SALAM.test(m.text || ''))).at(-1);
  if (!g) return '';
  const answered = msgs.some((m) => m.dir === 'out' && m.author !== 'system' && (m.at > g.at || (m.at === g.at && m.id > g.id)) && startsWithHello(m.text));
  return answered ? '' : SALAM.test(g.text) ? 'salam' : 'hello';
}
/** Ответ на салам — на языке ответа. */
export function giveSalam(text) {
  if (!text || startsWithHello(text) || /^\s*wa\s*[ao']?l/i.test(text)) return text;
  if (/[\u0600-\u06FF]/.test(text) && !/[а-яё]/i.test(text)) return `وعليكم السلام! ${text}`;
  return (/[а-яё]/i.test(text) ? 'Ва алейкум ассалам! ' : 'Wa alaykum assalam! ') + text;
}
/** Снять приветствие в начале ответа: «Ва алейкум ассалам! Отель есть» → «Отель есть». */
export function dropHello(text) {
  const t = String(text || '').trim();
  if (!startsWithHello(t)) return t;
  const rest = t.replace(/^[^\n.!?؟]*[\n.!?؟]+\s*(?:[🤍👋🌙]\s*)?/u, '').replace(/^\s*(?:благодарим|спасибо) за обращение[^\n.!?]*[\n.!?]*\s*/iu, '').trim();
  return rest || t;
}

// ---------- цены в ответе ----------
// риал пишут по-разному: SAR, SR, риалов, риялов, реалов, riyals — сверять нужно любую запись
const RIYAL = String.raw`(?:саудовск\p{L}*\s+)?(?:sar\b|sr\b|сар(?!\p{L})|ри[ая]л\p{L}*|реал(?:а|ов|ы)?(?!\p{L})|ri[iy]?yals?\b|rials?\b|ريال|ر\.\s?س|﷼)`;
const MONEY = new RegExp(String.raw`(?:(\d[\d\s.,  ]*\d|\d)\s*(?:${RIYAL}|usd\b|\$|доллар\p{L}*|руб\p{L}*|₽|usdt\b))|(?:(?:sar|\$|₽|﷼)\s*(\d[\d\s.,  ]*\d|\d))`, 'giu');
const toNum = (s) => { const d = String(s).replace(/[\s  ]/g, '').replace(/[.,](?=\d{3}(?!\d))/g, '').replace(',', '.'); return Number(d) || 0; };
export function pricesIn(text) {
  return [...String(text || '').matchAll(MONEY)].map((m) => toNum(m[1] || m[2])).filter((n) => n > 0);
}
/** Все числа в тексте (для сверки цен с карточками). */
export function numbersIn(text) {
  return new Set((String(text || '').match(/\d[\d  ]*(?:[.,]\d+)?/g) || []).flatMap((s) => [toNum(s), ...s.split(/[\s  ]+/).map(toNum)]).filter((n) => n > 0));
}
/**
 * Цены из ответа, которых нет ни в карточках, ни в переписке. Посчитанный итог — не выдумка, если он сходится:
 * известная цена × число ночей или номеров (mult — из заявки; или числа из самого ответа), сумма таких частей.
 * rates — курсы «сколько валюты в одном риале»: пересчёт известной суммы (±1,5%) тоже не выдумка.
 */
export function unknownPrices(reply, sources, mult = [], rates = []) {
  const known = new Set();
  for (const s of sources) for (const n of numbersIn(s)) known.add(n);
  const inReply = numbersIn(reply);
  const small = [...new Set([...mult, ...inReply].map(Number).filter((k) => Number.isInteger(k) && k >= 2 && k <= 62))];
  const ks = [...new Set([1, ...small, ...small.flatMap((x) => small.map((y) => x * y)).filter((k) => k <= 300)])];
  const single = (v) => ks.some((k) => v % k === 0 && known.has(v / k) && (k === 1 || v / k >= 20));
  const good = new Set([...inReply].filter((n) => n >= 20 && single(n)));
  const pair = (v) => { const g = [...good]; return g.some((a) => a !== v && ks.some((i) => a * i < v && g.some((b) => (v - a * i) % b === 0 && ks.includes((v - a * i) / b)))); };
  // подытоги, которые бот назвал в этом же ответе, складываются дальше: 3 ночи + 2 ночи → итог → плюс питание
  for (let i = 0, grown = true; i < 4 && grown; i++) {
    grown = false;
    for (const v of inReply) if (v >= 20 && !good.has(v) && (pair(v) || rates.some((r) => [...good].some((a) => Math.abs(a * r - v) <= Math.max(1, v * 0.015))))) { good.add(v); grown = true; }
  }
  return [...new Set(pricesIn(reply))].filter((v) => !good.has(v) && !single(v));
}

// ---------- числа словами: в речи ролика «пятьдесят метров» — тот же факт, что «50 м» ----------
const NUM_WORDS = [['один|одна|одно|одну|одного|одной|одним|одном', 1], ['два|две|двух|двум|двумя', 2], ['три|тр[её]х|тр[её]м|тремя', 3], ['четыре|четыр[её]х|четыр[её]м|четырьмя', 4], ['пят(?:ь|и|ью)', 5], ['шест(?:ь|и|ью)', 6], ['сем(?:ь|и|ью)', 7], ['восемь|восьми|восемью|восьмью', 8], ['девят(?:ь|и|ью)', 9], ['десят(?:ь|и|ью)', 10],
  ['одиннадцат(?:ь|и|ью)', 11], ['двенадцат(?:ь|и|ью)', 12], ['тринадцат(?:ь|и|ью)', 13], ['четырнадцат(?:ь|и|ью)', 14], ['пятнадцат(?:ь|и|ью)', 15], ['шестнадцат(?:ь|и|ью)', 16], ['семнадцат(?:ь|и|ью)', 17], ['восемнадцат(?:ь|и|ью)', 18], ['девятнадцат(?:ь|и|ью)', 19],
  ['двадцат(?:ь|и|ью)', 20], ['тридцат(?:ь|и|ью)', 30], ['сорока?', 40], ['пят(?:ь|и|ью)десят(?:и|ью)?', 50], ['шест(?:ь|и|ью)десят(?:и|ью)?', 60], ['сем(?:ь|и|ью)десят(?:и|ью)?', 70], ['вос(?:ем|ьм)(?:ь|и|ью)десят(?:и|ью)?', 80], ['девяност(?:о|а)', 90],
  ['сто|ста', 100], ['двести|двухсот', 200], ['триста|тр[её]хсот', 300], ['четыреста|четыр[её]хсот', 400], ['пят(?:ь|и)сот', 500], ['шест(?:ь|и)сот', 600], ['сем(?:ь|и)сот', 700], ['вос(?:емь|ьми)сот', 800], ['девят(?:ь|и)сот', 900], ['тысяч(?:а|и|у|ей|ам|ами|ах)?', 1000]].map(([w, n]) => [new RegExp(`^(?:${w})$`, 'u'), n]);
const numWord = (w) => NUM_WORDS.find(([re]) => re.test(w))?.[1] || 0;
/**
 * Числа, сказанные словами, и слово после них: «триста шестьдесят метров» → [{ n: 360, after: 'метров' }].
 * В «семи-десяти минутах» это два числа, слово у них общее.
 */
export function spokenNumbers(text) {
  const words = String(text || '').toLowerCase().match(/[\p{L}]+|\d+(?:[.,]\d+)?/gu) || [], out = [];
  for (let i = 0; i < words.length; i++) {
    let v = numWord(words[i]);
    if (!v) continue;
    let sum = v === 1000 ? 1000 : v, last = v;
    while (i + 1 < words.length) {
      v = numWord(words[i + 1]);
      if (!v || !(v === 1000 ? sum < 1000 : last === 1000 ? true : (last >= 100 && v < 100) || (last >= 20 && last < 100 && v < 10))) break;
      sum = v === 1000 ? sum * 1000 : sum + v;
      last = v; i++;
    }
    let k = i + 1;
    while (k < words.length && numWord(words[k])) k++;
    out.push({ n: sum, after: words[k] || '', next: words[k + 1] || '' });
  }
  return out;
}
const CURRENCY = /(?<!\p{L})(?:риал\p{L}*|рубл\p{L}*|доллар\p{L}*|тенге|евро|sar|usd)(?!\p{L})|[₽$€﷼]/iu;
/** Названа ли цена словами: число и деньги в одном предложении. */
export const spokenPrice = (text) => String(text || '').split(/(?<=[.!?…\n])\s+/).some((s) => CURRENCY.test(s) && (/\d/.test(s) || spokenNumbers(s).length > 0));
