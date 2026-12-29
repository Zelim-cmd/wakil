// Telegram-канал с отелями: ИИ пишет короткий пост по карточке отеля, черновик приходит владельцу в Telegram-помощник
// («Опубликовать», «Изменить», «Другое фото», «Не надо»). В канал пост уходит только по кнопке владельца.
// Правила текста собраны своими словами по открытым наборам: «telegram-redaktsiya» (Сергей Малахов, CC BY 4.0),
// «copywriting-ru» и «humanizer-ru» (MIT).
import fs from 'node:fs';
import { config, log } from './config.mjs';
import { get, all, run, insert, update, addEvent } from './db.mjs';
import { ask } from './ai/providers.mjs';
import { listHotels, vagueRoom, CITY_LABEL } from './knowledge.mjs';
import { hotelMedia } from './media.mjs';
import { hotelPrices } from './pricecheck.mjs';
import { pricesIn, numbersIn, plain } from './text.mjs';

const lazy = { telegram: () => import('./telegram.mjs') };
export const PHOTO_LIMIT = 1000;        // подпись к фото: Telegram разрешает 1024 знака, оставляем запас
export const TEXT_LIMIT = 3900;
const cfgC = () => config().tgChannel || {};
export const channelReady = () => !!cfgC().chatId;

const today = () => new Intl.DateTimeFormat('en-CA', { timeZone: config().business.timezone || 'Asia/Riyadh' }).format(new Date());
const humanDate = (iso) => new Date(`${iso}T00:00:00Z`).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).replace(/\s*г\.?$/, '');

// ---------- что о ценах можно сказать ----------
/** Цены карточки, которые можно ставить в пост, или почему нельзя. */
export function postPrices(h) {
  if (config().behavior?.pricing === 'owner' || cfgC().prices === false) return { text: '', why: '' };
  if (!String(h.prices || '').trim()) return { text: '', why: 'Цены в посте нет: в карточке отеля она не указана.' };
  if (!/^\d{4}-\d{2}-\d{2}$/.test(h.prices_until || '')) return { text: '', why: 'Цены в посте нет: в карточке не указано, до какого числа она действует.' };
  if (h.prices_until < today()) return { text: '', why: `Цены в посте нет: её срок вышел ${humanDate(h.prices_until)}. Обновите цену в карточке, если нужна.` };
  return { text: h.prices.trim(), why: '', until: h.prices_until };
}

// ---------- проверка текста без ИИ ----------
const CLICHE = /(?<!\p{L})(?:уникальн\p{L}*|потрясающ\p{L}*|незабываем\p{L}*|райск\p{L}*|непревзойд[её]нн\p{L}*|идеальн\p{L}*|роскошн\p{L}*|изысканн\p{L}*|эксклюзивн\p{L}*|безупречн\p{L}*|в самом сердце|в современном мире|окунит\p{L}*|погрузит\p{L}* в|жемчужин\p{L}*|мечт\p{L}*|успейте|только сегодня|торопитесь|последний шанс|лучш(?:ий|ая|ее|ие) (?:отел|выбор|цен)\p{L}*|не просто|стоит отметить|важно понимать)/giu;
const CONTACT = /https?:\/\/|\b(?:t|wa)\.me\/|(?<![\p{L}\d.])@\w{4,}|\+\s?\d[\d\s()-]{7,}/iu;
const EMOJI = /\p{Extended_Pictographic}/gu;
const NO_CURRENCY = /(\d[\d \u00a0\u202f]*\d|\d)\s*(?:за|\/|в)\s*(?:одну\s+)?(?:ноч|сут|номер)/giu;
const SPOKEN = [['од(?:ин|на|ну|ной)', 1], ['дв(?:а|е|ух|умя)', 2], ['тр(?:и|[её]х|емя)', 3], ['четыр(?:е|[её]х)', 4], ['пят(?:ь|и)', 5], ['шест(?:ь|и)', 6], ['сем(?:ь|и)', 7], ['вос(?:емь|ьми)', 8], ['девят(?:ь|и)', 9], ['десят(?:ь|и)', 10]];
const spoken = (t) => SPOKEN.filter(([w]) => new RegExp(`(?<!\\p{L})${w}(?!\\p{L})|(?<!\\p{L})${w}(?=местн|зв[её]зд)`, 'iu').test(t)).map(([, n]) => n);
// даты, на которые действует цена: «1–15 февраля», «Рамадан», «01.02–15.02»
const WHEN = /(?<!\p{L})(?:январ|феврал|март|апрел|ма[йея](?!\p{L})|июн|июл|август|сентябр|октябр|ноябр|декабр|рамадан)\p{L}*|\d{1,2}\.\d{2}\s*[-–—]/iu;
const toNum = (s) => Number(String(s).replace(/[ \u00a0\u202f]/g, '')) || 0;

