// Текст озвучки и субтитры.
//  • prepareSpeech — сценарий (части по сценам) → текст для сервиса озвучки: теги интонации [warmly], паузы,
//    словарь произношения («Swissôtel = Свиссотель»). Субтитры при этом показывают слова как написано.
//  • wordTimes — когда звучит каждое слово: по меткам времени от сервиса озвучки, а если их нет — по паузам в речи.
//  • buildAss — файл субтитров ASS: крупные слова по 2–4 штуки, текущее слово подсвечено, заголовок, подписи, концовка.

import { SUB_DEFAULTS } from './defaults.mjs';
import { chunkWords } from '../../web/reelmath.mjs';
export { SUB_DEFAULTS, chunkWords };

const TAG_RE = /\[([^\[\]\n]{1,40})\]/g;
const PAUSE = { pause: 0.6, 'short pause': 0.35, 'long pause': 1.1, 'пауза': 0.6 };
const isPauseTag = (t) => PAUSE[String(t).trim().toLowerCase()] !== undefined;
const WORD_CH = /[\p{L}\p{N}]/u;

/** «Swissôtel = Свиссотель» по строкам → [{from, to}]. */
export function parseDictionary(text) {
  return String(text || '').split('\n').map((l) => l.split(/\s*(?:=|→|->)\s*/)).filter((p) => p.length === 2 && p[0].trim() && p[1].trim())
    .map(([from, to]) => ({ from: from.trim(), to: to.trim() }));
}
const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** Убрать теги интонации — для показа и подписи. */
export function stripTags(s) { return String(s || '').replace(TAG_RE, ' ').replace(/[ \t]+/g, ' ').replace(/ +([,.!?…:;])/g, '$1').trim(); }

/**
 * @param {string[]} parts текст по сценам
 * @param {{tags?:'keep'|'break'|'say'|'angle'|'drop', dict?:{from:string,to:string}[]}} o
 *   keep — оставить теги (ElevenLabs v3/v4 понимают их); break — паузы как <break time>, остальные теги убрать (ElevenLabs v2);
 *   angle — паузы как <short pause> (Gemini); say — паузы командой [[slnc]] (голос Mac); drop — паузы многоточием, теги убрать (OpenAI и др.)
 * @returns {{ttsText:string, words:{text:string, part:number, a:number, b:number}[]}} a..b — позиция слова в ttsText
 */
