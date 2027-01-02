// Вид роликов канала: часы дороги показывают настоящее время, ролик начинается с обложки, подписи не закрывают слова.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'wakil-reelart-'));
process.env.WAKIL_DATA = DIR;
const { runFf, probe, ffmpegStatus } = await import('../src/studio/ffmpeg.mjs');
const { renderReel } = await import('../src/studio/render.mjs');
const { cutsOf, setRoad, roadTimeline, roadMinutes, roadLine } = await import('../src/studio/road.mjs');
const { reelTitles, clockTicks, minutes, REEL_SUBTITLES, REEL_VIDEO } = await import('../src/tgchannel/reelart.mjs');
const { drawCover } = await import('../src/tgchannel/cover.mjs');
const needFf = { skip: ffmpegStatus().ready ? false : 'нет ffmpeg' };
const f = (n) => path.join(DIR, n), LONG = 60;
let walk;

before(async () => {
  if (needFf.skip) return;
  // «дорога», по которой видно время: чем позже, тем светлее. 0 с — яркость 40, 60 с — 220
  await runFf(['-y', '-f', 'lavfi', '-i', `color=c=black:s=180x320:r=10:d=${LONG},format=yuv420p,geq=lum='40+180*T/${LONG}':cb=128:cr=128`, '-f', 'lavfi', '-i', `sine=f=330:d=${LONG}`, '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '10', '-c:a', 'aac', '-shortest', f('walk.mp4')]);
  walk = { kind: 'video', file: f('walk.mp4'), duration: LONG, width: 180, height: 320, hasAudio: true, seen: { cuts: [] } };
});
after(() => fs.rmSync(DIR, { recursive: true, force: true }));

/** Яркость полосы кадра: y0–y1 — доли высоты. */
async function light(file, at, y0, y1) {
  const out = f('px.raw');
  await runFf(['-y', '-ss', String(at), '-i', file, '-frames:v', '1', '-vf', `crop=iw:ih*${y1 - y0}:0:ih*${y0},scale=1:1:flags=area,format=gray`, '-f', 'rawvideo', out]);
  return fs.readFileSync(out)[0];
}
const clockScene = (o = {}) => ({ asset: 1, from: 0, to: LONG, seconds: 5, say: '', text: '', motion: 'none', keep_sound: true, clock: true, ...o });

test('часы равны времени съёмки: в любой момент ролика на них та минута, которая в кадре', needFf, async () => {
  const plan = { scenes: [{ ...clockScene({ clock: false }), to: 2, seconds: 2 }, clockScene({ from: 6, to: 30 }), clockScene({ from: 30, to: 54 })] };
  assert.equal(setRoad(plan, [walk]), '');
  assert.equal(plan.road.sec, 48);
  let road;
  const r = await renderReel({ scenes: plan.scenes, assets: [walk], speech: null, hook: '', outro: '', subtitles: REEL_SUBTITLES, video: { ...REEL_VIDEO, color: false }, road: plan.road,
    titles: (o) => { road = o.road; return reelTitles(o); }, workDir: f('w1'), outFile: f('road.mp4'), scale: 0.15 });
  const ticks = clockTicks(road), at = (t) => ticks.filter((x) => x.at <= t).at(-1).sec, step = ticks[1].sec - ticks[0].sec;
  assert.equal(ticks.at(-1).sec, 48, 'в конце на часах вся дорога');
  assert.ok(road.speed > 3, 'дорога ускорена');
  for (const t of [road.start + 1, road.start + 3, (road.start + road.end) / 2, road.end - 1.2, road.end + 0.5]) {
    const inFrame = ((await light(r.file, t, 0.6, 0.8)) - 40) / 180 * LONG - 6;      // сколько прошло от выхода по самому кадру
    const shown = at(t);
    assert.ok(inFrame > shown - 2 && inFrame < shown + step + 2, `${t.toFixed(1)} с: на часах ${shown}, в кадре ${inFrame.toFixed(1)}`);
  }
  assert.ok(r.duration - road.end > 1.2, 'итог успеваем прочитать');
});

test('дорога короче рассказа о ней — не замедляем, просто приходим раньше', () => {
  const t = roadTimeline({ a: 0, b: 0, from: 0, to: 20, sec: 20 }, [{ start: 0, dur: 30 }, { start: 30, dur: 5 }], 0.35);
  assert.equal(t.speed, 1); assert.equal(t.end, 20); assert.ok(t.until < 30);
});

test('часов нет, если верить им нельзя, и сказано почему', () => {
  const plan = (...s) => ({ scenes: s }), two = { ...walk, file: 'x' };
  const check = (p, assets, re, o) => { assert.match(setRoad(p, assets, o), re); assert.equal(p.road, undefined); assert.ok(p.scenes.every((s) => !s.clock)); };
  check(plan(clockScene(), clockScene({ asset: 2 })), [walk, two], /снята по частям/);
  check(plan(clockScene({ to: 20 }), clockScene({ clock: false }), clockScene({ from: 20 })), [walk], /снята по частям/);
  check(plan(clockScene()), [{ kind: 'image', file: 'x', duration: 0 }], /снята по частям/);
  check(plan(clockScene({ to: 10 })), [walk], /короче 20 секунд\.$/);
  check(plan(clockScene()), [{ ...walk, seen: { cuts: [31.2] } }], /склейку на 0:31\. Если видео снято без перерыва/);
  check(plan(clockScene()), [{ ...walk, hasAudio: false }], /нет звука/);
  check(plan(clockScene()), [{ ...walk, seen: null }], /не смог проверить/);
  // склейка до выхода из отеля дороге не мешает, а слово владельца важнее догадки программы
  assert.equal(setRoad(plan(clockScene({ from: 35 })), [{ ...walk, seen: { cuts: [31.2] } }]), '');
  assert.equal(setRoad(plan(clockScene()), [{ ...walk, seen: { cuts: [31.2] } }], { sure: true }), '');
  assert.equal(setRoad(plan(clockScene({ clock: false })), [walk]), '');
});

test('склейку в видео видим, ровную съёмку за склейку не принимаем', needFf, async () => {
  await runFf(['-y', '-f', 'lavfi', '-i', 'color=c=white:s=180x320:r=10:d=12', '-f', 'lavfi', '-i', 'testsrc=s=180x320:r=10:d=12', '-filter_complex', '[0:v]setsar=1[a];[1:v]setsar=1[b];[a][b]concat=n=2:v=1:a=0', '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', f('cut.mp4')]);
  const { cuts, shots } = await cutsOf(f('cut.mp4'));
  assert.equal(cuts.length, 1); assert.ok(Math.abs(cuts[0] - 12) < 0.3);
  assert.equal(shots.length, 1); assert.ok(Math.abs(shots[0] - 12) < 0.3);
  assert.deepEqual(await cutsOf(f('walk.mp4')), { cuts: [], shots: [] });
  assert.match(roadLine({ ...walk, seen: { cuts } }), /склейки: 0:1[12]/);
  assert.match(roadLine(walk), /без перерыва/);
});

test('время на часах читается сразу', () => {
  assert.deepEqual([372, 40, 120, 0, 59.6].map(minutes), ['6 мин 12 с', '40 с', '2 мин', '0 с', '1 мин']);
  assert.deepEqual([372, 20, 90].map((sec) => roadMinutes({ sec })), [6, 1, 2]);
  const fast = clockTicks({ start: 0, end: 20, until: 22, sec: 372 });
  assert.ok(fast.slice(0, -1).every((t) => t.sec % 10 === 0) && fast.at(-1).sec === 372, 'на быстром ролике секунды идут десятками, итог точный');
});

test('подписи и часы не доходят до слов диктора, даже самые длинные', () => {
  const text = 'Номер на четверых с видом на площадь перед входом в Харам и на башни', words = 1920 * (1 - REEL_SUBTITLES.margin / 100) - 2 * REEL_SUBTITLES.size * 1.25;
  const o = reelTitles({ captions: [{ text, start: 1, end: 5 }], road: { start: 0, end: 5, until: 6, sec: 300 }, quiet: true });
  assert.ok(o.bottom < words - 300, `${o.bottom} и ${words}`);
  assert.ok(o.events.some((e) => e.includes('В пути')) && o.events.some((e) => e.includes('Дошли за')) && o.events.some((e) => e.includes('5 мин')));
  assert.ok(reelTitles({ hook: { text: 'Дорога от отеля Swissotel Al Maqam Makkah до Харама пешком', start: 0, end: 2 } }).bottom < words - 300);
});

test('ролик начинается с обложки, во весь экран, заголовок второй раз не пишем', needFf, async () => {
  const [w, h] = [1080, 1920];
  await runFf(['-y', '-f', 'lavfi', '-i', 'color=c=red:s=600x800', '-frames:v', '1', f('red.jpg')]);
  await drawCover({ view: 'reel', title: 'Дорога от отеля до Харама', sub: 'Swissotel Al Maqam Makkah, Мекка', photo: f('red.jpg'), brand: 'Отели Харамейн' }, f('cover.jpg'));
  const c = await probe(f('cover.jpg'));
  assert.deepEqual([c.width, c.height], [w, h]);
  let hook;
  const r = await renderReel({ scenes: [clockScene({ clock: false, from: 50, to: 53, seconds: 3 })], assets: [walk], speech: null, hook: 'Дорога от отеля до Харама', outro: '', subtitles: REEL_SUBTITLES, video: { ...REEL_VIDEO, color: false },
    intro: { file: f('cover.jpg'), seconds: 1.4 }, titles: (o) => { hook = o.hook; return reelTitles(o); }, workDir: f('w2'), outFile: f('intro.mp4'), scale: 0.15 });
  assert.equal(hook, null);
  assert.ok(Math.abs((await light(r.file, 0, 0.94, 1)) - 235) < 12, 'с первого кадра видна светлая обложка');
  assert.ok((await light(r.file, 2.5, 0.94, 1)) < 215, 'потом идёт видео');
  assert.ok(fs.readFileSync(r.cover).equals(fs.readFileSync(f('cover.jpg'))));
  assert.equal(r.timeline.scenes.length, 1, 'обложка сценой не считается');
  assert.ok(r.timeline.scenes[0].start >= 1.4);
});