/**
 * Можно ли публиковать такой текст. hard — нельзя (цена или число не из карточки, чужой контакт, не влезает), soft — предупредить владельца.
 * words — слова владельца об этом посте: названному человеком верим.
 */
export function checkPost(text, { hotel, words = [], footer = '', photo = false }) {
  const hard = [], soft = [];
  const full = String(text || '').trim();
  const body = footer && full.endsWith(footer) ? full.slice(0, -footer.length).trim() : full;
  if (!body) return { hard: ['текст пустой'], soft };
  const limit = photo ? PHOTO_LIMIT : TEXT_LIMIT;
  if (full.length > limit) hard.push(`текст длиннее, чем помещается${photo ? ' под фото' : ''}: ${full.length} знаков, а можно ${limit}`);

  const p = postPrices(hotel);
  const union = (list) => new Set(list.flatMap((x) => [...numbersIn(x), ...spoken(String(x || ''))]));
  const priceKnown = union([p.text, ...words]);
  const sums = [...new Set([...pricesIn(body), ...[...body.matchAll(NO_CURRENCY)].map((m) => toNum(m[1])).filter((n) => n >= 20)])];
  const badSums = sums.filter((n) => !priceKnown.has(n));
  if (badSums.length) hard.push(`цена ${badSums.join(', ')} — ${p.text ? 'такой нет в карточке отеля' : 'действующей цены в карточке отеля нет'}`);

  // «05.02.2027» в прайсе — это и «5 февраля 2027» в посте
  const dates = (s) => [...String(s || '').matchAll(/(?<!\d)(\d{1,2})\.(\d{2})(?:\.(\d{4}))?(?!\d)/g)].map((m) => `${Number(m[1])}; ${m[3] || ''}`).join('; ');
  const known = union([p.text, dates(p.text), dates(hotel.description), p.until ? humanDate(p.until) : '', p.until, hotel.name, hotel.stars, hotel.distance, hotel.area, hotel.description, hotel.room_size, footer, ...words]);
  const odd = [...new Set((body.match(/\d[\d \u00a0\u202f]*(?:[.,]\d+)?/g) || []).filter((raw) => { const all = [...numbersIn(raw)]; return all.length && !known.has(all[0]) && (all.length === 1 || !all.slice(1).every((n) => known.has(n))); }).map((s) => s.trim()))]
    .filter((s) => !badSums.includes(toNum(s)));
  if (odd.length) hard.push(`${odd.length > 1 ? 'чисел' : 'числа'} ${odd.join(', ')} нет в карточке отеля`);

  // цена стоит у того размера номера, у которого она в карточке; сверка ждёт название отеля в той же строке
  if (p.text && hotel.active) {
    const lines = body.split('\n').map((l) => (pricesIn(l).length ? `${hotel.name}: ${l}` : l)).join('\n');
    hard.push(...hotelPrices(lines, { extra: words }).size.map((x) => `цена не того номера — ${x}`));
  }
  if (CONTACT.test(body) && !words.some((w) => CONTACT.test(w))) hard.push('ссылка или контакт внутри текста — их место только в последней строке');

  // цена в прайсе — на определённые даты, а в посте их нет: «актуальны до» не говорит, с какого числа
  if (p.text && WHEN.test(p.text) && pricesIn(body).some((n) => numbersIn(p.text).has(n)) && !WHEN.test(body.replace(/[^\n.]*актуальн\p{L}* до \d+ \p{L}+(?: \d{4})?/giu, ''))) soft.push('не сказано, на какие даты эта цена (в карточке они есть)');
  const said = words.join(' ').toLowerCase();
  const cliche = [...new Set((body.match(CLICHE) || []).map((w) => w.toLowerCase()))].filter((w) => !said.includes(w));
  if (cliche.length) soft.push(`рекламные штампы: ${cliche.map((w) => `«${w}»`).join(', ')}`);
  if ((body.match(EMOJI) || []).length > 4) soft.push('много эмодзи');
  return { hard, soft };
}

