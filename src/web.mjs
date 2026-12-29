// Два сервера:
//  • панель управления — http://localhost:8790 (по умолчанию только с этого компьютера);
//  • вебхуки Meta — порт 8791: только приём сообщений WhatsApp (официальный) и Instagram. Его и открывают в интернет через ngrok.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { ROOT, paths, config, patchConfig, publicConfig, stripMasked, log } from './config.mjs';
import { get, all, run, insert, update, addEvent, kvGet } from './db.mjs';
import * as hub from './channels/hub.mjs';
import * as waqr from './channels/wa-qr.mjs';
import { signatureOk, verifyChallenge, onWhatsAppWebhook, onInstagramWebhook } from './channels/meta.mjs';
import { PRESETS, testAi, aiList, aiStatus, aiUsage, saveAiList, resetCooldown, listModels, aiLimits } from './ai/providers.mjs';
import { tunnelStatus } from './tunnel.mjs';
import { telegramStatus, telegramReady, unbindTelegram, syncTelegram, connectChannel, makePost } from './telegram.mjs';
import { listPosts, suggestHotels } from './tgchannel.mjs';
import { voiceStatus, VOICE_ENGINES, LOCAL_MODELS, preloadVoice } from './voice.mjs';
import { sendAsOwner, think, setCounterpart, setChatMode, composeReply } from './agent.mjs';
import { contactDraft, sendClientDraft, skipClientDraft } from './care.mjs';
import { notifyOwner } from './notify.mjs';
import { getInstruction, getInstructionDraft, approveInstruction, dropInstructionDraft, editInstruction, restoreInstruction, composeInstruction, saveInstructionDraft, archiveAbsorbed, unarchiveAbsorbed } from './instruction.mjs';
import { hotelMedia, addHotelMedia, deleteHotelMedia, mapLink, mediaToCheck, approveHotelMedia, rejectHotelMedia } from './media.mjs';
import { TOPICS, MODES, ALWAYS_OWNER, dutiesNow, setDuties, groupFrom } from './duties.mjs';
import { MANNER, listProposals, getProposal, applyProposal, skipProposal, undoProposal, reviseProposal, teachFromMessage, changeLines, proposalFrom, setTestTrial, testTrialId } from './behavior.mjs';
import { pendingUpdates, applyUpdate, skipUpdate, applyBatch, skipBatch, updateText, proposeHotels } from './prices.mjs';
import { passAnswer, ignoreQuestion, getQuestion, sendRequisites, requisites, liveQuestions, closeQuestions } from './asks.mjs';
import { rates, setRates, ratesOld } from './calendar.mjs';
import { SCENARIOS, runExam, examRunning, examLast } from './exam.mjs';
import { replyAfterMs, persona } from './persona.mjs';
import { splitReply } from './text.mjs';
import { getContact, recentMessages, openRequest, setStage, deleteContact, STAGES, STAGE_LABEL, CHANNEL_LABEL } from './store.mjs';
import { listHotels, saveHotel, listKnowledge, saveKnowledge, deleteKnowledge, vagueRoom, ROOM_SIZES } from './knowledge.mjs';
import {
  setLessonStatus, editLesson, deleteLesson, answerQuestion, ownerChat,
  dailyReview, teachHistory, clearTeachHistory,
} from './learning.mjs';
import { stats, analyst, exportCsv, EXPORT_NAMES } from './analytics.mjs';
import { stageUpload, finishUpload, runStudy, studyStatus, saveProfile, deleteExample, fetchInstagramHistory } from './study.mjs';
import { addDocument, listDocuments, deleteDocument, processDocument, DOC_ACCEPT, MAX_DOC_BYTES } from './documents.mjs';
import { studioRoutes } from './studio/web.mjs';
import { setDocumentSend, photosFromDocuments } from './documents.mjs';
import { listSuppliers, addSupplier, updateSupplier, removeSupplier, listSourcings, listDeals, sendSummary, rejectOffer, listDrafts, sendDraft, skipDraft, sendSourcing, dropSourcing, holdSupplier, releaseSupplier, supplierState, supplierStateText, setSuppliersPaused, ownerReachable } from './broker.mjs';
import * as tgUser from './channels/tg-user.mjs';
import { servePublic } from './studio/instagram.mjs';

const WEB = path.join(ROOT, 'web');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ogg': 'audio/ogg', '.mp4': 'video/mp4', '.pdf': 'application/pdf' };

