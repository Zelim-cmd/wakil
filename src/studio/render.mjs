// Монтаж ролика 9:16 (1080×1920, 30 кадров/с) — всё делает ffmpeg:
//  1) каждая сцена — отдельный кусок: видео обрезаем и ускоряем под длину фразы, фото — с плавным движением камеры;
//     где лежит кадр и как едет камера, считает web/reelmath.mjs, тот же счёт показывает редактор;
//  2) стык двух сцен — тоже отдельный кусочек со своим переходом. Клеим всё подряд, по одному файлу за раз: сколько бы ни было
//     сцен, памяти нужно одинаково (раньше все сцены открывались сразу, и длинный ролик сервер бы не потянул);
//  3) субтитры, заголовок, подписи, логотип; 4) звук: озвучка + звук съёмки и музыка, которые сами притихают под голосом;
//     громкость — как у Reels (−14 LUFS).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFf, FONTS_DIR, ensureFfmpeg } from './ffmpeg.mjs';
import { buildAss } from './text.mjs';
import { VIDEO_DEFAULTS } from './defaults.mjs';
import { roadTimeline, roadHold } from './road.mjs';
import { buildTimeline, joinsOf, transitionOf, subtitleWords, cameraOf, placeOf, backOf, pieceOf, sizeOf } from '../../web/reelmath.mjs';
export { VIDEO_DEFAULTS, buildTimeline };

const FPS = 30;
const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const f3 = (n) => Number(n).toFixed(3), f5 = (n) => Number(n).toFixed(5);
const STEREO = 'aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo';

