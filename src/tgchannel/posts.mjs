// Telegram-канал с отелями: ИИ пишет посты по четырём рубрикам, программа проверяет их и рисует обложку, владелец одобряет,
// в назначенное время пост выходит. Без одобрения в канал не уходит ничего.
// Канал без цен, скидок и призывов купить (решение владельца 29.12.2026: с 2027 года реклама в Telegram в России запрещена).
// Правила текста собраны своими словами по открытым наборам: «telegram-redaktsiya» (Сергей Малахов, CC BY 4.0),
// «copywriting-ru» и «humanizer-ru» (MIT).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, patchConfig, DATA, log } from '../config.mjs';
import { get, all, run, insert, update, addEvent, kvGet, kvSet } from '../db.mjs';
import { ask } from '../ai/providers.mjs';
import { listHotels, hotelKey, CITY_LABEL } from '../knowledge.mjs';
import { hotelMedia } from '../media.mjs';
import { pricesIn, numbersIn, plain } from '../text.mjs';
import { plural } from '../calendar.mjs';
import { drawCover, photoProblem, isLettered } from './cover.mjs';
import { blocksOf, linesOf, richHtml, captionOf, captionHtml, unclear } from './look.mjs';

export const RUBRICS = {
  honest: { label: 'Отель честно', about: 'один отель: чем хорош, какой у него минус, кому подойдёт' },
  who: { label: 'Кому какой отель', about: 'одна ситуация и два-три отеля для неё' },
  road: { label: 'Дорога до Харама', about: 'один отель: как идти, сколько, что мешает по дороге' },
  season: { label: 'Вопросы и сезон', about: 'ответ на вопрос, который задают клиенты' },
};
export const TEXT_LIMIT = 1000;           // чтобы пост влез и в старый вид: подпись к фото у Telegram до 1024 знаков
const HOUR = 3600000, DAY = 24 * HOUR, MSK = 3 * HOUR;   // в Москве круглый год UTC+3
const LATE = 6 * HOUR;                    // сервер лежал дольше — старый пост не выпускаем вдогонку, переносим
const dir = () => path.join(DATA, 'channel');
export const channelCfg = () => config().tgChannel || {};
export const channelReady = () => !!(channelCfg().token && channelCfg().chatId);
const brand = () => channelCfg().title || channelCfg().name || 'Отели Харамейн';

const listeners = new Set();
/** События для бота канала: {type: 'published' | 'failed' | 'moved' | 'remind', post, message}. */
export function onChannelEvent(fn) { listeners.add(fn); return () => listeners.delete(fn); }
const emit = (e) => { for (const fn of listeners) Promise.resolve(fn(e)).catch((x) => log('Канал:', x.message)); };
let publisher = null;
/** Кто отправляет пост в канал (bot.mjs): async (post) → message_id. */
export function setPublisher(fn) { publisher = fn; }

const today = () => new Date(Date.now() + MSK).toISOString().slice(0, 10);
const parse = (s, def) => { try { return JSON.parse(s) ?? def; } catch { return def; } };
export const whenText = (t) => new Date(t).toLocaleString('ru-RU', { timeZone: 'Europe/Moscow', weekday: 'long', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }).replace(/ в (?=\d)/, ', ');

// ---------- факты: только из карточки ----------
/** Условия из прайса без единой суммы: на сколько человек номера, питание, периоды. Срок прайса вышел — не берём. */
export function conditionsOf(h) {
  if (!String(h.prices || '').trim() || !/^\d{4}-\d{2}-\d{2}$/.test(h.prices_until || '') || h.prices_until < today()) return '';
  return String(h.prices)
    .replace(/\d[\d\s.,\u00a0\u202f]*(?=\s*(?:SAR|SR\b|сар(?!\p{L})|ри[ая]л|реал|руб|₽|\$|usd|usdt|доллар|ريال))/giu, '… ')
    .replace(/(?:SAR|SR\b|сар(?!\p{L})|(?:саудовск\p{L}*\s+)?ри[ая]л\p{L}*|реал(?:а|ов|ы)?(?!\p{L})|руб\p{L}*|₽|\$|usdt?|доллар\p{L}*|ريال)/giu, '')
    .replace(/(?<![\d.])\d{1,3}(?:[ \u00a0\u202f]\d{3})+(?!\d)/g, '…')
    .replace(/(?<![\d.])(?!20[2-4]\d(?!\d))\d{3,}(?![\d]|\.\d)/g, '…')
    .replace(/…(?:\s*…)+/g, '…').replace(/[ \t]{2,}/g, ' ').trim().slice(0, 1500);
}
/** Сколько до Харама — для обложки: минуты, а если их нет — расстояние. */
export function roadOf(h) {
  const t = String(h?.distance || '');
  const m = /(\d{1,3}(?:\s*[-–—]\s*\d{1,3})?)\s*мин/iu.exec(t) || /(\d+(?:[.,]\d+)?)\s*(км)(?!\p{L})/iu.exec(t) || /(\d{2,4})\s*(м)(?!\p{L})/iu.exec(t);
  return m ? { n: m[1].replace(/\s*[-–—]\s*/, '-'), unit: m[2] || 'мин' } : null;
}
/** Всё, что ИИ можно знать об отеле. private_note (комиссия, контакты) и цены сюда не попадают никогда. */
export function factsOf(h) {
  const cond = conditionsOf(h);
  return [`Название: ${h.name}`, `Город: ${CITY_LABEL[h.city] || 'Мекка'}`, h.stars && `Звёзды: ${h.stars}`, h.distance && `До Харама: ${h.distance}`, h.area && `Район: ${h.area}`,
    h.description && `Описание: ${String(h.description).trim()}`, h.channel_facts && `Проверено для канала:\n${String(h.channel_facts).trim()}`, cond && `Номера и питание (из прайса, суммы убраны):\n${cond}`].filter(Boolean).join('\n');
}
const ROAD_WORDS = /дорог|пешком|идти|ид[её]те|в гору|под гору|подъ[её]м|спуск|ступен|лестниц|автобус|шаттл|тоннел|переход|толп/i;
/** Хватает ли проверенных фактов на пост об одном отеле: по пустой карточке ИИ пишет воду. */
const enough = (h, rubric) => (rubric === 'road' ? !!h.distance && ROAD_WORDS.test(h.channel_facts || '') : !!String(h.channel_facts || '').trim());
const rich = (h) => (h.distance ? 2 : 0) + (h.channel_facts ? 4 + Math.min(4, Math.floor(h.channel_facts.length / 60)) : 0) + (conditionsOf(h) ? 1 : 0);
/** Начинаем с Мекки (решение владельца); отель без города считаем мекканским. */
export const channelHotels = () => listHotels({ activeOnly: true }).filter((h) => !h.city || h.city === 'makkah');
export function setHotelFacts(id, text) { update('hotels', Number(id), { channel_facts: String(text || '').trim().slice(0, 4000), updated_at: Date.now() }); }
const dm = (iso) => new Date(`${iso}T12:00:00Z`).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', timeZone: 'UTC' });
/** Знания для рубрики «Вопросы и сезон»: календарь и ответы, которые одобрил владелец. Переписки клиентов здесь нет. */
export function seasonFacts() {
  const rm = config().business.ramadan || {}, out = [];
  if (rm.to && rm.to >= today()) out.push(`Рамадан ${rm.from.slice(0, 4)}: с ${dm(rm.from)} по ${dm(rm.to)}. Даты расчётные: начало объявляют по луне, всё может сдвинуться на день.
С ${dm(rm.from)} по ${dm(rm.lastFrom)}: отели продают по ночам, можно взять любое число ночей.
Последние 10 ночей (с ${dm(rm.lastFrom)} по ${dm(rm.to)}): большинство отелей продаёт только все 10 вместе, и лишь некоторые делят их на две половины по 5 ночей.`);
  if (String(config().business.weekend || [4, 5]) === '4,5') out.push('Выходные ночи в отелях Мекки: с четверга на пятницу и с пятницы на субботу. Остальные считаются буднями.');
  const faq = all("SELECT text FROM lessons WHERE kind = 'faq' AND status = 'active' ORDER BY id DESC LIMIT 40").map((l) => l.text).filter((x) => !pricesIn(x).length);
  return [out.join('\n'), channelCfg().facts && `Проверено для канала:\n${channelCfg().facts}`, faq.length && `Вопросы клиентов и ответы:\n${faq.map((x) => `• ${x}`).join('\n')}`].filter(Boolean).join('\n\n');
}

