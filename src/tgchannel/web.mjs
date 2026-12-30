// Панель → «Канал»: подключение, «Стоп», посты на неделю, ролики и голос для них, факты об отелях, настройки.
import fs from 'node:fs';
import path from 'node:path';
import { patchConfig, log } from '../config.mjs';
import { get, kvGet, kvSet } from '../db.mjs';
import { hotelMedia } from '../media.mjs';
import { saveUpload } from '../studio/web.mjs';
import { docProblem } from '../documents.mjs';
import { MAX_UPLOAD, MAX_ASSETS } from '../studio/index.mjs';
import { sendFile } from '../studio/instagram.mjs';
import { listLessons, keepLesson, addLesson, dropLesson } from '../studio/lessons.mjs';
import { voiceSamples, makeVoiceSamples, samplingNow, ttsStatus, voiceCfg } from '../studio/tts.mjs';
import * as ch from './posts.mjs';
import * as reels from './reels.mjs';
import * as stock from './stock.mjs';
import { SHOTS, listClips, getClip, dropClip, setClipHotel, placeNames, stockSize, stockLimit } from '../studio/clips.mjs';
import { MAX_FILE, materialDir, materialFile, kindOfFile, dropFiles } from './material.mjs';
import { channelBotStatus, syncChannelBot, unbindChannelBot, connectChannel, sendBatch, channelPeople, personName, invitePerson, removePerson, postNews, pauseNews } from './bot.mjs';

const forClient = (p) => {
  const c = ['pending', 'approved'].includes(p.status) ? ch.checkNow(p) : { hard: [], soft: [] };
  const own = p.rubric === ch.OWN, video = ch.leadVideo(p), reel = ch.reelOf(p), url = (i) => (i.file && fs.existsSync(i.file) ? `/api/tg-channel/media/${p.id}/${p.material.items.indexOf(i)}${i.version ? `?v=${i.version}` : ''}` : '');
  return { id: p.id, own, v: ch.versionOf(p), video: video ? { url: url(video), poster: video.cover && fs.existsSync(video.cover) ? `/api/tg-channel/poster/${p.id}?v=${video.version || 1}` : '' } : null, reel: reel && { id: reel.reel, busy: reels.reelBusy(reel.reel), sound: reels.otherSound(p), spare: reels.spareVoice(p), lessons: p.status === 'pending' ? reels.reelLessons(p) : [] }, extra: ch.extraMedia(p).map((i) => ({ kind: i.kind, url: url(i) })), hidden: p.material.extras === false, notes: own ? ch.postNotes(p).info : [], from: p.author ? personName(p.author) : '',
    rubric: ch.rubricLabel(p.rubric), title: p.title, html: ch.postHtml(p), rich: ch.richOn(), status: p.status, slot: p.slot, when: p.slot ? ch.whenText(p.slot) : '', hard: c.hard, soft: c.soft,
    questions: p.questions, error: p.error, link: p.link, at: p.decided_at, cover: p.cover && fs.existsSync(p.cover) ? p.cover.split('-').pop() : '', buttons: ch.readerButtons(p).map((b) => b.text) };
};
let batching = false, sampleError = '', stored = null;            // stored — что легло на склад только что: { at, text }
/** Что изменилось на складе: страница перечитывает его только тогда. */
const stockMark = () => Object.values(get('SELECT COUNT(*) n, MAX(id) m, SUM(hotel_id) h, SUM(used) u FROM studio_clips')).join('-');
const clipView = (c) => ({ id: c.id, hotel: c.hotel_id, kind: c.kind, places: placeNames(c.places), about: [...new Set(c.seen.moments?.map((m) => m.seen) || [])].slice(0, 6), seconds: Math.round(c.duration), at: c.created_at, used: c.used, mb: Math.max(0.1, Math.round(c.bytes / 104857.6) / 10), from: c.author ? personName(c.author) : '' });
/** Кто может читать ролики канала: что готово к работе, а чего не хватает. */
const voices = () => {
  const now = reels.reelVoice(), list = [['gemini', 'Google Gemini, бесплатно'], ['elevenlabs', 'ElevenLabs, платно'], ['openai', 'OpenAI, платно'], ['system', 'Голос компьютера']];
  return { chosen: reels.voiceChosen(), name: reels.voiceName(), provider: now.provider, voice: now.provider === 'gemini' ? voiceCfg(now).gemini.voice : '', sampling: samplingNow(), error: sampleError,
    providers: list.map(([key, label]) => { const s = ttsStatus({ provider: key }); return { key, label, ready: s.ready, error: s.error, voice: key === 'gemini' ? '' : s.voice }; }),
    samples: voiceSamples().map((v) => ({ id: v.id, about: v.about, url: v.file ? `/api/tg-channel/voice-sample/${v.id}?v=${path.basename(v.file).split('-').pop()}` : '' })) };
};