/** Есть цена из карточки, а срока рядом нет — дописываем строку сами; в конце — постоянная строка владельца. */
function finish(body, hotel, footer) {
  let t = plain(body);
  if (footer && t.endsWith(footer)) t = t.slice(0, -footer.length).trim();
  const p = postPrices(hotel);
  if (p.text) {
    const card = numbersIn(p.text), until = humanDate(p.until);
    const lines = t.split('\n');
    const at = lines.findLastIndex((l) => pricesIn(l).some((n) => card.has(n)));
    // даты цены уже названы — вторая дата рядом только запутает
    if (at >= 0 && !WHEN.test(t) && !t.includes(until.replace(/\s\d{4}$/, ''))) { lines.splice(at + 1, 0, `Цены актуальны до ${until}.`); t = lines.join('\n'); }
  }
  return footer ? `${t}\n\n${footer}` : t;
}

// ---------- ИИ пишет пост ----------
export const POST_SCHEMA = {
  type: 'object',
  properties: {
    text: { type: 'string', description: 'готовый текст поста, обычный текст без разметки' },
    questions: { type: 'array', items: { type: 'string' }, description: 'владельцу: каких фактов не хватило в карточке (0–3 коротких вопроса)' },
  },
  required: ['text', 'questions'],
};

function buildSystem(maxChars) {
  const cfg = config(), c = cfgC();
  return `Ты пишешь посты для Telegram-канала${c.title ? ` «${c.title}»` : ''} компании «${cfg.business.name || 'без названия'}»${cfg.business.about ? ` (${cfg.business.about})` : ''}. Канал коротко представляет отели Мекки и Медины тем, кто едет на умру или хадж. Черновик прочитает владелец и сам решит, публиковать ли.

КАК УСТРОЕН ПОСТ
- Один пост — один отель. Обычно 250–450 знаков, никогда не больше ${maxChars}.
- Первая строка: название отеля и город. Название пиши ровно как в карточке.
- Дальше одной фразой главное, чем этот отель отличается, — факт из карточки: расстояние, вид, одинаковая цена за номер на двоих и на четверых, включённое питание. Кому подойдёт — только если это прямо следует из факта («четверым за ту же цену»). Пустых фраз «для тех, кому важна близость», «для тех, кто едет вдвоём» не пиши.
- Расстояние называй числом и не оценивай: не «рядом», не «недалеко». Минус не выдавай за удобство: просто назови его.
- Две-четыре конкретные вещи из карточки: расстояние до мечети, звёзды, номера, питание, автобус. Каждая — короткой строкой или фразой.
- Если в карточке есть что-то, о чём человеку лучше знать заранее (далеко пешком, нет завтрака), скажи об этом прямо и спокойно. Нет такого в карточке — не придумывай.
- Цена — если она есть в данных. Это пост, а не прайс: возьми один ближайший период, который ещё не прошёл, и не больше трёх строк с ценами, самые простые номера. Про остальные периоды и доплаты — максимум одна фраза без чисел («На Рамадан цены другие») или ничего.
- Пиши, за что цена: за номер, за ночь, на сколько человек. Не сказано в карточке, за что она, — спроси в questions. Рядом с ценой — её даты с начала и до конца, словами: «15 декабря – 5 февраля», а не «15.12.2026–05.02.2027».
- Призыв, телефон, ссылку и подпись не пиши: последнюю строку программа добавит сама.

ФАКТЫ
- Только из карточки и слов владельца. Ничего не добавляй из памяти об этом отеле, даже если уверен.
- Не считай и не переводи: числа цифрами, ровно как в карточке. Сравнить две цены словами можно, посчитать разницу — нельзя. Нельзя превращать метры в минуты, а цену за ночь — в цену за поездку.
- Не хватает важного факта — обойдись без него и спроси в questions.
- Не цитируй Коран и хадисы, не обещай награду, не решай за человека вопросы обрядов.
- Нет цены в данных — не упоминай цену вообще.

ЯЗЫК
- Русский, спокойно и по-человечески, как знающий менеджер рассказывает знакомому. Обращение на «вы».
- Факт вместо оценки. Без слов «уникальный», «потрясающий», «незабываемый», «идеальный», «роскошный», «в самом сердце», «жемчужина».
- Без «не просто X, а Y», риторических вопросов, анонсов («самое интересное:»), рубленых фраз ради драмы, троек ради ритма, «стоит отметить», «в современном мире».
- Не торопи и не пугай: никаких «успейте», «последний шанс», «только сегодня».
- Эмодзи — не больше двух на пост, можно ни одного. Без хэштегов, звёздочек и заголовков-разметки.
${c.voice ? `\nГОЛОС КАНАЛА (важнее твоего вкуса, но не важнее фактов)\n${c.voice}\n` : ''}${c.rules ? `\nПРАВИЛА ВЛАДЕЛЬЦА ДЛЯ ПОСТОВ\n${c.rules}\n` : ''}`;
}