function readBody(req, limit = 3 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('Слишком большой запрос')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function send(res, code, body, type = 'application/json; charset=utf-8', extra = {}) {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', ...extra });
  res.end(data);
}

// ---------- защита панели ----------
// На сервере панель открывают по HTTPS через Caddy (tools/linux): он подключается с этого же компьютера,
// но добавляет заголовок X-Forwarded-For. Такие запросы — из интернета: без пароля не пускаем.
const fromLocalSocket = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
const viaProxy = (req) => fromLocalSocket(req) && ['x-forwarded-for', 'x-forwarded-host', 'x-real-ip', 'forwarded'].some((h) => req.headers[h] !== undefined);
const isLocal = (req) => fromLocalSocket(req) && !viaProxy(req);
/** Адрес панели в интернете (сервер): WAKIL_PUBLIC_HOST или адрес из «Подключений», если это не ngrok. */
export function proxyHost() {
  const env = String(process.env.WAKIL_PUBLIC_HOST || '').trim();
  if (env) return env.replace(/^https?:\/\//, '').replace(/[:/].*$/, '').toLowerCase();
  try {
    const h = new URL(String(config().panel.publicUrl || '')).hostname.toLowerCase();
    return /\.ngrok(-free)?\.(app|dev|io)$/.test(h) ? '' : h;
  } catch { return ''; }
}
const sessionToken = () => crypto.createHmac('sha256', config().panel.password || 'none').update('wakil-panel').digest('hex');
function authed(req) {
  if (isLocal(req)) return true;
  const cfg = config().panel;
  if (!cfg.password) return false;
  if (!viaProxy(req) && !cfg.allowLan) return false;
  const m = /(?:^|;\s*)wakil=([a-f0-9]+)/.exec(req.headers.cookie || '');
  return !!m && m[1] === sessionToken();
}
/** Защита от чужих сайтов: адрес должен быть наш, а запросы на изменение — с особым заголовком. */
function hostOk(req) {
  const host = String(req.headers.host || '').replace(/:\d+$/, '').replace(/^\[|\]$/g, '').toLowerCase();
  if (['localhost', '127.0.0.1', '::1'].includes(host)) return true;
  if (viaProxy(req) && host && host === proxyHost()) return true;
  if (!config().panel.allowLan) return false;
  return lanAddresses().includes(host) || /\.local$/.test(host);
}
// Подбор пароля: не больше 10 ошибок за 15 минут с одного адреса
const clientIp = (req) => (viaProxy(req) ? String(req.headers['x-forwarded-for'] || req.headers['x-real-ip'] || '').split(',').pop().trim() : '') || req.socket.remoteAddress || '';
const failedLogins = new Map();
function loginBlocked(ip) {
  const now = Date.now();
  for (const [k, v] of failedLogins) if (now - v.since > 15 * 60000) failedLogins.delete(k);
  return (failedLogins.get(ip)?.n || 0) >= 10;
}
function loginFailed(ip) { const v = failedLogins.get(ip) || { n: 0, since: Date.now() }; v.n++; failedLogins.set(ip, v); }
const samePassword = (a, b) => crypto.timingSafeEqual(crypto.createHash('sha256').update(String(a)).digest(), crypto.createHash('sha256').update(String(b)).digest());
export function lanAddresses() {
  return Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
}

// ---------- маршруты API ----------
const routes = [];
const route = (method, pattern, fn, opts = {}) => routes.push({ method, re: new RegExp('^' + pattern.replace(/:(\w+)/g, '(?<$1>[^/]+)') + '$'), fn, ...opts });

route('GET', '/api/overview', () => {
  const cfg = config();
  return {
    business: cfg.business.name, agentName: cfg.business.agentName, botEnabled: cfg.behavior.botEnabled,
    ai: (() => { const l = aiList().filter((e) => e.enabled); const f = l[0] || {}; return { provider: f.type, name: l.map((e) => e.name).join(' → ') || 'не подключён', model: f.model || '', count: l.length }; })(),
    aiPaused: aiStatus().filter((x) => x.pausedUntil),
    channels: hub.statuses(),
    tunnel: tunnelStatus(),
    telegram: telegramStatus(),
    voice: voiceStatus(),
    counts: {
      attention: get("SELECT COUNT(*) n FROM contacts WHERE attention = 1 AND channel != 'test'").n,
      claimed: get("SELECT COUNT(*) n FROM payments p LEFT JOIN contacts c ON c.id = p.contact_id WHERE p.status = 'claimed' AND (c.channel IS NULL OR c.channel != 'test')").n,
      questions: get("SELECT COUNT(*) n FROM questions WHERE status = 'open'").n,
      proposals: get("SELECT (SELECT COUNT(*) FROM lessons WHERE status = 'proposed') + (SELECT COUNT(*) FROM proposals WHERE status = 'pending') n").n,
      hotelCheck: get("SELECT COUNT(*) n FROM hotel_updates WHERE status = 'pending'").n,
      hotels: get('SELECT COUNT(*) n FROM hotels WHERE active = 1').n,
      lessons: get("SELECT COUNT(*) n FROM lessons WHERE status = 'active'").n,
      contacts: get("SELECT COUNT(*) n FROM contacts WHERE channel != 'test' AND imported = 0").n,
      archive: get('SELECT COUNT(*) n FROM contacts WHERE imported = 1').n,
      studioReady: get("SELECT COUNT(*) n FROM studio_projects WHERE status = 'ready'").n,
    },
    events: all("SELECT * FROM events WHERE type IN ('notify','ai_limit','send_error') ORDER BY id DESC LIMIT 40").map((e) => ({ ...e, data: JSON.parse(e.data || '{}') })),
    lastReview: kvGet('last_review', null),
    aiLast: get('SELECT ok, error, at FROM ai_calls ORDER BY id DESC LIMIT 1') || null,
    telegramBound: !!cfg.telegram?.ownerChatId,
    ownerPhoneSet: String(cfg.business.ownerPhone || '').replace(/\D/g, '').length >= 7,
    tested: !!get("SELECT id FROM contacts WHERE channel = 'test' LIMIT 1") || !!get("SELECT id FROM ai_calls WHERE purpose = 'reply' AND ok = 1 LIMIT 1"),
    currency: cfg.business.currency,
    study: studyStatus(),
    knowledgeFilled: !listKnowledge().every((f) => /\[[^\]]+\]/.test(f.text)),
  };
});

route('GET', '/api/contacts', (q) => {
  const f = q.get('filter') || '';
  const where = ["c.channel != 'test'", f === 'archive' ? 'c.imported = 1' : 'c.imported = 0']; const params = [];
  if (f === 'attention') where.push('c.attention = 1');
  if (f === 'owner') where.push("(c.mode IN ('owner', 'draft') OR c.paused_until > ?)"), params.push(Date.now());
  if (STAGES.includes(f)) where.push('c.stage = ?'), params.push(f);
  const s = (q.get('q') || '').trim();
  if (s) { where.push('(c.name LIKE ? OR c.phone LIKE ? OR c.username LIKE ? OR c.summary LIKE ? OR c.notes LIKE ?)'); for (let i = 0; i < 5; i++) params.push(`%${s}%`); }
  const rows = all(`SELECT c.*, (SELECT text FROM messages m WHERE m.contact_id = c.id ORDER BY m.at DESC, m.id DESC LIMIT 1) AS last_text,
      (SELECT author FROM messages m WHERE m.contact_id = c.id ORDER BY m.at DESC, m.id DESC LIMIT 1) AS last_author
    FROM contacts c WHERE ${where.join(' AND ')} ORDER BY c.attention DESC, c.last_at DESC LIMIT 300`, ...params);
  return rows.map((c) => ({ ...c, facts: undefined }));
});

route('GET', '/api/contacts/:id', (q, p) => {
  const c = getContact(Number(p.id));
  if (!c) throw httpError(404, 'Нет такого клиента');
  return {
    contact: { ...c, facts: JSON.parse(c.facts || '{}') },
    messages: recentMessages(c.id, 300), draft: contactDraft(c.id),
    request: openRequest(c.id, false) || get('SELECT * FROM requests WHERE contact_id = ? ORDER BY id DESC LIMIT 1', c.id) || null,
    bookings: all('SELECT * FROM bookings WHERE contact_id = ? ORDER BY id DESC', c.id),
    payments: all('SELECT * FROM payments WHERE contact_id = ? ORDER BY id DESC', c.id),
    questions: liveQuestions(c.id), requisites: c.channel === 'test' ? [] : requisites().map(({ i, name }) => ({ i, name })),
  };
});

route('POST', '/api/contacts/:id', (q, p, b) => {
  const id = Number(p.id);
  const c = getContact(id);
  if (!c) throw httpError(404, 'Нет такого клиента');
  const patch = {};
  if (['bot', 'draft', 'owner'].includes(b.mode)) setChatMode(id, b.mode);
  if (b.resume) { patch.paused_until = 0; patch.hold_until = 0; }
  if (b.hold) { patch.paused_until = Date.now() + Number(config().behavior.ownerPauseHours || 12) * 3600000; patch.hold_until = patch.paused_until; closeQuestions(id, 'вы отвечаете сами'); }
  if (b.notes !== undefined) patch.notes = String(b.notes).slice(0, 3000);
  if (b.name !== undefined) patch.name = String(b.name).slice(0, 100);
  if (b.attention === 0) { patch.attention = 0; patch.attention_reason = ''; }
  if (b.lost_reason !== undefined) patch.lost_reason = String(b.lost_reason).slice(0, 200);
  if (Object.keys(patch).length) update('contacts', id, patch);
  if (b.stage) setStage(id, b.stage, b.lost_reason);
  return { ok: true };
});
route('POST', '/api/contacts/:id/send', async (q, p, b) => {
  const text = String(b.text || '').trim();
  if (!text) throw httpError(400, 'Пустое сообщение');
  const r = await sendAsOwner(Number(p.id), text);
  if (!r.ok) throw httpError(400, r.error || 'Не отправилось');
  return { ok: true };
});
route('POST', '/api/contacts/:id/rethink', (q, p) => {
  const id = Number(p.id);
  update('contacts', id, { paused_until: 0, hold_until: 0 });
  think(id).catch((e) => log(e));
  return { ok: true };
});
route('POST', '/api/contacts/:id/kind', (q, p, b) => as400(() => setCounterpart(Number(p.id), ['supplier', 'personal'].includes(b?.kind) ? b.kind : 'client'))());
route('POST', '/api/client-drafts/:id', async (q, p, b) => {
  const r = b.skip ? skipClientDraft(Number(p.id)) : await sendClientDraft(Number(p.id), b.text === undefined ? null : String(b.text));
  if (!r.ok) throw httpError(400, r.error);
  return r;
});
route('POST', '/api/contacts/:id/delete', (q, p) => { deleteContact(Number(p.id)); return { ok: true }; });

route('POST', '/api/messages/:id/correct', async (q, p, b) => {
  if (!String(b.text || '').trim()) throw httpError(400, 'Напишите, что не так или как надо было ответить');
  try { return { ok: true, ...await teachFromMessage(Number(p.id), String(b.text).trim()) }; } catch (e) { throw httpError(400, e.message); }
});

route('GET', '/api/media/:file', (q, p, b, res) => {
  const name = path.basename(decodeURIComponent(p.file));
  const file = path.join(paths.media, name);
  if (!fs.existsSync(file)) throw httpError(404, 'Нет файла');
  send(res, 200, fs.readFileSync(file), TYPES[path.extname(name)] || 'application/octet-stream');
  return undefined;
});

// отели и знания
route('GET', '/api/hotels', () => listHotels().map((h) => ({ ...h, media: hotelMedia(h.id).map((m) => ({ id: m.id, kind: m.kind })) })));
route('POST', '/api/hotels', (q, p, b) => {
  if (b.map_url && !mapLink(b.map_url)) throw httpError(400, 'Нужна ссылка Google Maps (maps.app.goo.gl/… или google.com/maps/…)');
  return { ok: true, id: saveHotel(b) };
});
route('GET', '/api/hotel-media/:id', (q, p, b, res) => {
  const m = get('SELECT * FROM hotel_media WHERE id = ?', Number(p.id));
  if (!m || !fs.existsSync(m.path)) throw httpError(404, 'Нет файла');
  send(res, 200, fs.readFileSync(m.path), TYPES[path.extname(m.path)] || 'application/octet-stream');
  return undefined;
});
route('POST', '/api/hotel-media/:id/delete', (q, p) => { deleteHotelMedia(Number(p.id)); return { ok: true }; });
route('POST', '/api/hotels/:id/media', (q, p, raw) => {
  const ext = path.extname(String(q.get('name') || '')).toLowerCase();
  const kind = ext === '.mp4' ? 'video' : ['.jpg', '.jpeg', '.png', '.webp'].includes(ext) ? 'image' : null;
  if (!kind) throw httpError(400, 'Подойдут фото JPG, PNG, WebP и видео MP4');
  return as400(() => ({ ok: true, ...addHotelMedia(Number(p.id), raw, { kind, ext: ext === '.jpeg' ? '.jpg' : ext }) }))();
}, { raw: true, limit: 30 * 1024 * 1024 });
route('POST', '/api/hotels/:id/delete', (q, p) => { for (const m of hotelMedia(Number(p.id))) deleteHotelMedia(m.id); run('DELETE FROM hotels WHERE id = ?', Number(p.id)); return { ok: true }; });
// проверка отелей: «было — стало», номера без числа мест, фото из прайсов, чего не хватает
route('GET', '/api/hotel-check', () => {
  const hotels = listHotels({ activeOnly: true });
  return {
    updates: pendingUpdates().map((u) => ({ id: u.id, batch: u.batch, source: u.source, name: u.name, isNew: !u.hotel_id, blocked: !!u.now.fresh, text: updateText(u), map: u.now.map_url || '', at: u.created_at })),
    rooms: hotels.filter(vagueRoom).map((h) => ({ id: h.id, name: h.name, prices: String(h.prices).split('\n').slice(0, 3).join('\n') })), sizes: ROOM_SIZES,
    media: mediaToCheck().map((m) => ({ id: m.id, hotelId: m.hotel_id, hotel: m.hotel })),
    missing: { distance: hotels.filter((h) => !h.distance).map((h) => h.name), map: hotels.filter((h) => !h.map_url).map((h) => h.name), photo: hotels.filter((h) => !hotelMedia(h.id).length).map((h) => h.name), prices: hotels.filter((h) => !h.prices).map((h) => h.name) },
    pdfs: listDocuments().filter((d) => /\.pdf$/i.test(d.name) && d.status !== 'error').length,
  };
});
route('POST', '/api/hotel-updates/:id', (q, p, b) => {
  if (p.id.startsWith('b')) { const batch = p.id.slice(1); return b.ok ? { ok: true, ...applyBatch(batch) } : { ok: true, skipped: skipBatch(batch) }; }
  if (!b.ok) { skipUpdate(Number(p.id)); return { ok: true }; }
  const r = applyUpdate(Number(p.id));
  if (!r.ok) throw httpError(400, r.error);
  return r;
});
/** Готовый список изменений (расстояния, карты) — тоже через «было — стало»: в карточки попадёт после «Верно». */
route('POST', '/api/hotels/propose', async (q, p, b) => { const r = await proposeHotels(b.items, { source: String(b.source || '') }); return { ok: true, batch: r.batch, n: r.items.length, same: r.same }; });
route('POST', '/api/hotel-media/check', (q, p, b) => { approveHotelMedia(b.ok || []); rejectHotelMedia(b.no || []); return { ok: true }; });
route('POST', '/api/docs/photos', async () => ({ ok: true, added: await photosFromDocuments() }));
route('GET', '/api/knowledge', () => listKnowledge());
route('POST', '/api/knowledge', (q, p, b) => {
  if (b.oldName && b.oldName !== b.name) deleteKnowledge(b.oldName);
  saveKnowledge(b.name, b.text); return { ok: true };
});
route('POST', '/api/knowledge/delete', (q, p, b) => { deleteKnowledge(b.name); return { ok: true }; });

// поведение бота: что поменять словами, пробный чат, правила, кто решает, манера, оплата и курс (src/behavior.mjs, src/duties.mjs)
route('GET', '/api/behavior', () => {
  const c = config();
  return {
    config: { persona: c.persona, care: c.care, behavior: { testPhones: c.behavior.testPhones, groupFrom: groupFrom(), ownerPauseHours: c.behavior.ownerPauseHours }, business: { requisites: c.business.requisites || [], ramadan: c.business.ramadan, weekend: c.business.weekend } },
    topics: Object.entries(TOPICS).map(([key, t]) => ({ key, label: t.label, ui: t.ui })), modes: MODES, duties: dutiesNow(), always: ALWAYS_OWNER, manner: MANNER,
    rates: { ...rates(), old: ratesOld() },
    proposals: listProposals().map((x) => ({ ...x, lines: changeLines(x), from: proposalFrom(x) })), trial: testTrialId(),
    lessons: all("SELECT * FROM lessons WHERE status NOT IN ('rejected', 'archived') ORDER BY status = 'proposed' DESC, id DESC"),
    questions: all("SELECT q.*, c.name, c.phone, c.channel FROM questions q LEFT JOIN contacts c ON c.id = q.contact_id WHERE q.status = 'open' ORDER BY q.live DESC, q.id DESC LIMIT 100"),
    history: teachHistory(), lastReview: kvGet('last_review', null),
    rollout: c.behavior.rollout, testers: String(c.behavior.testPhones || '').split(/[,;\n]+/).filter((x) => x.replace(/\D/g, '').length >= 7).length,
    instruction: getInstruction(), draft: getInstructionDraft(), canRestore: kvGet('instruction_history', []).length > 0,
    exam: examLast(), examRunning: examRunning(), examCount: SCENARIOS.length,
  };
});
/** Переключатели, манера, оплата и курс: владелец меняет их руками — действует сразу после «Сохранить». */
route('POST', '/api/behavior', as400((q, p, b) => {
  const patch = {};
  if (b.persona) patch.persona = Object.fromEntries(Object.entries(b.persona).filter(([k]) => k in config().persona));
  if (b.care) patch.care = Object.fromEntries(Object.entries(b.care).filter(([k]) => k in config().care));
  if (b.behavior) patch.behavior = Object.fromEntries(Object.entries(b.behavior).filter(([k]) => ['testPhones', 'groupFrom', 'ownerPauseHours'].includes(k)));
  const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));
  if (b.requisites) patch.business = { ...patch.business, requisites: b.requisites.map((r) => ({ name: String(r.name || '').trim().slice(0, 40), text: String(r.text || '').trim().slice(0, 1500) })).filter((r) => r.text) };
  if (b.ramadan) {
    if (!['from', 'lastFrom', 'to'].every((k) => isDate(b.ramadan[k])) || !(b.ramadan.from < b.ramadan.lastFrom && b.ramadan.lastFrom < b.ramadan.to)) throw new Error('Проверьте даты Рамадана: начало, первая из последних 10 ночей, конец');
    patch.business = { ...patch.business, ramadan: { from: b.ramadan.from, lastFrom: b.ramadan.lastFrom, to: b.ramadan.to } };
  }
  if (Object.keys(patch).length) patchConfig(patch);
  if (b.duties) setDuties(b.duties);
  if (b.rates) setRates(b.rates);
  return { ok: true };
}));
route('POST', '/api/proposals/:id', async (q, p, b) => {
  const id = Number(p.id);
  if (b.action === 'try') { setTestTrial(testTrialId() === id ? 0 : id); return { ok: true, trial: testTrialId() }; }
  if (b.action === 'revise') {
    if (!String(b.words || '').trim()) throw httpError(400, 'Напишите, как надо');
    try { return { ok: true, ...await reviseProposal(id, String(b.words).trim()) }; } catch (e) { throw httpError(400, e.message); }
  }
  const r = b.action === 'apply' ? applyProposal(id) : b.action === 'undo' ? undoProposal(id) : b.action === 'skip' ? skipProposal(id) : { ok: false, error: 'Нет такого действия' };
  if (!r.ok) throw httpError(400, r.error);
  return r;
});
route('POST', '/api/lessons/:id', (q, p, b) => {
  if (b.status) setLessonStatus(Number(p.id), b.status);
  if (b.text !== undefined) editLesson(Number(p.id), b.text);
  return { ok: true };
});
route('POST', '/api/lessons/:id/delete', (q, p) => { deleteLesson(Number(p.id)); return { ok: true }; });
/** Ответ владельца на вопрос: клиент ждёт — бот сам передаёт ему ответ; иначе просто запоминает. */
route('POST', '/api/questions/:id', async (q, p, b) => {
  const id = Number(p.id), answer = String(b.answer || '').trim();
  if (b.ignore) { ignoreQuestion(id); return { ok: true }; }
  if (!answer) throw httpError(400, 'Напишите ответ');
  if (!getQuestion(id)?.live) { answerQuestion(id, answer); return { ok: true, remembered: true }; }
  const r = await passAnswer(id, answer);
  if (!r.ok) throw httpError(400, r.error);
  return r;
});
route('POST', '/api/contacts/:id/requisites', async (q, p, b) => { const r = await sendRequisites(Number(p.id), b.i); if (!r.ok) throw httpError(400, r.error); return r; });
route('POST', '/api/teach', async (q, p, b) => ownerChat(String(b.text || ''), { via: 'panel' }));
route('POST', '/api/teach/clear', () => { clearTeachHistory(); return { ok: true }; });
route('POST', '/api/review', async (q, p, b) => dailyReview({ hours: Number(b.hours) || 24, force: true }));

