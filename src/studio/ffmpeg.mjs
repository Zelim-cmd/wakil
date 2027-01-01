// Программа монтажа ffmpeg: ставится сама вместе с библиотеками (пакет ffmpeg-static), а если её нет —
// берём ffmpeg из системы (Homebrew и т. п.). Здесь же — сведения о видео, кадры для ИИ и поиск пауз в речи.
import fs from 'node:fs';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { ROOT, log } from '../config.mjs';
import { findBin, execBin } from '../sysbin.mjs';

const require = createRequire(import.meta.url);
export const FONTS_DIR = path.join(ROOT, 'assets', 'fonts');

function findInPath(name) {
  for (const d of [...(process.env.PATH || '').split(path.delimiter), '/opt/homebrew/bin', '/usr/local/bin']) {
    for (const e of process.platform === 'win32' ? ['.exe', ''] : ['']) { const f = path.join(d, name + e); try { if (fs.statSync(f).isFile()) return f; } catch {} }
  }
  return null;
}
function staticPath() { try { const p = require('ffmpeg-static'); return p && fs.existsSync(p) ? p : null; } catch { return null; } }

let cached = null;
let installing = null;
let lastError = '';
const filterCache = new Map();
/** Какие фильтры умеет эта сборка ffmpeg (сборка ffmpeg-static для Linux — без drawtext). */
function filtersOf(bin) {
  if (!filterCache.has(bin)) {
    let out = '';
    try { out = execFileSync(bin, ['-hide_banner', '-filters'], { encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }); } catch {}
    filterCache.set(bin, new Set([...out.matchAll(/^\s*[A-Z.|]{2,3}\s+(\w+)\s/gm)].map((m) => m[1])));
  }
  return filterCache.get(bin);
}
/** ffmpeg: свой из пакета ffmpeg-static или системный; если один из них не умеет надписи на кадрах — берём другой. */
export function ffmpegPath() {
  if (cached && fs.existsSync(cached)) return cached;
  const all = [...new Set([staticPath(), findInPath('ffmpeg')].filter(Boolean))];
  cached = (all.length > 1 && all.find((b) => filtersOf(b).has('drawtext'))) || all[0] || null;
  return cached;
}
/** Умеет ли выбранный ffmpeg этот фильтр. */
export const ffmpegHas = (filter) => { const b = ffmpegPath(); return !!b && filtersOf(b).has(filter); };

/** Найти ffmpeg; если пакет установлен, но сама программа не скачалась (npm мог не запустить скрипт) — скачать. */
export async function ensureFfmpeg() {
  const p = ffmpegPath();
  if (p) return p;
  let pkgDir = null;
  try { pkgDir = path.dirname(require.resolve('ffmpeg-static/package.json')); } catch {}
  if (!pkgDir) { lastError = 'Нет программы монтажа. Закройте Вакиль и запустите снова — лаунчер доставит её сам.'; throw new Error(lastError); }
  installing ||= new Promise((resolve) => {
    log('Студия: скачиваю программу монтажа (ffmpeg, ≈45 МБ)…');
    const c = spawn(process.execPath, [path.join(pkgDir, 'install.js')], { cwd: pkgDir, windowsHide: true });
    let err = '';
    c.stderr.on('data', (d) => { err += d; });
    c.on('error', (e) => resolve(e.message));
    c.on('close', (code) => resolve(code === 0 ? '' : err.slice(-300) || `код ${code}`));
  }).finally(() => { installing = null; });
  const e = await installing;
  cached = null;
  const found = ffmpegPath();
  if (!found) { lastError = `Не удалось скачать программу монтажа${e ? ': ' + e : ''}. Проверьте интернет.`; throw new Error(lastError); }
  lastError = '';
  return found;
}
export function ffmpegStatus() { return { ready: !!ffmpegPath(), error: ffmpegPath() ? '' : lastError || 'программа монтажа не найдена' }; }