// ---------- проверка текста без ИИ ----------
const W = (s) => new RegExp(`(?<!\\p{L})(?:${s})(?!\\p{L})`, 'giu');
const AD = W('(?:за)?брониру(?:й|йте|ем вам)|успе(?:й|йте|вайте)|спешите|(?:по)?торопитесь|скид(?:к|оч)\\p{L}*|акци(?:я|и|ю|ей|й|ям|ями|ях)|распродаж\\p{L}*|выгодн\\p{L}*|[дуп]?\\p{L}{0,3}деш[её]в\\p{L}*|недорог\\p{L}*|(?:лучш|низк|хорош|приятн)\\p{L}* цен\\p{L}*|спецпредложени\\p{L}*|бонус\\p{L}*|закаж(?:и|ите)|купи(?:те)?|покупайте|звоните|позвоните|(?:на)?пишите(?: нам)?|обращайтесь|оставь?(?:те)? заявк\\p{L}*|последний шанс|только сегодня|остал(?:ось|ся|ись) \\d+ (?:мест|номер)\\p{L}*|лучший отель|номер один|ждём вас|приглашаем');
const CLICHE = W('уникальн\\p{L}*|потрясающ\\p{L}*|незабываем\\p{L}*|райск\\p{L}*|непревзойд[её]нн\\p{L}*|идеальн\\p{L}*|роскошн\\p{L}*|изысканн\\p{L}*|эксклюзивн\\p{L}*|безупречн\\p{L}*|жемчужин\\p{L}*|(?:в )?само[мг]о? сердц\\p{L}*|мечт[аыеу]|стоит отметить|в современном мире|не просто');
const DULL = W('(?:пеш\\p{L}+ )?доступност\\p{L}*|находится в мекке|вместимост\\p{L}*|при планировании|осуществля\\p{L}*|явля(?:ет|ют)ся|в случае необходимости|влияет на быт|рацион\\p{L}*|нюанс\\p{L}*|размещени\\p{L}*');
const FAITH = W('хадис\\p{L}*|аят\\p{L}*|сур[аыуе]|коран\\p{L}*|сунн[аыуе]|пророк\\p{L}*|фетв\\p{L}*|награ[дж]\\p{L}*|грех\\p{L}*');
const KITCHEN = W('карточк\\p{L}*|в данных|(?:не )?указан[аоы]?|по (?:имеющейся|нашей) информации|нет (?:данных|информации)|(?:не )?мож(?:ем|но) подтвердить|не подтвержден\\p{L}*|мы не (?:знаем|добавляем|пишем|скажем)|пока нельзя сказать');
const CONTACT = /https?:\/\/|\b(?:t|wa)\.me\/|(?<![\p{L}\d.])@\w{4,}|\+\s?\d[\d\s()-]{7,}/iu;
const PER_NIGHT = /(?:от\s+)?\d[\d \u00a0\u202f]*\s*(?:за|\/|в)\s*(?:одну\s+)?(?:ноч|сут|номер)/iu;
const EMOJI = /\p{Extended_Pictographic}/gu;
const SPOKEN = [['одн\\p{L}*|один', 1], ['дв(?:а|е|ух|умя)', 2], ['тр(?:и|[её]х|емя)', 3], ['четыр(?:е|[её]х|ьмя)', 4], ['пят(?:ь|и|ью)', 5], ['шест(?:ь|и|ью)', 6], ['сем(?:ь|и|ью)', 7], ['вос(?:емь|ьми|емью)', 8],
  ['девят(?:ь|и|ью)', 9], ['десят(?:ь|и|ью)', 10], ['пятнадцат\\p{L}*', 15], ['двадцат(?:ь|и|ью)', 20], ['тридцат(?:ь|и|ью)', 30]];
const UNIT = '(?:[- ]\\p{L}+)?\\s+(?:минут|метр|километр|зв[её]зд)';
/** Числа словами: «пять минут» — тоже факт, который надо сверить. */
const spokenFacts = (t) => SPOKEN.filter(([w]) => new RegExp(`(?<!\\p{L})(?:${w})${UNIT}`, 'iu').test(t)).map(([, n]) => n);
const spokenAll = (t) => SPOKEN.filter(([w]) => new RegExp(`(?<!\\p{L})(?:${w})(?!\\p{L})|(?<!\\p{L})(?:${w})(?=местн|зв[её]зд)`, 'iu').test(t)).map(([, n]) => n);
const digits = (t) => [...new Set((String(t).match(/\d+(?:[.,]\d+)?/g) || []).map((s) => Number(s.replace(',', '.'))))];
/** «05.02.2027» в карточке — это и «5 февраля 2027» в посте. */
const known = (list) => new Set(list.flatMap((x) => { const s = String(x || ''); return [...numbersIn(s), ...digits(s), ...spokenAll(s), ...[...s.matchAll(/(?<!\d)(\d{1,2})\.(\d{2})(?:\.(\d{4}))?(?!\d)/g)].flatMap((m) => [Number(m[1]), Number(m[3] || 0)])]; }));
const uniq = (m) => [...new Set((m || []).map((w) => w.toLowerCase().trim()))];
const quote = (l) => l.map((w) => `«${w}»`).join(', ');
/** Какие отели из списка названы в этом куске текста. */
const namedIn = (part, hotels) => { const k = ` ${hotelKey(part)} `; return hotels.filter((h) => k.includes(` ${hotelKey(h.name)} `)); };

export const fullText = (p) => [p.title, p.text].map((s) => String(s || '').trim()).filter(Boolean).join('\n\n');
// ---------- вид поста (look.mjs) ----------
const namesOf = (hotels) => hotels.map((h) => h.name);
/** Богатые сообщения Telegram: заголовки, таблица, списки. Выключено — фото с подписью, как раньше. */
export const richOn = () => channelCfg().rich !== false;
export function postRich(p) { const names = namesOf(hotelsOf(p)); return richHtml(p.title, blocksOf(p.text, names), names); }
export const postCaption = (p) => captionOf(String(p.title || '').trim(), blocksOf(p.text, namesOf(hotelsOf(p))));
/** Для панели: владелец видит пост таким, каким он выйдет. */
export const postHtml = (p) => (richOn() ? postRich(p) : captionHtml(postCaption(p)));

/**
 * Можно ли публиковать. hard — нельзя (цена, реклама, число не из карточки, контакт, не влезает), soft — предупредить владельца.
 * words — слова владельца об этом посте: названным им числам верим, но цены и призывы не пропускаем и от него: это правило канала.
 */
export function checkPost(p, { hotels = [], words = [] } = {}) {
  const hard = [], soft = [];
  const full = fullText(p), rows = p.rows || [], shown = [full, p.cover_title || '', ...rows.map((r) => `${r.label} ${r.value}`)].join('\n');
  if (!String(p.title || '').trim() || !String(p.text || '').trim()) return { hard: ['текст пустой'], soft };
  if (full.length > TEXT_LIMIT) hard.push(`текст длиннее, чем помещается под фото: ${full.length} знаков, а можно ${TEXT_LIMIT}`);
  if (pricesIn(shown).length || PER_NIGHT.test(shown) || /[₽$﷼]/.test(shown)) hard.push('в тексте цена, а канал у нас без цен');
  const ad = uniq(shown.match(AD));
  if (ad.length) hard.push(`похоже на рекламу или призыв купить: ${quote(ad)}`);
  if (CONTACT.test(shown)) hard.push('ссылка или контакт в тексте: для них есть кнопки под постом');

  const base = p.rubric === 'season' ? [seasonFacts()] : [];
  const odd = new Set();
  const look = (part, list) => { const ok = known([...list.map(factsOf), ...base, ...words]); for (const n of [...digits(part), ...spokenFacts(part)]) if (!ok.has(n)) odd.add(n); };
  // число сверяем с карточкой отеля, который назван в строке или в подзаголовке над ней; не назван — с любым из отелей поста
  let above = [];
  const line = (s) => { const named = namedIn(s, hotels); look(s, named.length ? named : above.length ? above : hotels); };
  line(p.title);
  for (const b of blocksOf(p.text, namesOf(hotels))) {
    if (b.type === 'head') above = namedIn(b.text, hotels); else if (b.type === 'quote') above = [];
    linesOf(b).forEach(line);
  }
  if (p.cover_title) look(p.cover_title, hotels);                              // надпись на обложке — тоже слова поста
  for (const r of rows) { const named = namedIn(r.label, hotels); look(`${named.length ? '' : r.label} ${r.value}`, named.length ? named : hotels); }
  if (odd.size) hard.push(`${odd.size > 1 ? 'чисел' : 'числа'} ${[...odd].join(', ')} нет в ${p.rubric === 'season' ? 'проверенных фактах' : hotels.length > 1 ? 'карточках этих отелей' : 'карточке отеля'}`);
  if (p.rubric === 'who') {
    if (hotels.length < 2) hard.push('для сравнения нужно хотя бы два отеля из карточек');
    const lost = hotels.filter((h) => !namedIn(full, [h]).length);
    if (lost.length) hard.push(`в тексте не назван отель ${lost.map((h) => h.name).join(', ')}`);
  } else if (hotels.length && !namedIn(full, hotels).length) hard.push(`в тексте нет названия «${hotels[0].name}», как в карточке`);

  const said = words.join(' ').toLowerCase();
  const cliche = uniq(full.match(CLICHE)).filter((w) => !said.includes(w));
  if (cliche.length) soft.push(`рекламные штампы: ${quote(cliche)}`);
  const dull = uniq(full.match(DULL)).filter((w) => !said.includes(w));
  if (dull.length) soft.push(`канцелярит: ${quote(dull)}`);
  const faith = uniq(full.match(FAITH));
  if (faith.length) soft.push(`религиозная тема (${quote(faith)}): проверьте сами и назовите источник`);
  const kitchen = uniq(full.match(KITCHEN));
  if (kitchen.length) soft.push(`читателю рассказывают о записях бота, а не об отеле: ${quote(kitchen)}`);
  if ((full.match(EMOJI) || []).length > 1) soft.push('много эмодзи');
  return { hard, soft };
}

