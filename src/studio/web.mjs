// Студия в панели: ролики, материалы, голос, музыка, логотип, публикация.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { config, patchConfig, paths, log } from '../config.mjs';
import * as studio from './index.mjs';
import * as tts from './tts.mjs';
import { studioBotStatus, syncStudioBot, unbindStudioBot } from './bot.mjs';
import { sendFile, checkPublishing } from './instagram.mjs';
import * as edit from './edit.mjs';
import { ffmpegStatus, runFf, FONTS_DIR } from './ffmpeg.mjs';
import { buildAss } from './text.mjs';
import { SUB_DEFAULTS } from './defaults.mjs';
import { fullCaption } from './plan.mjs';

const musicDir = () => path.join(paths.studio, 'music');
const brandDir = () => path.join(paths.studio, 'brand');
const samplesDir = () => path.join(paths.studio, 'samples');
const safeName = (n) => String(n || 'file').replace(/[\\/:*?"<>|\x00-\x1f]+/g, '_').replace(/^\.+/, '').slice(0, 100) || 'file';

/** Записать загружаемый файл прямо на диск (видео бывают по сотне мегабайт). */
export function saveUpload(req, file, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const out = fs.createWriteStream(file);
    req.on('data', (c) => { size += c.length; if (size > limit) { req.destroy(); out.destroy(); fs.rm(file, { force: true }, () => {}); reject(Object.assign(new Error('Файл слишком большой'), { status: 413 })); } });
    req.pipe(out);
    out.on('finish', () => resolve(size));
    out.on('error', reject);
    req.on('error', reject);
  });
}

/** Ролик для панели: без путей к файлам на диске. */
function forClient(p) {
  if (!p) return null;
  const { video, preview, cover, ...rest } = p;
  return {
    ...rest,
    assets: p.assets.map(({ file, ...a }) => a),
    hasVideo: !!(video && fs.existsSync(video)), hasCover: !!(cover && fs.existsSync(cover)),
    videoMb: video && fs.existsSync(video) ? Math.round(fs.statSync(video).size / 1048576 * 10) / 10 : 0,
    building: studio.isBuilding(p.id),
  };
}