/** Чем запускать монтаж. На сервере рядом работает бот, а процессор один: монтаж берёт только свободное время, клиенты не ждут. */
export function ffCommand(bin, platform = process.platform) { return platform === 'linux' && fs.existsSync('/usr/bin/nice') ? ['/usr/bin/nice', ['-n', '19', bin]] : [bin, []]; }
/** Запустить ffmpeg. Возвращает stderr (там все сведения); при ошибке — исключение с хвостом журнала. */
export async function runFf(args, { timeoutMs = 20 * 60000, allowFail = false, cwd } = {}) {
  const bin = await ensureFfmpeg();
  return new Promise((resolve, reject) => {
    const [cmd, before] = ffCommand(bin), c = spawn(cmd, [...before, '-hide_banner', '-nostdin', ...args], { windowsHide: true, cwd });
    // если на сервере кончится память, система закроет монтаж, а не бота
    if (process.platform === 'linux' && c.pid) try { fs.writeFileSync(`/proc/${c.pid}/oom_score_adj`, '1000'); } catch {}
    let err = '';
    const timer = setTimeout(() => { try { c.kill('SIGKILL'); } catch {} }, timeoutMs);
    c.stderr.on('data', (d) => { err += d; if (err.length > 400000) err = err.slice(-200000); });
    c.stdout.on('data', () => {});
    c.on('error', (e) => { clearTimeout(timer); reject(e); });
    c.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0 || allowFail) resolve(err);
      else { const e = new Error('ffmpeg: ' + err.split('\n').filter((l) => l.trim()).slice(-4).join(' | ').slice(-600)); e.log = err; reject(e); }
    });
  });
}

const IMAGE_EXT = /\.(jpe?g|png|webp|bmp|gif|tiff?|heic|heif)$/i;
/** Сведения о файле: вид (video/image/audio), длительность, размер кадра с учётом поворота, есть ли звук. */
export async function probe(file) {
  const err = await runFf(['-i', file], { allowFail: true, timeoutMs: 60000 });
  const dur = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
  const duration = dur ? Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]) : 0;
  const v = /Stream #[^\n]*Video: ([^\n]*)/.exec(err);
  const a = /Stream #[^\n]*Audio: /.test(err);
  let width = 0, height = 0, fps = 0;
  if (v) {
    const s = /\b(\d{2,5})x(\d{2,5})\b/.exec(v[1]); if (s) { width = Number(s[1]); height = Number(s[2]); }
    const f = /([\d.]+) fps/.exec(v[1]); if (f) fps = Number(f[1]);
  }
  const rot = /rotation of (-?[\d.]+) degrees/.exec(err) || /rotate\s*:\s*(-?\d+)/.exec(err);
  if (rot && Math.abs(Math.round(Number(rot[1]))) % 180 === 90) [width, height] = [height, width];
  // фото с телефона: поворот записан меткой EXIF — ffmpeg поворачивает картинку, но размер сообщает до поворота
  else if (/\.jpe?g$/i.test(file) && jpegOrientation(file) >= 5) [width, height] = [height, width];
  const still = !!v && (IMAGE_EXT.test(file) || /\b(mjpeg|png|webp|bmp|gif|tiff)\b/.test(v[1]) && duration < 0.2);
  const kind = !v ? (a ? 'audio' : 'unknown') : still ? 'image' : 'video';
  if (kind === 'unknown') throw new Error('не похоже на видео или фото');
  return { kind, duration: kind === 'image' ? 0 : duration, width, height, fps, hasAudio: a && kind === 'video' };
}

