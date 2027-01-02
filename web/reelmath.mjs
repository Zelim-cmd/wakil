// Счёт ролика: когда какой кадр, какой кусок голоса под ним звучит, как кадр лежит на экране.
// Один и тот же файл работает на сервере (монтаж) и в панели (редактор): что видно в редакторе, то и соберётся.
// Поэтому здесь нет ни файлов, ни сети, ни библиотек.

// ======================= переходы =======================
/** id — так переход хранится в сценарии, ff — как он называется у ffmpeg (xfade). */
export const TRANSITIONS = [
  { id: 'cut', name: 'Без перехода', about: 'кадры сменяются сразу' },
  { id: 'fade', name: 'Плавно', ff: 'fade', about: 'один кадр тает в другой' },
  { id: 'black', name: 'Через тёмное', ff: 'fadeblack', about: 'хорош, когда меняется тема' },
  { id: 'white', name: 'Вспышка', ff: 'fadewhite', about: 'через белый свет' },
  { id: 'blur', name: 'Размытие', ff: 'hblur', about: 'кадр смазывается и собирается новым' },
  { id: 'zoom', name: 'Приближение', ff: 'zoomin', about: 'влетаем в следующий кадр' },
  { id: 'slide', name: 'Сдвиг влево', ff: 'slideleft', about: 'новый кадр приезжает справа' },
  { id: 'slideright', name: 'Сдвиг вправо', ff: 'slideright', about: 'новый кадр приезжает слева' },
  { id: 'slideup', name: 'Сдвиг вверх', ff: 'slideup', about: 'новый кадр приезжает снизу' },
  { id: 'slidedown', name: 'Сдвиг вниз', ff: 'slidedown', about: 'новый кадр приезжает сверху' },
  { id: 'wipe', name: 'Шторка', ff: 'wipeleft', about: 'новый кадр открывается справа налево' },
  { id: 'soft', name: 'Мягкая шторка', ff: 'smoothleft', about: 'то же, но край размыт' },
  { id: 'doors', name: 'Двери', ff: 'vertopen', about: 'раскрывается от середины в стороны' },
  { id: 'circle', name: 'Круг', ff: 'circleopen', about: 'новый кадр раскрывается из центра' },
  { id: 'diag', name: 'Наискосок', ff: 'diagtl', about: 'мягкая граница идёт от угла к углу' },
  { id: 'dissolve', name: 'Растворение', ff: 'dissolve', about: 'кадр рассыпается на точки' },
  { id: 'pixel', name: 'Пиксели', ff: 'pixelize', about: 'крупные квадраты, заметный эффект' },
];
const BY_ID = new Map(TRANSITIONS.map((t) => [t.id, t]));
export const transitionOf = (id) => BY_ID.get(id) || null;
export const MAX_TRANS = 1.5, MIN_TRANS = 0.15, MAX_HOLD = 6;
const MIX = ['fade', 'slide', 'zoom', 'wipe', 'dissolve'];
/**
 * Переходы на стыках: joins[k] — как сцена k приходит после сцены k-1 (у первой перехода нет).
 * enter сцены важнее общей настройки ролика. Переход не длиннее соседних кадров: иначе от короткого кадра ничего не останется.
 * @returns {{kind:string, sec:number}[]}
 */
export function joinsOf(scenes, durs, { transition = 'fade', transitionSec = 0.35 } = {}) {
  return scenes.map((s, k) => {
    if (!k) return { kind: 'cut', sec: 0 };
    const own = s.enter && transitionOf(s.enter.kind) ? s.enter : null, kind = own ? own.kind : transition === 'mix' ? MIX[(k - 1) % MIX.length] : transitionOf(transition) ? transition : 'fade';
    const want = Math.max(MIN_TRANS, Math.min(MAX_TRANS, Number(own?.sec) || Math.min(0.8, Number(transitionSec) || 0.35))), sec = Math.min(want, 0.9 * Math.min(durs[k - 1], durs[k]));
    return kind === 'cut' ? { kind, sec: 0 } : { kind, sec };
  });
}

// ======================= время =======================
const num = (x, d) => (x === null || x === undefined || x === '' || !Number.isFinite(Number(x)) ? d : Number(x));
export const holdOf = (s) => Math.max(0, Math.min(MAX_HOLD, num(s?.hold, 0)));
/**
 * Раскладка по времени: сцена длится, пока звучит её фраза, и ещё hold секунд; сцены без слов — заданное число секунд.
 * @param {{asset:number, say?:string, seconds?:number|null, hold?:number}[]} scenes
 * @param {{text,part,start,end}[]} words время слов в файле озвучки (part = номер сцены)
 * @returns {{scenes:{i:number, start:number, dur:number, voice:null|{from:number,to:number}}[], total:number, words:{text,part,start,end}[]}}
 */