/** Один кусок ролика: frames кадров W×H без звука; свой звук съёмки, если он нужен, — рядом в WAV. */
async function renderScene({ asset, scene, frames, cuts, out, wav, W, H, settings, cwd, road = null }) {
  const L = frames / FPS, look = { fill: settings.fill, motion: settings.motion !== false && !scene.cover, seconds: L }, cam = cameraOf(asset, scene, look), back = backOf(scene, settings.fill);
  const eq = settings.color !== false ? ',eq=saturation=1.12:contrast=1.04' : '', field = (settings.field || '#000000').replace('#', '0x');
  const args = ['-y'], sound = [];
  // размытый фон: сам кадр, растянутый на весь экран и смазанный
  const blurred = (w, h) => `scale=${even(w / 4)}:${even(h / 4)}:force_original_aspect_ratio=increase,crop=${even(w / 4)}:${even(h / 4)},boxblur=10:2,scale=${w}:${h},setsar=1,eq=brightness=-0.06${eq}`;
  let vf;
  if (asset.kind === 'image') {
    // фото: собираем один большой кадр (так камера едет плавно), потом zoompan
    const z = Math.max(cam.from.z, cam.to.z), S = Math.max(2, Math.min(4, z * 2)), CW = even(W * S), CH = even(H * S), covered = Math.min(cam.from.z, cam.to.z) >= sizeOf(asset).full - 0.01;
    const line = (a, b) => `${f5(a)}+${f5(b - a)}*on/${frames}`.replace('+-', '-');
    args.push('-i', asset.file);
    const fit = back === 'field' || covered ? `scale=${CW}:${CH}:force_original_aspect_ratio=decrease,setsar=1${eq},pad=${CW}:${CH}:(ow-iw)/2:(oh-ih)/2:color=${field}`
      : `split[fa][fb];[fa]${blurred(CW, CH)}[bg];[fb]scale=${CW}:${CH}:force_original_aspect_ratio=decrease,setsar=1${eq}[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`;
    vf = `[0:v]${fit},zoompan=z='${line(cam.from.z, cam.to.z)}':x='(${line(cam.from.x, cam.to.x)})*iw-iw/zoom/2':y='(${line(cam.from.y, cam.to.y)})*ih-ih/zoom/2':d=${frames}:s=${W}x${H}:fps=${FPS},trim=end_frame=${frames},setsar=1,format=yuv420p[v]`;
  } else {
    // дорога с часами: картинка ускорена ровно, живой звук — с обычной скоростью
    const piece = road ? { from: road.from, len: road.len, speed: road.speed } : pieceOf(asset, scene, L);
    // запас в 0,1 с — на округление; если картинка в конце стоит, запаса нет: иначе она замрёт на первом кадре соседнего плана
    args.push('-ss', f3(piece.from), '-t', f3(piece.len + (piece.stuck > 0 ? 0 : 0.1)), '-i', asset.file);
    const b = placeOf(asset, cam.from), mw = even(b.width * W), mh = even(b.height * H), cw = Math.min(mw, W), ch = Math.min(mh, H), cx = Math.max(0, Math.min(mw - cw, Math.round(-b.left * W))), cy = Math.max(0, Math.min(mh - ch, Math.round(-b.top * H)));
    const part = `scale=${mw}:${mh},crop=${cw}:${ch}:${cx}:${cy},setsar=1${eq}`;
    const fit = cw === W && ch === H ? part : back === 'field' ? `${part},pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:color=${field}` : `split[fa][fb];[fa]${blurred(W, H)}[bg];[fb]${part}[fg];[bg][fg]overlay=(W-w)/2:(H-h)/2`;
    vf = `[0:v]setpts=(PTS-STARTPTS)/${f5(piece.speed)},fps=${FPS},${fit},tpad=stop_mode=clone:stop_duration=${f3(L + 1)},trim=end_frame=${frames},setpts=PTS-STARTPTS,format=yuv420p[v]`;
    if (wav && asset.hasAudio && scene.keep_sound !== false) {
      const tempo = road || Math.abs(piece.speed - 1) < 0.001 ? '' : `${piece.speed > 2 ? `atempo=2,atempo=${f3(piece.speed / 2)}` : `atempo=${f3(Math.max(0.5, piece.speed))}`},`;
      if (road) args.push('-ss', f3(road.sound), '-t', f3(L), '-i', asset.file);
      vf += `;[${road ? 1 : 0}:a]${tempo}${STEREO},apad,atrim=duration=${f3(L)},asetpts=PTS-STARTPTS[a]`;
      sound.push('-map', '[a]', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', '-t', f3(L), wav);
    }
  }
  // опорные кадры ровно там, где кончается и начинается переход: склейка потом берёт середину куска без перекодирования
  const keys = cuts.filter((x) => x > 0 && x < frames).map((x) => f5((x - 0.25) / FPS));
  args.push('-filter_complex', vf, '-map', '[v]', '-an', '-r', String(FPS), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '16', '-bf', '0', ...(keys.length ? ['-force_key_frames', keys.join(',')] : []), '-pix_fmt', 'yuv420p', '-frames:v', String(frames), out, ...sound);
  await runFf(args, { cwd, timeoutMs: 10 * 60000 });
  return sound.length > 0;
}
/** Кусочек перехода: последние frames кадров одной сцены и первые frames другой. */
async function renderJoin({ a, aFrames, b, frames, kind, out, cwd }) {
  const norm = `fps=${FPS},settb=1/${FPS},trim=end_frame=${frames},setpts=PTS-STARTPTS,format=yuv420p`;
  await runFf(['-y', '-ss', f5((aFrames - frames) / FPS), '-i', a, '-i', b, '-filter_complex', `[0:v]${norm}[x];[1:v]${norm}[y];[x][y]xfade=transition=${transitionOf(kind)?.ff || 'fade'}:duration=${f5(frames / FPS)}:offset=0,trim=end_frame=${frames},format=yuv420p[v]`,
    '-map', '[v]', '-an', '-r', String(FPS), '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '14', '-bf', '0', '-pix_fmt', 'yuv420p', out], { cwd, timeoutMs: 10 * 60000 });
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
  const W = even(1080 * scale), H = even(1920 * scale), fps = FPS;
  const work = o.workDir;
  fs.mkdirSync(work, { recursive: true });
  const scenes = o.scenes.filter((s) => o.assets[s.asset - 1]), shift = o.intro ? 1 : 0;
  if (!scenes.length) throw new Error('в сценарии нет ни одной сцены с материалом');
  if (o.intro) scenes.unshift({ cover: true, seconds: o.intro.seconds, say: '', text: '', motion: 'none' });
  const outroText = (o.outro ?? settings.outroText ?? '').trim();
  const words = (o.speech?.words || []).map((w) => (shift ? { ...w, part: w.part + shift } : w));
  const tl = buildTimeline(scenes, words, o.speech?.duration || 0, { outroSec: outroText ? Number(settings.outroSec) || 2.5 : Math.max(0.4, roadHold(o.road, scenes.length - 1 - shift)) });
  const n = tl.scenes.length;
  // всё время — целыми кадрами: тогда куски сходятся встык, а голос и картинка не расползаются
  const edge = [...tl.scenes.map((x) => Math.round(x.start * FPS)), Math.round(tl.total * FPS)], joins = joinsOf(scenes, tl.scenes.map((x) => x.dur), settings);
  const cross = joins.map((j, k) => (j.sec ? Math.max(2, Math.min(2 * Math.round((j.sec * FPS) / 2), 2 * Math.floor((Math.min(edge[k] - edge[k - 1], edge[k + 1] - edge[k]) - 1) / 2))) : 0));
  const road = o.road ? roadTimeline(o.road, tl.scenes, cross.map((x) => x / FPS), shift) : null;
  // 1) куски и переходы между ними
  const clips = [], list = [];
  const put = (file, from, to) => { if (to > from) list.push(`file '${file}'`, `inpoint ${f5((from + 0.25) / FPS)}`, `outpoint ${f5((to - 0.25) / FPS)}`, `duration ${f5((to - from) / FPS)}`); };
  for (let k = 0; k < n; k++) {
    const head = cross[k], end = cross[k + 1] || 0, frames = edge[k + 1] - edge[k] + head / 2 + end / 2, name = `scene${String(k).padStart(2, '0')}`, file = `${name}.mov`, wav = path.join(work, `${name}.wav`);
    if (k >= shift) o.onStep?.(`сцена ${k + 1 - shift} из ${n - shift}`);
    const shot = { scene: scenes[k], frames, cuts: [head, frames - end], out: path.join(work, file), wav, W, H, cwd: work };
    const loud = scenes[k].cover ? await renderScene({ ...shot, asset: { kind: 'image', file: o.intro.file, width: 1080, height: 1920 }, settings: { ...settings, color: false } })
      : await renderScene({ ...shot, asset: o.assets[scenes[k].asset - 1], settings, road: road?.piece(k, frames / FPS) });
    clips.push({ file, frames, at: edge[k] - head / 2, head, end, wav: loud ? wav : '', volume: scenes[k].volume });
    if (head) {
      const join = `join${String(k).padStart(2, '0')}.mov`;
      await renderJoin({ a: clips[k - 1].file, aFrames: clips[k - 1].frames, b: file, frames: head, kind: joins[k].kind, out: join, cwd: work });
      put(join, 0, head);
    }
    put(file, head, frames - end);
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
  const shown = subtitleWords(tl.words, scenes, { shift: Number(o.subtitles?.shift) || 0 });
  fs.writeFileSync(path.join(work, 'subs.ass'), buildAss(extra ? { W: 1080, H: 1920, words: shown, style: o.subtitles || {}, outro, extra } : { W, H, words: shown, style: o.subtitles || {}, hook, captions, outro }));
  // 3) звук: оригинал сцен (с теми же переходами) → озвучка на свои места → музыка; всё сводим сами,
  //    оригинал и музыка притихают, пока звучит голос
  o.onStep?.('свожу звук');
  const T = tl.total;
  const voiced = tl.scenes.filter((sc) => sc.voice);
  const hasVoice = !!o.speech?.file && voiced.length > 0;
  const base = hasVoice ? Number(settings.origVolume ?? 25) : Number(settings.origVolumeNoVoice ?? 100);
  const orig = clips.some((c) => c.wav) ? layScenes(clips.filter((c) => c.wav).map((c) => ({ ...readWav(c.wav), at: c.at / FPS, fadeIn: c.head / FPS, fadeOut: c.end / FPS, gain: (Number.isFinite(c.volume) ? c.volume : base) / 100 })), T) : null;
  const musicFile = settings.music.enabled && settings.music.file && fs.existsSync(settings.music.file) ? settings.music.file : '';
  const musicWav = path.join(work, 'music.wav');
  if (musicFile) await runFf(['-y', '-stream_loop', '-1', '-i', musicFile, '-t', f3(T), '-vn', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', musicWav], { timeoutMs: 5 * 60000 });
  const mixWav = path.join(work, 'mix.wav');
  mixAudio({
    T, orig, music: musicFile ? readWav(musicWav) : null, voice: hasVoice ? readWav(o.speech.file) : null, voiced,
    origVol: 1,
    musicVol: Math.max(0, Math.min(100, Number(settings.music.volume ?? 12))) / 100,
    out: mixWav,
  });
  // 4) финал: картинка с переходами, субтитры, логотип + сведённый звук с громкостью как у Reels
  o.onStep?.('склеиваю ролик');
  fs.writeFileSync(path.join(work, 'list.txt'), ['ffconcat version 1.0', ...list].join('\n') + '\n');
  const args = ['-y', '-f', 'concat', '-safe', '0', '-i', 'list.txt', '-i', mixWav];
  const audioIdx = 1;
  const logoFile = settings.logo.file && fs.existsSync(settings.logo.file) ? settings.logo.file : '';
  if (logoFile) args.push('-loop', '1', '-i', logoFile);
  const fc = [`[0:v]fps=${fps},setpts=PTS-STARTPTS,format=yuv420p[vc]`];
  fc.push('[vc]ass=subs.ass:fontsdir=fonts[vs]');
  if (logoFile) {
    const lw = even(W * Math.max(5, Math.min(40, Number(settings.logo.size) || 16)) / 100);
    const m = Math.round(W * 0.045);
    const pos = { 'top-left': `${m}:${Math.round(H * 0.06)}`, 'top-right': `W-w-${m}:${Math.round(H * 0.06)}`, 'bottom-left': `${m}:H-h-${Math.round(H * 0.3)}`, 'bottom-right': `W-w-${m}:H-h-${Math.round(H * 0.3)}` }[settings.logo.position] || `W-w-${m}:${Math.round(H * 0.06)}`;
    fc.push(`[${audioIdx + 1}:v]scale=${lw}:-1,format=rgba,colorchannelmixer=aa=${(Math.max(10, Math.min(100, Number(settings.logo.opacity) || 90)) / 100).toFixed(2)}[lg]`);
    fc.push(`[vs][lg]overlay=${pos}:shortest=1[vout]`);
  } else fc.push('[vs]null[vout]');
  fc.push(`[${audioIdx}:a]aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo,apad,atrim=duration=${f3(T)}[aout]`);
  const rate = o.maxMb ? rateFor(T, o.maxMb) : 10000;
  args.push('-filter_complex', fc.join(';'), '-map', '[vout]', '-map', '[aout]', '-t', f3(T), '-r', String(fps),
    '-c:v', 'libx264', '-preset', scale < 1 || os.cpus().length < 3 ? 'veryfast' : 'medium', '-crf', '20', '-maxrate', `${rate}k`, '-bufsize', `${rate * 2}k`, '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', String(fps * 2),
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', o.outFile);
  fs.writeFileSync(path.join(work, 'filter.txt'), fc.join(';\n'));
  await runFf(args, { cwd: work, timeoutMs: 30 * 60000 });
  // обложка — середина выбранной сцены
  const ci = Math.max(0, Math.min(n - 1, (Number(o.cover) || 0) + shift));
  const coverAt = tl.scenes[ci].start + tl.scenes[ci].dur / 2;
  const cover = o.outFile.replace(/\.mp4$/, '.jpg');
  if (o.intro) fs.copyFileSync(o.intro.file, cover);
  else await runFf(['-y', '-ss', f3(coverAt), '-i', o.outFile, '-frames:v', '1', '-q:v', '3', cover], { timeoutMs: 60000 }).catch(() => {});
  for (const f of fs.readdirSync(work)) if (/^(?:scene|join)\d+\.(?:mov|wav)$/.test(f)) fs.rmSync(path.join(work, f), { force: true });
  for (const f of [musicWav, mixWav]) fs.rmSync(f, { force: true });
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

/** Разложить звук съёмки по ролику: у каждой сцены своё место и громкость, на переходах одна тает в другой. */
export function layScenes(list, T, rate = 48000) {
  const N = Math.max(1, Math.round(T * rate)), out = [new Float32Array(N), new Float32Array(N)];
  for (const s of list) {
    const len = s.ch[0].length, at = Math.round(s.at * rate), a = Math.max(0.01, s.fadeIn) * rate, b = Math.max(0.01, s.fadeOut) * rate;
    for (let c = 0; c < 2; c++) { const src = s.ch[c] || s.ch[0]; for (let j = Math.max(0, -at); j < len && at + j < N; j++) out[c][at + j] += src[j] * s.gain * Math.min(1, j / a, (len - j) / b); }
  }
  return { rate, ch: out };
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

/** Сколько кбит/с отдать картинке, чтобы ролик уместился в mb мегабайт. Очень длинному — не меньше 2500: дальше лучше уменьшить кадр. */
export function rateFor(seconds, mb) { return Math.round(Math.max(2500, Math.min(10000, (mb * 8388.608) / (seconds + 2) - 210))); }
/** Лёгкая копия для Telegram (боты могут отправлять до 50 МБ). */
export async function telegramCopy(file, out) {
  if (fs.statSync(file).size < 48 * 1024 * 1024) return file;
  await runFf(['-y', '-i', file, '-vf', 'scale=720:1280', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '27', '-maxrate', '4M', '-bufsize', '8M', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', out]);
  return out;
}
