// Вид ролика канала: те же цвета, шрифт и плашки, что на обложках «Арка» (cover.mjs).
// Правило владельца то же: всё понятно с первого взгляда. Сверху — о чём кадр и сколько идём, снизу — слова диктора; друг друга они не закрывают.
import { layer, wrap, textWidth, STYLES, W, CREAM, NAVY, GOLD, BOLD, HEAVY } from './cover.mjs';

const TOP = 170, GAP = 26, MAX = W - 2 * 72;
/** Субтитры и монтаж роликов канала. Настройки «Вид ролика» в Студии — для Instagram, сюда они не доходят. */
export const REEL_SUBTITLES = { enabled: true, preset: 'highlight', font: HEAVY, size: 98, color: '#FFFFFF', highlight: '#FFD27A', outline: NAVY, outlineWidth: 8, shadow: 0, position: 'bottom', margin: 17, uppercase: false, perLine: 4, maxChars: 21 };
export const REEL_VIDEO = { fill: 'field', field: NAVY, music: { enabled: false }, logo: {}, outroText: '', origVolumeNoVoice: 100 };

/** Светлая плашка с надписью по центру; возвращает низ плашки. */
function plate(L, y, text, size, rows, face = BOLD) {
  const px = 44, py = 24, t = wrap(text, size, rows, MAX - 2 * px, face), w = Math.max(...t.lines.map((l) => textWidth(l, t.size, face))) + 2 * px, h = t.lines.length * t.size * 1.2 + 2 * py;
  L.card((W - w) / 2, y, w, h, CREAM, 30);
  L.lines(t, W / 2, y + py, 1.2, { center: true });
  return y + h;
}
/** 372 → «6 мин 12 с», 40 → «40 с», 120 → «2 мин». */
export const minutes = (sec) => { const s = Math.round(sec), m = Math.floor(s / 60); return [m && `${m} мин`, (s % 60 || !m) && `${s % 60} с`].filter(Boolean).join(' '); };
/** Шаг, с которым бегут часы: на быстром ролике секунды не прочитать, поэтому десятками. */
const stepOf = (speed) => (speed >= 5 ? 10 : speed >= 2 ? 5 : 1);
/** Что показывают часы: [{ at: секунда ролика, to, sec: сколько уже идём }]; последнее — сколько заняла вся дорога. */
export function clockTicks({ start, end, until, sec }) {
  const speed = sec / (end - start), step = stepOf(speed), out = [];
  for (let x = 0; x < sec; x += step) out.push({ at: start + x / speed, to: start + Math.min(sec, x + step) / speed, sec: x });
  return [...out, { at: end, to: until, sec, done: true }];
}
function clock(L, c) {
  const ticks = clockTicks(c), size = 96, px = 52, high = 206;
  const w = Math.max(textWidth('Дошли за', 50), ...ticks.map((t) => textWidth(minutes(t.sec), size, HEAVY))) + 2 * px;
  // ролик кончается дорогой: итог стоит до последнего кадра. Появляются часы, когда прошлая сцена уже ушла, но считают с самого начала
  const off = c.last ? 0 : 250, show = c.start + 0.3;
  L.when(show, c.until, 200, off);
  L.card((W - w) / 2, TOP, w, high, CREAM, 34);
  L.when(show, c.end, 200, 0);
  L.text('В пути', W / 2, TOP + 68, 50, { center: true });
  L.when(c.end, c.until, 0, off);
  L.text('Дошли за', W / 2, TOP + 68, 50, { center: true });
  for (const t of ticks.filter((x) => x.to > show)) { L.when(Math.max(show, t.at), t.to, t.at <= show ? 200 : 0, t.done ? off : 0); L.text(minutes(t.sec), W / 2, TOP + 168, size, { face: HEAVY, color: GOLD, center: true }); }
  return TOP + high;
}
/**
 * Надписи поверх ролика: заголовок (если нет обложки), подписи к кадрам и часы дороги. Время — секунды ролика.
 * quiet — диктора нет: подписи несут весь смысл, поэтому крупнее. → bottom — где кончается нижняя плашка
 */
export function reelTitles({ hook = null, captions = [], road = null, quiet = false }) {
  const L = layer(), ends = [TOP];
  if (road) ends.push(clock(L, road));
  if (hook) { L.when(hook.start, hook.end, 0, 250); ends.push(plate(L, TOP, hook.text, 88, 3, HEAVY)); }
  for (const c of captions) {
    // подпись стоит под часами всё время, пока они видны хотя бы в части этой сцены: прыгать ей нельзя. Соседняя сцена задевает часы только переходом: её подпись уходит раньше
    const low = road && Math.min(c.end, road.until) - Math.max(c.start, road.start) > 0.3;
    const end = road && !low && c.start < road.start ? Math.min(c.end, road.start) : c.end;
    L.when(c.start, end, 200, 200);
    ends.push(plate(L, low ? TOP + 206 + GAP : TOP, c.text, quiet ? 74 : 64, 2));
  }
  return { styles: STYLES, events: L.events, bottom: Math.max(...ends) };
}