// ---------- ИИ пишет пост ----------
export const POST_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'заголовок поста: до 60 знаков, понятный сам по себе, без точки в конце' },
    text: { type: 'string', description: 'текст поста без заголовка: абзацы, строки «Подпись: значение», подзаголовки и списки «- …», как в образце' },
    hotels: { type: 'array', items: { type: 'string' }, description: 'названия отелей из поста, ровно как в карточках; пусто, если пост не об отелях' },
    cover: { type: 'string', description: 'надпись на обложке: до 50 знаков, понятная без текста поста' },
    rows: { type: 'array', description: 'строки на обложке, до трёх', items: { type: 'object', properties: { label: { type: 'string', description: 'подпись, до 18 знаков' }, value: { type: 'string', description: 'понятный ответ: в сравнении до 20 знаков, в вопросах до 34' } }, required: ['label', 'value'] } },
    questions: { type: 'array', items: { type: 'string' }, description: 'владельцу: каких фактов не хватило (0-3 коротких вопроса)' },
  },
  required: ['title', 'text', 'hotels', 'cover', 'rows', 'questions'],
};

// Образцы показывают форму; отелей и чисел в них нарочно нет, чтобы ИИ не принял их за факты.
const TASK = {
  honest: `ЗАДАНИЕ: рубрика «Отель честно». Один отель: чем хорош, что в нём неудобно, кому подойдёт.
ПОРЯДОК
1. Одна фраза, где стоит отель: улица или что рядом. Нет этого в фактах - начинай сразу со строк.
2. Строки «Подпись: значение», от двух до четырёх, самое главное: «До Харама», «Номера», «Завтрак», «В Рамадан». Только то, что есть в фактах.
3. Подзаголовок «Что хорошо» и список до трёх пунктов. То, что уже сказано в строках, не повторяй.
4. Подзаголовок «Что учесть» и список до трёх пунктов: сначала неудобство, потом коротко, что с ним делать. Неудобств в фактах нет - пропусти этот раздел и спроси о них в questions.
5. Последняя фраза начинается со слов «Подойдёт, если вы» и говорит о людях и поездке. Она опирается на то, что уже сказано выше: пишешь «впятером» - значит, выше есть, как здесь поселиться впятером.
Заголовок: название отеля и главный вывод обычными словами («Аль-Мисаль: близко к Хараму, но на машине неудобно»). Слов «плюсы», «минусы», «важное» в нём не нужно.
ОБРАЗЕЦ (бери форму, а не факты)
Аль-Мисаль: до Харама N минут пешком

Отель стоит на такой-то улице, рядом с таким-то местом.

До Харама: N минут пешком
Номера: на двоих и троих
Завтрак: входит в проживание

Что хорошо
- (Хорошее из фактов, одной короткой фразой.)
- (Ещё одно, другое.)

Что учесть
- (Неудобство из фактов. Что с ним делать.)

Подойдёт, если вы едете втроём и хотите жить рядом с Харамом.
НА ОБЛОЖКЕ: «Отель в Мекке», название и дорогу до Харама программа поставит сама, их не повторяй. cover - одной фразой ещё одна вещь, которую важнее всего знать об этом отеле, только из фактов. Если это минус, начни со слова «Минус:». rows оставь пустым.`,
  road: `ЗАДАНИЕ: рубрика «Дорога до Харама». Один отель, и речь только о дороге: сколько идти, где вниз, где в гору, есть ли автобус, что мешает. О номерах и питании не пиши.
ПОРЯДОК
1. Одна фраза: сколько идти от отеля до Харама, с названием отеля.
2. Строки «Подпись: значение»: «Туда», «Обратно», «Автобус», «В часы намаза», «Такси». Только те, о которых есть факты.
3. Если из фактов прямо следует, что делать читателю, последняя фраза начинается со слова «Совет:». Не следует - закончи строками.
ОБРАЗЕЦ (бери форму, а не факты)
Аль-Мисаль: к Хараму вниз, обратно в гору

От отеля Аль-Мисаль до Харама N минут пешком.

Туда: дорога идёт вниз
Обратно: дорога идёт в гору
В часы намаза: (что мешает, из фактов)
НА ОБЛОЖКЕ: «Отель в Мекке», название и минуты до Харама программа поставит сама, их не повторяй. cover - одной простой фразой, какая это дорога («Туда дорога вниз, обратно в гору»). rows оставь пустым.`,
  who: `ЗАДАНИЕ: рубрика «Кому какой отель». Возьми одну жизненную ситуацию: едете впятером, с пожилыми родителями, с детьми, хотите готовить сами, нужен завтрак в отеле, хотите жить ближе. Подбери два-три отеля, которые в неё подходят по фактам и при этом чем-то отличаются: дорогой, размером номеров, питанием. Одинаковые рядом не ставь. Бери прежде всего отели, у которых есть фото для обложки: нет фото хотя бы у одного - обложка выйдет без снимков. О фото в посте не пиши.
ПОРЯДОК
1. Одна-две короткие фразы: для кого этот пост и что общего у этих отелей.
2. Каждый отель: его название ровно как в карточке отдельной строкой, под ним две-три строки «Подпись: значение». Подписи у всех отелей одни и те же и в одном порядке, чтобы их сравнили взглядом. О чём нет факта хотя бы у одного отеля, такую подпись не бери. Значения под одной подписью отвечают на один и тот же вопрос: если подпись «Ифтар в Рамадан», то у всех «входит», «за отдельную плату» и так далее.
3. Подзаголовок «Какой выбрать» и по строке на отель: слева желание читателя, справа отель. Одному отелю - одна строка. Желание - это чего человек хочет от поездки («Хотите жить ближе», «Нужен завтрак», «Нужен ифтар в отеле»), а не название номера: не «Выбираете полулюкс». Отель, который ничем не выигрывает, здесь не называй.
Не приписывай одному отелю то, что есть и у соседа: если завтрак входит в двух отелях, выбор между ними не в питании. Не говори, что других таких отелей нет: ты видишь не все.
ОБРАЗЕЦ (бери форму, а не факты)
Впятером в одном номере: два отеля

В этих отелях пять человек могут жить в одном номере.

Аль-Мисаль
До Харама: N минут пешком
Номер: люкс на N человек
Завтрак: за отдельную плату

Дар-Образец
До Харама: N минут пешком
Номер: люкс на N человек
Завтрак: входит в проживание

Какой выбрать
Хотите жить ближе: Аль-Мисаль
Нужен завтрак: Дар-Образец
НА ОБЛОЖКЕ: cover - для кого или с чем эти отели, тремя-пятью словами, без вопроса («Отели для пятерых», «Отели с завтраком»); это должно быть правдой для каждого отеля в посте. Под этим программа покажет фото, названия и сколько от каждого до Харама. rows - по строке на каждый отель, label: название как в карточке, value: дорога до Харама («7 минут»).`,
  season: `ЗАДАНИЕ: рубрика «Вопросы и сезон». Выбери один вопрос, который задают перед поездкой, и ответь на него по фактам ниже. Отелей, которых нет в фактах, не называй.
ПОРЯДОК
1. Заголовок - сам вопрос словами читателя, со знаком вопроса. Из него ясно, о чём речь: не «взять несколько ночей», а «взять отель на несколько ночей».
2. Первая фраза прямо отвечает на вопрос, и дальше текст ей не противоречит.
3. Строки «Подпись: значение»: ответ по датам или случаям. Даты пиши датами, рядом с числом ночей ставь слово «ночей».
4. Одна-две короткие фразы с тем, что ещё важно знать по этому вопросу. Факты о другом не бери: в ответе о Рамадане не пиши про выходные ночи.
5. Последняя фраза начинается со слова «Совет:» и говорит, что сделать, но только если это следует из фактов.
ОБРАЗЕЦ (бери форму, а не факты и не тему)
Во сколько заселяют в отель?

Обычно после обеда. Раньше заселят, только если номер свободен.

Заезд: после N часов
Выезд: до N часов

Рейсы часто прилетают утром. До заселения остаётся полдня.

Совет: оставьте вещи на стойке и идите на умру.
НА ОБЛОЖКЕ: cover - вопрос целиком, чтобы его поняли, не открывая пост («На сколько ночей можно взять отель в Рамадан»). Назови в нём, о чём речь: не «взять несколько ночей», а «взять отель на несколько ночей». rows - ответ на него: одна-две строки, самое главное; исключения и подробности остаются в тексте. Каждую читают отдельно, поэтому в ней всё сказано до конца: не «обычно все вместе» (что все?), а «обычно только все 10 ночей вместе». label - дата, время или простое слово («8-27 февраля», «Заезд»), не канцелярит вроде «Деление периода». value - ответ («любое число ночей», «с N:00»). Если в фактах «большинство», а не «все», слово «обычно» обязательно. Даты пиши датами, а не «последние 10 ночей». Нечего вынести - пусто.`,
};