/** Один ответ бота на одно сообщение: никуда не отправляется и не сохраняется. Для проверки после выкладки на сервер. */
route('POST', '/api/behavior/try', async (q, p, b) => {
  const text = String(b.text || '').trim().slice(0, 2000);
  if (!text) throw httpError(400, 'Напишите, что говорит клиент');
  const over = Object.fromEntries(Object.entries(b.persona || {}).filter(([k]) => k in config().persona));
  const m = { id: 1, contact_id: 0, dir: 'in', author: 'client', text, media_kind: '', media_path: '', at: Date.now() - 20000 };
  const c = { id: 0, channel: 'test', name: '', stage: 'new', created_at: Date.now(), facts: '{}', memory: '', notes: '', lang: '', mode: 'bot', kind: '' };
  const r = await composeReply(c, [m], [m], { purpose: 'exam', over });
  if (!r.ok) throw httpError(400, `ИИ не ответил: ${r.message}`);
  const pp = persona(over);
  return { parts: splitReply(r.text, Math.max(1, Number(pp.maxParts) || 2)), handoff: r.out.handoff?.needed ? r.out.handoff.reason : '', askOwner: r.out.ask_owner?.question || '', urgent: !!r.out.urgent, problems: r.problems, seconds: Math.round(replyAfterMs(r.text, pp) / 1000) };
});
route('POST', '/api/behavior/rollout', (q, p, b) => {
  if (b.all && !getInstruction()) throw httpError(400, 'Сначала примите единую инструкцию: без неё новый бот не знает ваших условий');
  patchConfig({ behavior: { rollout: b.all ? 'all' : 'testers' } });
  const n = b.all ? archiveAbsorbed() : unarchiveAbsorbed();
  addEvent('rollout', null, { all: !!b.all });
  return { ok: true, note: b.all ? `Новый бот отвечает всем${n ? `. Уроков в архиве: ${n} — они уже в инструкции` : ''}` : `Новый бот отвечает только номерам для проверки${n ? `. Уроки прежнему боту вернул: ${n}` : ''}` };
});
route('POST', '/api/instruction', async (q, p, b) => {
  const r = b.action === 'approve' ? approveInstruction(String(b.text || '').trim() || null)
    : b.action === 'drop' ? dropInstructionDraft()
      : b.action === 'restore' ? restoreInstruction()
        : b.action === 'compose' ? await composeInstruction(String(b.text || '').trim())
          // готовый текст: владелец увидит его в Telegram-помощнике с кнопкой «Принять»
          : b.action === 'propose' ? await as400(() => { saveInstructionDraft(b.text, { absorb: (b.absorb || []).map(Number).filter(Boolean), notes: b.notes }); notifyOwner('instruction', '📘 Есть новый вариант инструкции бота. Проверьте и примите его в панели: «Поведение бота» → «Инструкция».'); return { ok: true }; })()
          : b.action === 'save' ? await as400(() => { editInstruction(b.text); return { ok: true }; })() : { ok: false, error: 'Нет такого действия' };
  if (!r.ok) throw httpError(400, r.error);
  return { ok: true };
});
route('POST', '/api/exam', () => {
  if (examRunning()) throw httpError(400, 'Экзамен уже идёт');
  runExam().catch((e) => log('Экзамен:', e.message));
  return { ok: true };
});

