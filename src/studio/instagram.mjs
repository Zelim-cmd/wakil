// Публикация Reels в Instagram (официальный API, вход через Instagram — тот же ключ, что у сообщений Instagram в Вакиле,
// но с правом instagram_business_content_publish). Instagram сам забирает видео по ссылке — поэтому нужен адрес
// в интернете (ngrok из «Подключений»): на время публикации Вакиль отдаёт по нему только этот файл по секретной ссылке.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { config, log } from '../config.mjs';

const ig = () => config().channels.instagram || {};
const base = () => `https://graph.instagram.com/${ig().apiVersion || 'v23.0'}`;

// ---------- секретные ссылки на файл ----------
const shared = new Map(); // token → { file, until }
export function shareFile(file, ttlMs = 3 * 3600000) {
  const token = crypto.randomBytes(18).toString('hex');
  shared.set(token, { file, until: Date.now() + ttlMs });
  for (const [k, v] of shared) if (v.until < Date.now()) shared.delete(k);
  return token;
}
export function unshare(token) { shared.delete(token); }
export function publicBase() { return String(config().panel.publicUrl || '').trim().replace(/\/+$/, ''); }

/** Ответ на запрос из интернета (порт вебхуков): /studio/ping и /studio/v/<token>/<имя>.mp4. Поддерживает Range. */
export function servePublic(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (url.pathname === '/studio/ping') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end('wakil-studio-ok'); }
  const m = /^\/studio\/v\/([a-f0-9]{36})\/[\w.-]+$/.exec(url.pathname);
  const s = m && shared.get(m[1]);
  if (!s || s.until < Date.now() || !fs.existsSync(s.file) || !['GET', 'HEAD'].includes(req.method)) { res.writeHead(404, { 'content-type': 'text/plain' }); return res.end('not found'); }
  return sendFile(req, res, s.file);
}
export function sendFile(req, res, file, type, cache = 'no-store') {
  const size = fs.statSync(file).size;
  const ct = type || ({ '.mp4': 'video/mp4', '.jpg': 'image/jpeg', '.png': 'image/png', '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.webp': 'image/webp' }[path.extname(file).toLowerCase()] || 'application/octet-stream');
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  if (range && (range[1] || range[2])) {
    let a = range[1] ? Number(range[1]) : size - Number(range[2]);
    let b = range[1] && range[2] ? Number(range[2]) : size - 1;
    a = Math.max(0, a); b = Math.min(size - 1, b);
    if (a > b) { res.writeHead(416, { 'content-range': `bytes */${size}` }); return res.end(); }
    res.writeHead(206, { 'content-type': ct, 'content-length': b - a + 1, 'content-range': `bytes ${a}-${b}/${size}`, 'accept-ranges': 'bytes', 'cache-control': cache });
    if (req.method === 'HEAD') return res.end();
    return fs.createReadStream(file, { start: a, end: b }).pipe(res);
  }
  res.writeHead(200, { 'content-type': ct, 'content-length': size, 'accept-ranges': 'bytes', 'cache-control': cache });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

// ---------- API ----------
async function api(pathname, { method = 'GET', params = {} } = {}) {
  const token = ig().token;
  if (!token) throw new Error('Instagram не подключён: нет ключа (Подключения → Instagram)');
  const qs = new URLSearchParams(params);
  const url = `${base()}${pathname}${method === 'GET' && qs.size ? '?' + qs : ''}`;
  const r = await fetch(url, {
    method, signal: AbortSignal.timeout(60000),
    headers: { authorization: `Bearer ${token}`, ...(method === 'POST' ? { 'content-type': 'application/x-www-form-urlencoded' } : {}) },
    body: method === 'POST' ? qs.toString() : undefined,
  });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || j.error) {
    const m = j.error?.message || `HTTP ${r.status}`;
    const e = new Error(/permission|scope|not authorized|\(#10\)|\(#200\)/i.test(m)
      ? 'У ключа Instagram нет права публиковать (instagram_business_content_publish). Как добавить — docs/studio.md, раздел «Публикация».'
      : /limit|quota|\(#9\)|\(#4\)/i.test(m) ? `Instagram: достигнут лимит публикаций — ${m}` : `Instagram: ${m}`);
    e.code = j.error?.code; e.raw = m; throw e;
  }
  return j;
}

let meCache = null;
export async function igUser() {
  if (ig().igUserId) return ig().igUserId;
  if (meCache?.token === ig().token) return meCache.id;
  const j = await api('/me', { params: { fields: 'user_id,username' } });
  meCache = { token: ig().token, id: String(j.user_id || j.id), username: j.username };
  return meCache.id;
}

/** Готово ли всё для публикации: ключ, право, адрес в интернете. */
export async function checkPublishing() {
  const out = { token: !!ig().token, publicUrl: publicBase(), reachable: false, permission: false, quota: null, username: '', error: '' };
  try {
    const id = await igUser();
    out.username = meCache?.username || '';
    const q = await api(`/${id}/content_publishing_limit`, { params: { fields: 'quota_usage,config' } });
    out.permission = true;
    const d = q.data?.[0];
    if (d) out.quota = { used: d.quota_usage, total: d.config?.quota_total };
  } catch (e) { out.error = e.message; }
  if (out.publicUrl) {
    try {
      const r = await fetch(`${out.publicUrl}/studio/ping`, { signal: AbortSignal.timeout(15000), headers: { 'ngrok-skip-browser-warning': '1' } });
      out.reachable = r.ok && (await r.text()).includes('wakil-studio-ok');
      if (!out.reachable && !out.error) out.error = `Адрес ${out.publicUrl} не отвечает — запущен ли ngrok?`;
    } catch (e) { if (!out.error) out.error = `Адрес ${out.publicUrl} не отвечает: ${e.message}`; }
  } else if (!out.error) out.error = 'Нет адреса в интернете (Подключения → «Адрес в интернете»): Instagram забирает видео по ссылке.';
  out.ready = out.token && out.permission && out.reachable;
  return out;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pollMs = 5000;
export function setPollMs(ms) { pollMs = ms; }

/**
 * Опубликовать ролик. @returns {Promise<{id:string, permalink:string}>}
 */
export async function publishReel({ file, caption, coverMs = 0, shareToFeed = true, aiLabel = false, onStep }) {
  const pub = publicBase();
  if (!pub) throw new Error('Нет адреса в интернете (Подключения → «Адрес в интернете») — Instagram забирает видео по ссылке.');
  const id = await igUser();
  const token = shareFile(file);
  try {
    const videoUrl = `${pub}/studio/v/${token}/reel.mp4`;
    onStep?.('отправляю в Instagram');
    const c = await api(`/${id}/media`, { method: 'POST', params: {
      media_type: 'REELS', video_url: videoUrl, caption, share_to_feed: String(!!shareToFeed),
      ...(coverMs ? { thumb_offset: String(Math.round(coverMs)) } : {}), ...(aiLabel ? { is_ai_generated: 'true' } : {}),
    } });
    const creation = c.id;
    onStep?.('Instagram обрабатывает видео');
    const started = Date.now();
    for (;;) {
      await sleep(pollMs);
      const st = await api(`/${creation}`, { params: { fields: 'status_code,status' } });
      if (st.status_code === 'FINISHED') break;
      if (st.status_code === 'ERROR' || st.status_code === 'EXPIRED') throw new Error(`Instagram не принял видео: ${st.status || st.status_code}`);
      if (Date.now() - started > 15 * 60000) throw new Error('Instagram слишком долго обрабатывает видео — попробуйте позже');
    }
    onStep?.('публикую');
    const p = await api(`/${id}/media_publish`, { method: 'POST', params: { creation_id: creation } });
    let permalink = '';
    try { permalink = (await api(`/${p.id}`, { params: { fields: 'permalink' } })).permalink || ''; } catch {}
    log('Студия: опубликовано в Instagram', permalink || p.id);
    return { id: String(p.id), permalink };
  } finally { unshare(token); }
}

/** Статистика ролика: просмотры, охват, лайки, комментарии, репосты, сохранения. */
export async function reelInsights(mediaId) {
  const sets = ['views,reach,likes,comments,shares,saved', 'reach,likes,comments,shares,saved', 'reach,likes,comments'];
  for (const metric of sets) {
    try {
      const j = await api(`/${mediaId}/insights`, { params: { metric } });
      const out = {};
      for (const d of j.data || []) out[d.name] = Number(d.values?.[0]?.value ?? d.total_value?.value ?? 0);
      return { ...out, at: Date.now() };
    } catch (e) { if (!/metric|Invalid parameter|\(#100\)/i.test(e.raw || e.message)) throw e; }
  }
  return null;
}