function cardText(h) {
  const p = postPrices(h);
  // private_note (комиссия, контакты отеля) сюда не попадает никогда
  return [`Название: ${h.name}`, `Город: ${CITY_LABEL[h.city] || h.city || 'не указан'}`, h.stars && `Звёзды: ${h.stars}`, h.distance && `До мечети: ${h.distance}`, h.area && `Район: ${h.area}`,
    h.description && `Описание: ${String(h.description).trim()}`,
    p.text ? `Цены (актуальны до ${humanDate(p.until)}):\n${p.text}` : 'Цены: нет, не упоминай',
    p.text && (h.room_size && !/уточняйте/.test(h.room_size) ? `«Номер» в прайсе — на ${h.room_size}` : vagueRoom(h) && '«Номер» в прайсе — без числа мест: пиши «за номер», не говори, на скольких он')].filter(Boolean).join('\n');
}

const AI_FAIL = { limit: 'кончился лимит ИИ, попробуйте позже', auth: 'ИИ не подключён (панель → Подключения → ИИ)', missing: 'программа ИИ не установлена (панель → Подключения → ИИ)', timeout: 'ИИ долго не отвечал, попробуйте ещё раз' };

/** Написать (или переписать) текст. Ошибки программа показывает ИИ и просит исправить — до двух раз. */
async function compose(hotel, { words = [], previous = '', photo }) {
  const footer = String(cfgC().footer || '').trim();
  const limit = photo ? PHOTO_LIMIT : TEXT_LIMIT;
  const maxChars = Math.max(300, Math.min(900, limit - footer.length - 60));
  const recent = all("SELECT text FROM channel_posts WHERE status = 'published' ORDER BY id DESC LIMIT 3").map((r) => r.text);
  const parts = [`СЕГОДНЯ ${humanDate(today())} (в посте не упоминай)`, `КАРТОЧКА ОТЕЛЯ\n${cardText(hotel)}`];
  if (recent.length) parts.push(`ПОСЛЕДНИЕ ПОСТЫ КАНАЛА (держи тот же вид, но не повторяй те же фразы)\n${recent.join('\n———\n')}`);
  if (previous) parts.push(`ТЕКСТ СЕЙЧАС\n${previous}`);
  if (words.length) parts.push(`СЛОВА ВЛАДЕЛЬЦА ОБ ЭТОМ ПОСТЕ (последние важнее)\n${words.map((w) => `• ${w}`).join('\n')}${previous ? '\n\nВыполни последнюю просьбу, остальное оставь как было.' : ''}`);
  const system = buildSystem(maxChars);
  let best = null, prompt = parts.join('\n\n');
  for (let i = 0; i < 3; i++) {
    const r = await ask({ purpose: 'channel', system, prompt, schema: POST_SCHEMA, smart: true, timeoutMs: 240000, maxTokens: 3000 });
    if (!r.ok) { if (best) break; return { ok: false, error: AI_FAIL[r.code] || `ИИ: ${r.message}` }; }
    const text = finish(r.data?.text, hotel, footer);
    const check = checkPost(text, { hotel, words, footer, photo });
    const next = { ok: true, text, footer, check, questions: (Array.isArray(r.data?.questions) ? r.data.questions : []).map((q) => String(q).trim()).filter(Boolean).slice(0, 3) };
    if (!best || check.hard.length < best.check.hard.length || (check.hard.length === best.check.hard.length && check.soft.length <= best.check.soft.length)) best = next;
    const wrong = [...check.hard, ...check.soft];
    if (!wrong.length) break;
    prompt = `${parts.join('\n\n')}\n\nТВОЙ ПРОШЛЫЙ ВАРИАНТ\n${r.data?.text || ''}\n\nВ НЁМ ОШИБКИ, исправь только их:\n${wrong.map((w) => `• ${w}`).join('\n')}`;
  }
  return best;
}