// изучение прошлой переписки
route('GET', '/api/study', () => ({ ...studyStatus(), profile: kvGet('style_profile', null), examples: kvGet('style_examples', []), ownerName: kvGet('export_owner_name', '') }));
route('POST', '/api/study/upload', (q, p, raw) => {
  const name = String(q.get('name') || 'file.txt');
  const batch = String(q.get('batch') || 'b');
  try { return { ok: true, ...stageUpload(batch, name, raw) }; } catch (e) { throw httpError(400, `${name}: ${e.message}`); }
}, { raw: true, limit: 80 * 1024 * 1024 });
route('POST', '/api/study/import', (q, p, b) => finishUpload(String(b.batch || 'b'), String(b.ownerName || '')));
route('POST', '/api/study/run', (q, p, b) => {
  runStudy({ mode: b.mode === 'update' ? 'update' : 'full' }).catch((e) => log('Изучение:', e));
  return { ok: true };
});
route('POST', '/api/study/profile', (q, p, b) => { saveProfile(b.text); return { ok: true }; });
route('POST', '/api/study/examples/:i/delete', (q, p) => { deleteExample(Number(p.i)); return { ok: true }; });
// документы для обучения: прайсы, условия, инструкции
route('GET', '/api/docs', () => ({ docs: listDocuments(), accept: DOC_ACCEPT }));
route('POST', '/api/docs/upload', (q, p, raw) => {
  const name = String(q.get('name') || 'документ');
  try {
    const r = addDocument({ name, buf: raw, via: 'panel' });
    r.done.catch(() => {});
    return { ok: true, id: r.id, duplicate: !!r.duplicate };
  } catch (e) { throw httpError(400, `${name}: ${e.message}`); }
}, { raw: true, limit: MAX_DOC_BYTES + 1024 * 1024 });
route('POST', '/api/docs/:id/retry', (q, p) => { processDocument(Number(p.id)).catch(() => {}); return { ok: true }; });
route('POST', '/api/docs/:id/send', (q, p, b) => { setDocumentSend(Number(p.id), b || {}); return { ok: true }; });