function buildSystem() {
  const c = channelCfg();
  return `Ты редактор Telegram-канала «${brand()}» об отелях Мекки. Читают его люди из России, которые едут на умру и выбирают отель. Канал полезен сам по себе: он рассказывает, как всё устроено, и не продаёт.

БЕЗ РЕКЛАМЫ (это закон, а не вкус)
- Ни одной цены, суммы, скидки или слова о выгоде. Про «дёшево», «недорого», «бюджетно» тоже не пиши.
- Не зови бронировать, писать, звонить, успевать. Под постом есть кнопки, в тексте о них ни слова.
- Не хвали. Говори, что есть, и пусть человек решит сам.

ФАКТЫ
- Только из данных ниже и слов владельца. Из памяти об отеле, районе или Мекке не добавляй ничего, даже если уверен.
- Числа цифрами, ровно как в данных. Не считай, не округляй, не переводи метры в минуты. Диапазон не сужай.
- Условие из факта переноси вместе с фактом: «в часы намаза», «в Рамадан», «обычно», «часть номеров», «в люксе». Без него выходит неправда: не «такси не подъезжает», а «такси в часы намаза не подъезжает».
- Не домысливай, кому здесь будет тяжело или удобно. Коляска, пожилые родители, дети, такси, лифты, шум - только если об этом сказано в фактах.
- «Гости пишут» - только если это есть в данных. Религиозных советов, хадисов и аятов не приводи, об обрядах не суди.
- Отели называй ровно как в карточке, латиницей. Слова прайса переводи на человеческий язык: не «размещение на 2, 3 и 4 гостей», а «номера на двоих, троих и четверых».
- Периоды и даты прайса не перечисляй: читателю они ничего не говорят.

ТЫ ПИШЕШЬ ЧИТАТЕЛЮ
- Он не знает ни про карточки, ни про данные, ни про то, чего тебе не хватает. Не пиши «указано», «в данных», «не можем сказать», «пока неизвестно». Чего не знаешь, о том молчи, а вопрос владельцу задай в questions.
- Лучше 250 знаков по делу, чем 700 знаков воды. Общих советов вроде «уточните детали» не давай.

ПРОСТО И ПОНЯТНО С ПЕРВОГО РАЗА (главное требование владельца)
- Пост читают с телефона на ходу, и многим русский не родной. Один взгляд - и человек знает главное. Ему не надо догадываться, сравнивать в уме или перечитывать.
- Одно предложение - одна мысль, 5-12 слов. Длинное раздели на два.
- Слова самые обычные, как в разговоре. Нельзя: канцелярит, игра слов, намёки, сравнения, образы, сокращения («мин», «доп.»).
- У каждого числа своё слово: «4-5 минут пешком», «номер на 5 человек».
- Говори прямо, что это значит для человека: не «замена оказалась не лучше», а «проверьте кровать сразу при заселении».

ФОРМА (программа сделает из неё заголовки, таблицу и списки)
- До 750 знаков вместе с заголовком, никогда не больше ${TEXT_LIMIT - 60}. Части разделяй пустой строкой, как в образце.
- Абзац - одна-две короткие фразы.
- «Подпись: значение» - каждая на своей строке. Подпись - одно-три слова, значение - до 40 знаков, без точки в конце.
- Подзаголовок - отдельная строка без точки, сразу под ней список или строки.
- Пункт списка начинается с «- ». Это законченная короткая фраза с точкой.
- Другой разметки, звёздочек, решёток и эмодзи не ставь: значки программа добавит сама.
- Одно и то же дважды не пиши: сказал в строках - не повторяй в списке.

ТОН
- Пишет компания: «мы», к читателю на «вы». Спокойно, как знающий человек объясняет знакомому.
- Заголовок говорит, о чём пост, и обещает только то, что в нём есть. Его понимают, не открывая пост.
- Заканчивай полезной мыслью, а не призывом. Вопросов читателю не задавай («Едете впятером?»), говори сразу.
- Нельзя: длинное тире (ставь дефис), «не просто X, а Y», «самое интересное», «стоит отметить», «важно понимать», три прилагательных подряд, хэштеги.

ОБЛОЖКА
- Её видят в ленте две секунды и поста ещё не читали. Человек должен сразу понять, о чём речь, ничего не додумывая.
- Пиши обычными словами и законченной мыслью. Нельзя: загадки, игра слов, обрывки («Часть последних 10 ночей»), сокращения («мин», «доп.»), противопоставления, которые понятны только из поста («ближе или отдельный люкс?»).
${c.voice ? `\nГОЛОС КАНАЛА (важнее твоего вкуса, но не важнее фактов и запрета рекламы)\n${c.voice}\n` : ''}${c.rules ? `\nПРАВИЛА ВЛАДЕЛЬЦА ДЛЯ ПОСТОВ\n${c.rules}\n` : ''}`;
}
const EDITOR = `Перечитай черновик глазами человека, который видит его впервые, спешит и не очень хорошо читает по-русски. Верни готовый пост в том же формате.
- Каждую строку прочти отдельно. Непонятно с первого раза - скажи проще. Предложение длиннее 12 слов раздели.
- Каждое предложение сообщает новое. Повторы и общие советы («уточните», «учитывайте», «сравните варианты», «заранее продумайте») убери.
- Канцелярит замени обычными словами: не «вместимость», а «сколько человек поместится».
- Из заголовка понятно, что внутри. Загадок, «нюансов», «особенностей» и выбора, который понятен только из поста («ближе или люкс?»), в нём нет.
- Форму сохрани: строки «Подпись: значение», подзаголовки, списки «- », «Подойдёт, если», «Совет:». Порядок частей тот же.
- «Подойдёт, если» говорит о людях и поездке, а не о свойствах отеля.
- В сравнении подписи у всех отелей одинаковые, а «Какой выбрать» не противоречит строкам выше.
- Надпись на обложке (cover и rows) прочти отдельно, будто поста нет. Непонятно с первого раза, о чём она, - напиши проще.
- Сверь каждую строку с фактами: не пропало ли условие («в часы намаза», «обычно», «часть номеров»), без которого это неправда.
- Факты, числа и названия не меняй, новых не добавляй. Текст и так хорош - верни как есть.`;
const AI_FAIL = { limit: 'кончился лимит ИИ, попробуйте позже', auth: 'ИИ не подключён (панель → Подключения → ИИ)', missing: 'программа ИИ не установлена (панель → Подключения → ИИ)' };
const tidy = (s) => plain(s).replace(/^[ \t]*[•*–—-][ \t]+/gm, '- ').replace(/[ \t]*[—–][ \t]*(?=\d)/g, (m) => (/\s/.test(m) ? ' - ' : '-')).replace(/[—–]/g, '-').trim();
const cut = (s, n) => { const t = tidy(s).replace(/\s+/g, ' '); return t.length <= n ? t : t.slice(0, n).replace(/\s+\S*$/, ''); };