/** Метка поворота EXIF у JPEG (1 — как есть; 6 и 8 — повернуть на 90°). */
export function jpegOrientation(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const b = Buffer.alloc(131072);
    const n = fs.readSync(fd, b, 0, b.length, 0);
    fs.closeSync(fd);
    if (b[0] !== 0xff || b[1] !== 0xd8) return 1;
    let p = 2;
    while (p + 4 < n && b[p] === 0xff) {
      const marker = b[p + 1], len = b.readUInt16BE(p + 2);
      if (marker === 0xe1 && b.toString('binary', p + 4, p + 10) === 'Exif\0\0') {
        const t = p + 10, le = b.toString('ascii', t, t + 2) === 'II';
        const u16 = (o) => (le ? b.readUInt16LE(o) : b.readUInt16BE(o)), u32 = (o) => (le ? b.readUInt32LE(o) : b.readUInt32BE(o));
        const ifd = t + u32(t + 4), count = u16(ifd);
        for (let i = 0; i < count; i++) { const e = ifd + 2 + i * 12; if (e + 12 > n) break; if (u16(e) === 0x0112) return u16(e + 8) || 1; }
        return 1;
      }
      if (marker === 0xda) break;
      p += 2 + len;
    }
  } catch {}
  return 1;
}

/**
 * Фото в обычный JPEG (HEIC с iPhone и прочее): сначала ffmpeg; если он не справился —
 * на Mac встроенный sips, на Linux — libheif (heif-dec / heif-convert) или ImageMagick.
 */
export async function toJpeg(file, out, maxSide = 3000) {
  const scale = ['-vf', `scale='min(${maxSide},iw)':'min(${maxSide},ih)':force_original_aspect_ratio=decrease`, '-frames:v', '1', '-q:v', '2'];
  const made = () => fs.existsSync(out) && fs.statSync(out).size > 0;
  let first;
  try {
    await runFf(['-y', '-i', file, ...scale, out], { timeoutMs: 120000 });
    if (made()) return out;
  } catch (e) { first = e; }
  if (process.platform === 'darwin') {
    await execBin('/usr/bin/sips', ['-s', 'format', 'jpeg', '-Z', String(maxSide), file, '--out', out]).catch(() => { throw new Error('не удалось открыть фото'); });
    return out;
  }
  if (process.platform === 'win32') throw first || new Error('не удалось открыть фото');
  const heif = findBin('heif-dec') || findBin('heif-convert');
  if (heif && /\.(heic|heif|avif)$/i.test(file)) {
    const full = out + '.full.jpg';
    try {
      await execBin(heif, ['-q', '92', file, full]);
      await runFf(['-y', '-i', full, ...scale, out], { timeoutMs: 120000 });
      if (made()) return out;
    } finally { fs.rmSync(full, { force: true }); }
  }
  const magick = findBin('magick') || findBin('convert');
  if (magick) {
    await execBin(magick, [file + '[0]', '-auto-orient', '-resize', `${maxSide}x${maxSide}>`, '-quality', '92', out]);
    if (made()) return out;
  }
  throw first || new Error('не удалось открыть фото');
}

const fmtT = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
/**
 * Лист кадров для ИИ: по умолчанию 6 кадров видео сеткой 3×2, на каждом — время. ИИ по нему выбирает куски для монтажа.
 * times — свои моменты вместо равномерных, labels — свои подписи вместо времени, w×h — размер одного кадра.
 * @returns {Promise<{file:string, times:number[]}>}
 */