// ---------- поставщики, заявки поставщикам, акции ----------
route('GET', '/api/suppliers', () => ({
  suppliers: listSuppliers(), sourcings: listSourcings(30), deals: listDeals(40),
  drafts: listDrafts(30), state: supplierState(), stateText: supplierStateText(),
  helperOn: telegramStatus().state === 'connected' && telegramStatus().bound, ownerReachable: ownerReachable(),
  // что бот отправил поставщикам за двое суток — видно, что ушло и кому
  outbox: all("SELECT m.text, m.at, s.name, s.chat_id, s.channel FROM supplier_messages m JOIN suppliers s ON s.id = m.supplier_id WHERE m.dir = 'out' AND m.author = 'bot' AND m.at > ? ORDER BY m.at DESC LIMIT 40", Date.now() - 2 * 86400000),
  tg: tgUser.status(), wa: hub.statuses().waqr?.state || 'off',
  broker: config().broker, telegramUser: publicConfig().telegramUser,
}));
route('POST', '/api/suppliers/pause', (q, p, b) => { setSuppliersPaused(!!b?.on); return { ok: true }; });
route('GET', '/api/suppliers/chats', async (q) => {
  const channel = q.get('channel');
  if (channel === 'tguser') {
    if (tgUser.status().state !== 'connected') throw httpError(400, 'Сначала войдите в личный Telegram');
    return { chats: (await tgUser.listDialogs()).map((d) => ({ chatId: d.id, name: d.name, isGroup: d.isGroup })) };
  }
  const a = hub.adapter('waqr');
  if (!a || a.status().state !== 'connected') throw httpError(400, 'WhatsApp не подключён');
  const groups = a.listGroups ? await a.listGroups() : [];
  const people = all("SELECT chat_id, name, phone FROM contacts WHERE channel = 'waqr' AND chat_id NOT LIKE '%@g.us' ORDER BY last_at DESC LIMIT 150");
  return { chats: [...groups.map((g) => ({ chatId: g.id, name: g.name, isGroup: true })), ...people.map((c) => ({ chatId: c.chat_id, name: c.name ? `${c.name}${c.phone ? ' +' + c.phone : ''}` : c.phone ? '+' + c.phone : c.chat_id, isGroup: false }))] };
});
route('POST', '/api/suppliers', (q, p, b) => ({ ok: true, id: addSupplier({ channel: b.channel, chatId: b.chatId, name: b.name, isGroup: !!b.isGroup, sendRequests: b.sendRequests !== false }) }));
route('POST', '/api/suppliers/:id', (q, p, b) => { updateSupplier(Number(p.id), b || {}); return { ok: true }; });
route('POST', '/api/suppliers/:id/delete', (q, p) => { removeSupplier(Number(p.id)); return { ok: true }; });
route('POST', '/api/suppliers/:id/release', (q, p) => { releaseSupplier(Number(p.id)); return { ok: true }; });
route('POST', '/api/suppliers/:id/hold', (q, p) => { holdSupplier(Number(p.id)); return { ok: true }; });
route('POST', '/api/drafts/:id/send', async (q, p, b) => {
  const r = await sendDraft(Number(p.id), b?.text ? String(b.text) : null);
  if (!r.ok) throw httpError(400, r.error);
  return r;
});
route('POST', '/api/drafts/:id/skip', (q, p) => { const r = skipDraft(Number(p.id)); if (!r.ok) throw httpError(400, r.error); return r; });
route('POST', '/api/sourcings/:id/send', async (q, p) => {
  const r = await sendSourcing(Number(p.id));
  if (!r.ok) throw httpError(400, r.error);
  return r;
});
route('POST', '/api/sourcings/:id/summary', async (q, p) => ({ ok: await sendSummary(Number(p.id)) }));
route('POST', '/api/sourcings/:id/close', (q, p) => { dropSourcing(Number(p.id)); return { ok: true }; });
route('POST', '/api/offers/:id/reject', (q, p) => { rejectOffer(Number(p.id)); return { ok: true }; });
function as400(fn) { return async (...a) => { try { return await fn(...a); } catch (e) { throw httpError(400, e.message); } }; }
route('POST', '/api/tguser/login', as400(async (q, p, b) => ({ ok: true, status: await tgUser.beginLogin(b.phone) })));
route('POST', '/api/tguser/code', as400(async (q, p, b) => ({ ok: true, status: await tgUser.submitCode(b.code) })));
route('POST', '/api/tguser/password', as400(async (q, p, b) => ({ ok: true, status: await tgUser.submitPassword(b.password) })));
route('POST', '/api/tguser/logout', async () => { await tgUser.logout(); return { ok: true }; });
route('POST', '/api/docs/:id/delete', (q, p) => { deleteDocument(Number(p.id)); return { ok: true }; });
route('POST', '/api/study/instagram', async () => {
  const r = await fetchInstagramHistory();
  if (!r.ok) throw httpError(400, r.error);
  return r;
});