/** Надпись на обложке. У одного отеля название и так крупно — из подписи его убираем. */
function coverText(s, rubric, hotels) {
  let t = cut(s, 60).replace(/\.$/, '');
  if (rubric === 'honest' || rubric === 'road') for (const n of [hotels[0]?.name, coverName(hotels[0]?.name)]) if (n && t.toLowerCase().startsWith(n.toLowerCase())) t = t.slice(n.length).replace(/^[\s:.,-]+/, '');
  // дорогу программа пишет сама, главной строкой
  if (rubric === 'honest' && roadOf(hotels[0])) t = t.replace(/^(?:до Харама )?\d[\d-]*\s*мин\p{L}*(?: пешком)?(?: до Харама)?(?:[\s,.;:-]+(?:но |а )?|$)/iu, '');
  return t && t[0].toUpperCase() + t.slice(1);
}
/** Написать или переписать. Ошибки программа показывает ИИ и просит исправить — до двух раз. */
async function compose({ rubric, hotels, words = [], previous = null }) {
  const pick = rubric === 'who';                        // какие из отелей сравнить, выбирает ИИ
  const pool = pick && !hotels.length ? channelHotels().filter((h) => h.distance).sort((a, b) => rich(b) - rich(a)).slice(0, 40) : hotels;
  const parts = [`СЕГОДНЯ ${new Date(Date.now() + MSK).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' })} (в посте не упоминай)`, TASK[rubric]];
  if (rubric === 'season') parts.push(`ФАКТЫ\n${seasonFacts()}`);
  else {
    const shot = new Set();                               // по одному, чтобы не занять весь сервер
    if (pick) for (const h of pool) if ((await photosOf(h)).length) shot.add(h.id);
    parts.push(`${pool.length > 1 ? 'КАРТОЧКИ ОТЕЛЕЙ' : 'КАРТОЧКА ОТЕЛЯ'}\n${pool.map((h) => { const f = factsOf(h); return pick ? `${f.slice(0, 900)}${shot.has(h.id) ? '\nФото для обложки: есть' : ''}` : f; }).join('\n\n')}`);
  }
  const recent = all("SELECT title FROM tg_posts WHERE status != 'skipped' ORDER BY id DESC LIMIT 14").map((r) => r.title);
  if (recent.length && !previous) parts.push(`УЖЕ ПИСАЛИ (эти темы не повторяй)\n${recent.map((t) => `• ${t}`).join('\n')}`);
  if (previous) parts.push(`ТЕКСТ СЕЙЧАС\n${fullText(previous)}`, `ОБЛОЖКА СЕЙЧАС (просьба не о ней и отели те же - верни слово в слово)\n${JSON.stringify({ cover: previous.cover_title, rows: previous.rows })}`);
  if (words.length) parts.push(`СЛОВА ВЛАДЕЛЬЦА ОБ ЭТОМ ПОСТЕ (последние важнее)\n${words.map((w) => `• ${w}`).join('\n')}${previous ? '\n\nВыполни последнюю просьбу, остальное оставь как есть. Факты из нынешнего текста не теряй, если об этом не просят. Если из-за неё сменились отели, перепиши под них вступление, «Какой выбрать» и надпись на обложке.' : ''}`);
  const system = buildSystem();
  const call = (prompt) => ask({ purpose: 'channel', system, prompt, schema: POST_SCHEMA, smart: true, timeoutMs: 240000, maxTokens: 3000 });
  /** Ответ ИИ → пост: почистить, оставить только настоящие отели, проверить. */
  const read = (d) => {
    const title = cut(d.title, 90).replace(/\.$/, '');
    let text = tidy(d.text).replace(/^(\p{L}+): \1 (?:- )?(?=\S)/gimu, '$1: ');   // «Номера: номера на двоих»
    if (title && text.toLowerCase().startsWith(title.toLowerCase())) text = text.slice(title.length).replace(/^[.\s]+/, '');
    // ИИ иногда повторяет заголовок другими словами отдельной строкой
    const [first, ...rest] = text.split(/\n\s*\n/);
    if (rest.length && first.length < 70 && !/\n|: |[.!?:…]$/.test(first.trim()) && !namedIn(first, pool).length) text = rest.join('\n\n');
    const list = pick ? [...new Set((d.hotels || []).flatMap((n) => pool.filter((h) => hotelKey(h.name) === hotelKey(n))))].slice(0, 4) : hotels;
    let rows = (Array.isArray(d.rows) ? d.rows : []).map((x) => ({ label: cut(x?.label, 24).replace(/(\p{L})-(?=\d)/gu, '$1 - '), value: cut(x?.value, pick ? 20 : 36) })).filter((x) => x.label).slice(0, 4);
    if (rubric === 'honest' || rubric === 'road') rows = [];
    // на обложке — отели из текста и только с их названиями
    if (rubric === 'who') {
      const way = (h) => { const w = roadOf(h); return w ? `${w.n} ${w.unit}` : ''; };
      const said = list.map((h) => rows.find((v) => hotelKey(v.label) === hotelKey(h.name))?.value || '');
      // сравниваем одно и то же: «до 5 человек» рядом с «16 мин» не ставим, тогда у всех дорога
      const same = said.every(Boolean) && new Set(said.map((v) => v.replace(/[\d\s.,-]+/g, ' ').replace(/(?<=гост|человек)\p{L}+/gu, '').trim().toLowerCase())).size === 1;
      rows = list.map((h, k) => ({ label: h.name, value: same ? said[k] : way(h) }));
    }
    const p = { ok: true, rubric, title, text, rows, cover_title: coverText(d.cover || title, rubric, list), hotels: list, questions: (Array.isArray(d.questions) ? d.questions : []).map((q) => String(q).trim()).filter(Boolean).slice(0, 3) };
    p.check = checkPost(p, { hotels: list, words });
    p.unclear = unclear(title, blocksOf(text, namesOf(list)));
    return p;
  };
  const bad = (p) => p.check.hard.length * 100 + p.check.soft.length + p.unclear.length;
  const wrong = (p) => [...p.check.hard, ...p.check.soft, ...p.unclear];
  const base = parts.join('\n\n');
  let best = null, prompt = base;
  for (let i = 0; i < 3; i++) {
    const r = await call(prompt);
    if (!r.ok) { if (best) break; return { ok: false, error: AI_FAIL[r.code] || `ИИ: ${r.message}` }; }
    const next = read(r.data || {});
    if (!best || bad(next) <= bad(best)) best = next;
    if (!wrong(next).length) break;
    prompt = `${base}\n\nТВОЙ ПРОШЛЫЙ ВАРИАНТ\n${fullText(next)}\n\nВ НЁМ ОШИБКИ, исправь только их:\n${wrong(next).map((w) => `• ${w}`).join('\n')}`;
  }
  // новый пост ИИ ещё раз перечитывает как редактор; стало хуже — остаётся первый вариант
  if (!previous && !best.check.hard.length) {
    const r = await call(`${base}\n\nЧЕРНОВИК\n${JSON.stringify({ title: best.title, text: best.text, hotels: best.hotels.map((h) => h.name), cover: best.cover_title, rows: best.rows, questions: best.questions }, null, 1)}\n\n${EDITOR}`);
    if (r.ok) { const next = read(r.data || {}); if (bad(next) <= bad(best)) best = { ...next, questions: next.questions.length ? next.questions : best.questions }; }
  }
  return best;
}

// ---------- посты в базе ----------
function row(p) { return p && { ...p, hotelIds: parse(p.hotel_ids, []), rows: parse(p.rows, []), words: parse(p.words, []), questions: parse(p.questions, []) }; }
export const getPost = (id) => row(get('SELECT * FROM tg_posts WHERE id = ?', Number(id))) || null;
export const hotelsOf = (p) => p.hotelIds.map((id) => get('SELECT * FROM hotels WHERE id = ? AND active = 1', id)).filter(Boolean);
export const comingPosts = () => all("SELECT * FROM tg_posts WHERE status IN ('pending', 'approved', 'publishing') ORDER BY slot IS NULL, slot, id").map(row);
export const donePosts = (n = 20) => all("SELECT * FROM tg_posts WHERE status = 'published' ORDER BY decided_at DESC LIMIT ?", n).map(row);
const GONE = { ok: false, error: 'этот пост уже неактуален' };

