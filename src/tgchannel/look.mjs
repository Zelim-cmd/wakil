// Вид поста. Текст хранится обычными словами, и владелец правит его как есть. Программа сама узнаёт в нём подзаголовки,
// списки («- …»), строки «Подпись: значение» и вывод и собирает «богатое сообщение» Telegram (sendRichMessage, Bot API 10.1+):
// крупный заголовок, таблица, списки, цитата. Тот же пост для старого вида — подпись к фото с жирным и цитатой.
const ITEM = /^[-•]\s+(.+)$/u;
const ROW = /^([^:.!?]{2,34}):\s+(\S.*)$/u;
const VERDICT = /^(?:(?:Не )?[Пп]одойд[её]т|Коротко:|Совет:)/u;

/** Текст → части: head | text | list | rows | quote. names — отели поста: их название отдельной строкой тоже подзаголовок. */
export function blocksOf(text, names = []) {
  const lines = String(text || '').split('\n').map((s) => s.trim()), out = [];
  let fresh = true;                                        // после пустой строки начинается новый абзац
  for (const [i, s] of lines.entries()) {
    if (!s) { fresh = true; continue; }
    const last = out.at(-1), next = lines.slice(i + 1).find(Boolean) || '', item = ITEM.exec(s), row = !VERDICT.test(s) && ROW.exec(s);
    if (item) { if (last?.type === 'list') last.items.push(item[1]); else out.push({ type: 'list', items: [item[1]] }); }
    else if (row) { if (last?.type === 'rows') last.rows.push([row[1], row[2]]); else out.push({ type: 'rows', rows: [[row[1], row[2]]] }); }
    else if (s.length <= 40 && !/[.!?:;,…]$/.test(s) && next && (names.includes(s) || ITEM.test(next) || (ROW.test(next) && !VERDICT.test(next)))) out.push({ type: 'head', text: s });
    else if (!fresh && last?.type === 'text') last.text += `\n${s}`;
    else out.push({ type: 'text', text: s });
    fresh = false;
  }
  const end = out.at(-1);
  if (out.length > 1 && end.type === 'text' && VERDICT.test(end.text)) end.type = 'quote';
  // одна строка — ещё не таблица
  return out.map((b) => (b.type === 'rows' && b.rows.length === 1 ? { type: 'text', lead: `${b.rows[0][0]}:`, text: `${b.rows[0][0]}: ${b.rows[0][1]}` } : b));
}
/** Все строки части обычным текстом — для проверок. */
export const linesOf = (b) => (b.type === 'list' ? b.items : b.type === 'rows' ? b.rows.map((r) => r.join(': ')) : b.text.split('\n'));
const leadOf = (b) => b.lead || (b.type === 'quote' ? VERDICT.exec(b.text)[0] : '');

// Значки ставит программа, а не ИИ: одно и то же всегда обозначено одинаково.
const ICONS = [[/^еда/i, '🍽'], [/рамадан/i, '🌙'], [/намаз/i, '👥'], [/харам|пешком/i, '🚶'], [/номер|люкс/i, '🛏'], [/завтрак|питани|ифтар|сухур/i, '🍽'], [/автобус/i, '🚌'], [/такси|машин/i, '🚕'], [/^туда/i, '➡️'], [/^обратно/i, '⬅️'],
  [/заезд|выезд/i, '🔑'], [/\d.*(?:январ|феврал|март|апрел|ма[йя]|июн|июл|август|сентябр|октябр|ноябр|декабр)/i, '📅'], [/^где|улиц|рядом/i, '📍']];
const icon = (s) => ICONS.find(([re]) => re.test(s))?.[1] || '';
const headIcon = (s, names) => (names.includes(s) ? '🏨 ' : /хорошо|плюс/i.test(s) ? '✅ ' : /учесть|минус/i.test(s) ? '⚠️ ' : /выбрать/i.test(s) ? '👉 ' : '');