// брони и оплаты
const BOOKING_FIELDS = ['contact_id', 'hotel', 'city', 'check_in', 'check_out', 'nights', 'guests', 'rooms', 'room_type', 'total', 'currency', 'commission', 'status', 'note'];
route('GET', '/api/bookings', () => {
  const bookings = all(`SELECT b.*, c.name AS contact_name, c.channel, c.phone,
      (SELECT COALESCE(SUM(amount),0) FROM payments p WHERE p.booking_id = b.id AND p.status = 'confirmed') AS paid
    FROM bookings b LEFT JOIN contacts c ON c.id = b.contact_id ORDER BY b.id DESC LIMIT 500`);
  const payments = all(`SELECT p.*, c.name AS contact_name, c.channel FROM payments p LEFT JOIN contacts c ON c.id = p.contact_id
    WHERE p.status != 'rejected' AND (c.channel IS NULL OR c.channel != 'test') ORDER BY p.status = 'claimed' DESC, p.id DESC LIMIT 500`);
  return { bookings, payments };
});
route('POST', '/api/bookings', (q, p, b) => {
  const row = {};
  for (const k of BOOKING_FIELDS) if (b[k] !== undefined) row[k] = b[k] === '' && ['nights', 'guests', 'rooms', 'contact_id'].includes(k) ? null : b[k];
  for (const k of ['total', 'commission']) if (row[k] !== undefined) row[k] = Number(row[k]) || 0;
  if (row.check_in && row.check_out && !row.nights) {
    const n = Math.round((Date.parse(row.check_out) - Date.parse(row.check_in)) / 86400000);
    if (n > 0) row.nights = n;
  }
  let id = Number(b.id) || 0;
  if (id) update('bookings', id, row);
  else {
    id = insert('bookings', { currency: config().business.currency, ...row, created_at: Date.now() });
    if (row.contact_id) {
      const req = openRequest(Number(row.contact_id), false);
      if (req) update('requests', req.id, { status: 'booked', updated_at: Date.now() });
      const c = getContact(Number(row.contact_id));
      if (c && STAGES.indexOf(c.stage) < STAGES.indexOf('booking')) setStage(c.id, 'booking');
    }
    addEvent('booking', row.contact_id || null, { id });
  }
  return { ok: true, id };
});
route('POST', '/api/bookings/:id/delete', (q, p) => { run('DELETE FROM bookings WHERE id = ?', Number(p.id)); run('UPDATE payments SET booking_id = NULL WHERE booking_id = ?', Number(p.id)); return { ok: true }; });
route('POST', '/api/payments', (q, p, b) => {
  const row = {};
  for (const k of ['booking_id', 'contact_id', 'amount', 'currency', 'method', 'status', 'note']) if (b[k] !== undefined) row[k] = b[k] === '' && /_id$/.test(k) ? null : b[k];
  if (row.amount !== undefined) row.amount = Number(row.amount) || 0;
  if (row.booking_id && !row.contact_id) row.contact_id = get('SELECT contact_id FROM bookings WHERE id = ?', Number(row.booking_id))?.contact_id ?? null;
  let id = Number(b.id) || 0;
  if (id) update('payments', id, row);
  else id = insert('payments', { currency: config().business.currency, status: 'confirmed', ...row, at: Date.now() });
  const pay = get('SELECT * FROM payments WHERE id = ?', id);
  if (pay.status === 'confirmed' && pay.contact_id) {
    if (!pay.booking_id) {
      const bk = get("SELECT id FROM bookings WHERE contact_id = ? AND status != 'cancelled' ORDER BY id DESC LIMIT 1", pay.contact_id);
      if (bk) update('payments', id, { booking_id: bk.id });
    }
    setStage(pay.contact_id, 'paid');
  }
  return { ok: true, id };
});
route('POST', '/api/payments/:id/delete', (q, p) => { run('DELETE FROM payments WHERE id = ?', Number(p.id)); return { ok: true }; });