export function studioRoutes(route, httpError) {
  const need = (id) => { const p = studio.getProject(id); if (!p) throw httpError(404, 'Нет такого ролика'); return p; };

  route('GET', '/api/studio', () => {
    const c = config();
    let music = [];
    try { music = fs.readdirSync(musicDir()).filter((f) => /\.(mp3|m4a|aac|wav|ogg|flac)$/i.test(f)).sort(); } catch {}
    return {
      enabled: c.studio?.enabled !== false,
      projects: studio.listProjects({ limit: 60 }).filter((p) => p.status !== 'draft' || p.assets.length || p.prompt || p.via === 'panel').map(forClient),
      counts: studio.studioCounts(),
      bot: studioBotStatus(), ffmpeg: ffmpegStatus(), voice: tts.ttsStatus(),
      publish: { token: !!c.channels.instagram?.token, publicUrl: c.panel.publicUrl || '' },
      music, logo: c.studio?.video?.logo?.file || '', platform: process.platform,
      providers: tts.VOICE_PROVIDERS, openaiVoices: tts.OPENAI_VOICES, geminiVoices: tts.GEMINI_VOICES.map((v) => [v.id, `${v.id}: ${v.about}`]),
    };
  });

  // ---------- ролики ----------
  route('POST', '/api/studio/projects', (q, p, b) => forClient(studio.createProject({ prompt: b.prompt || '', via: 'panel' })));
  route('GET', '/api/studio/projects/:id', (q, p) => forClient(need(p.id)));
  route('POST', '/api/studio/projects/:id', (q, p, b) => {
    need(p.id);
    if (b.prompt !== undefined) studio.setPrompt(p.id, b.prompt);
    if (b.caption !== undefined) studio.setCaption(p.id, b.caption);
    return forClient(studio.getProject(p.id));
  });
  route('POST', '/api/studio/projects/:id/upload', async (q, p, req) => {
    need(p.id);
    const name = safeName(q.get('name'));
    const prob = studio.mediaProblem(name);
    if (prob) throw httpError(400, `${name}: ${prob}`);
    const dir = path.join(paths.studio, 'incoming');
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}${path.extname(name)}`);
    await saveUpload(req, tmp, studio.MAX_UPLOAD);
    try { return forClient(await studio.addAsset(p.id, tmp, { name, note: String(q.get('note') || '') })); }
    catch (e) { fs.rmSync(tmp, { force: true }); throw httpError(400, e.message); }
  }, { stream: true });
  route('POST', '/api/studio/projects/:id/assets/:n/delete', (q, p) => { need(p.id); return forClient(studio.removeAsset(p.id, Number(p.n))); });
  route('POST', '/api/studio/projects/:id/build', (q, p, b) => {
    const pr = need(p.id);
    if (!pr.assets.length) throw httpError(400, 'Сначала добавьте видео или фото');
    studio.buildProject(p.id, { feedback: String(b.feedback || '').trim(), replan: b.replan !== false }).catch(() => {});
    return { ok: true };
  });
  route('POST', '/api/studio/projects/:id/publish', (q, p) => {
    const pr = need(p.id);
    if (!pr.video) throw httpError(400, 'Ролик ещё не собран');
    studio.publishProject(p.id).catch(() => {});
    return { ok: true };
  });
  route('POST', '/api/studio/projects/:id/queue', (q, p, b) => { need(p.id); try { return forClient(studio.queueProject(p.id, Number(b.at) || null)); } catch (e) { throw httpError(400, e.message); } });
  route('POST', '/api/studio/projects/:id/unqueue', (q, p) => { need(p.id); return forClient(studio.unqueueProject(p.id)); });
  route('POST', '/api/studio/projects/:id/delete', (q, p) => { studio.deleteProject(p.id); return { ok: true }; });
  route('POST', '/api/studio/projects/:id/caption/reset', (q, p) => { const pr = need(p.id); if (pr.plan) studio.setCaption(p.id, fullCaption(pr.plan.caption, pr.plan.hashtags)); return forClient(studio.getProject(p.id)); });
  route('GET', '/api/studio/file/:id/:kind', (q, p, b, res, req) => {
    const pr = need(p.id);
    let file = '';
    if (p.kind === 'video') file = pr.video;
    else if (p.kind === 'cover') file = pr.cover;
    else if (/^asset\d+$/.test(p.kind)) file = pr.assets.find((a) => a.n === Number(p.kind.slice(5)))?.file || '';
    if (!file || !fs.existsSync(file)) throw httpError(404, 'Нет файла');
    if (q.get('download')) res.setHeader('content-disposition', `attachment; filename="reel-${pr.id}${path.extname(file)}"`);
    sendFile(req, res, file);
    return undefined;
  });
  route('POST', '/api/studio/check', async () => checkPublishing());

  // ---------- ручной редактор ролика ----------
  const tidy = (fn) => async (...a) => { try { return await fn(...a); } catch (e) { throw e.status ? e : httpError(400, e.message); } };
  route('GET', '/api/studio/edit/:id', (q, p) => { need(p.id); return edit.editState(p.id); });
  route('POST', '/api/studio/edit/:id/draft', tidy((q, p, b) => edit.saveDraft(p.id, b?.plan || null, b?.version)));
  route('POST', '/api/studio/edit/:id/build', tidy((q, p, b) => edit.buildEdited(p.id, b?.plan, b?.version)));
  route('POST', '/api/studio/edit/:id/say', tidy(async (q, p, b) => ({ bank: await edit.sayPhrases(p.id, b?.says, b?.version) })));
  route('POST', '/api/studio/edit/:id/cover', tidy((q, p, b) => edit.tryCover(p.id, b?.plan)));
  route('POST', '/api/studio/edit/:id/past', tidy((q, p, b) => edit.pastPlan(p.id, b?.at)));
  route('POST', '/api/studio/edit/:id/upload', tidy(async (q, p, req) => {
    need(p.id);
    const name = safeName(q.get('name')), prob = studio.mediaProblem(name), dir = path.join(paths.studio, 'incoming');
    if (prob) throw httpError(400, `${name}: ${prob}`);
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `${Date.now()}-${crypto.randomBytes(3).toString('hex')}${path.extname(name)}`);
    await saveUpload(req, tmp, studio.MAX_UPLOAD);
    try { return await edit.addFile(p.id, tmp, name); } finally { fs.rmSync(tmp, { force: true }); }
  }), { stream: true });
  route('GET', '/api/studio/edit/:id/clips', (q, p) => { need(p.id); return { clips: edit.shelfClips(p.id).map((c) => ({ id: c.id, kind: c.kind, seconds: Math.round(c.duration || 0), about: [...new Set((c.seen?.moments || []).map((m) => m.seen))].slice(0, 3).join(', '), thumb: `/api/tg-channel/clip/${c.id}/thumb` })) }; });
  route('POST', '/api/studio/edit/:id/clip', tidy((q, p, b) => edit.takeClip(p.id, b?.clip)));
  route('GET', '/api/studio/edit/:id/file/:name', (q, p, b, res, req) => {
    const file = edit.editFile(p.id, p.name);
    if (!file) throw httpError(404, 'Нет файла');
    sendFile(req, res, file, undefined, 'private, max-age=86400');
    return undefined;
  });
  // шрифт субтитров: в редакторе слова должны выглядеть так же, как в ролике
  route('GET', '/api/studio/font/:file', (q, p, b, res, req) => {
    const file = path.join(FONTS_DIR, path.basename(p.file));
    if (!/\.(ttf|otf)$/i.test(file) || !fs.existsSync(file)) throw httpError(404, 'Нет шрифта');
    sendFile(req, res, file, 'font/ttf', 'private, max-age=604800');
    return undefined;
  });

  // ---------- голос ----------
  const keyErr = (e) => httpError(400, e.message);
  route('GET', '/api/studio/voice/models', async () => { try { return await tts.elevenModels(); } catch (e) { throw keyErr(e); } });
  route('GET', '/api/studio/voice/voices', async () => { try { return await tts.elevenVoices(); } catch (e) { throw keyErr(e); } });
  route('GET', '/api/studio/voice/library', async (q) => {
    try { return await tts.elevenLibrary({ q: q.get('q') || '', gender: q.get('gender') || '', age: q.get('age') || '', language: q.get('language') ?? 'ru', page: Number(q.get('page') || 0) }); } catch (e) { throw keyErr(e); }
  });
  route('POST', '/api/studio/voice/add', async (q, p, b) => { try { return await tts.elevenAddShared(b.owner, b.id, b.name); } catch (e) { throw keyErr(e); } });
  route('GET', '/api/studio/voice/usage', async () => { try { return await tts.elevenUsage(); } catch (e) { throw keyErr(e); } });
  route('GET', '/api/studio/voice/system', async () => tts.systemVoices());
  route('POST', '/api/studio/voice/clone', async (q, p, req) => {
    const dir = samplesDir();
    fs.mkdirSync(dir, { recursive: true });
    const tmp = path.join(dir, `clone-${Date.now()}${path.extname(safeName(q.get('file'))) || '.mp3'}`);
    await saveUpload(req, tmp, 50 * 1024 * 1024);
    try { return await tts.elevenClone(q.get('name') || 'Мой голос', [tmp]); } catch (e) { throw keyErr(e); } finally { fs.rmSync(tmp, { force: true }); }
  }, { stream: true });
  // прослушать: короткая фраза с текущими (ещё не сохранёнными) настройками
  route('POST', '/api/studio/voice/test', async (q, p, b) => {
    const dir = samplesDir();
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) if (/^test-/.test(f) && Date.now() - fs.statSync(path.join(dir, f)).mtimeMs > 3600000) fs.rmSync(path.join(dir, f), { force: true });
    const name = `test-${Date.now()}`;
    const over = b.voice || {};
    // ключи из панели приходят скрытыми («••••») — берём сохранённые
    for (const k of ['elevenlabs', 'openai']) if (over[k] && String(over[k].apiKey || '').startsWith('••••')) delete over[k].apiKey;
    try {
      const text = String(b.text || 'Ассаламу алейкум! Отель в пяти минутах от Харама, с видом на Каабу. Пишите — подберём номер под ваши даты.').slice(0, 400);
      const r = await tts.synthesize([text], path.join(dir, name), over);
      return { url: `/api/studio/voice/sample/${path.basename(r.file)}`, chars: r.chars, model: r.model, timed: r.timed };
    } catch (e) { throw httpError(400, e.message); }
  });
  route('GET', '/api/studio/voice/sample/:file', (q, p, b, res, req) => {
    const file = path.join(samplesDir(), path.basename(p.file));
    if (!fs.existsSync(file)) throw httpError(404, 'Нет файла');
    sendFile(req, res, file);
    return undefined;
  });
  // наборы голоса: сохранить текущие настройки под именем, применить, удалить
  route('POST', '/api/studio/presets', (q, p, b) => {
    const v = tts.voiceCfg();
    const voice = { provider: v.provider, tone: v.tone, gemini: v.gemini, elevenlabs: { ...v.elevenlabs, apiKey: undefined }, openai: { ...v.openai, apiKey: undefined }, system: v.system };
    delete voice.elevenlabs.apiKey; delete voice.openai.apiKey;
    const name = String(b.name || '').trim().slice(0, 40) || `Голос ${(v.presets || []).length + 1}`;
    const presets = [...(v.presets || []).filter((x) => x.name !== name), { id: crypto.randomBytes(4).toString('hex'), name, voice }];
    patchConfig({ studio: { voice: { presets } } });
    return { ok: true, presets };
  });
  route('POST', '/api/studio/presets/apply', (q, p, b) => {
    const v = tts.voiceCfg();
    const pr = (v.presets || [])[Number(b.index)];
    if (!pr) throw httpError(404, 'Нет такого набора');
    patchConfig({ studio: { voice: { ...pr.voice, presets: v.presets } } });
    return { ok: true };
  });
  route('POST', '/api/studio/presets/delete', (q, p, b) => {
    const v = tts.voiceCfg();
    patchConfig({ studio: { voice: { presets: (v.presets || []).filter((_, i) => i !== Number(b.index)) } } });
    return { ok: true };
  });

  // ---------- музыка и логотип ----------
  route('POST', '/api/studio/music/upload', async (q, p, req) => {
    const name = safeName(q.get('name'));
    if (!/\.(mp3|m4a|aac|wav|ogg|flac)$/i.test(name)) throw httpError(400, 'Музыка: MP3, M4A, WAV, OGG или FLAC');
    fs.mkdirSync(musicDir(), { recursive: true });
    await saveUpload(req, path.join(musicDir(), name), 60 * 1024 * 1024);
    return { ok: true, name };
  }, { stream: true });
  route('POST', '/api/studio/music/delete', (q, p, b) => { fs.rmSync(path.join(musicDir(), path.basename(String(b.name || ''))), { force: true }); return { ok: true }; });
  route('GET', '/api/studio/music/:name', (q, p, b, res, req) => {
    const file = path.join(musicDir(), path.basename(decodeURIComponent(p.name)));
    if (!fs.existsSync(file)) throw httpError(404, 'Нет файла');
    sendFile(req, res, file);
    return undefined;
  });
  route('POST', '/api/studio/logo/upload', async (q, p, req) => {
    const ext = path.extname(safeName(q.get('name'))).toLowerCase();
    if (!['.png', '.jpg', '.jpeg', '.webp'].includes(ext)) throw httpError(400, 'Логотип: PNG (лучше с прозрачным фоном) или JPG');
    fs.mkdirSync(brandDir(), { recursive: true });
    for (const f of fs.readdirSync(brandDir())) if (/^logo\./.test(f)) fs.rmSync(path.join(brandDir(), f), { force: true });
    await saveUpload(req, path.join(brandDir(), 'logo' + ext), 10 * 1024 * 1024);
    patchConfig({ studio: { video: { logo: { file: 'logo' + ext } } } });
    return { ok: true };
  }, { stream: true });
  route('POST', '/api/studio/logo/delete', () => { fs.rmSync(brandDir(), { recursive: true, force: true }); patchConfig({ studio: { video: { logo: { file: '' } } } }); return { ok: true }; });
  route('GET', '/api/studio/logo', (q, p, b, res, req) => {
    const f = config().studio?.video?.logo?.file;
    const file = f ? path.join(brandDir(), path.basename(f)) : '';
    if (!file || !fs.existsSync(file)) throw httpError(404, 'Нет логотипа');
    sendFile(req, res, file);
    return undefined;
  });

  // ---------- предпросмотр субтитров: настоящий кадр с текущими настройками ----------
  route('POST', '/api/studio/preview', async (q, p, b) => {
    const dir = path.join(samplesDir(), 'preview');
    fs.mkdirSync(path.join(dir, 'fonts'), { recursive: true });
    for (const f of fs.readdirSync(FONTS_DIR)) if (/\.(ttf|otf)$/i.test(f) && !fs.existsSync(path.join(dir, 'fonts', f))) fs.copyFileSync(path.join(FONTS_DIR, f), path.join(dir, 'fonts', f));
    const style = { ...SUB_DEFAULTS, ...(config().studio?.subtitles || {}), ...(b.subtitles || {}) };
    const t = [['Отель', 0.1, 0.5], ['в', 0.55, 0.62], ['пяти', 0.7, 1.2], ['минутах', 1.25, 1.7], ['от', 1.75, 1.85], ['Харама', 1.9, 2.4]];
    const words = t.map(([text, start, end]) => ({ text, start, end, part: 0 }));
    fs.writeFileSync(path.join(dir, 'subs.ass'), buildAss({ W: 1080, H: 1920, words, style, hook: { text: b.hook || 'Вид на Каабу из номера', start: 0, end: 3 } }));
    const last = studio.listProjects({ limit: 30 }).find((x) => x.cover && fs.existsSync(x.cover));
    const logoName = config().studio?.video?.logo?.file;
    const logo = logoName ? path.join(brandDir(), path.basename(logoName)) : '';
    const v = config().studio?.video?.logo || {};
    const args = ['-y', ...(last ? ['-loop', '1', '-t', '2', '-i', last.cover] : ['-f', 'lavfi', '-t', '2', '-i', 'color=c=0x2f5d55:s=1080x1920:r=30'])];
    let fc = '[0:v]scale=1080:1920:force_original_aspect_ratio=increase,crop=1080:1920,setsar=1,ass=subs.ass:fontsdir=fonts[s]';
    if (logo && fs.existsSync(logo)) {
      args.push('-loop', '1', '-t', '2', '-i', logo);
      const lw = Math.round(1080 * Math.max(5, Math.min(40, Number(v.size) || 16)) / 200) * 2;
      const pos = { 'top-left': '49:115', 'top-right': 'W-w-49:115', 'bottom-left': '49:H-h-576', 'bottom-right': 'W-w-49:H-h-576' }[v.position] || 'W-w-49:115';
      fc += `;[1:v]scale=${lw}:-1,format=rgba,colorchannelmixer=aa=${(Math.max(10, Math.min(100, Number(v.opacity) || 90)) / 100).toFixed(2)}[lg];[s][lg]overlay=${pos}[o]`;
    } else fc += ';[s]null[o]';
    const name = `prev-${Date.now()}.jpg`;
    for (const f of fs.readdirSync(samplesDir())) if (/^prev-/.test(f)) fs.rmSync(path.join(samplesDir(), f), { force: true });
    await runFf([...args, '-filter_complex', fc, '-map', '[o]', '-ss', '1.0', '-frames:v', '1', '-q:v', '3', path.join(samplesDir(), name)], { cwd: dir, timeoutMs: 60000 });
    return { url: `/api/studio/voice/sample/${name}` };
  });

  // ---------- Telegram-бот Студии ----------
  route('POST', '/api/studio/telegram/unbind', () => { unbindStudioBot(); return { ok: true }; });
  route('POST', '/api/studio/telegram/retry', async () => { await syncStudioBot(); return studioBotStatus(); });
  void log;
}