export function prepareSpeech(parts, { tags = 'drop', dict = [] } = {}) {
  let tts = '';
  const words = [];
  // добавить кусок без двойных пробелов; возвращает, с какой позиции он лёг и сколько пробелов срезано в начале
  const append = (str) => {
    let cut = 0;
    if (!tts || tts.endsWith(' ')) { const m = /^ +/.exec(str); if (m) { cut = m[0].length; str = str.slice(cut); } }
    const base = tts.length;
    tts += str;
    return { base, cut };
  };
  const dictRes = dict.filter((d) => d.from).map((d) => ({ re: new RegExp(`(?<![\\p{L}\\p{N}])${escRe(d.from)}(?![\\p{L}\\p{N}])`, 'giu'), to: d.to }));
  const pushText = (text, part) => {
    // заменяем слова по словарю, запоминая, какой кусок ttsText принадлежит какому написанному слову
    let marks = [];
    for (const { re, to } of dictRes) {
      re.lastIndex = 0; let m;
      while ((m = re.exec(text))) { const st = m.index, en = st + m[0].length; if (!marks.some((x) => st < x.end && en > x.start)) marks.push({ start: st, end: en, to }); }
    }
    marks = marks.sort((x, y) => x.start - y.start);
    const spans = [];
    let pos = 0;
    for (const mk of marks) { if (mk.start > pos) spans.push({ orig: text.slice(pos, mk.start) }); spans.push({ orig: text.slice(mk.start, mk.end), to: mk.to }); pos = mk.end; }
    if (pos < text.length) spans.push({ orig: text.slice(pos) });
    for (const sp of spans) {
      if (sp.to === undefined) {
        const { base, cut } = append(sp.orig);
        const re = /\S+/g; let m;
        while ((m = re.exec(sp.orig))) { if (m.index < cut) continue; words.push({ text: m[0], part, a: base + m.index - cut, b: base + m.index - cut + m[0].length }); }
      } else {
        const { base } = append(sp.to);
        const len = sp.to.length;
        const ws = sp.orig.split(/\s+/).filter(Boolean);
        const total = ws.reduce((x, w) => x + w.length, 0) || 1;
        let acc = 0;
        for (const w of ws) { const a = base + Math.round((acc / total) * len); acc += w.length; words.push({ text: w, part, a, b: Math.max(a + 1, base + Math.round((acc / total) * len)) }); }
      }
    }
  };
  parts.forEach((raw, part) => {
    const s = String(raw || '').replace(/\s+/g, ' ').trim();
    if (!s) return;
    append(' ');
    let last = 0; TAG_RE.lastIndex = 0; let m;
    while ((m = TAG_RE.exec(s))) {
      if (m.index > last) pushText(s.slice(last, m.index), part);
      const tag = m[1].trim();
      if (tags === 'keep') append(m[0]);
      else if (isPauseTag(tag)) {
        const sec = PAUSE[tag.toLowerCase()];
        append(tags === 'break' ? ` <break time="${sec}s" /> ` : tags === 'say' ? ` [[slnc ${Math.round(sec * 1000)}]] ` : tags === 'angle' ? (sec > 1 ? ' <long pause> ' : ' <short pause> ') : ' … ');
      }
      last = m.index + m[0].length;
    }
    if (last < s.length) pushText(s.slice(last), part);
  });
  // знаки препинания без слова («.» после замены по словарю, «—») приклеиваем к предыдущему слову
  const merged = [];
  for (const w of words) {
    const prev = merged[merged.length - 1];
    if (!WORD_CH.test(w.text) && prev && prev.part === w.part) { prev.text += (/^[.,!?…:;»)"']/.test(w.text) ? '' : ' ') + w.text; prev.b = w.b; continue; }
    merged.push(w);
  }
  return { ttsText: tts.replace(/ +$/, ''), words: merged };
}

/**
 * Время каждого символа ttsText по меткам сервиса (characters/start/end). Символы, которых нет в метках, — по соседям.
 * @returns {{start:Float64Array, end:Float64Array}}
 */
export function mapAlignment(ttsText, chars, starts, ends) {
  const n = ttsText.length;
  const st = new Float64Array(n).fill(NaN), en = new Float64Array(n).fill(NaN);
  let j = 0;
  for (let i = 0; i < n && j < chars.length; i++) {
    if (chars[j] === ttsText[i]) { st[i] = starts[j]; en[i] = ends[j]; j++; continue; }
    let k = -1;
    for (let d = 1; d <= 8 && j + d < chars.length; d++) if (chars[j + d] === ttsText[i]) { k = j + d; break; }
    if (k >= 0) { j = k; st[i] = starts[j]; en[i] = ends[j]; j++; }
  }
  fill(st); fill(en);
  return { start: st, end: en };
}
function fill(arr) {
  const n = arr.length;
  let prev = -1;
  for (let i = 0; i < n; i++) {
    if (!Number.isNaN(arr[i])) {
      if (prev < i - 1) { const a = prev >= 0 ? arr[prev] : arr[i]; for (let k = prev + 1; k < i; k++) arr[k] = a + ((arr[i] - a) * (k - prev)) / (i - prev); }
      prev = i;
    }
  }
  if (prev < 0) return;
  for (let k = prev + 1; k < n; k++) arr[k] = arr[prev];
}

/** Сколько «звучит» знак: цифры и сокращения из заглавных читаются дольше, чем пишутся. */
function soundOf(text, i) {
  const c = text[i];
  if (/\d/.test(c)) return 4.5;
  if (/[A-Z]/.test(c) && /[A-Z]/.test(text[i - 1] || text[i + 1] || '')) return 3;
  return WORD_CH.test(c) ? 1 : c === ' ' ? 0.5 : 0;
}
/**
 * Время по паузам в речи, когда узнать точное не вышло: знаки препинания ставим на настоящие паузы так, чтобы темп речи
 * между ними был ровным, а слова внутри фразы делим по длине.
 */
export function estimateAlignment(ttsText, duration, silences = []) {
  const n = ttsText.length, weight = new Float64Array(n);
  for (let i = 0; i < n; i++) weight[i] = soundOf(ttsText, i);
  // теги и команды пауз внутри текста не звучат, но пауза на их месте есть
  const marks = new Map();
  for (const m of ttsText.matchAll(/<break time="([\d.]+)s" \/>|\[\[slnc (\d+)\]\]|<(short|long) pause>|\[[^\]]+\]/g)) { for (let i = m.index; i < m.index + m[0].length; i++) weight[i] = 0; if (m[1] || m[2] || m[3]) marks.set(m.index, 2); }
  const cum = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) cum[i + 1] = cum[i] + weight[i];
  const W = cum[n] || 1, lead = silences.find((s) => s[0] <= 0.05), tail = silences.find((s) => s[1] >= duration - 0.05);
  const s0 = lead ? Math.min(lead[1], duration * 0.3) : 0.05, s1 = tail ? Math.max(tail[0], s0 + 0.5) : Math.max(s0 + 0.5, duration - 0.05);
  const gaps = silences.filter((s) => s[0] > s0 + 0.1 && s[1] < s1 - 0.1), spots = [];
  for (let i = 0; i < n; i++) {
    const c = ttsText[i], strong = marks.get(i) || (/[.!?…]/.test(c) && !/\d/.test(ttsText[i + 1] || '') ? 2 : /[,;:—–]/.test(c) && !/\d/.test(ttsText[i + 1] || '') ? 1 : 0);
    if (strong) { if (spots.at(-1)?.w === cum[i + 1]) spots.at(-1).strong = Math.max(spots.at(-1).strong, strong); else if (cum[i + 1] > 0 && cum[i + 1] < W) spots.push({ w: cum[i + 1], strong }); }
  }
  // темп: время без пауз на единицу веса
  const talk = Math.max(0.5, s1 - s0 - gaps.reduce((x, g) => x + g[1] - g[0], 0)), rate = talk / W;
  // лучший путь по парам «знак — пауза»: штраф за неровный темп, за конец предложения без паузы и за длинную паузу не на знаке
  const S = [{ w: 0, strong: 0 }, ...spots, { w: W, strong: 0 }], G = [[s0, s0], ...gaps, [s1, s1]], skipS = [0], skipG = [0];
  S.forEach((s) => skipS.push(skipS.at(-1) + (s.strong === 2 ? 1.6 : s.strong ? 0.15 : 0)));
  G.forEach((g) => skipG.push(skipG.at(-1) + Math.max(0, g[1] - g[0] - 0.1) * 4));
  const cost = S.map(() => new Float64Array(G.length).fill(Infinity)), from = S.map(() => new Array(G.length).fill(null));
  cost[0][0] = 0;
  for (let i = 1; i < S.length; i++) for (let j = 1; j < G.length; j++) {
    if ((i === S.length - 1) !== (j === G.length - 1)) continue;
    for (let a = i - 1; a >= 0 && a >= i - 30; a--) for (let b = j - 1; b >= 0 && b >= j - 30; b--) {
      if (cost[a][b] === Infinity) continue;
      let quiet = 0; for (let g = b + 1; g < j; g++) quiet += G[g][1] - G[g][0];
      const real = G[j][0] - G[b][1] - quiet, want = (S[i].w - S[a].w) * rate;
      if (real <= 0) continue;
      const c = cost[a][b] + ((real - want) ** 2) / (0.06 * want + 0.02) + skipS[i] - skipS[a + 1] + skipG[j] - skipG[b + 1];
      if (c < cost[i][j]) { cost[i][j] = c; from[i][j] = [a, b]; }
    }
  }
  const anchors = [];
  for (let at = [S.length - 1, G.length - 1]; at; at = from[at[0]][at[1]]) { const [i, j] = at; if (i && i < S.length - 1) anchors.unshift([S[i].w, G[j][0]], [S[i].w + 1e-6, G[j][1]]); else anchors[i ? 'push' : 'unshift']([S[i].w, i ? s1 : s0]); }
  if (anchors.length < 2) anchors.splice(0, anchors.length, [0, s0], [W, s1]);
  const at = (w) => {
    for (let k = 1; k < anchors.length; k++) { const [w0, t0] = anchors[k - 1], [w1, t1] = anchors[k]; if (w <= w1) return w1 === w0 ? t1 : t0 + ((t1 - t0) * Math.max(0, w - w0)) / (w1 - w0); }
    return s1;
  };
  const start = new Float64Array(n), end = new Float64Array(n);
  for (let i = 0; i < n; i++) { start[i] = at(cum[i] + 2e-6); end[i] = at(cum[i + 1]); }
  return { start, end };
}