// ---------- черновики ----------
export const getPost = (id) => get('SELECT * FROM channel_posts WHERE id = ?', id);
export const listPosts = (n = 20) => all('SELECT p.*, h.name hotel FROM channel_posts p LEFT JOIN hotels h ON h.id = p.hotel_id ORDER BY p.id DESC LIMIT ?', n);
const wordsOf = (p) => { try { return JSON.parse(p.words || '[]'); } catch { return []; } };
const hotelOf = (id) => get('SELECT * FROM hotels WHERE id = ? AND active = 1', id);
const photosOf = (hotelId) => hotelMedia(hotelId).filter((m) => m.kind === 'image');
export function postPhoto(p) { return p.media_id ? photosOf(p.hotel_id).find((m) => m.id === p.media_id) || null : null; }
export const photoCount = (p) => photosOf(p.hotel_id).length;
/** Проверка черновика по карточке на сегодня: цена могла устареть, пока он ждал. */
export function checkDraft(p) {
  const hotel = hotelOf(p.hotel_id);
  if (!hotel) return { hard: ['отель удалён или скрыт в карточках'], soft: [] };
  const c = checkPost(p.text, { hotel, words: wordsOf(p), footer: p.footer, photo: !!p.media_id });
  if (p.media_id && !postPhoto(p)) c.hard.push('фото уже удалено, выберите другое');
  return c;
}

/** Отели для следующего поста: сначала те, о ком давно (или ни разу) не писали и у кого есть фото и действующая цена. */
export function suggestHotels(max = 8) {
  const last = new Map(all("SELECT hotel_id, MAX(decided_at) at FROM channel_posts WHERE status = 'published' GROUP BY hotel_id").map((r) => [r.hotel_id, r.at]));
  return listHotels({ activeOnly: true }).map((h) => ({ id: h.id, name: h.name, city: h.city, photos: photosOf(h.id).length, price: !!postPrices(h).text, postedAt: last.get(h.id) || 0 }))
    .sort((a, b) => a.postedAt - b.postedAt || (b.photos > 0) - (a.photos > 0) || b.price - a.price || a.name.localeCompare(b.name)).slice(0, max);
}