export function channelRoutes(route, httpError) {
  const done = (r) => { if (!r.ok) throw httpError(400, r.error[0].toUpperCase() + r.error.slice(1)); return r; };

  route('GET', '/api/tg-channel', () => {
    const { token, bindCode, people, ...settings } = ch.channelCfg();
    return {
      people: channelPeople().map((x) => ({ id: x.id, name: personName(x.id) })),
      settings: { ...settings, hasToken: !!token }, bot: channelBotStatus(), paused: ch.paused(), making: batching || ch.makingNow(), batch: kvGet('channel_batch', null),
      coming: ch.comingPosts().map(forClient), done: ch.donePosts(12).map(forClient),
      reels: reels.reelsInWork().map((r) => ({ ...r, author: r.author ? personName(r.author) : '' })), voice: voices(), stock: { mark: stockMark(), last: stored && Date.now() - stored.at < 3600000 ? stored.text : '' }, ideas: stock.listIdeas().map((i) => ({ id: i.id, hotel: i.hotel.name, title: i.title, about: i.about, clips: i.clips.filter(getClip) })), lessons: listLessons().map((l) => ({ id: l.id, text: l.text, from: l.author ? personName(l.author) : '' })),
      rubrics: Object.entries(ch.RUBRICS).map(([key, r]) => ({ key, ...r, problem: ch.rubricProblem(key) })),
      hotels: ch.channelHotels().map((h) => ({ id: h.id, name: h.name, distance: h.distance || '', facts: h.channel_facts || '', photos: hotelMedia(h.id).filter((m) => m.kind === 'image').length })),
    };
  });
  route('POST', '/api/tg-channel/settings', (q, p, b) => {
    const c = b?.tgChannel || {}, patch = {};
    for (const k of ['name', 'voice', 'rules', 'facts']) if (typeof c[k] === 'string') patch[k] = c[k].trim().slice(0, 6000);
    if (typeof c.whatsapp === 'string') {
      patch.whatsapp = c.whatsapp.replace(/\D/g, '');
      if (patch.whatsapp && (patch.whatsapp.length < 10 || patch.whatsapp.length > 15)) throw httpError(400, 'Номер WhatsApp нужен целиком, с кодом страны: 7 999 000-00-00');
      if (/^8\d{10}$/.test(patch.whatsapp)) patch.whatsapp = `7${patch.whatsapp.slice(1)}`;
    }
    if (typeof c.telegram === 'string') {
      patch.telegram = c.telegram.trim().replace(/^(?:https?:\/\/)?t\.me\//i, '').replace(/^@/, '');
      if (patch.telegram && !/^[A-Za-z]\w{3,31}$/.test(patch.telegram)) throw httpError(400, 'Имя в Telegram пишется латиницей: @haramain_irs');
    }
    if (c.time !== undefined) { if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(c.time)) throw httpError(400, 'Время нужно в виде 20:00'); patch.time = c.time; }
    if (Array.isArray(c.days)) { patch.days = [...new Set(c.days.map(Number))].filter((d) => d >= 0 && d <= 6); if (!patch.days.length) throw httpError(400, 'Выберите хотя бы один день'); }
    for (const k of ['autoBatch', 'rich']) if (typeof c[k] === 'boolean') patch[k] = c[k];
    patchConfig({ tgChannel: patch });
    return { ok: true };
  });
  // ключ бота вставляет владелец; другой бот — привязка и канал заново
  route('POST', '/api/tg-channel/token', async (q, p, b) => {
    const token = String(b?.token || '').trim();
    if (token && !/^\d{5,}:[\w-]{30,}$/.test(token)) throw httpError(400, 'Это не похоже на ключ бота. Скопируйте его из сообщения @BotFather целиком');
    unbindChannelBot();
    patchConfig({ tgChannel: { token, botUsername: '', chatId: '', title: '', username: '' } });
    await syncChannelBot();
    return { ok: true, bot: channelBotStatus() };
  });
  route('POST', '/api/tg-channel/unbind', () => { unbindChannelBot(); return { ok: true }; });
  route('POST', '/api/tg-channel/connect', async (q, p, b) => done(await connectChannel(b?.chat)));
  route('POST', '/api/tg-channel/disconnect', () => { patchConfig({ tgChannel: { chatId: '', title: '', username: '' } }); return { ok: true }; });
  route('POST', '/api/tg-channel/pause', (q, p, b) => { ch.setPaused(!!b?.on); pauseNews(!!b?.on); return { ok: true }; });

  // кого пригласили в бота: права у всех одни
  route('POST', '/api/tg-channel/invite', () => done(invitePerson()));
  route('POST', '/api/tg-channel/people/:id/remove', (q, p) => done(removePerson(p.id)));

  route('POST', '/api/tg-channel/batch', () => {
    if (batching) throw httpError(400, 'Пачка уже собирается');
    if (!ch.freeSlots(1).length) throw httpError(400, 'Не выбраны дни выхода');
    batching = true;
    kvSet('channel_batch', null);
    const s = channelBotStatus();
    // бот подключён — посты придут и в Telegram, и сюда
    (s.state === 'connected' && s.bound ? sendBatch() : ch.makeBatch().then(() => stock.makeIdeas())).catch((e) => { log('Канал, пачка:', e.message); kvSet('channel_batch', { at: Date.now(), made: 0, problems: [e.message] }); }).finally(() => { batching = false; });
    return { ok: true };
  });
  route('POST', '/api/tg-channel/make', async (q, p, b) => done(await ch.makePost({ rubric: String(b?.rubric || 'honest'), hotelIds: b?.hotelId ? [Number(b.hotelId)] : [], words: String(b?.words || '').trim() ? [String(b.words).trim().slice(0, 4000)] : [] })));
  // пост из материала владельца: сначала файлы, потом «сделать»
  route('POST', '/api/tg-channel/material', async (q, p, req) => {
    const name = String(q.get('name') || 'файл').slice(0, 120), kind = kindOfFile(name), bad = kind === 'doc' ? docProblem(name) : '';
    if (bad) throw httpError(400, `${name}: ${bad}`);
    const file = materialFile(path.extname(name));
    await saveUpload(req, file, kind !== 'video' ? 50 * 1024 * 1024 : q.get('for') === 'reel' ? MAX_UPLOAD : MAX_FILE);
    return { ok: true, id: path.basename(file) };
  }, { stream: true });
  /** Только файлы, которые загрузили сюда же: имя без путей. */
  const uploaded = (list, max = 10) => (Array.isArray(list) ? list : []).slice(0, max).map((f) => {
    const id = String(f?.id || ''), file = path.join(materialDir(), id), name = String(f?.name || 'файл').slice(0, 120);
    if (!/^\d+-[0-9a-f]{8}(?:\.\w{1,5})?$/.test(id) || !fs.existsSync(file)) throw httpError(400, 'Файл потерялся, выберите его ещё раз');
    return { kind: kindOfFile(name), name, file };
  });
  route('POST', '/api/tg-channel/own', async (q, p, b) => {
    const items = uploaded(b?.files), words = String(b?.words || '').trim().slice(0, 20000);
    if (!items.length && !words) throw httpError(400, 'Приложите материал или напишите, какой пост хотите');
    const r = await ch.makeOwn({ items, words: words ? [words] : [] });
    if (!r.ok) dropFiles(r.items);
    return done({ ok: r.ok, id: r.id, error: r.error });
  });
  // ---------- ролики: сборка идёт минуты, поэтому не ждём её, страница сама покажет готовое ----------
  /** Начать работу и ответить, как только она пошла; ошибка до начала — сразу человеку. */
  const begin = (job) => new Promise((resolve, reject) => {
    job((id) => resolve({ ok: true, reel: id })).then((r) => { if (r.ok) return resolve(r); if (r.items) dropFiles(r.items); return reject(httpError(400, r.error[0].toUpperCase() + r.error.slice(1))); }, (e) => { log('Канал, ролик:', e.message); reject(e); });
  });
  const noted = (job) => job.then((r) => { if (r.stored) stored = { at: Date.now(), text: stock.storedText(r.stored) }; return r; });
  const text = (x, n = 20000) => String(x || '').trim().slice(0, n);
  const labelled = (b) => [text(b?.words), text(b?.speech) && `Озвучка: ${text(b.speech)}`, text(b?.script) && `Сценарий: ${text(b.script)}`].filter(Boolean);
  route('POST', '/api/tg-channel/reel', async (q, p, b) => {
    const items = uploaded(b?.files, MAX_ASSETS);
    if (!items.some(reels.canCut)) { dropFiles(items); throw httpError(400, 'Выберите видео или фото для ролика'); }
    return begin((onStart) => reels.makeReel({ items, words: labelled(b), onStart }));
  });
  route('POST', '/api/tg-channel/reel/:id/:act', async (q, p) => {
    if (p.act === 'drop') return done(reels.dropReel(p.id));
    const o = { retry: {}, system: { voice: { provider: 'system' } }, place: { sound: 'place' }, voice: { voice: {} } }[p.act];
    if (!o) throw httpError(404, 'Нет такого действия');
    return begin((onStart) => { const job = noted(reels.buildReel(p.id, o)); if (reels.reelBusy(p.id)) onStart(Number(p.id)); return job; });
  });
  // склад кадров и идеи роликов
  route('POST', '/api/tg-channel/store', (q, p, b) => {
    const items = uploaded(b?.files, MAX_ASSETS);
    if (!items.some(reels.canCut)) { dropFiles(items); throw httpError(400, 'Выберите видео или фото для склада'); }
    stored = null;
    return begin((onStart) => noted(reels.storeShots({ items, words: labelled(b), onStart })));
  });
  route('GET', '/api/tg-channel/clips', () => ({
    size: stockSize(), limit: stockLimit(), total: Object.keys(SHOTS).length, lost: listClips(0).map(clipView),
    hotels: stock.shotHotels().map((h) => ({ id: h.id, name: h.name, have: h.have.map((k) => SHOTS[k]), lack: h.lack.map((k) => SHOTS[k]), text: stock.shotText(h), clips: listClips(h.id).map(clipView) })),
  }));
  route('GET', '/api/tg-channel/clip/:id/:what', (q, p, b, res, req) => {
    const c = getClip(p.id), file = { file: c?.file, thumb: c?.thumb }[p.what];
    if (!file || !fs.existsSync(file)) throw httpError(404, 'Кадра на складе нет');
    sendFile(req, res, file, p.what === 'file' && c.kind === 'video' ? 'video/mp4' : 'image/jpeg');
    return undefined;
  });
  route('POST', '/api/tg-channel/clip/:id/hotel', (q, p, b) => {
    const h = ch.channelHotels().find((x) => x.id === Number(b?.hotel));
    if (!h) throw httpError(400, 'Выберите отель');
    if (!setClipHotel([p.id], h.id)) throw httpError(400, 'Этого кадра на складе уже нет');
    return { ok: true };
  });
  route('POST', '/api/tg-channel/clip/:id/drop', (q, p) => { const r = done(dropClip(p.id)); return { ok: r.ok }; });
  route('POST', '/api/tg-channel/idea/:id/:act', (q, p) => {
    if (p.act === 'no') return done(stock.dropIdea(p.id));
    if (p.act !== 'do') throw httpError(404, 'Нет такого действия');
    return begin((onStart) => stock.doIdea(p.id, { onStart }));
  });
  // уроки для роликов: из правки — только по кнопке, здесь можно и записать самому
  route('POST', '/api/tg-channel/lesson', (q, p, b) => done(addLesson(b?.text)));
  route('POST', '/api/tg-channel/lesson/:id/:act', (q, p) => { const act = { keep: keepLesson, drop: dropLesson }[p.act]; if (!act) throw httpError(404, 'Нет такого действия'); return done(act(p.id)); });
  route('POST', '/api/tg-channel/voice', async (q, p, b) => done(reels.setReelVoice({ provider: String(b?.provider || ''), voice: String(b?.voice || '') })));
  route('POST', '/api/tg-channel/voice-samples', () => {
    const s = ttsStatus({ provider: 'gemini' });
    if (!s.ready) throw httpError(400, 'Сначала вставьте ключ Gemini: «Подключения → ИИ»');
    sampleError = '';
    if (!samplingNow()) makeVoiceSamples().catch((e) => { sampleError = e.message; });
    return { ok: true };
  });
  route('GET', '/api/tg-channel/voice-sample/:id', (q, p, b, res, req) => {
    const file = voiceSamples().find((v) => v.id === p.id)?.file;
    if (!file) throw httpError(404, 'Записи нет');
    sendFile(req, res, file);
    return undefined;
  });
  route('GET', '/api/tg-channel/media/:id/:n', (q, p, b, res, req) => {
    const i = ch.getPost(p.id)?.material.items[Number(p.n)];
    if (!i?.file || !['photo', 'video'].includes(i.kind) || !fs.existsSync(i.file)) throw httpError(404, 'Файла нет');
    sendFile(req, res, i.file, i.kind === 'video' ? 'video/mp4' : 'image/jpeg');   // кусками: без этого Safari видео не играет
    return undefined;
  });
  route('GET', '/api/tg-channel/poster/:id', (q, p, b, res, req) => {
    const post = ch.getPost(p.id), file = post && ch.leadVideo(post)?.cover;
    if (!file || !fs.existsSync(file)) throw httpError(404, 'Обложки нет');
    sendFile(req, res, file, 'image/jpeg');
    return undefined;
  });
  route('GET', '/api/tg-channel/cover/:id', (q, p, b, res) => {
    const post = ch.getPost(p.id);
    if (!post?.cover || !fs.existsSync(post.cover)) throw httpError(404, 'Обложки нет');
    res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' });
    res.end(fs.readFileSync(post.cover));
    return undefined;
  });
  route('POST', '/api/tg-channel/post/:id/:act', async (q, p, b) => {
    const act = { approve: ch.approvePost, unapprove: ch.unapprovePost, skip: ch.skipPost, photo: ch.nextPhoto, another: ch.anotherPost, publish: ch.publishNow, extras: ch.toggleExtras }[p.act];
    if (ch.reelOf(ch.getPost(p.id)) && (p.act === 'sound' || (p.act === 'revise' && b?.part !== 'text'))) {
      const items = uploaded(b?.files, MAX_ASSETS), words = labelled(b).join('\n'), sound = p.act === 'sound' ? (b?.sound === 'place' ? 'place' : 'voice') : '';
      if (!sound && !words && !items.length) throw httpError(400, 'Напишите, что поправить в ролике');
      return begin((onStart) => reels.reviseReel(p.id, { words, items, sound, onStart }));
    }
    if (p.act === 'revise') {
      const items = uploaded(b?.files), words = String(b?.words || '').trim().slice(0, 4000);
      if (!words && !items.length) throw httpError(400, 'Напишите, что поправить');
      if (items.length) done(await ch.addMaterial(p.id, items));
      return words ? done(await ch.revisePost(p.id, words)) : { ok: true };
    }
    if (!act) throw httpError(404, 'Нет такого действия');
    const r = done(await act(p.id, String(b?.v || '')));
    const news = { approve: ['approved', r.slot && ch.whenText(r.slot)], publish: ['published', r.link], skip: ['skipped'], unapprove: ['unapproved'] }[p.act];
    if (news) await postNews(p.id, ...news);
    return r;
  });
  route('POST', '/api/tg-channel/hotel/:id', (q, p, b) => { ch.setHotelFacts(p.id, b?.facts); return { ok: true }; });
}
