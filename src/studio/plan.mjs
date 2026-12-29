// Сценарий ролика: ИИ смотрит материалы (фото и листы кадров из видео), читает задание владельца и пишет сценарий
// по сценам — что показать, что сказать голосом, какой текст на экране; плюс подпись к посту и хэштеги.
// ИИ, как и везде в Вакиле, без инструментов: только смотрит и пишет ответ.
import { config } from '../config.mjs';
import { ask } from '../ai/providers.mjs';
import { hotelsText } from '../knowledge.mjs';
import { stripTags } from './text.mjs';
import { CONTENT_DEFAULTS, VIDEO_DEFAULTS } from './defaults.mjs';

export const MOTION = ['zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'pan_up', 'pan_down', 'none'];
/** Почему ИИ не ответил — словами для владельца. */
export const PLAN_FAIL = { limit: 'кончился лимит подписки ИИ — попробуйте позже', auth: 'ИИ не подключён (Подключения → ИИ)', missing: 'программа ИИ не установлена (Подключения → ИИ)', timeout: 'ИИ долго не отвечал — попробуйте ещё раз' };
export const PLAN_SCHEMA = {
  type: 'object',
  properties: {
    title: { type: 'string', description: 'короткое название ролика для списка (3–6 слов)' },
    idea: { type: 'string', description: '1–2 предложения владельцу: о чём ролик и чем зацепит' },
    hook: { type: 'string', description: 'крупный заголовок на экране в первые 2–3 секунды (до 6 слов) или пусто' },
    scenes: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          asset: { type: 'integer', description: 'номер материала' },
          from: { type: ['number', 'null'], description: 'для видео: с какой секунды брать кусок' },
          to: { type: ['number', 'null'], description: 'для видео: до какой секунды (примерно)' },
          seconds: { type: ['number', 'null'], description: 'длительность сцены без голоса (1–8 с); для сцен с голосом — null' },
          say: { type: 'string', description: 'что говорит голос за кадром в этой сцене; пусто — сцена без голоса' },
          text: { type: ['string', 'null'], description: 'короткая подпись на экране (до 5 слов) или null' },
          motion: { type: 'string', enum: MOTION, description: 'для фото: как движется камера' },
          keep_sound: { type: 'boolean', description: 'оставить живой звук видео (азан, речь, атмосфера)' },
        },
        required: ['asset', 'from', 'to', 'seconds', 'say', 'text', 'motion', 'keep_sound'],
      },
    },
    outro: { type: ['string', 'null'], description: 'короткий призыв на экране в конце (до 6 слов) или null' },
    caption: { type: 'string', description: 'текст поста в Instagram без хэштегов' },
    hashtags: { type: 'array', items: { type: 'string' } },
    cover: { type: 'integer', description: 'номер сцены для обложки, с 0' },
    questions: { type: 'array', items: { type: 'string' }, description: 'чего не хватило (например, цены); ролик всё равно сделай' },
  },
  required: ['title', 'idea', 'hook', 'scenes', 'outro', 'caption', 'hashtags', 'cover', 'questions'],
};

const fmtDur = (s) => `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`;
export function assetLine(a, i) {
  const orient = !a.width ? '' : a.width / a.height < 0.75 ? 'вертикальное' : a.width / a.height > 1.3 ? 'горизонтальное' : 'квадратное';
  const what = a.kind === 'video' ? `видео ${fmtDur(a.duration)}, ${orient}${a.hasAudio ? ', со звуком' : ', без звука'}` : `фото, ${orient}`;
  return `Материал ${i + 1}: ${what}${a.note ? ` — подпись владельца: «${a.note}»` : ''}`;
}