/** Проверка по карточкам на сегодня: факты могли поменяться, пока пост ждал. */
export function checkNow(p) {
  const hotels = hotelsOf(p);
  if (hotels.length < p.hotelIds.length) return { hard: ['отель удалён или скрыт в карточках'], soft: [] };
  const c = checkPost(p, { hotels, words: p.words });
  if (!p.cover || !fs.existsSync(p.cover)) c.hard.push('обложка не нарисовалась, нажмите «Другое фото» или «Другой пост»');
  return c;
}

// ---------- фото и обложка ----------
const goodPhotos = async (files) => { const list = []; for (const f of files) if (f && fs.existsSync(f) && !list.includes(f) && !(await photoProblem(f))) list.push(f); return list; };
/** Фото отеля для обложки: крупные и без впечатанных надписей. */
async function photosOf(h) { const list = []; for (const f of await goodPhotos(hotelMedia(h.id).filter((m) => m.kind === 'image').map((m) => m.path))) if (!(await isLettered(f))) list.push(f); return list; }
/** Из чего выбрать картинку: фото владельца к этому посту, проверенные фото отеля; '' — без фото. В сравнении у каждого отеля своё фото, вариант — «#0», «#1»…; хоть у одного фото нет — рисуем без фото, чтобы не было пустых арок. */
async function photoList(p) {
  const own = await goodPhotos([p.photo]), each = await Promise.all(hotelsOf(p).map(photosOf));
  if (p.rubric !== 'who') return [...new Set([...own, ...each.flat()]), ''];
  const n = each.length && each.every((l) => l.length) ? Math.max(...each.map((l) => l.length)) : 0;
  return [...own, ...Array.from({ length: n }, (_, i) => `#${i}`), ''];
}
/** «Al Shohada Hotel» на обложке — просто «Al Shohada»: слово Hotel ничего не добавляет. */
const coverName = (n) => { const s = String(n || '').trim().replace(/\s+Hotel$/i, ''); return s.includes(' ') ? s : String(n || '').trim(); };
const onFoot = (h) => /пешком/i.test(h.distance || '');
/** «7-10» и «мин» → «минут»: слово подходит к последнему числу. */
const unitWord = (w) => { const n = Number(w.n.split('-').pop().replace(',', '.')); return w.unit === 'км' ? 'км' : w.unit === 'м' ? plural(n, 'метр', 'метра', 'метров') : plural(n, 'минута', 'минуты', 'минут'); };
/** Что нарисовать: вид обложки зависит от рубрики и от того, есть ли фото. Всё должно читаться без поста, законченными фразами. */
export async function coverOf(p, pick = '') {
  const hotels = hotelsOf(p), [h] = hotels, photo = pick.startsWith('#') ? '' : pick, title = p.cover_title || p.title, base = { brand: brand(), title };
  if ((p.rubric === 'honest' || p.rubric === 'road') && h) {
    const w = roadOf(h), words = w && `${unitWord(w)}${onFoot(h) ? ' пешком' : ''}`, note = p.cover_title, name = coverName(h.name);
    if (!photo && !w) return { ...base, view: 'poster', title: note ? `${name}: ${note[0].toLowerCase()}${note.slice(1)}` : name };
    return { ...base, view: 'single', name: true, title: name, kicker: h.city === 'madinah' ? 'Отель в Медине' : 'Отель в Мекке', note, photo, ...(photo ? { main: w ? `${w.n} ${words} до Харама` : '' } : { road: { n: w.n, words } }) };
  }
  if (photo) return { ...base, view: 'single', photo, note: p.rubric === 'who' ? hotels.map((x) => coverName(x.name)).join(', ') : p.rows.slice(0, 2).map((r) => `${r.label}: ${r.value}`).join(', ') };
  if (p.rubric === 'who') {
    const k = pick ? Number(pick.slice(1)) : -1, ways = hotels.map(roadOf);
    const said = hotels.map((x) => p.rows.find((r) => hotelKey(r.label) === hotelKey(x.name))?.value || '');
    // «4-5 мин», «4-5 минут пешком» — это дорога; «до 5 человек» — нет
    const road = said.every((v, i) => { const m = /^([\d.,-]+)\s*(мин|км|м)/iu.exec(v); return ways[i] && m && m[1] === ways[i].n && m[2].toLowerCase() === ways[i].unit; });
    // у всех минуты пешком — «пешком» один раз в подзаголовке, иначе у каждого отеля своими словами
    const walk = road && ways.every((w) => w.unit === 'мин') && hotels.every(onFoot);
    const items = await Promise.all(hotels.map(async (x, i) => {
      const own = k < 0 ? [] : await photosOf(x), w = ways[i];
      return { label: coverName(x.name), value: road ? `${w.n} ${unitWord(w)}${!walk && w.unit === 'мин' && onFoot(x) ? ' пешком' : ''}` : said[i], photo: own.length ? own[k % own.length] : '' };
    }));
    return { ...base, view: 'list', items, lead: road ? (walk ? 'Сколько идти пешком до Харама' : 'Сколько до Харама') : '' };
  }
  const rows = p.rows.filter((r) => r.label && r.value).slice(0, 2);       // два ответа — предел: над третьим уже задумываются
  return rows.length ? { ...base, view: 'list', items: rows } : { ...base, view: 'poster' };
}
async function paint(id, pick) {
  const p = getPost(id), out = path.join(dir(), `cover-${id}-${crypto.randomBytes(3).toString('hex')}.jpg`);
  try { await drawCover(await coverOf(p, pick), out); } catch (e) { log('Канал: обложка —', e.message); return false; }
  if (p.cover) fs.rmSync(p.cover, { force: true });
  update('tg_posts', id, { cover: out, cover_photo: pick });
  return true;
}
/** Перерисовать с тем же фото; fresh — отели сменились, фото выбираем заново. */
const repaint = async (id, fresh = false) => { const p = getPost(id), list = await photoList(p); return paint(id, !fresh && list.includes(p.cover_photo) && p.cover ? p.cover_photo : list[0]); };
/** Следующее фото по кругу; последний вариант — без фото. */
export async function nextPhoto(id) {
  const p = getPost(id);
  if (!p || p.status !== 'pending') return GONE;
  const list = await photoList(p);
  if (list.length < 2 && p.cover) return { ok: false, error: p.rubric === 'season' ? 'для этого поста фото нет, можно прислать своё ответом на него' : 'у отеля нет проверенных фото, подходящих по размеру' };
  return (await paint(id, list[(list.indexOf(p.cover_photo) + 1) % list.length])) ? { ok: true } : { ok: false, error: 'обложка не нарисовалась' };
}
export function savePhoto(buf, ext = '.jpg') {
  const file = path.join(dir(), 'photos', `${Date.now()}-${crypto.randomBytes(3).toString('hex')}${ext}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, buf);
  return file;
}
/** Своё фото к посту. */
export async function setPhoto(id, file) {
  const p = getPost(id);
  if (!p || p.status !== 'pending') return GONE;
  const bad = await photoProblem(file);
  if (bad) return { ok: false, error: bad };
  update('tg_posts', id, { photo: file });
  return (await paint(id, file)) ? { ok: true } : { ok: false, error: 'обложка не нарисовалась' };
}

// ---------- расписание ----------
/** Ближайшие свободные дни и часы выхода (по Москве). */
export function freeSlots(n = 1, now = Date.now()) {
  const c = channelCfg(), days = (Array.isArray(c.days) ? c.days : []).map(Number).filter((d) => d >= 0 && d <= 6), [hh, mm] = String(c.time || '20:00').split(':').map(Number);
  if (!days.length) return [];
  const taken = new Set(all("SELECT slot FROM tg_posts WHERE status IN ('pending', 'approved', 'publishing') AND slot > ?", now).map((r) => r.slot));
  const start = Math.floor((now + MSK) / DAY) * DAY, out = [];
  for (let i = 0; i < 400 && out.length < n; i++) {
    const day = start + i * DAY, t = day + ((hh || 0) * 60 + (mm || 0)) * 60000 - MSK;
    if (days.includes(new Date(day).getUTCDay()) && t > now + HOUR / 2 && !taken.has(t)) out.push(t);
  }
  return out;
}
export const paused = () => !!channelCfg().paused;
/** «Стоп»: ничего не выходит, одобренные посты ждут. Снова включили — пропущенные переезжают на ближайшие свободные дни. */
export function setPaused(on) {
  patchConfig({ tgChannel: { paused: !!on } });
  if (!on) for (const p of all("SELECT id FROM tg_posts WHERE status = 'approved' AND slot <= ? ORDER BY slot", Date.now())) update('tg_posts', p.id, { slot: freeSlots(1)[0] || null });
  addEvent(on ? 'channel_paused' : 'channel_resumed');
}

// ---------- черновики ----------
let busy = null;
export const makingNow = () => !!busy;
/** Дождаться очереди: ИИ пишет посты по одному. */
function alone(fn) { const run1 = (busy || Promise.resolve()).catch(() => {}).then(fn); const mine = run1.finally(() => { if (busy === mine) busy = null; }); busy = mine; return mine; }

/** Отели для рубрики: сначала те, о ком давно (или ни разу) не писали и о ком больше известно. */
export function suggestHotels(rubric = 'honest', skip = []) {
  const last = new Map();
  for (const p of all("SELECT hotel_ids, created_at FROM tg_posts WHERE status != 'skipped' AND rubric IN ('honest', 'road')")) for (const id of parse(p.hotel_ids, [])) last.set(id, Math.max(last.get(id) || 0, p.created_at));
  return channelHotels().filter((h) => !skip.includes(h.id) && enough(h, rubric))
    .map((h) => ({ ...h, postedAt: last.get(h.id) || 0, photos: hotelMedia(h.id).filter((m) => m.kind === 'image').length, rich: rich(h) }))
    .sort((a, b) => a.postedAt - b.postedAt || b.rich - a.rich || (b.photos > 0) - (a.photos > 0) || a.name.localeCompare(b.name));
}
/** Хватает ли фактов на рубрику: '' — да, иначе чего нет. */
export function rubricProblem(rubric) {
  if (rubric === 'season') return get("SELECT 1 x FROM lessons WHERE kind = 'faq' AND status = 'active' LIMIT 1") || channelCfg().facts || config().business.ramadan?.from ? '' : 'нет ни одного ответа на вопросы клиентов';
  const n = channelHotels().filter((h) => h.distance).length;
  if (rubric === 'who') return n >= 2 ? '' : 'расстояние до Харама подтверждено меньше чем у двух отелей';
  return suggestHotels(rubric).length ? '' : rubric === 'road' ? 'нет отеля, у которого записано и расстояние, и какая дорога. Добавьте на странице «Канал»' : 'ни у одного отеля нет проверенных фактов. Добавьте их на странице «Канал»';
}

/** Новый пост. → { ok, id } */
export function makePost({ rubric = 'honest', hotelIds = [], words = [], photo = '', slot, skip = [] } = {}) {
  return alone(async () => {
    if (!RUBRICS[rubric]) return { ok: false, error: 'нет такой рубрики' };
    let hotels = hotelIds.map((id) => get('SELECT * FROM hotels WHERE id = ? AND active = 1', Number(id))).filter(Boolean);
    if (hotels.length < hotelIds.length) return { ok: false, error: 'такого отеля нет или он скрыт' };
    if (!hotels.length && !words.length) { const bad = rubricProblem(rubric); if (bad) return { ok: false, error: bad }; }
    if (hotels.length && !words.length && (rubric === 'honest' || rubric === 'road') && !enough(hotels[0], rubric)) return { ok: false, error: `об отеле ${hotels[0].name} мало проверенных фактов${rubric === 'road' ? ' о дороге' : ''}. Напишите пару слов о нём или заполните факты на странице «Канал»` };
    if (!hotels.length && (rubric === 'honest' || rubric === 'road')) { hotels = suggestHotels(rubric, skip).slice(0, 1); if (!hotels.length) return { ok: false, error: 'другого отеля с фактами пока нет' }; }
    try {
      const r = await compose({ rubric, hotels, words });
      if (!r.ok) return r;
      const id = insert('tg_posts', { rubric, hotel_ids: JSON.stringify(r.hotels.map((h) => h.id)), title: r.title, text: r.text, rows: JSON.stringify(r.rows), cover_title: r.cover_title, photo, words: JSON.stringify(words), questions: JSON.stringify(r.questions), status: 'pending', slot: slot === undefined ? freeSlots(1)[0] || null : slot, created_at: Date.now() });
      await repaint(id);
      return { ok: true, id };
    } catch (e) { log('Канал, пост:', e.message); return { ok: false, error: e.message }; }
  });
}
/** Пачка на неделю: по посту на каждый свободный день, рубрики по кругу. onPost — показать пост сразу, как готов. */
export async function makeBatch({ onPost = null, now = Date.now() } = {}) {
  const n = Math.max(1, Math.min(7, (channelCfg().days || []).length)), slots = freeSlots(n, now).filter((t) => t < now + 9 * DAY);
  const ids = [], problems = [];
  const last = Object.fromEntries(Object.keys(RUBRICS).map((k) => [k, get("SELECT MAX(id) m FROM tg_posts WHERE rubric = ? AND status != 'skipped'", k)?.m || 0]));
  const order = Object.keys(RUBRICS).sort((a, b) => last[a] - last[b]), can = order.filter((k) => !rubricProblem(k));
  for (const k of order) if (!can.includes(k)) problems.push(`«${RUBRICS[k].label}»: ${rubricProblem(k)}`);
  for (const [i, slot] of slots.entries()) {
    const rubric = can[i % can.length];
    if (!rubric) break;
    const r = await makePost({ rubric, slot });
    if (!r.ok) { problems.push(`«${RUBRICS[rubric].label}»: ${r.error}`); if (/ИИ/.test(r.error)) break; continue; }
    ids.push(r.id);
    if (onPost) await onPost(r.id, ids.length, slots.length);
  }
  if (!slots.length) problems.push('на ближайшую неделю все дни уже заняты');
  kvSet('channel_batch', { at: Date.now(), made: ids.length, problems });      // панель покажет, что не получилось
  return { ids, problems };
}
/** Правка словами владельца; «Текст: …» — его готовый текст (первая строка — заголовок). */
export function revisePost(id, words) {
  return alone(async () => {
    const p = getPost(id);
    if (!p || p.status !== 'pending') return GONE;
    const said = [...p.words, String(words).trim()].filter(Boolean);
    const own = /^\s*текст\s*:\s*([\s\S]+)$/i.exec(words)?.[1]?.trim();
    let r;
    // в сравнении владелец может убрать отель или назвать другой
    const who = p.rubric === 'who', named = who ? namedIn(words, channelHotels()) : [], had = hotelsOf(p);
    if (own) {
      const [title, ...rest] = own.split('\n'), at = (h) => hotelKey(own).indexOf(hotelKey(h.name)), hotels = named.length ? named.sort((a, b) => at(a) - at(b)) : had;   // на обложке — в том же порядке, что в тексте
      r = { ok: true, title: title.trim(), text: rest.join('\n').trim(), hotels, rows: who ? hotels.map((h) => { const w = roadOf(h); return { label: h.name, value: w ? `${w.n} ${w.unit}` : '' }; }) : p.rows, cover_title: p.cover_title, questions: [] };
    } else r = await compose({ rubric: p.rubric, hotels: [...had, ...named.filter((h) => !had.some((x) => x.id === h.id))], words: said, previous: p });
    if (!r.ok) return r;
    // пока ИИ писал, владелец мог одобрить пост — тогда не трогаем
    const n = run("UPDATE tg_posts SET hotel_ids = ?, title = ?, text = ?, rows = ?, cover_title = ?, words = ?, questions = ?, error = '' WHERE id = ? AND status = 'pending'", JSON.stringify(r.hotels.map((h) => h.id)), r.title, r.text, JSON.stringify(r.rows), r.cover_title, JSON.stringify(said), JSON.stringify(r.questions), p.id).changes;
    if (!n) return GONE;
    await repaint(p.id, r.hotels.map((h) => h.id).join() !== p.hotelIds.join());
    return { ok: true, id: p.id };
  });
}
/** «Другой пост»: та же рубрика и тот же день, но другой отель или тема. */
export async function anotherPost(id) {
  const p = getPost(id);
  if (!p || p.status !== 'pending') return GONE;
  const r = await makePost({ rubric: p.rubric, slot: p.slot, skip: p.hotelIds, words: p.rubric === 'who' || p.rubric === 'season' ? [`Нужна другая тема, не «${p.title}».`] : [] });
  if (!r.ok) return r;
  skipPost(id);
  return r;
}
export function skipPost(id) {
  return run("UPDATE tg_posts SET status = 'skipped', decided_at = ? WHERE id = ? AND status IN ('pending', 'approved')", Date.now(), Number(id)).changes ? { ok: true } : GONE;
}
/** Одобрить: пост встаёт на свой день. День уже прошёл — на ближайший свободный. */
export function approvePost(id) {
  const p = getPost(id);
  if (!p || p.status !== 'pending') return p?.status === 'approved' ? { ok: false, error: 'этот пост уже одобрен' } : GONE;
  const c = checkNow(p);
  if (c.hard.length) return { ok: false, error: `одобрить нельзя: ${c.hard.join('; ')}` };
  const slot = p.slot > Date.now() ? p.slot : freeSlots(1)[0];
  if (!slot) return { ok: false, error: 'не выбраны дни выхода постов (панель → Канал)' };
  return run("UPDATE tg_posts SET status = 'approved', slot = ? WHERE id = ? AND status = 'pending'", slot, p.id).changes ? { ok: true, slot } : GONE;
}
export function unapprovePost(id) { return run("UPDATE tg_posts SET status = 'pending' WHERE id = ? AND status = 'approved'", Number(id)).changes ? { ok: true } : GONE; }

/** Что сказать владельцу перед черновиком: когда выйдет, чего не хватает, почему нельзя публиковать. */
export function postNotes(p) {
  const c = checkNow(p), lines = [];
  if (c.hard.length) lines.push(`⛔️ Публиковать нельзя:\n${c.hard.map((x) => `• ${x}`).join('\n')}\nНажмите «Изменить» и скажите, как правильно.`);
  if (c.soft.length) lines.push(`⚠️ Проверьте:\n${c.soft.map((x) => `• ${x}`).join('\n')}`);
  if (p.questions.length) lines.push(`❓ Чего не знаю:\n${p.questions.map((x) => `• ${x}`).join('\n')}`);
  if (!p.cover_photo && p.rubric !== 'season' && !c.hard.length) lines.push('🖼 Обложка без фото: проверенных фото подходящего размера у отеля нет.');
  return { text: lines.join('\n\n'), blocked: c.hard.length > 0 };
}

// ---------- кнопки под постом ----------
/** Куда пишут читатели: WhatsApp и Telegram с готовой первой фразой. Слов «забронировать» здесь нет намеренно. */
export function readerButtons(p) {
  const c = channelCfg(), hotels = hotelsOf(p);
  const hello = encodeURIComponent(`Здравствуйте! У меня вопрос ${hotels.length === 1 ? `про отель ${hotels[0].name}` : `по посту «${p.title}»`}`);
  const wa = String(c.whatsapp || '').replace(/\D/g, ''), tg = String(c.telegram || '').trim().replace(/^(?:https?:\/\/)?t\.me\//i, '').replace(/^@/, '');
  return [wa.length >= 10 && { text: 'Спросить в WhatsApp', url: `https://wa.me/${wa}?text=${hello}` }, /^\w{4,}$/.test(tg) && { text: 'Спросить в Telegram', url: `https://t.me/${tg}?text=${hello}` }].filter(Boolean);
}

// ---------- публикация ----------
const TG_FAIL = [[/not enough rights|need administrator|have no rights|CHAT_WRITE_FORBIDDEN/i, 'у бота нет права публиковать в канале. Включите «Публикация сообщений» в правах администратора'], [/chat not found|kicked|not a member/i, 'бот не видит канал: его удалили или канал закрыт']];
/** Выпустить одобренный пост. Второй раз тот же пост не выйдет. */
export async function publishPost(id) {
  const p = getPost(id);
  if (!p || p.status !== 'approved') return { ok: false, error: p?.status === 'published' ? 'этот пост уже в канале' : p?.status === 'publishing' ? 'этот пост уже публикуется, загляните в канал' : p?.status === 'pending' ? 'сначала одобрите пост' : GONE.error };
  if (paused()) return { ok: false, error: 'канал на паузе' };
  if (!channelReady() || !publisher) return { ok: false, error: 'канал ещё не подключён' };
  const back = (error) => { update('tg_posts', p.id, { status: 'pending', error }); return { ok: false, error }; };
  const c = checkNow(p);
  if (c.hard.length) return back(`публиковать нельзя: ${c.hard.join('; ')}`);
  if (!run("UPDATE tg_posts SET status = 'publishing', decided_at = ? WHERE id = ? AND status = 'approved'", Date.now(), p.id).changes) return { ok: false, error: 'этот пост уже публикуется' };
  let messageId;
  try { messageId = await publisher(p); } catch (e) {
    log('Канал: не опубликовалось —', e.message);
    // Telegram попросил подождать: пост точно не вышел, повторим через минуту
    if (e.code === 429) { update('tg_posts', p.id, { status: 'approved' }); return { ok: false, retry: true, error: 'Telegram просит подождать, повторю через минуту' }; }
    // code есть, когда Telegram ответил отказом; нет ответа — пост мог и выйти, поэтому сами не повторяем
    return back(e.code ? TG_FAIL.find(([re]) => re.test(e.message))?.[1] || e.message : 'Telegram не ответил. Загляните в канал: пост мог выйти. Если его там нет, одобрите пост ещё раз');
  }
  const { chatId, username } = channelCfg();
  const link = username ? `https://t.me/${username}/${messageId}` : `https://t.me/c/${String(chatId).replace(/^-100/, '')}/${messageId}`;
  update('tg_posts', p.id, { status: 'published', decided_at: Date.now(), chat_id: String(chatId), message_id: messageId, link, error: '' });
  addEvent('channel_post', null, { post: p.id, rubric: p.rubric, hotels: p.hotelIds });
  return { ok: true, link };
}
/** После внезапной остановки: пост «публикуется» — неизвестно, вышел ли он. Возвращаем владельцу, сами не повторяем. */
export function recoverChannel() {
  for (const { id } of all("SELECT id FROM tg_posts WHERE status = 'publishing'")) {
    const error = 'Вакиль остановился во время публикации. Загляните в канал: пост мог выйти. Если его там нет, одобрите ещё раз';
    update('tg_posts', id, { status: 'pending', error });
    emit({ type: 'failed', post: getPost(id), message: error });
  }
}
let ticking = false;
/** Раз в минуту: выпустить, чему пора; напомнить о неодобренном; в свой день собрать пачку на неделю. */
export async function channelTick(now = Date.now(), { batch = null } = {}) {
  if (ticking) return;
  ticking = true;
  try {
    if (!channelReady() || paused()) return;
    for (const { id, slot } of all("SELECT id, slot FROM tg_posts WHERE status = 'approved' AND slot <= ? ORDER BY slot", now)) {
      if (now - slot > LATE) { update('tg_posts', id, { slot: freeSlots(1, now)[0] || null }); emit({ type: 'moved', post: getPost(id) }); continue; }
      const r = await publishPost(id);
      if (!r.retry) emit({ type: r.ok ? 'published' : 'failed', post: getPost(id), message: r.error || r.link });
    }
    for (const { id } of all("SELECT id FROM tg_posts WHERE status = 'pending' AND reminded = 0 AND slot > ? AND slot < ?", now, now + 5 * HOUR)) { update('tg_posts', id, { reminded: 1 }); emit({ type: 'remind', post: getPost(id) }); }
    const c = channelCfg(), t = new Date(now + MSK), day = t.toISOString().slice(0, 10);
    if (batch && c.autoBatch !== false && t.getUTCDay() === Number(c.batchDay ?? 6) && t.getUTCHours() === Number(c.batchHour ?? 12) && kvGet('channel_batch_day') !== day) { kvSet('channel_batch_day', day); await batch(); }
    // обложки и присланные фото постов, которые не вышли, через месяц не нужны
    for (const p of all("SELECT id, cover, photo FROM tg_posts WHERE status = 'skipped' AND decided_at < ? AND (cover != '' OR photo != '')", now - 30 * DAY)) {
      for (const f of [p.cover, p.photo]) if (f && path.resolve(f).startsWith(path.resolve(dir()))) fs.rmSync(f, { force: true });
      update('tg_posts', p.id, { cover: '', photo: '' });
    }
  } finally { ticking = false; }
}