const making = new Set();
/** Черновик поста об отеле. → { ok, id, replaced } */
export async function draftPost(hotelId, { words = [] } = {}) {
  const hotel = hotelOf(Number(hotelId));
  if (!hotel) return { ok: false, error: 'такого отеля нет или он скрыт' };
  if (making.has(hotel.id)) return { ok: false, error: `пост про «${hotel.name}» уже готовится` };
  making.add(hotel.id);
  try {
    const photo = photosOf(hotel.id)[0] || null;
    const r = await compose(hotel, { words, photo: !!photo });
    if (!r.ok) return r;
    const old = all("SELECT * FROM channel_posts WHERE hotel_id = ? AND status = 'pending'", hotel.id);
    for (const o of old) update('channel_posts', o.id, { status: 'skipped', decided_at: Date.now() });
    const id = insert('channel_posts', { hotel_id: hotel.id, text: r.text, footer: r.footer, media_id: photo?.id || null, words: JSON.stringify(words), questions: JSON.stringify(r.questions), status: 'pending', created_at: Date.now() });
    return { ok: true, id, replaced: old.map((o) => o.tg_msg).filter(Boolean) };
  } catch (e) { log('Пост для канала:', e.message); return { ok: false, error: e.message }; } finally { making.delete(hotel.id); }
}

/** Правка словами владельца; «Текст: …» — его готовый текст, ставим как есть. */
export async function revisePost(id, words) {
  const p = getPost(id);
  if (!p || p.status !== 'pending') return { ok: false, error: 'этот черновик уже неактуален' };
  const hotel = hotelOf(p.hotel_id);
  if (!hotel) return { ok: false, error: 'отель удалён или скрыт в карточках' };
  const said = [...wordsOf(p), String(words).trim()];
  const own = /^\s*текст\s*:\s*([\s\S]+)$/i.exec(words)?.[1]?.trim();
  const r = own ? { ok: true, text: own, footer: '', questions: [] } : await compose(hotel, { words: said, previous: p.text, photo: !!p.media_id });
  if (!r.ok) return r;
  // пока ИИ писал, владелец мог нажать «Опубликовать» — тогда не трогаем
  const n = run("UPDATE channel_posts SET text = ?, footer = ?, words = ?, questions = ? WHERE id = ? AND status = 'pending'", r.text, r.footer, JSON.stringify(said), JSON.stringify(r.questions), id).changes;
  return n ? { ok: true, id } : { ok: false, error: 'этот черновик уже неактуален' };
}
export function nextPhoto(id) {
  const p = getPost(id);
  if (!p || p.status !== 'pending') return { ok: false, error: 'этот черновик уже неактуален' };
  const list = photosOf(p.hotel_id);
  if (!list.length) return { ok: false, error: 'у отеля нет проверенных фото' };
  const next = list[(list.findIndex((m) => m.id === p.media_id) + 1) % list.length];
  update('channel_posts', id, { media_id: next.id });
  return { ok: true };
}
export function skipPost(id) {
  const n = run("UPDATE channel_posts SET status = 'skipped', decided_at = ? WHERE id = ? AND status = 'pending'", Date.now(), id).changes;
  return n ? { ok: true } : { ok: false, error: 'этот черновик уже неактуален' };
}