export function buildTimeline(scenes, words, voiceDuration, { lead = 0.18, tail = 0.45, minScene = 1.2, silentScene = 2.5, outroSec = 0 } = {}) {
  const byPart = scenes.map((_, i) => words.filter((w) => w.part === i));
  const voiced = byPart.map((ws) => ws.length > 0);
  const out = [];
  let t = 0;
  for (let i = 0; i < scenes.length; i++) {
    const ws = byPart[i];
    let voice = null, dur;
    if (ws.length) {
      const prevVoiced = i > 0 && voiced[i - 1], nextVoiced = i < scenes.length - 1 && voiced[i + 1];
      const from = prevVoiced ? (byPart[i - 1].at(-1).end + ws[0].start) / 2 : Math.max(0, ws[0].start - lead);
      const to = nextVoiced ? (ws.at(-1).end + byPart[i + 1][0].start) / 2 : Math.min(voiceDuration, ws.at(-1).end + tail);
      voice = { from, to };
      dur = to - from;
      // посреди фразы тишину не вставляем, даже если слово под кадром короткое: диктор запнулся бы на ровном месте
      if (!nextVoiced || byPart[i + 1][0].start - ws.at(-1).end > 0.12) dur = Math.max(minScene, dur);
      dur = Math.max(0.4, dur) + holdOf(scenes[i]);
    } else dur = Math.max(0.5, Math.min(20, num(scenes[i].seconds, 0) || silentScene));
    out.push({ i, start: t, dur, voice });
    t += dur;
  }
  if (outroSec > 0 && out.length) { out.at(-1).dur += outroSec; t += outroSec; }
  // время слов — уже по ролику
  const tw = [];
  for (const sc of out) {
    if (!sc.voice) continue;
    for (const w of byPart[sc.i]) tw.push({ ...w, start: sc.start + w.start - sc.voice.from, end: sc.start + w.end - sc.voice.from });
  }
  return { scenes: out, total: t, words: tw };
}

// ======================= записанный голос =======================
export const bare = (s) => String(s || '').toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}\p{N}]+/gu, '');
const TAG = /\[[^\[\]\n]{1,40}\]/g;
/** Слова фразы без пометок интонации и отдельных знаков. */
export const wordsOf = (say) => String(say || '').replace(TAG, ' ').split(/\s+/).filter((w) => bare(w));
/** Сколько примерно звучит фраза, пока её не озвучили. */
export const guessSeconds = (say) => wordsOf(say).reduce((s, w) => s + 0.16 + 0.062 * (/\d/.test(w) ? w.length * 4.5 : w.length), 0) + 0.2;

