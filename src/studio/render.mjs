// Монтаж ролика 9:16 (1080×1920, 30 кадров/с) — всё делает ffmpeg:
//  1) каждая сцена — отдельный кусок: видео обрезаем/ускоряем под длину фразы, вертикальное — по кадру,
//     горизонтальное — на размытом фоне; фото — с плавным приближением или проездом;
//  2) склейка с переходами; 3) субтитры, заголовок, подписи, логотип; 4) звук: озвучка + оригинальный звук
//     и музыка, которые сами притихают под голосом; громкость — как у Reels (−14 LUFS).
import fs from 'node:fs';
import path from 'node:path';
import { runFf, FONTS_DIR, ensureFfmpeg } from './ffmpeg.mjs';
import { buildAss } from './text.mjs';
import { VIDEO_DEFAULTS } from './defaults.mjs';
import { roadTimeline, roadHold } from './road.mjs';
export { VIDEO_DEFAULTS };

const XFADE = { fade: 'fade', slide: 'slideleft', zoom: 'zoomin', wipe: 'wipeleft', dissolve: 'dissolve' };
const MOTIONS = ['zoom_in', 'zoom_out', 'pan_left', 'pan_right', 'pan_up', 'pan_down'];

/**
 * Раскладка по времени: сцена длится, пока звучит её фраза; сцены без слов — заданное число секунд.
 * @param {{asset:number, say?:string, seconds?:number|null}[]} scenes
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
      const prevVoiced = i > 0 && voiced[i - 1];
      const nextVoiced = i < scenes.length - 1 && voiced[i + 1];
      const from = prevVoiced ? (byPart[i - 1].at(-1).end + ws[0].start) / 2 : Math.max(0, ws[0].start - lead);
      const to = nextVoiced ? (ws.at(-1).end + byPart[i + 1][0].start) / 2 : Math.min(voiceDuration, ws.at(-1).end + tail);
      voice = { from, to };
      dur = Math.max(minScene, to - from);
    } else {
      dur = Math.max(1, Math.min(10, Number(scenes[i].seconds) || silentScene));
    }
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

const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const f3 = (n) => Number(n).toFixed(3);

function fitFilter(mode, W, H, color, field = '#000000') {
  const eq = color ? ',eq=saturation=1.12:contrast=1.04' : '';
  // ровное поле вместо размытого фона; кадр чуть крупнее экрана, чтобы не был узкой полоской
  if (mode === 'field') return `scale=${even(W * 1.15)}:-2,crop=${W}:'min(ih,${H})',setsar=1${eq},pad=${W}:${H}:0:(oh-ih)/2:color=${field.replace('#', '0x')}`;
  if (mode === 'crop') return `scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1${eq}`;
  return `split[fa][fb];[fa]scale=${even(W / 4)}:${even(H / 4)}:force_original_aspect_ratio=increase,crop=${even(W / 4)}:${even(H / 4)},boxblur=10:2,scale=${W}:${H},eq=brightness=-0.06${eq}[bg];` +
    `[fb]scale=${W}:${H}:force_original_aspect_ratio=decrease${eq}[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2,setsar=1`;
}
const fillMode = (setting, a) => (setting === 'crop' || setting === 'blur' ? setting : a.width && a.height && a.width / a.height < 0.75 ? 'crop' : setting === 'field' ? 'field' : 'blur');

/** Один кусок ролика: L секунд, 1080×1920, 30 к/с, звук стерео 48 кГц (свой или тишина). */
async function renderScene({ asset, scene, L, out, W, H, fps, settings, cwd, road = null }) {
  const mode = fillMode(settings.fill, asset), fit = (w, h) => fitFilter(mode, w, h, settings.color !== false, settings.field);
  const args = ['-y'];
  let vf, af = null;
  if (asset.kind === 'image') {
    // фото: собираем один кадр в 2× размере (так приближение идёт плавно), потом zoompan
    const N = Math.max(2, Math.round(L * fps));
    const motion = settings.motion === false || scene.cover ? 'none' : MOTIONS.includes(scene.motion) ? scene.motion : 'zoom_in';
    const Z = 1.12;
    const zp = {
      none: [`1`, `iw/2-(iw/zoom/2)`, `ih/2-(ih/zoom/2)`],
      zoom_in: [`1+${Z - 1}*on/${N}`, `iw/2-(iw/zoom/2)`, `ih/2-(ih/zoom/2)`],
      zoom_out: [`${Z}-${Z - 1}*on/${N}`, `iw/2-(iw/zoom/2)`, `ih/2-(ih/zoom/2)`],
      pan_left: [`${Z}`, `(iw-iw/zoom)*(1-on/${N})`, `ih/2-(ih/zoom/2)`],
      pan_right: [`${Z}`, `(iw-iw/zoom)*on/${N}`, `ih/2-(ih/zoom/2)`],
      pan_up: [`${Z}`, `iw/2-(iw/zoom/2)`, `(ih-ih/zoom)*(1-on/${N})`],
      pan_down: [`${Z}`, `iw/2-(iw/zoom/2)`, `(ih-ih/zoom)*on/${N}`],
    }[motion];
    args.push('-i', asset.file);
    vf = `[0:v]${fit(W * 2, H * 2)},zoompan=z='${zp[0]}':x='${zp[1]}':y='${zp[2]}':d=${N}:s=${W}x${H}:fps=${fps},trim=end_frame=${N},format=yuv420p[v]`;
  } else if (road) {
    // дорога с часами: картинка ускорена ровно, живой звук - с обычной скоростью
    args.push('-ss', f3(road.from), '-t', f3(road.len + 0.1), '-i', asset.file);
    vf = `[0:v]setpts=(PTS-STARTPTS)/${road.speed.toFixed(5)},fps=${fps},${fit(W, H)},tpad=stop_mode=clone:stop_duration=${f3(L)},trim=duration=${f3(L)},setpts=PTS-STARTPTS,format=yuv420p[v]`;
    if (asset.hasAudio && scene.keep_sound !== false) { args.push('-ss', f3(road.sound), '-t', f3(L), '-i', asset.file); af = `[1:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=${f3(L)},asetpts=PTS-STARTPTS[a]`; }
  } else {
    const dur = asset.duration || L;
    let from = Math.max(0, Math.min(Number(scene.from) || 0, Math.max(0, dur - 0.5)));
    let speed = 1; // >1 — замедляем
    if (from + L > dur) {
      if (dur >= L) from = dur - L;
      else { from = 0; speed = Math.min(1.45, L / dur); }
    }
    const srcLen = Math.min(dur - from, L / speed);
    args.push('-ss', f3(from), '-t', f3(srcLen + 0.1), '-i', asset.file);
    vf = `[0:v]${speed > 1.001 ? `setpts=${f3(speed)}*PTS,` : ''}fps=${fps},${fit(W, H)},tpad=stop_mode=clone:stop_duration=${f3(L)},trim=duration=${f3(L)},setpts=PTS-STARTPTS,format=yuv420p[v]`;
    if (asset.hasAudio && scene.keep_sound !== false) {
      af = `[0:a]${speed > 1.001 ? `atempo=${f3(Math.max(0.5, 1 / speed))},` : ''}aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,apad,atrim=duration=${f3(L)},asetpts=PTS-STARTPTS[a]`;
    }
  }
  if (!af) { args.push('-f', 'lavfi', '-t', f3(L), '-i', 'anullsrc=r=48000:cl=stereo'); af = `[1:a]atrim=duration=${f3(L)},asetpts=PTS-STARTPTS[a]`; }
  args.push('-filter_complex', `${vf};${af}`, '-map', '[v]', '-map', '[a]', '-r', String(fps),
    '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-pix_fmt', 'yuv420p', '-c:a', 'pcm_s16le', '-t', f3(L), out);
  await runFf(args, { cwd, timeoutMs: 10 * 60000 });
}

