// Часы дороги: прогулка от отеля до Харама ускорена, а на экране идут настоящие минуты.
// Верить им можно, только если дорога снята одним видео без перерыва и с обычной скоростью. Не так — часов нет, а владельцу сказано почему.
import { runFf } from './ffmpeg.mjs';

const CUT = 0.42, SHOT = 0.3, MIN = 20;
export const stamp = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/**
 * Где картинка в видео резко меняется, секунды. cuts — явные склейки: по ним судим, снята ли дорога без перерыва.
 * shots — вместе с вероятными: по ним держим кусок внутри одного плана, лишняя граница здесь не мешает.
 */
export async function cutsOf(file) {
  const err = await runFf(['-hide_banner', '-an', '-i', file, '-vf', `scale=160:-2:flags=fast_bilinear,select='gt(scene,${SHOT})',metadata=print:key=lavfi.scene_score`, '-f', 'null', '-'], { timeoutMs: 10 * 60000 });
  const all = [...String(err).matchAll(/pts_time:\s*([\d.]+)[\s\S]*?scene_score=([\d.]+)/g)].map((m) => ({ t: Number(m[1]), score: Number(m[2]) })), shots = [];
  for (const { t } of all) if (t > 0.1 && t - (shots.at(-1) ?? -1) > 0.15) shots.push(Math.round(t * 100) / 100);
  return { cuts: all.filter((x) => x.score > CUT).map((x) => Math.round(x.t * 10) / 10), shots };
}
/** Для сценариста: годится ли видео под часы. */
export const roadLine = (a) => (a.kind !== 'video' || !a.seen?.cuts || a.duration < MIN ? '' : !a.hasAudio ? 'звука нет: часы дороги не поставить' : a.seen.cuts.length ? `склейки: ${a.seen.cuts.slice(0, 5).map(stamp).join(', ')}` : 'склеек нет, снято без перерыва');

/**
 * Сцены с clock → plan.road = { a, b, asset, from, to, sec }: одно видео, сцены подряд. Нельзя — clock снимаем.
 * sure — владелец сам сказал, что видео снято без перерыва.
 * @returns {string} почему часов не будет, готовой фразой для владельца; '' — всё хорошо или их и не просили
 */
export function setRoad(plan, assets, { sure = false } = {}) {
  const on = plan.scenes.map((s, i) => (s.clock ? i : -1)).filter((i) => i >= 0);
  delete plan.road;
  if (!on.length) return '';
  const a = on[0], b = on.at(-1), s = plan.scenes[a], v = assets[s.asset - 1], from = Math.max(0, s.from ?? 0), to = Math.min(v?.duration || 0, plan.scenes[b].to ?? v?.duration ?? 0);
  const cuts = v?.seen?.cuts, cut = (cuts || []).find((t) => t > from + 0.5 && t < to - 0.5);
  // hard — часы невозможны; soft — программа сомневается, но владелец знает точно и может подтвердить
  const hard = v?.kind !== 'video' || on.length !== b - a + 1 || on.some((i) => plan.scenes[i].asset !== s.asset) ? 'дорога снята по частям, а часам нужно одно видео' : to - from < MIN ? `кусок с дорогой короче ${MIN} секунд` : '';
  const soft = hard || sure ? '' : !v.hasAudio ? 'в видео нет звука, оно может быть ускоренным' : !cuts ? 'не смог проверить, снято ли видео без перерыва' : cut !== undefined ? `в видео похоже на склейку на ${stamp(cut)}` : '';
  if (hard || soft) { for (const i of on) plan.scenes[i].clock = false; return `Часы дороги не поставил: ${hard || soft}.${soft ? ' Если видео снято без перерыва и не ускорено, напишите «снято без перерыва».' : ''}`; }
  plan.road = { a, b, asset: s.asset, from, to, sec: Math.round((to - from) * 10) / 10 };
  return '';
}
/** «6 минут» — столько диктор может назвать вслух. */
export const roadMinutes = (road) => Math.max(1, Math.round(road.sec / 60));

const HOLD = 2.2;
/** Сколько дополнительно держать последний кадр, если ролик кончается дорогой: успеть прочитать, за сколько дошли. */
export const roadHold = (road, last) => (road && road.b === last ? HOLD : 0);
/**
 * Дорога на шкале ролика. shift — сколько сцен добавлено в начало (обложка), X — длина перехода: одна на всех или своя у каждого стыка.
 * → { start, end, until, sec, speed, piece(k, L) } — piece: откуда и как быстро брать кусок сцены k длиной L.
 */
export function roadTimeline(road, scenes, X, shift = 0) {
  const a = road.a + shift, b = road.b + shift, n = scenes.length, last = b === n - 1;
  const x = (k) => (Array.isArray(X) ? X[k] || 0 : X), lead = (k) => (k > 0 ? x(k) / 2 : 0), start = scenes[a].start - lead(a), done = scenes[b].start + scenes[b].dur + (last ? -HOLD : x(b + 1) / 2);
  // дорога короче, чем рассказ о ней: не замедляем, просто пришли раньше
  const speed = Math.max(1, road.sec / Math.max(1, done - start)), end = start + road.sec / speed;
  return {
    start, end, sec: road.sec, speed, last, until: last ? scenes[b].start + scenes[b].dur : Math.min(end + HOLD, scenes[b + 1].start + scenes[b + 1].dur - 0.2),
    piece: (k, L) => {
      if (k < a || k > b) return null;
      const at = scenes[k].start - lead(k) - start, from = Math.min(road.to - 0.2, road.from + at * speed);
      return { from, len: Math.min(L * speed, road.to - from), speed, sound: road.from + at };
    },
  };
}