// аналитика
route('GET', '/api/stats', (q) => stats(Number(q.get('days') ?? 30)));
route('POST', '/api/analyst', async (q, p, b) => analyst(String(b.question || ''), Number(b.days ?? 90)));
route('GET', '/api/export/:name', (q, p, b, res) => {
  const name = String(p.name).replace(/\.csv$/, '');
  if (!EXPORT_NAMES.includes(name)) throw httpError(404, 'Нет такой выгрузки');
  send(res, 200, exportCsv(name), 'text/csv; charset=utf-8', { 'content-disposition': `attachment; filename="wakil-${name}-${new Date().toISOString().slice(0, 10)}.csv"` });
  return undefined;
});

// настройки и подключения
route('GET', '/api/settings', () => ({
  config: publicConfig(), presets: PRESETS, stages: STAGES.map((s) => ({ key: s, label: STAGE_LABEL[s] })), channelLabels: CHANNEL_LABEL,
  lan: lanAddresses(), platform: process.platform, publicHost: proxyHost(), voiceEngines: VOICE_ENGINES, voiceModels: LOCAL_MODELS,
}));
route('POST', '/api/settings', (q, p, b) => {
  const patch = stripMasked(b || {});
  if (patch.ai) delete patch.ai.list; // список ИИ — только через /api/ai/list (там ключи восстанавливаются правильно)
  if (patch.panel?.password) patch.panel.password = String(patch.panel.password);
  patchConfig(patch);
  return { ok: true, config: publicConfig() };
});
route('POST', '/api/ai/test', async (q, p, b) => testAi(b?.id));
route('GET', '/api/ai', () => ({ list: publicConfig({ list: aiList() }).list, status: aiStatus(), usage: aiUsage(24), week: aiUsage(24 * 7) }));
route('POST', '/api/ai/list', (q, p, b) => { saveAiList(b?.list); return { ok: true, list: publicConfig({ list: aiList() }).list, status: aiStatus() }; });
route('POST', '/api/ai/models', async (q, p, b) => listModels(b || {}));
route('POST', '/api/ai/limits', async (q, p, b) => aiLimits(b?.id));
route('POST', '/api/ai/resume', (q, p, b) => { resetCooldown(b?.id); return { ok: true, status: aiStatus() }; });
// ---------- Telegram-канал с отелями ----------
route('GET', '/api/tg-channel', () => ({ settings: config().tgChannel || {}, telegram: telegramStatus(), hotels: suggestHotels(500), posts: listPosts(20) }));
route('POST', '/api/tg-channel/connect', async (q, p, b) => { const r = await connectChannel(b?.chat); if (!r.ok) throw httpError(400, r.error); return r; });
route('POST', '/api/tg-channel/disconnect', () => { patchConfig({ tgChannel: { chatId: '', title: '', username: '' } }); return { ok: true }; });
route('POST', '/api/tg-channel/draft', (q, p, b) => {
  if (!telegramReady()) throw httpError(400, 'Telegram-помощник не подключён: черновик некуда прислать');
  makePost(Number(b?.hotelId)).catch((e) => log('Канал:', e.message));
  return { ok: true };
});
route('POST', '/api/telegram/unbind', () => { unbindTelegram(); return { ok: true }; });
route('POST', '/api/telegram/retry', async () => { await syncTelegram(); return telegramStatus(); });
route('POST', '/api/voice/preload', () => { preloadVoice(); return voiceStatus(); });
route('POST', '/api/waqr/start', async () => { patchConfig({ channels: { waQr: { enabled: true } } }); return { ok: true }; });
route('POST', '/api/waqr/stop', async () => { patchConfig({ channels: { waQr: { enabled: false } } }); return { ok: true }; });
route('POST', '/api/waqr/logout', async () => { await waqr.logout(); patchConfig({ channels: { waQr: { enabled: false } } }); return { ok: true }; });

// проверочный чат: владелец пишет как клиент
const TEST_CHAT = 'panel-test';
route('POST', '/api/test/send', (q, p, b) => {
  const text = String(b.text || '').trim();
  if (!text) throw httpError(400, 'Пустое сообщение');
  hub.inbound({ channel: 'test', chatId: TEST_CHAT, name: 'Проверка', text, extId: 't' + Date.now() + Math.random().toString(36).slice(2, 6), at: Date.now() });
  return { ok: true };
});
route('GET', '/api/test', () => {
  const c = get("SELECT * FROM contacts WHERE channel = 'test' AND chat_id = ?", TEST_CHAT);
  return { contact: c ? { ...c, facts: JSON.parse(c.facts || '{}') } : null, messages: c ? recentMessages(c.id, 200) : [], request: c ? openRequest(c.id, false) : null };
});
route('POST', '/api/test/reset', () => {
  const c = get("SELECT id FROM contacts WHERE channel = 'test' AND chat_id = ?", TEST_CHAT);
  if (c) deleteContact(c.id);
  return { ok: true };
});

function httpError(status, message) { const e = new Error(message); e.status = status; return e; }