export async function contactSheet(file, duration, out, { n = 6, tile = 320, w = tile, h = tile, cols = 3, times = null, labels = null, light = false, field = '' } = {}) {
  times ||= Array.from({ length: n }, (_, i) => Math.max(0, Math.min(duration - 0.1, (duration * (i + 0.5)) / n)));
  const font = path.join(FONTS_DIR, 'Montserrat-Bold.ttf').replace(/\\/g, '/').replace(/:/g, '\\:');
  const inputs = [], parts = [], raw = `${out}.gray`;
  const label = ffmpegHas('drawtext'); // без drawtext (ffmpeg-static на Linux) — кадры без подписи времени
  times.forEach((t, i) => {
    // точный кадр, а не ближайший опорный: в пережатых видео опорный бывает раз в 8 секунд, и лист получался не о том времени или не получался вовсе
    inputs.push('-ss', t.toFixed(2), '-i', file);
    if (light) parts.push(`[${i}:v]split=2[c${i}][l${i}]`, `[l${i}]scale=32:32,format=gray[g${i}]`);
    parts.push(`[${light ? `c${i}` : `${i}:v`}]scale=${w}:${h}:force_original_aspect_ratio=decrease,pad=${w}:${h}:(ow-iw)/2:(oh-ih)/2:color=black,` +
      (label ? `drawtext=fontfile='${font}':text='${(labels?.[i] ?? fmtT(t)).replace(/['\\]/g, '').replace(/:/g, '\\:')}':x=8:y=8:fontsize=26:fontcolor=white:box=1:boxcolor=black@0.6:boxborderw=6,` : '') + `setsar=1[t${i}]`);
  });
  fs.rmSync(out, { force: true });
  const layout = times.map((_, i) => `${(i % cols) * w}_${Math.floor(i / cols) * h}`).join('|');
  if (light) parts.push(times.length === 1 ? '[g0]null[g]' : `${times.map((_, i) => `[g${i}]`).join('')}vstack=inputs=${times.length}[g]`);
  const fc = `${parts.join(';')};${times.length === 1 ? '[t0]null[o]' : `${times.map((_, i) => `[t${i}]`).join('')}xstack=inputs=${times.length}:layout=${layout}:fill=black[o]`}`;
  await runFf(['-y', ...inputs, '-filter_complex', fc, '-map', '[o]', '-frames:v', '1', '-q:v', '4', out, ...(light ? ['-map', '[g]', '-frames:v', '1', '-f', 'rawvideo', raw] : [])], { timeoutMs: 180000 });
  if (!fs.existsSync(out)) throw new Error('кадры видео не читаются, пришлите его ещё раз');
  if (!light) return { file: out, times };
  // яркость: темнее этого числа (0-255) три четверти точек. Меньше 45 — кадр почти чёрный; ночной кадр с огнями сюда не попадает
  // field — цвет поля вокруг широкого кадра: строки, где только поле, не считаем, иначе светлое фото на тёмном поле сойдёт за чёрное
  const c = /^#[0-9a-f]{6}$/i.test(field) ? parseInt(field.slice(1), 16) : -1, tone = c < 0 ? -99 : 0.299 * (c >> 16) + 0.587 * ((c >> 8) & 255) + 0.114 * (c & 255);
  const px = fs.readFileSync(raw), bright = times.map((_, i) => {
    const all = [...px.subarray(i * 1024, (i + 1) * 1024)], own = all.filter((_, k) => { const at = k - (k % 32); return !all.slice(at, at + 32).every((x) => Math.abs(x - tone) <= 4); });
    const some = (own.length >= 96 ? own : all).sort((a, b) => a - b);
    return some[Math.floor(some.length * 0.75) - 1];
  }), dark = bright.map((x) => x < 45);
  fs.rmSync(raw, { force: true });
  return { file: out, times, bright, dark };
}

/** Уменьшенная копия фото для ИИ (экономит лимит). */
export async function thumb(file, out, side = 768) {
  await runFf(['-y', '-i', file, '-vf', `scale=${side}:${side}:force_original_aspect_ratio=decrease`, '-frames:v', '1', '-q:v', '4', out], { timeoutMs: 60000 });
  return out;
}

/** Паузы в речи (для синхронизации субтитров, если сервис озвучки не прислал время слов). */
export async function silences(file, { noise = -32, min = 0.18 } = {}) {
  const err = await runFf(['-i', file, '-af', `silencedetect=noise=${noise}dB:d=${min}`, '-f', 'null', '-'], { timeoutMs: 120000 });
  const out = [];
  let start = null;
  for (const line of err.split('\n')) {
    const s = /silence_start: (-?[\d.]+)/.exec(line); if (s) start = Math.max(0, Number(s[1]));
    const e = /silence_end: ([\d.]+)/.exec(line); if (e && start != null) { out.push([start, Number(e[1])]); start = null; }
  }
  return out;
}

/** Длительность звука в секундах. */
export async function audioDuration(file) {
  const err = await runFf(['-i', file], { allowFail: true, timeoutMs: 60000 });
  const d = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(err);
  return d ? Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3]) : 0;
}