export function buildSystem({ tagsOk }) {
  const cfg = config();
  const c = { ...CONTENT_DEFAULTS, ...(cfg.studio?.content || {}) };
  const v = { ...VIDEO_DEFAULTS, ...(cfg.studio?.video || {}) };
  const tone = cfg.studio?.voice?.tone || '';
  const len = v.length === 'auto' ? 'обычно 20–40 секунд (столько, сколько нужно, чтобы рассказать главное)' : `около ${v.length} секунд`;
  const lang = { ru: 'русском', en: 'английском', ar: 'арабском', tr: 'турецком', kk: 'казахском', uz: 'узбекском' }[c.language] || c.language;
  return `Ты — монтажёр и SMM-специалист Instagram-аккаунта «${cfg.business.name || 'компании'}»${cfg.business.about ? ` (${cfg.business.about})` : ''}.
${c.about ? `Об аккаунте: ${c.about}\n` : ''}Ты делаешь вертикальные ролики Reels 9:16 из материалов владельца: пишешь сценарий по сценам, а программа сама монтирует, озвучивает и делает субтитры.

КАК УСТРОЕН СЦЕНАРИЙ
- Сцена = один кусок видео или одно фото. «say» — что говорит голос за кадром, пока идёт сцена (1–2 коротких предложения). Сцена длится, пока звучит её фраза.
- Сцена без голоса (say = "") — красивая пауза: укажи seconds (1–8).
- Видео: по листу кадров (6 кадров с временем) выбери самые красивые и живые моменты: from — с какой секунды брать. Не бери тёмные, смазанные, дрожащие кадры.
- Фото: выбери движение камеры (motion): приблизить, отдалить, проехать влево/вправо/вверх/вниз. Чередуй, чтобы не было однообразно.
- keep_sound = true только если в видео важен живой звук (азан, речь, шум Харама); иначе false.
- text — короткая подпись на экране с фактом (расстояние, звёзды, цена, вид) или null. Не дублируй текст голоса.
- hook — крупный заголовок в первые секунды: вопрос или обещание, до 6 слов.
- Используй большинство подходящих материалов, каждый — обычно один раз. Порядок — как интереснее рассказать.
- Длина ролика ${len}. Темп речи ~2,3 слова в секунду — посчитай слова.

ТЕКСТ ГОЛОСА
- Язык: на ${lang}. Стиль: ${c.style}
- Как звучит голос: ${tone || 'естественно и тепло'}. Пиши так, чтобы это было приятно произносить вслух: короткие фразы, без скобок, сокращений и списков. Числа пиши так, как их говорят («пятьдесят метров», «от тысячи четырёхсот пятидесяти риалов»).
${tagsOk ? '- Можно ставить теги интонации на английском в квадратных скобках перед фразой: [warmly] [excited] [calm] [curious] [whispers] [sighs] [pause] [short pause] — не чаще одного на 1–2 предложения. Они не читаются вслух.' : '- Не используй квадратные скобки.'}
- Последняя фраза — призыв: ${c.cta}

ФАКТЫ
- Цены, расстояния, звёзды, условия — только из задания владельца, подписей к материалам${c.prices ? ' и карточек отелей ниже (цены — только если дата актуальности не прошла)' : ''}. Ничего не придумывай. Если важного факта нет — сделай ролик без него и спроси в questions.
- ${c.rules}

ПОСТ
- caption — текст поста: 2–5 коротких абзацев, эмодзи умеренно, в конце призыв (${c.cta}). Без хэштегов.
- hashtags — 6–12 штук: обязательно ${c.hashtags || 'по теме'} и ещё по теме ролика.
- cover — номер сцены (с 0) с самым красивым кадром для обложки.

${c.prices ? `КАРТОЧКИ ОТЕЛЕЙ\n${hotelsText({ pricing: cfg.behavior?.pricing || 'list' })}\n` : ''}`;
}

/** Лучшие и слабые прошлые ролики — чтобы ИИ учился на том, что заходит. */
export function pastResults(rows) {
  const withViews = rows.filter((r) => r.insights?.views || r.insights?.reach);
  if (withViews.length < 3) return '';
  const score = (r) => Number(r.insights.views || r.insights.reach || 0);
  const sorted = [...withViews].sort((a, b) => score(b) - score(a));
  const line = (r) => `«${r.title}» — заголовок «${r.hook || '—'}», ${r.duration ? Math.round(r.duration) + ' с' : ''}, просмотров ${score(r)}${r.insights.saved ? `, сохранений ${r.insights.saved}` : ''}`;
  return `\n\nЧТО ЗАХОДИТ В ЭТОМ АККАУНТЕ (прошлые ролики)\nЛучшие:\n${sorted.slice(0, 3).map(line).join('\n')}\nСлабее:\n${sorted.slice(-2).map(line).join('\n')}\nДелай больше похожего на лучшие.`;
}