/** Что сказать владельцу перед черновиком: чего нет, что проверить, почему нельзя публиковать. */
export function postNotes(p) {
  const hotel = hotelOf(p.hotel_id), c = checkDraft(p);
  const questions = (() => { try { return JSON.parse(p.questions || '[]'); } catch { return []; } })();
  const lines = [`📝 Пост для канала${cfgC().title ? ` «${cfgC().title}»` : ''}: ${hotel?.name || 'отель'}. Ниже он такой, каким его увидят подписчики.`];
  const why = hotel && !wordsOf(p).some((w) => pricesIn(w).length) ? postPrices(hotel).why : '';
  const todo = [why, !p.media_id && 'Фото нет: у отеля ещё нет проверенных фото.', !p.footer && !cfgC().footer && 'Не указано, куда писать за бронью: добавьте строку в панели, страница «Канал».', ...c.soft.map((x) => `Обратите внимание: ${x}.`)].filter(Boolean);
  if (todo.length) lines.push(todo.map((x) => `• ${x}`).join('\n'));
  if (questions.length) lines.push(`Чего не знаю:\n${questions.map((x) => `• ${x}`).join('\n')}`);
  if (c.hard.length) lines.push(`⛔️ Публиковать пока нельзя:\n${c.hard.map((x) => `• ${x}`).join('\n')}\nНажмите «Изменить» и скажите, как правильно.`);
  if (!channelReady()) lines.push('Канал ещё не подключён: посмотреть пост можно, опубликовать — нет. Добавьте меня в канал администратором с правом «Публикация сообщений».');
  return { text: lines.join('\n\n'), blocked: c.hard.length > 0 || !channelReady() };
}

// ---------- публикация ----------
const TG_FAIL = [[/not enough rights|need administrator|have no rights|CHAT_WRITE_FORBIDDEN/i, 'у меня нет права публиковать в канале. Включите «Публикация сообщений» в правах администратора'], [/chat not found|kicked|not a member/i, 'меня нет в канале. Добавьте меня администратором ещё раз']];
/** Опубликовать по кнопке владельца. Второе нажатие второй раз не публикует. */
export async function publishPost(id) {
  const p = getPost(id);
  if (!p || p.status !== 'pending') return { ok: false, error: p?.status === 'published' ? 'этот пост уже в канале' : p?.status === 'publishing' ? 'этот пост уже публикуется, загляните в канал' : 'этот черновик уже неактуален' };
  if (!channelReady()) return { ok: false, error: 'канал ещё не подключён' };
  const c = checkDraft(p);
  if (c.hard.length) return { ok: false, error: `публиковать нельзя: ${c.hard.join('; ')}` };
  if (!run("UPDATE channel_posts SET status = 'publishing', decided_at = ? WHERE id = ? AND status = 'pending'", Date.now(), id).changes) return { ok: false, error: 'этот пост уже публикуется' };
  const { chatId, username } = cfgC();
  const photo = postPhoto(p);
  if (photo && !fs.existsSync(photo.path)) { update('channel_posts', id, { status: 'pending' }); return { ok: false, error: 'фото не нашлось, выберите другое' }; }
  let m;
  try { m = await (await lazy.telegram()).postToChannel(chatId, { text: p.text, file: photo?.path || '' }); } catch (e) {
    update('channel_posts', id, { status: 'pending', decided_at: null });
    log('Канал: не опубликовалось —', e.message);
    // code есть, когда Telegram ответил отказом; нет ответа — пост мог и выйти
    return { ok: false, error: e.code ? TG_FAIL.find(([re]) => re.test(e.message))?.[1] || e.message : 'Telegram не ответил. Сначала загляните в канал: пост мог выйти. Если его там нет, нажмите ещё раз' };
  }
  const link = username ? `https://t.me/${username}/${m.message_id}` : `https://t.me/c/${String(chatId).replace(/^-100/, '')}/${m.message_id}`;
  update('channel_posts', id, { status: 'published', decided_at: Date.now(), chat_id: String(chatId), message_id: m.message_id, link });
  addEvent('channel_post', null, { hotel: p.hotel_id, post: id });
  return { ok: true, link };
}