const safe = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
/** Число не отрывается от своего слова при переносе: «9 марта», «5 человек». */
const nice = (s) => safe(s).replace(/(\d) (?=\p{L})/gu, '$1\u00a0');
/** Богатое сообщение: только теги из документации Telegram. Панель показывает владельцу этот же код. */
export function richHtml(title, blocks, names = []) {
  const text = (b) => { const l = leadOf(b); return `${l ? `<b>${safe(l)}</b>` : ''}${nice(b.text.slice(l.length)).replace(/\n/g, '<br>')}`; };
  return `<h2>${nice(title)}</h2>${blocks.map((b) => {
    if (b.type === 'head') return `<h3>${headIcon(b.text, names)}${safe(b.text)}</h3>`;
    if (b.type === 'list') return `<ul>${b.items.map((x) => `<li>${nice(x)}</li>`).join('')}</ul>`;
    if (b.type === 'quote') return `<blockquote>${text(b)}</blockquote>`;
    if (b.type === 'text') return `<p>${text(b)}</p>`;
    const marks = b.rows.map(([l]) => icon(l)), all = marks.every(Boolean);     // значки у всех строк или ни у одной
    return `<table striped>${b.rows.map(([l, v], i) => `<tr><td>${all ? `${marks[i]} ` : ''}${nice(l)}</td><td><b>${nice(v)}</b></td></tr>`).join('')}</table>`;
  }).join('')}`;
}
/** Старый вид: подпись к фото, жирный и цитата. */
export function captionOf(title, blocks) {
  let text = '';
  const entities = [], add = (s, type) => { if (type && s) entities.push({ type, offset: text.length, length: s.length }); text += s; };
  add(title, 'bold');
  for (const [i, b] of blocks.entries()) {
    text += blocks[i - 1]?.type === 'head' ? '\n' : '\n\n';
    if (b.type === 'head' || b.type === 'quote') add(b.text, b.type === 'head' ? 'bold' : 'blockquote');
    else if (b.type === 'list') add(b.items.map((x) => `• ${x}`).join('\n'));
    else if (b.type === 'rows') b.rows.forEach(([l, v], k) => { add(`${k ? '\n' : ''}`); add(`${l}:`, 'bold'); add(` ${v}`); });
    else { const l = leadOf(b); add(l, 'bold'); add(b.text.slice(l.length)); }
  }
  return { text, entities };
}
export function captionHtml({ text, entities }) {
  let out = '', at = 0;
  for (const e of entities) { const tag = e.type === 'bold' ? 'b' : 'blockquote'; out += `${safe(text.slice(at, e.offset))}<${tag}>${safe(text.slice(e.offset, e.offset + e.length))}</${tag}>`; at = e.offset + e.length; }
  return (out + safe(text.slice(at))).replace(/\n/g, '<br>');
}

// ---------- понятно ли с первого раза: замечания для ИИ, владельцу их не показываем ----------
const SHORT = /(?<!\p{L})(?:мин|доп|чел|макс|км|кв|ок)(?!\p{L})\.?/giu;
const LONG = 15;                                           // слов в предложении
export function unclear(title, blocks, { rows = true } = {}) {
  const out = [], lines = [title, ...blocks.flatMap(linesOf)];
  const long = lines.flatMap((s) => s.split(/(?<=[.!?])\s+/)).filter((s) => (s.match(/[\p{L}\d][\p{L}\d-]*/gu) || []).length > LONG);
  if (long.length) out.push(`предложения длиннее ${LONG} слов, раздели на короткие: ${long.slice(0, 3).map((s) => `«${s.split(/\s+/).slice(0, 6).join(' ')}…»`).join(', ')}`);
  const cut = [...new Set(lines.join('\n').match(SHORT) || [])].filter((w) => !/^км$/i.test(w));
  if (cut.length) out.push(`сокращения, напиши слова целиком: ${cut.map((w) => `«${w}»`).join(', ')}`);
  if (rows && !blocks.some((b) => b.type === 'rows')) out.push('нет строк «Подпись: значение»: главное должно быть видно сразу, до чтения текста');
  if (blocks.some((b) => b.type === 'text' && b.text.length > 220)) out.push('сплошной абзац: раздели на строки или на список');
  return out;
}