/** Фраза по кускам до знака препинания: из записи можно вырезать середину, но не полслова. */
const unitsOf = (say) => { const out = [[]]; for (const w of String(say || '').replace(TAG, ' ').split(/\s+/).filter(Boolean)) { out.at(-1).push(w); if (/[.,!?…:;][»")]*$/u.test(w)) out.push([]); } return out.map((u) => u.map(bare).filter(Boolean)).filter((u) => u.length); };
/**
 * Найти фразы в уже записанном голосе: фраза — это слова подряд. Так кадры можно менять местами, делить и склеивать,
 * а диктора второй раз не тратить. bank — записи, свежие первыми: { words: [{text,start,end}], duration }.
 * @returns {({e:number, a:number, b:number}[]|null|undefined)[]} по сцене: куски записей, слова с a до b; null — такой записи нет; undefined — сцена без слов
 */
export function findVoice(bank, says) {
  // у записи считаем только слова: отдельные знаки пропускаем, но помним настоящее место
  const all = bank.map((e) => e.words.map((w, i) => ({ t: bare(w.text), i })).filter((w) => w.t));
  let last = null;
  const locate = (want) => {
    for (let e = 0; e < all.length; e++) {
      const list = all[e], found = [];
      for (let k = 0; k + want.length <= list.length; k++) if (want.every((w, j) => w === list[k + j].t)) found.push(k);
      if (!found.length) continue;
      // одна и та же фраза встречается дважды: берём ту, что идёт следом за прошлой сценой
      const k = found.find((x) => last?.e === e && x === last.k) ?? found.find((x) => last?.e === e && x > last.k) ?? found[0];
      return { e, a: list[k].i, b: list[k + want.length - 1].i + 1, k: k + want.length };
    }
    return null;
  };
  return says.map((say) => {
    const units = unitsOf(say), runs = [], before = last;
    if (!units.length) return undefined;
    for (let at = 0; at < units.length;) {
      let hit = null, end = units.length;
      for (; end > at && !hit; end--) { const want = units.slice(at, end).flat(); if (want.length > 1 || units.length === 1) hit = locate(want); }
      if (!hit) { last = before; return null; }
      runs.push({ e: hit.e, a: hit.a, b: hit.b });
      last = hit; at = end + 1;
    }
    return runs;
  });
}
/**
 * Собрать из записей голос ролика в новом порядке. Соседние куски одной записи идут встык, на остальных стыках — короткая пауза.
 * missing[i] — фразы ещё нет: вместо неё тишина примерной длины (редактор покажет, что её озвучат при сборке).
 * @returns {{cuts:{e:number, from:number, to:number, at:number}[], words:{text,part,start,end,guess?:boolean}[], duration:number, missing:number[]}}
 */
export function composeVoice(bank, says) {
  const found = findVoice(bank, says), cuts = [], words = [], missing = [];
  const list = found.flatMap((runs, i) => (runs === undefined ? [] : runs === null ? [{ i }] : runs.map((r, k) => ({ ...r, i, first: !k }))));
  const joined = (x, y) => x && y && x.e !== undefined && x.e === y.e && x.b === y.a;
  let t = 0, shown = [], k = 0;
  list.forEach((r, n) => {
    const { i } = r, prev = list[n - 1], next = list[n + 1];
    if (r.e === undefined) {
      missing.push(i);
      const ws = wordsOf(says[i]), all = ws.reduce((s, w) => s + w.length, 0), long = guessSeconds(says[i]);
      let at = t + 0.1;
      for (const w of ws) { const d = ((long - 0.2) * w.length) / all; words.push({ text: w, part: i, start: at, end: at + d * 0.92, guess: true }); at += d; }
      t += long + (next ? 0.25 : 0);
      return;
    }
    const E = bank[r.e], W = E.words;
    const from = joined(prev, r) ? (W[r.a - 1].end + W[r.a].start) / 2 : Math.max(r.a ? W[r.a - 1].end : 0, W[r.a].start - 0.18);
    const to = joined(r, next) ? (W[r.b - 1].end + W[r.b].start) / 2 : Math.min(W[r.b] ? W[r.b].start : E.duration, W[r.b - 1].end + 0.35);
    cuts.push({ e: r.e, from, to, at: t });
    // слова показываем так, как они написаны сейчас: в записи могло стоять другое тире или буква
    if (r.first) { shown = wordsOf(says[i]); k = 0; }
    for (let j = r.a; j < r.b; j++) if (bare(W[j].text)) { const { start, end, mute } = W[j]; words.push({ text: shown[k++] ?? W[j].text, part: i, start: t + start - from, end: t + end - from, ...(mute ? { mute } : {}) }); }
    t += to - from;
    if (next && !joined(r, next)) t += /[.!?…][»")]*$/u.test(shown[k - 1] || '') ? 0.2 : 0.05;
  });
  return { cuts, words, duration: t, missing };
}

// ======================= субтитры =======================
/**
 * Слова на экране: обычно это слова диктора, но сцена может показывать свой текст (sub), а голос остаётся прежним.
 * sub = '' — в этой сцене субтитров нет. Совпавшие слова берут своё время, остальные делят время соседей.
 */
export function subtitleWords(words, scenes, { shift = 0 } = {}) {
  const out = [];
  scenes.forEach((s, i) => {
    const said = words.filter((w) => w.part === i);
    if (!said.length) return;
    if (typeof s.sub !== 'string') { out.push(...said.filter((w) => !w.mute)); return; }
    const list = s.sub.split(/\s+/).filter(Boolean);
    if (!list.length) return;
    const A = list.map(bare), B = said.map((w) => bare(w.text)), n = A.length, m = B.length, L = Array.from({ length: n + 1 }, () => new Int16Array(m + 1));
    for (let x = n - 1; x >= 0; x--) for (let y = m - 1; y >= 0; y--) L[x][y] = A[x] && A[x] === B[y] ? L[x + 1][y + 1] + 1 : Math.max(L[x + 1][y], L[x][y + 1]);
    const at = new Array(n).fill(-1);
    for (let x = 0, y = 0; x < n && y < m;) { if (A[x] && A[x] === B[y]) { at[x] = y; x++; y++; } else if (L[x + 1][y] >= L[x][y + 1]) x++; else y++; }
    for (let x = 0; x < n; x++) {
      if (at[x] >= 0) { out.push({ ...said[at[x]], text: list[x], mute: undefined }); continue; }
      let z = x; while (z + 1 < n && at[z + 1] < 0) z++;
      const lo = x ? at[x - 1] + 1 : 0, hi = z + 1 < n ? at[z + 1] - 1 : m - 1;
      const from = hi >= lo ? said[lo].start : x ? said[at[x - 1]].end : said[0].start, to = hi >= lo ? said[hi].end : z + 1 < n ? said[at[z + 1]].start : said[m - 1].end;
      const len = list.slice(x, z + 1).map((w) => w.length), sum = len.reduce((p, q) => p + q, 0);
      let t = from;
      for (let j = x; j <= z; j++) { const d = (Math.max(0.05 * (z - x + 1), to - from) * len[j - x]) / sum; out.push({ text: list[j], part: i, start: t, end: t + d }); t += d; }
      x = z;
    }
  });
  return shift ? out.map((w) => ({ ...w, start: Math.max(0, w.start + shift), end: Math.max(0.05, w.end + shift) })) : out;
}
const SHORT = /^(в|во|с|со|к|ко|у|о|об|и|а|но|на|по|за|от|до|из|для|не|ни|же|ли|что|как|the|a|to|of)$/i;
/** «2 700» — одно число: «номер 2» и «700 риалов» на разных строчках читаются как другая цена. */
function joinNumbers(words) {
  const out = [];
  for (const w of words) {
    const p = out.at(-1);
    if (p && p.part === w.part && /^["«(]*\d{1,3}(?:\u00a0\d{3})*$/.test(p.text) && /^\d{3}(?!\d)/.test(w.text)) out[out.length - 1] = { ...p, text: `${p.text}\u00a0${w.text}`, end: w.end };
    else out.push(w);
  }
  return out;
}
/** Делим слова на экранчики по 2–4 слова: по числу слов, длине, знакам препинания и паузам. */
export function chunkWords(words, { perLine = 3, maxChars = 18 } = {}) {
  words = joinNumbers(words);
  const chunks = [];
  let cur = [];
  const len = (arr) => arr.reduce((s, w) => s + w.text.length + 1, -1);
  for (let i = 0; i < words.length; i++) {
    const w = words[i], prev = cur[cur.length - 1];
    if (cur.length && (cur.length >= perLine || len([...cur, w]) > maxChars || w.start - prev.end > 0.6 || (w.part !== prev.part && w.start - prev.end > 0.25))) { chunks.push(cur); cur = []; }
    cur.push(w);
    if (/[.!?…]["»)]*$/.test(w.text) || (cur.length >= 2 && /[,;:—]["»)]*$/.test(w.text))) { chunks.push(cur); cur = []; }
  }
  if (cur.length) chunks.push(cur);
  // предлог, союз или число в конце экранчика («остановиться с», «номер 15») переносим к следующему слову
  for (let i = 0; i < chunks.length - 1; i++) {
    const ch = chunks[i], last = ch[ch.length - 1];
    if (ch.length > 1 && (SHORT.test(last.text) || /^\d[\d\u00a0]*(?:[.,]\d+)?$/.test(last.text)) && chunks[i + 1][0].part === last.part) chunks[i + 1].unshift(ch.pop());
  }
  return chunks;
}

// ======================= кадр на экране =======================
const SCREEN = 9 / 16, MOVE = 0.12, TRAVEL = 0.18;
export const MAX_ZOOM = 5;
/** Размер кадра, когда он виден целиком, в долях экрана; full — во сколько раз его увеличить, чтобы полей не осталось. */
export function sizeOf(a) {
  const ar = a?.width && a?.height ? a.width / a.height : SCREEN, w = ar >= SCREEN ? 1 : ar / SCREEN, h = ar >= SCREEN ? SCREEN / ar : 1;
  return { w, h, full: Math.max(1, 1 / Math.min(w, h)), ar };
}
/**
 * Крупность кадра: 1 — виден целиком, full — во весь экран. Свою (zoom) владелец ставит в редакторе.
 * Горизонтальное фото целиком занимает треть экрана и ничего не разобрать, поэтому берём его крупнее и едем по нему.
 */
export function zoomOf(a, s = {}, fill = 'auto') {
  const z = num(s.zoom, 0), { full, ar } = sizeOf(a), mode = s.back || fill;
  if (z) return Math.max(1, Math.min(MAX_ZOOM, z));
  if (mode === 'crop' || (!s.back && ar < 0.75)) return full;
  if (mode !== 'field') return 1;
  return full <= 1.9 ? full : Math.min(full, a?.kind === 'video' ? 1.35 : 1.6);
}
/** Что вокруг кадра, если он меньше экрана: ровное поле или размытый он сам. */
export const backOf = (s, fill) => s?.back || (fill === 'field' ? 'field' : 'blur');
/**
 * Путь камеры по кадру. Холст — экран, на котором кадр виден целиком; камера показывает его часть: центр x, y (доли холста) и крупность z.
 * s.x, s.y — точка кадра, которую владелец поставил в середину экрана (доли кадра).
 * @returns {{from:{x,y,z}, to:{x,y,z}}}
 */
export function cameraOf(a, s = {}, { fill = 'auto', motion = true, seconds = 3 } = {}) {
  const { w, h } = sizeOf(a), Z = zoomOf(a, s, fill), fx = num(s.x, 0.5), fy = num(s.y, 0.5);
  // край кадра не отрываем от края экрана, а если кадр меньше экрана — держим его посередине
  const keep = (c, size, z) => { const half = 0.5 / z, edge = (1 - size) / 2; return size <= 2 * half + 1e-6 ? 0.5 : Math.max(edge + half, Math.min(1 - edge - half, c)); };
  const at = (x, y, z) => ({ x: keep(x, w, z), y: keep(y, h, z), z }), cx = 0.5 + (fx - 0.5) * w, cy = 0.5 + (fy - 0.5) * h, still = at(cx, cy, Z);
  const go = a?.kind !== 'image' || motion === false ? 'none' : s.motion || 'zoom_in';
  if (go === 'zoom_in') return { from: still, to: at(cx, cy, Z * (1 + MOVE)) };
  if (go === 'zoom_out') return { from: at(cx, cy, Z * (1 + MOVE)), to: still };
  const side = /^pan_(left|right|up|down)$/.exec(go)?.[1];
  if (!side) return { from: still, to: still };
  const flat = side === 'left' || side === 'right', size = flat ? w : h;
  // ехать некуда — чуть приближаем, тогда появляется запас по краям
  const z = size - 1 / Z > 0.05 ? Z : Z * (1 + MOVE), base = at(cx, cy, z), view = 1 / z, half = (Math.max(0, (size > view ? size : 1) - view) / 2), way = Math.min(half, (view * TRAVEL * Math.max(1, seconds)) / 2);
  const mid = flat ? base.x : base.y, lo = 0.5 - half, hi = 0.5 + half, c = Math.max(lo + way, Math.min(hi - way, mid));
  const first = { ...base, [flat ? 'x' : 'y']: c - way }, second = { ...base, [flat ? 'x' : 'y']: c + way };
  // pan_right, pan_down — камера едет вправо и вниз
  return side === 'right' || side === 'down' ? { from: first, to: second } : { from: second, to: first };
}
/** Где на экране лежит кадр при таком положении камеры: левый верхний угол и размер, в долях экрана. */
export function placeOf(a, cam) {
  const { w, h } = sizeOf(a);
  return { left: 0.5 + ((1 - w) / 2 - cam.x) * cam.z, top: 0.5 + ((1 - h) / 2 - cam.y) * cam.z, width: w * cam.z, height: h * cam.z };
}

// ======================= кусок видео =======================
export const speedOf = (s) => Math.max(0.5, Math.min(3, num(s?.speed, 1) || 1));
/**
 * Какой кусок видео показать, если сцена идёт L секунд: не хватает до конца — начинаем раньше, видео короче сцены — замедляем, дальше стоп-кадр.
 * s.shot = [начало, конец] — план, за который кусок не выходит: дальше в видео уже другое место.
 */
export function pieceOf(a, s, L) {
  const dur = a?.duration || L, shot = Array.isArray(s?.shot) && s.shot[1] - s.shot[0] > 0.3 ? s.shot : null, lo = shot ? Math.max(0, Math.min(s.shot[0], dur - 0.3)) : 0, end = shot ? Math.min(dur, s.shot[1]) : dur;
  let speed = speedOf(s), from = Math.max(lo, Math.min(num(s?.from, 0), Math.max(lo, end - 0.3)));
  if (from + L * speed > end) { if (end - lo >= L * speed) from = end - L * speed; else { from = lo; speed = Math.max((end - lo) / L, speed / 1.45); } }
  const len = Math.min(end - from, L * speed);
  return { from, len, speed, stuck: Math.max(0, L - len / speed) };
}