/** Время слов: [{text, part, start, end}]. */
export function wordTimes(words, align) {
  const n = align.start.length;
  return words.map((w) => {
    const a = Math.max(0, Math.min(n - 1, w.a)), b = Math.max(a, Math.min(n - 1, w.b - 1));
    return { text: w.text, part: w.part, start: align.start[a], end: Math.max(align.end[b], align.start[a] + 0.05) };
  });
}

// ======================= субтитры ASS =======================
/** '#RRGGBB' → ASS-цвет &HAABBGGRR (альфа: 0 — непрозрачно, 255 — прозрачно). */
export function assColor(hex, alpha = 0) {
  const m = /^#?([0-9a-f]{6})$/i.exec(String(hex || '').trim());
  const h = m ? m[1] : 'FFFFFF';
  const a = Math.max(0, Math.min(255, Math.round(alpha))).toString(16).padStart(2, '0');
  return `&H${a}${h.slice(4, 6)}${h.slice(2, 4)}${h.slice(0, 2)}`.toUpperCase();
}
export const assTime = (t) => {
  const cs = Math.max(0, Math.round(t * 100));
  const h = Math.floor(cs / 360000), m = Math.floor((cs % 360000) / 6000), s = Math.floor((cs % 6000) / 100), c = cs % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
};
// libass не умеет экранировать фигурные скобки — меняем на похожие; эмодзи шрифт не покажет — убираем
const EMOJI = /[\p{Extended_Pictographic}\u{1F1E6}-\u{1F1FF}\u{FE0F}\u{200D}]/gu;
export const assText = (s) => String(s || '').replace(EMOJI, '').replace(/\\/g, '/').replace(/\{/g, '(').replace(/\}/g, ')').replace(/\r?\n/g, '\\N').replace(/ {2,}/g, ' ').trim();