/**
 * Смонтировать ролик.
 * @param {{scenes:object[], assets:object[], speech:{file:string,duration:number,words:object[]}, hook?:string, outro?:string,
 *   subtitles:object, video:object, workDir:string, outFile:string, scale?:number, onStep?:(s:string)=>void,
 *   intro?:{file:string,seconds:number}, road?:object, titles?:(o:object)=>{styles:string[],events:string[]}}} o
 *   intro — обложка: с неё ролик начинается; road — дорога с часами (road.mjs); titles — свои надписи поверх ролика (вид канала)
 *   assets[n] — материал сцены scenes[i].asset (по номеру с 1); у каждого {kind, file, duration, width, height, hasAudio}
 */
export async function renderReel(o) {
  await ensureFfmpeg();
  const settings = { ...VIDEO_DEFAULTS, ...(o.video || {}), music: { ...VIDEO_DEFAULTS.music, ...(o.video?.music || {}) }, logo: { ...VIDEO_DEFAULTS.logo, ...(o.video?.logo || {}) } };
  const scale = o.scale || 1;
  const W = even(1080 * scale), H = even(1920 * scale), fps = 30;
  const work = o.workDir;
  fs.mkdirSync(work, { recursive: true });
  const scenes = o.scenes.filter((s) => o.assets[s.asset - 1]), shift = o.intro ? 1 : 0;
  if (!scenes.length) throw new Error('в сценарии нет ни одной сцены с материалом');
  if (o.intro) scenes.unshift({ cover: true, seconds: o.intro.seconds, say: '', text: '', motion: 'none' });
  const outroText = (o.outro ?? settings.outroText ?? '').trim();
  const words = (o.speech?.words || []).map((w) => (shift ? { ...w, part: w.part + shift } : w));
  const tl = buildTimeline(scenes.map((s) => ({ ...s, say: s.say })), words, o.speech?.duration || 0, { outroSec: outroText ? Number(settings.outroSec) || 2.5 : Math.max(0.4, roadHold(o.road, scenes.length - 1 - shift)) });
  const X = settings.transition === 'cut' ? 0 : Math.max(0.15, Math.min(0.8, Number(settings.transitionSec) || 0.35));
  const n = tl.scenes.length, road = o.road ? roadTimeline(o.road, tl.scenes, X, shift) : null;
  // 1) куски
  const clips = [];
  for (let k = 0; k < n; k++) {
    const sc = tl.scenes[k];
    const L = sc.dur + (k > 0 ? X / 2 : 0) + (k < n - 1 ? X / 2 : 0);
    const file = path.join(work, `scene${String(k).padStart(2, '0')}.mkv`);
    if (k >= shift) o.onStep?.(`сцена ${k + 1 - shift} из ${n - shift}`);
    if (scenes[k].cover) await renderScene({ asset: { kind: 'image', file: o.intro.file, width: 1080, height: 1920 }, scene: scenes[k], L, out: file, W, H, fps, settings: { ...settings, color: false }, cwd: work });
    else await renderScene({ asset: o.assets[scenes[k].asset - 1], scene: scenes[k], L, out: file, W, H, fps, settings, cwd: work, road: road?.piece(k, L) });
    clips.push({ file, L });
  }
  // 2) субтитры
  fs.mkdirSync(path.join(work, 'fonts'), { recursive: true });
  for (const f of fs.readdirSync(FONTS_DIR)) if (/\.(ttf|otf)$/i.test(f)) fs.copyFileSync(path.join(FONTS_DIR, f), path.join(work, 'fonts', f));
  const firstEnd = tl.scenes[0].start + tl.scenes[0].dur;
  const hook = o.hook && !o.intro ? { text: o.hook, start: 0, end: Math.max(1.5, Math.min(3.2, firstEnd - 0.1)) } : null;
  const captions = tl.scenes.map((sc, k) => ({ text: scenes[k].text || '', start: sc.start + (k === 0 && hook ? hook.end + 0.1 : 0.25), end: sc.start + sc.dur - (k === n - 1 && outroText ? Number(settings.outroSec) || 2.5 : 0.15) })).filter((c) => c.text && c.end - c.start > 0.6);
  const outro = outroText ? { text: outroText, start: tl.total - (Number(settings.outroSec) || 2.5), end: tl.total } : null;
  // свои надписи размечены под полный экран 1080×1920: в уменьшенный ролик их впишет сам libass
  const extra = o.titles?.({ hook, captions, road, quiet: !o.speech });
  fs.writeFileSync(path.join(work, 'subs.ass'), buildAss(extra ? { W: 1080, H: 1920, words: tl.words, style: o.subtitles || {}, outro, extra } : { W, H, words: tl.words, style: o.subtitles || {}, hook, captions, outro }));
  // 3) звук: оригинал сцен (с теми же переходами) → озвучка на свои места → музыка; всё сводим сами,
  //    оригинал и музыка притихают, пока звучит голос
  o.onStep?.('свожу звук');
  const T = tl.total;
  const voiced = tl.scenes.filter((sc) => sc.voice);
  const hasVoice = !!o.speech?.file && voiced.length > 0;
  const origWav = path.join(work, 'orig.wav');
  {
    const args = ['-y'];
    clips.forEach((c) => args.push('-i', c.file));
    const fc = clips.map((_, k) => `[${k}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,asetpts=PTS-STARTPTS[na${k}]`);
    if (n === 1) fc.push('[na0]anull[oc]');
    else if (X === 0) fc.push(`${clips.map((_, k) => `[na${k}]`).join('')}concat=n=${n}:v=0:a=1[oc]`);
    else { let prev = '[na0]'; for (let k = 0; k < n - 1; k++) { const outL = k === n - 2 ? '[oc]' : `[ax${k}]`; fc.push(`${prev}[na${k + 1}]acrossfade=d=${f3(X)}:c1=tri:c2=tri${outL}`); prev = outL; } }
    fc.push(`[oc]apad,atrim=duration=${f3(T)}[o]`);
    args.push('-filter_complex', fc.join(';'), '-map', '[o]', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', origWav);
    await runFf(args, { cwd: work, timeoutMs: 10 * 60000 });
  }
  const musicFile = settings.music.enabled && settings.music.file && fs.existsSync(settings.music.file) ? settings.music.file : '';
  const musicWav = path.join(work, 'music.wav');
  if (musicFile) await runFf(['-y', '-stream_loop', '-1', '-i', musicFile, '-t', f3(T), '-vn', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', musicWav], { timeoutMs: 5 * 60000 });
  const mixWav = path.join(work, 'mix.wav');
  mixAudio({
    T, orig: readWav(origWav), music: musicFile ? readWav(musicWav) : null, voice: hasVoice ? readWav(o.speech.file) : null, voiced,
    origVol: (hasVoice ? Number(settings.origVolume ?? 25) : Number(settings.origVolumeNoVoice ?? 100)) / 100,
    musicVol: Math.max(0, Math.min(100, Number(settings.music.volume ?? 12))) / 100,
    out: mixWav,
  });
  // 4) финал: картинка с переходами, субтитры, логотип + сведённый звук с громкостью как у Reels
  o.onStep?.('склеиваю ролик');
  const args = ['-y'];
  clips.forEach((c) => args.push('-i', c.file));
  args.push('-i', mixWav);
  const audioIdx = clips.length;
  const logoFile = settings.logo.file && fs.existsSync(settings.logo.file) ? settings.logo.file : '';
  if (logoFile) args.push('-loop', '1', '-i', logoFile);
  const fc = [];
  // куски к одной шкале времени и частоте кадров — иначе переходы не склеить
  clips.forEach((_, k) => fc.push(`[${k}:v]fps=${fps},settb=1/${fps},setpts=PTS-STARTPTS,format=yuv420p[nv${k}]`));
  if (n === 1) fc.push('[nv0]null[vc]');
  else if (X === 0) fc.push(`${clips.map((_, k) => `[nv${k}]`).join('')}concat=n=${n}:v=1:a=0[vc]`);
  else {
    const kinds = settings.transition === 'mix' ? Object.values(XFADE) : [XFADE[settings.transition] || 'fade'];
    let prev = '[nv0]';
    for (let k = 0; k < n - 1; k++) {
      const off = tl.scenes[k + 1].start - X / 2;
      const outL = k === n - 2 ? '[vc]' : `[vx${k}]`;
      fc.push(`${prev}[nv${k + 1}]xfade=transition=${kinds[k % kinds.length]}:duration=${f3(X)}:offset=${f3(off)}${outL}`);
      prev = outL;
    }
  }
  fc.push('[vc]ass=subs.ass:fontsdir=fonts[vs]');
  if (logoFile) {
    const lw = even(W * Math.max(5, Math.min(40, Number(settings.logo.size) || 16)) / 100);
    const m = Math.round(W * 0.045);
    const pos = { 'top-left': `${m}:${Math.round(H * 0.06)}`, 'top-right': `W-w-${m}:${Math.round(H * 0.06)}`, 'bottom-left': `${m}:H-h-${Math.round(H * 0.3)}`, 'bottom-right': `W-w-${m}:H-h-${Math.round(H * 0.3)}` }[settings.logo.position] || `W-w-${m}:${Math.round(H * 0.06)}`;
    fc.push(`[${audioIdx + 1}:v]scale=${lw}:-1,format=rgba,colorchannelmixer=aa=${(Math.max(10, Math.min(100, Number(settings.logo.opacity) || 90)) / 100).toFixed(2)}[lg]`);
    fc.push(`[vs][lg]overlay=${pos}:shortest=1[vout]`);
  } else fc.push('[vs]null[vout]');
  fc.push(`[${audioIdx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,apad,atrim=duration=${f3(T)}[aout]`);
  args.push('-filter_complex', fc.join(';'), '-map', '[vout]', '-map', '[aout]', '-t', f3(T), '-r', String(fps),
    '-c:v', 'libx264', '-preset', scale < 1 ? 'veryfast' : 'medium', '-crf', '20', '-maxrate', '10M', '-bufsize', '20M', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', String(fps * 2),
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', o.outFile);
  fs.writeFileSync(path.join(work, 'filter.txt'), fc.join(';\n'));
  await runFf(args, { cwd: work, timeoutMs: 30 * 60000 });
  // обложка — середина выбранной сцены
  const ci = Math.max(0, Math.min(n - 1, (Number(o.cover) || 0) + shift));
  const coverAt = tl.scenes[ci].start + tl.scenes[ci].dur / 2;
  const cover = o.outFile.replace(/\.mp4$/, '.jpg');
  if (o.intro) fs.copyFileSync(o.intro.file, cover);
  else await runFf(['-y', '-ss', f3(coverAt), '-i', o.outFile, '-frames:v', '1', '-q:v', '3', cover], { timeoutMs: 60000 }).catch(() => {});
  for (const f of [...clips.map((c) => c.file), origWav, musicWav, mixWav]) fs.rmSync(f, { force: true });
  return { file: o.outFile, cover: fs.existsSync(cover) ? cover : '', duration: tl.total, coverMs: Math.round(coverAt * 1000), timeline: shift ? { ...tl, scenes: tl.scenes.slice(1).map((s) => ({ ...s, i: s.i - 1 })) } : tl };
}

// ---------- звук своими руками: WAV 16 бит, сведение с «приглушением под голос» ----------
export function readWav(file) {
  const buf = fs.readFileSync(file);
  let p = 12, fmt = null;
  while (p + 8 <= buf.length) {
    const id = buf.toString('ascii', p, p + 4); let size = buf.readUInt32LE(p + 4); const body = p + 8;
    if (id === 'fmt ') fmt = { format: buf.readUInt16LE(body), channels: buf.readUInt16LE(body + 2), rate: buf.readUInt32LE(body + 4), bits: buf.readUInt16LE(body + 14) };
    if (id === 'data' && fmt) {
      if (size === 0 || body + size > buf.length) size = buf.length - body;
      if (fmt.bits !== 16) throw new Error('ожидался WAV 16 бит');
      const n = Math.floor(size / 2 / fmt.channels);
      const ch = Array.from({ length: fmt.channels }, () => new Float32Array(n));
      for (let i = 0; i < n; i++) for (let c = 0; c < fmt.channels; c++) ch[c][i] = buf.readInt16LE(body + (i * fmt.channels + c) * 2) / 32768;
      return { rate: fmt.rate, ch };
    }
    p = body + size + (size % 2);
  }
  throw new Error('не удалось прочитать WAV');
}
export function writeWav(file, ch, rate) {
  const n = ch[0].length, C = ch.length;
  const buf = Buffer.alloc(44 + n * C * 2);
  buf.write('RIFF', 0); buf.writeUInt32LE(36 + n * C * 2, 4); buf.write('WAVE', 8); buf.write('fmt ', 12);
  buf.writeUInt32LE(16, 16); buf.writeUInt16LE(1, 20); buf.writeUInt16LE(C, 22); buf.writeUInt32LE(rate, 24);
  buf.writeUInt32LE(rate * C * 2, 28); buf.writeUInt16LE(C * 2, 32); buf.writeUInt16LE(16, 34); buf.write('data', 36); buf.writeUInt32LE(n * C * 2, 40);
  for (let i = 0; i < n; i++) for (let c = 0; c < C; c++) buf.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(ch[c][i] * 32767))), 44 + (i * C + c) * 2);
  fs.writeFileSync(file, buf);
}

/** Свести звук ролика: озвучка по сценам + оригинал + музыка; под голосом фон тише в ~3 раза. */
export function mixAudio({ T, orig, music, voice, voiced = [], origVol = 0.25, musicVol = 0.12, out, rate = 48000 }) {
  const N = Math.max(1, Math.round(T * rate));
  const L = new Float32Array(N), R = new Float32Array(N), V = new Float32Array(N);
  if (voice) {
    const src = voice.ch[0], vr = voice.rate;
    const fade = Math.round(0.015 * rate);
    for (const sc of voiced) {
      const a = Math.round(sc.voice.from * vr), b = Math.min(src.length, Math.round(sc.voice.to * vr));
      const at = Math.round(sc.start * rate);
      for (let j = 0; j < b - a && at + j < N; j++) {
        const k = Math.min(1, j / fade, (b - a - j) / fade);
        V[at + j] += src[a + Math.floor((j * vr) / rate)] * k;
      }
    }
  }
  // огибающая голоса блоками по 10 мс: где говорят — фон приглушаем (быстро), в паузах — возвращаем (плавно)
  const blk = Math.round(rate / 100), nb = Math.ceil(N / blk);
  const gain = new Float32Array(nb + 1).fill(1);
  if (voice) {
    let g = 1;
    for (let b = 0; b < nb; b++) {
      let sum = 0; const e = Math.min(N, (b + 1) * blk);
      for (let i = b * blk; i < e; i++) sum += V[i] * V[i];
      const target = Math.sqrt(sum / Math.max(1, e - b * blk)) > 0.012 ? 0.32 : 1;
      g += (target - g) * (target < g ? 0.35 : 0.04);
      gain[b] = g;
    }
    // заранее притихаем перед началом фразы (100 мс), чтобы первое слово не тонуло
    for (let b = 0; b < nb; b++) for (let d = 1; d <= 10 && b + d < nb; d++) gain[b] = Math.min(gain[b], gain[b + d] + (1 - gain[b + d]) * (d / 10));
  }
  const gAt = (i) => { const x = i / blk, b = Math.floor(x); return gain[b] + (gain[Math.min(nb, b + 1)] - gain[b]) * (x - b); };
  const fadeIn = Math.round(0.8 * rate), fadeOut = Math.round(1.8 * rate);
  for (let i = 0; i < N; i++) {
    const g = gAt(i);
    let l = V[i], r = V[i];
    if (orig) { const ol = orig.ch[0][i] || 0, or = (orig.ch[1] || orig.ch[0])[i] || 0; l += ol * origVol * g; r += or * origVol * g; }
    if (music) {
      const env = Math.min(1, i / fadeIn, (N - i) / fadeOut);
      const ml = music.ch[0][i % music.ch[0].length] || 0, mr = (music.ch[1] || music.ch[0])[i % music.ch[0].length] || 0;
      l += ml * musicVol * env * (voice ? Math.min(1, g * 1.1) : 1); r += mr * musicVol * env * (voice ? Math.min(1, g * 1.1) : 1);
    }
    L[i] = l; R[i] = r;
  }
  let peak = 0;
  for (let i = 0; i < N; i++) peak = Math.max(peak, Math.abs(L[i]), Math.abs(R[i]));
  if (peak > 0.98) { const k = 0.98 / peak; for (let i = 0; i < N; i++) { L[i] *= k; R[i] *= k; } }
  writeWav(out, [L, R], rate);
  return out;
}

/** Лёгкая копия для Telegram (боты могут отправлять до 50 МБ). */
export async function telegramCopy(file, out) {
  if (fs.statSync(file).size < 48 * 1024 * 1024) return file;
  await runFf(['-y', '-i', file, '-vf', 'scale=720:1280', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '27', '-maxrate', '4M', '-bufsize', '8M', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out]);
  return out;
}