/**
 * @param {{prompt:string, notes:string[], assets:object[], images:{path:string,mime:string}[], previous?:object, feedback?:string, past?:string, tagsOk:boolean}} o
 */
export async function writePlan(o) {
  const parts = [];
  parts.push(`ЗАДАНИЕ ВЛАДЕЛЬЦА:\n${[o.prompt, ...(o.notes || [])].filter(Boolean).join('\n') || '(без задания — сделай красивый ролик по материалам)'}`);
  parts.push(`МАТЕРИАЛЫ (картинки идут в том же порядке):\n${o.assets.map(assetLine).join('\n')}`);
  if (o.previous) {
    parts.push(`ПРОШЛАЯ ВЕРСИЯ СЦЕНАРИЯ:\n${JSON.stringify({ hook: o.previous.hook, scenes: o.previous.scenes, outro: o.previous.outro, caption: o.previous.caption, hashtags: o.previous.hashtags })}`);
    parts.push(`ВЛАДЕЛЕЦ ПРОСИТ ИЗМЕНИТЬ:\n${o.feedback}\n\nВерни полный новый сценарий с этими изменениями; остальное, что не просили менять, оставь как было.`);
  }
  const r = await ask({ purpose: 'studio', system: buildSystem({ tagsOk: o.tagsOk }) + (o.past || ''), prompt: parts.join('\n\n'), schema: PLAN_SCHEMA, images: o.images, smart: true, timeoutMs: 600000, maxTokens: 8000 });
  if (!r.ok) {
    const e = new Error(PLAN_FAIL[r.code] || `ИИ: ${r.message}`);
    e.code = r.code; throw e;
  }
  return normalizePlan(r.data, o.assets.length, o.tagsOk);
}

/** Проверить и подчистить ответ ИИ: номера материалов, числа, длина текстов. */
export function normalizePlan(p, assetCount, tagsOk = true) {
  if (!p || !Array.isArray(p.scenes)) throw new Error('ИИ вернул сценарий без сцен');
  const num = (x) => (x === null || x === undefined || x === '' || !Number.isFinite(Number(x)) ? null : Number(x));
  const scenes = p.scenes.map((s) => ({
    asset: Math.round(Number(s.asset)),
    from: num(s.from) == null ? null : Math.max(0, num(s.from)),
    to: num(s.to),
    seconds: num(s.seconds) == null ? null : Math.max(1, Math.min(8, num(s.seconds))),
    say: String(s.say || '').replace(/\s+/g, ' ').trim().slice(0, 600),
    text: s.text ? String(s.text).trim().slice(0, 60) : null,
    motion: MOTION.includes(s.motion) ? s.motion : 'zoom_in',
    keep_sound: !!s.keep_sound,
  })).filter((s) => s.asset >= 1 && s.asset <= assetCount).slice(0, 40);
  if (!tagsOk) for (const s of scenes) s.say = stripTags(s.say);
  if (!scenes.length) throw new Error('в сценарии нет сцен с вашими материалами');
  const tags = (Array.isArray(p.hashtags) ? p.hashtags : String(p.hashtags || '').split(/[\s,]+/))
    .map((h) => '#' + String(h).replace(/^#+/, '').replace(/[^\p{L}\p{N}_]/gu, '')).filter((h) => h.length > 2);
  return {
    title: String(p.title || 'Ролик').trim().slice(0, 80),
    idea: String(p.idea || '').trim().slice(0, 400),
    hook: String(p.hook || '').trim().slice(0, 60),
    scenes,
    outro: p.outro ? String(p.outro).trim().slice(0, 60) : null,
    caption: String(p.caption || '').trim().slice(0, 1900),
    hashtags: [...new Set(tags)].slice(0, 20),
    cover: Math.max(0, Math.min(scenes.length - 1, Math.round(Number(p.cover) || 0))),
    questions: (Array.isArray(p.questions) ? p.questions : []).map(String).filter(Boolean).slice(0, 5),
  };
}

/** Подпись к посту целиком: текст + хэштеги (Instagram: до 2200 знаков и 30 хэштегов). */
export function fullCaption(caption, hashtags = []) {
  const tags = hashtags.slice(0, 30).join(' ');
  return `${String(caption || '').trim()}${tags ? `\n\n${tags}` : ''}`.slice(0, 2200);
}