/**
 * @param {{W:number, H:number, words:{text,start,end,part}[], style:object, hook?:{text,start,end}, captions?:{text,start,end}[], outro?:{text,start,end},
 *   extra?:{styles:string[], events:string[]}}} o  extra — готовые надписи со своими стилями (вид роликов канала)
 */
export function buildAss({ W = 1080, H = 1920, words = [], style = {}, hook = null, captions = [], outro = null, extra = null }) {
  const s = { ...SUB_DEFAULTS, ...style };
  const k = W / 1080;
  const fs = Math.round(Number(s.size || 76) * k);
  const ow = Math.max(0, Number(s.outlineWidth ?? 6)) * k;
  const align = s.position === 'top' ? 8 : s.position === 'middle' ? 5 : 2;
  const marginV = Math.round(H * (Math.max(0, Math.min(60, Number(s.margin ?? 24))) / 100));
  const boxed = s.preset === 'box';
  const upper = (t) => (s.uppercase ? t.toLocaleUpperCase('ru-RU') : t);
  const font = String(s.font || 'Montserrat ExtraBold').replace(/,/g, ' ');
  const lines = [
    '[Script Info]', 'ScriptType: v4.00+', `PlayResX: ${W}`, `PlayResY: ${H}`, 'WrapStyle: 0', 'ScaledBorderAndShadow: yes', 'YCbCr Matrix: TV.709', '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    // Sub: обычные субтитры. Для караоке: Primary — уже сказано (подсветка), Secondary — ещё нет
    `Style: Sub,${font},${fs},${assColor(s.preset === 'karaoke' ? s.highlight : s.color)},${assColor(s.color)},${assColor(boxed ? s.boxColor : s.outline, boxed ? 70 : 0)},${assColor(s.outline, 120)},0,0,0,0,100,100,0,0,${boxed ? 3 : 1},${boxed ? Math.round(14 * k) : ow.toFixed(1)},${boxed ? 0 : (Number(s.shadow ?? 2) * k).toFixed(1)},${align},${Math.round(70 * k)},${Math.round(70 * k)},${marginV},1`,
    `Style: Hook,${font},${Math.round(fs * 1.08)},${assColor(s.hookColor)},${assColor(s.hookColor)},${assColor(s.hookBox, 20)},${assColor('#000000', 140)},0,0,0,0,100,100,0,0,3,${Math.round(18 * k)},0,8,${Math.round(60 * k)},${Math.round(60 * k)},${Math.round(H * 0.11)},1`,
    `Style: Caption,${font},${Math.round(fs * 0.8)},${assColor('#FFFFFF')},${assColor('#FFFFFF')},${assColor('#000000', 90)},${assColor('#000000', 160)},0,0,0,0,100,100,0,0,3,${Math.round(14 * k)},0,8,${Math.round(60 * k)},${Math.round(60 * k)},${Math.round(H * 0.2)},1`,
    `Style: Outro,${font},${Math.round(fs * 1.0)},${assColor('#FFFFFF')},${assColor('#FFFFFF')},${assColor(s.hookBox, 20)},${assColor('#000000', 140)},0,0,0,0,100,100,0,0,3,${Math.round(20 * k)},0,5,${Math.round(80 * k)},${Math.round(80 * k)},0,1`,
    ...(extra?.styles || []),
    '', '[Events]', 'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text', ...(extra?.events || []),
  ];
  const ev = (layer, a, b, st, text) => { if (b - a > 0.04 && text) lines.push(`Dialogue: ${layer},${assTime(a)},${assTime(b)},${st},,0,0,0,,${text}`); };
  const wrapHook = (t) => {
    // длинный заголовок — в две строки по середине
    const ws = t.split(' ');
    if (t.length <= 20 || ws.length < 3) return t;
    let best = 1, bd = Infinity;
    for (let i = 1; i < ws.length; i++) { const d = Math.abs(ws.slice(0, i).join(' ').length - ws.slice(i).join(' ').length); if (d < bd) { bd = d; best = i; } }
    return ws.slice(0, best).join(' ') + '\\N' + ws.slice(best).join(' ');
  };
  if (hook?.text) ev(2, hook.start, hook.end, 'Hook', `{\\fad(150,250)}${wrapHook(assText(upper(hook.text)))}`);
  for (const c of captions) if (c.text) ev(1, c.start, c.end, 'Caption', `{\\fad(200,200)}${wrapHook(assText(c.text))}`);
  if (outro?.text) ev(2, outro.start, outro.end, 'Outro', `{\\fad(250,0)}${assText(outro.text).replace(/ \| /g, '\\N')}`);
  if (s.enabled !== false && words.length) {
    const perLine = s.preset === 'plain' || s.preset === 'box' ? Math.max(4, Number(s.perLine || 3) + 3) : Math.max(1, Number(s.perLine || 3));
    const maxChars = Number(s.maxChars) || (s.preset === 'plain' || s.preset === 'box' ? 34 : Math.max(10, Math.round(18 * (76 / Math.max(40, fs / k)))));
    const chunks = chunkWords(words.map((w) => ({ ...w, text: assText(w.text) })).filter((w) => w.text), { perLine, maxChars });
    const hi = assColor(s.highlight);
    chunks.forEach((ch, ci) => {
      const next = chunks[ci + 1];
      const a = ch[0].start;
      let b = ch[ch.length - 1].end + 0.15;
      if (next) b = next[0].start - b < 0.35 ? next[0].start : Math.min(b, next[0].start);
      const txt = ch.map((w) => upper(w.text));
      if (s.preset === 'highlight') {
        ch.forEach((w, i) => {
          const wa = i === 0 ? a : w.start;
          const wb = i < ch.length - 1 ? ch[i + 1].start : b;
          const pop = i === 0 ? '{\\fscx92\\fscy92\\t(0,90,\\fscx100\\fscy100)}' : '';
          ev(0, wa, wb, 'Sub', pop + txt.map((t, j) => (j === i ? `{\\c${hi}}${t}{\\c${assColor(s.color)}}` : t)).join(' '));
        });
      } else if (s.preset === 'karaoke') {
        ev(0, a, b, 'Sub', ch.map((w, i) => `{\\kf${Math.max(1, Math.round(((i < ch.length - 1 ? ch[i + 1].start : w.end) - (i === 0 ? a : w.start)) * 100))}}${txt[i]}`).join(' '));
      } else {
        ev(0, a, b, 'Sub', `{\\fad(80,60)}${txt.join(' ')}`);
      }
    });
  }
  return lines.join('\n') + '\n';
}