// Студия: ролики для Instagram (src/studio/web.mjs)
studioRoutes(route, httpError);

// ---------- панель ----------
async function handlePanel(req, res) {
  const url = new URL(req.url, 'http://localhost');
  if (!hostOk(req)) return send(res, 403, { error: 'Неизвестный адрес' });
  // вход по паролю (доступ из локальной сети или через HTTPS на сервере)
  if (url.pathname === '/api/login' && req.method === 'POST') {
    const ip = clientIp(req);
    if (loginBlocked(ip)) return send(res, 429, { error: 'Слишком много попыток. Подождите 15 минут.' });
    let b = {};
    try { b = JSON.parse((await readBody(req, 10000)).toString() || '{}'); } catch {}
    const pw = config().panel.password;
    if (pw && typeof b.password === 'string' && samePassword(b.password, pw)) {
      failedLogins.delete(ip);
      const secure = viaProxy(req) && String(req.headers['x-forwarded-proto'] || '').startsWith('https') ? '; Secure' : '';
      return send(res, 200, { ok: true }, undefined, { 'set-cookie': `wakil=${sessionToken()}; HttpOnly; SameSite=Strict; Path=/; Max-Age=2592000${secure}` });
    }
    loginFailed(ip);
    if (!pw) log('Панель: вход из интернета, но пароль панели не задан — задайте его: node tools/panel-password.mjs');
    return send(res, 401, { error: pw ? 'Неверный пароль' : 'Пароль панели не задан. На сервере выполните: node tools/panel-password.mjs' });
  }
  if (url.pathname.startsWith('/api/')) {
    if (!authed(req)) return send(res, 401, { error: 'Нужен вход', login: true });
    if (req.method !== 'GET' && req.headers['x-wakil'] !== '1') return send(res, 403, { error: 'Запрос отклонён' });
    for (const r of routes) {
      if (r.method !== req.method) continue;
      const m = r.re.exec(url.pathname);
      if (!m) continue;
      try {
        let body = {};
        if (req.method === 'POST' && r.stream) body = req; // большой файл — пишется сразу на диск
        else if (req.method === 'POST') {
          const raw = await readBody(req, r.limit || 3 * 1024 * 1024);
          body = r.raw ? raw : raw.length ? JSON.parse(raw.toString()) : {};
        }
        const out = await r.fn(url.searchParams, m.groups || {}, body, res, req);
        if (out !== undefined) send(res, 200, out);
      } catch (e) {
        if (!e.status) log('Панель:', req.method, url.pathname, e);
        if (!res.headersSent) send(res, e.status || 500, { error: e.message });
      }
      return;
    }
    return send(res, 404, { error: 'Нет такого действия' });
  }
  // файлы панели
  let file = url.pathname === '/' ? '/index.html' : url.pathname;
  file = path.normalize(path.join(WEB, file));
  if (!file.startsWith(WEB) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(WEB, 'index.html');
  const isLogin = !authed(req);
  if (isLogin && path.basename(file) === 'index.html') {
    return send(res, 200, fs.readFileSync(file, 'utf8').replace('<body>', '<body data-login="1">'), TYPES['.html']);
  }
  send(res, 200, fs.readFileSync(file), TYPES[path.extname(file)] || 'application/octet-stream');
}

// ---------- вебхуки Meta ----------
async function handleWebhook(req, res) {
  const url = new URL(req.url, 'http://localhost');
  // Студия: Instagram забирает готовый ролик по секретной ссылке на время публикации
  if (url.pathname.startsWith('/studio/')) return servePublic(req, res);
  const channel = url.pathname === '/webhook/whatsapp' ? 'wacloud' : url.pathname === '/webhook/instagram' ? 'instagram' : null;
  if (!channel) return send(res, 404, 'not found', 'text/plain');
  if (req.method === 'GET') {
    const ch = verifyChallenge(channel, url.searchParams);
    return ch === null ? send(res, 403, 'forbidden', 'text/plain') : send(res, 200, ch, 'text/plain');
  }
  if (req.method !== 'POST') return send(res, 405, 'method not allowed', 'text/plain');
  let raw;
  try { raw = await readBody(req, 5 * 1024 * 1024); } catch { return send(res, 413, 'too large', 'text/plain'); }
  const secret = channel === 'wacloud' ? config().channels.waCloud.appSecret : config().channels.instagram.appSecret;
  if (!signatureOk(raw, req.headers['x-hub-signature-256'], secret)) { log('Вебхук: неверная подпись', channel); return send(res, 401, 'bad signature', 'text/plain'); }
  // Meta ждёт ответ быстро — отвечаем сразу, а сообщение обрабатываем следом
  send(res, 200, 'EVENT_RECEIVED', 'text/plain');
  let body;
  try { body = JSON.parse(raw.toString()); } catch { return; }
  (channel === 'wacloud' ? onWhatsAppWebhook(body) : onInstagramWebhook(body)).catch((e) => log('Вебхук', channel, e));
}

export function startServers() {
  const cfg = config().panel;
  const panel = http.createServer((req, res) => handlePanel(req, res).catch((e) => { log('Панель:', e); if (!res.headersSent) send(res, 500, { error: e.message }); }));
  const host = cfg.allowLan && cfg.password ? '0.0.0.0' : '127.0.0.1';
  panel.listen(cfg.port, host, () => log(`Панель: http://localhost:${cfg.port}${host === '0.0.0.0' ? ' (и из локальной сети: ' + lanAddresses().map((a) => `http://${a}:${cfg.port}`).join(', ') + ')' : ''}`));
  const hooks = http.createServer((req, res) => handleWebhook(req, res).catch((e) => { log('Вебхук:', e); if (!res.headersSent) send(res, 500, 'error', 'text/plain'); }));
  hooks.listen(cfg.webhookPort, '127.0.0.1', () => log(`Вебхуки Meta: http://localhost:${cfg.webhookPort}/webhook/whatsapp и /webhook/instagram`));
  for (const [name, srv, port] of [['Панель', panel, cfg.port], ['Вебхуки', hooks, cfg.webhookPort]]) {
    srv.on('error', (e) => {
      if (e.code === 'EADDRINUSE') { log(`${name}: порт ${port} занят — Вакиль уже запущен? Закройте другое окно или смените порт в data/config.json.`); process.exit(1); }
      log(name, e);
    });
  }
  return { panel, hooks, ready: Promise.all([panel, hooks].map((srv) => new Promise((r) => (srv.listening ? r() : srv.once('listening', r))))) };
}

