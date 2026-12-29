// Панель → «Канал»: подключение, «Стоп», посты на неделю, факты об отелях, настройки.
import fs from 'node:fs';
import path from 'node:path';
import { patchConfig, log } from '../config.mjs';
import { kvGet, kvSet } from '../db.mjs';
import { hotelMedia } from '../media.mjs';
import { saveUpload } from '../studio/web.mjs';
import { docProblem } from '../documents.mjs';
import * as ch from './posts.mjs';
import { MAX_FILE, materialDir, materialFile, kindOfFile, dropFiles } from './material.mjs';
import { channelBotStatus, syncChannelBot, unbindChannelBot, connectChannel, sendBatch, channelPeople, personName, invitePerson, setPersonPublish, removePerson, tellAuthor } from './bot.mjs';

const forClient = (p) => {
  const c = ['pending', 'approved'].includes(p.status) ? ch.checkNow(p) : { hard: [], soft: [] };
  const own = p.rubric === ch.OWN, video = ch.leadVideo(p), url = (i) => (i.file && fs.existsSync(i.file) ? `/api/tg-channel/media/${p.id}/${p.material.items.indexOf(i)}` : '');
  return { id: p.id, own, v: ch.versionOf(p), video: video ? { url: url(video) } : null, extra: ch.extraMedia(p).map((i) => ({ kind: i.kind, url: url(i) })), hidden: p.material.extras === false, notes: own ? ch.postNotes(p).info : [], from: p.author ? personName(p.author) : '', asked: !p.author || p.asked === ch.versionOf(p),
    rubric: ch.rubricLabel(p.rubric), title: p.title, html: ch.postHtml(p), rich: ch.richOn(), status: p.status, slot: p.slot, when: p.slot ? ch.whenText(p.slot) : '', hard: c.hard, soft: c.soft,
    questions: p.questions, error: p.error, link: p.link, at: p.decided_at, cover: p.cover && fs.existsSync(p.cover) ? p.cover.split('-').pop() : '', buttons: ch.readerButtons(p).map((b) => b.text) };
};
let batching = false;

export function channelRoutes(route, httpError) {
  const done = (r) => { if (!r.ok) throw httpError(400, r.error[0].toUpperCase() + r.error.slice(1)); return r; };

  route('GET', '/api/tg-channel', () => {
    const { token, bindCode, people, ...settings } = ch.channelCfg();
    return {
      people: channelPeople().map((x) => ({ id: x.id, name: personName(x.id), publish: !!x.publish })),
      settings: { ...settings, hasToken: !!token }, bot: channelBotStatus(), paused: ch.paused(), making: batching || ch.makingNow(), batch: kvGet('channel_batch', null),
      coming: ch.comingPosts().map(forClient), done: ch.donePosts(12).map(forClient),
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
  route('POST', '/api/tg-channel/pause', (q, p, b) => { ch.setPaused(!!b?.on); return { ok: true }; });

  // кому ещё доступен бот: приглашает и меняет права только владелец
  route('POST', '/api/tg-channel/invite', () => done(invitePerson()));
  route('POST', '/api/tg-channel/people/:id/:act', (q, p) => {
    if (p.act === 'remove') return done(removePerson(p.id));
    if (!['publish', 'prepare'].includes(p.act)) throw httpError(404, 'Нет такого действия');
    return done(setPersonPublish(p.id, p.act === 'publish'));
  });

  route('POST', '/api/tg-channel/batch', () => {
    if (batching) throw httpError(400, 'Пачка уже собирается');
    if (!ch.freeSlots(1).length) throw httpError(400, 'Не выбраны дни выхода');
    batching = true;
    kvSet('channel_batch', null);
    const s = channelBotStatus();
    // бот подключён — посты придут и в Telegram, и сюда
    (s.state === 'connected' && s.bound ? sendBatch() : ch.makeBatch()).catch((e) => { log('Канал, пачка:', e.message); kvSet('channel_batch', { at: Date.now(), made: 0, problems: [e.message] }); }).finally(() => { batching = false; });
    return { ok: true };
  });
  route('POST', '/api/tg-channel/make', async (q, p, b) => done(await ch.makePost({ rubric: String(b?.rubric || 'honest'), hotelIds: b?.hotelId ? [Number(b.hotelId)] : [], words: String(b?.words || '').trim() ? [String(b.words).trim().slice(0, 4000)] : [] })));
  // пост из материала владельца: сначала файлы, потом «сделать»
  route('POST', '/api/tg-channel/material', async (q, p, req) => {
    const name = String(q.get('name') || 'файл').slice(0, 120), kind = kindOfFile(name), bad = kind === 'doc' ? docProblem(name) : '';
    if (bad) throw httpError(400, `${name}: ${bad}`);
    const file = materialFile(path.extname(name));
    await saveUpload(req, file, kind === 'video' ? MAX_FILE : 50 * 1024 * 1024);
    return { ok: true, id: path.basename(file) };
  }, { stream: true });
  /** Только файлы, которые загрузили сюда же: имя без путей. */
  const uploaded = (list) => (Array.isArray(list) ? list : []).slice(0, 10).map((f) => {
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
  route('GET', '/api/tg-channel/media/:id/:n', (q, p, b, res) => {
    const i = ch.getPost(p.id)?.material.items[Number(p.n)];
    if (!i?.file || !['photo', 'video'].includes(i.kind) || !fs.existsSync(i.file)) throw httpError(404, 'Файла нет');
    res.writeHead(200, { 'content-type': i.kind === 'video' ? 'video/mp4' : 'image/jpeg', 'content-length': fs.statSync(i.file).size, 'cache-control': 'no-store' });
    fs.createReadStream(i.file).on('error', () => res.destroy()).pipe(res);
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
    if (p.act === 'revise') {
      const items = uploaded(b?.files), words = String(b?.words || '').trim().slice(0, 4000);
      if (!words && !items.length) throw httpError(400, 'Напишите, что поправить');
      if (items.length) done(await ch.addMaterial(p.id, items));
      return words ? done(await ch.revisePost(p.id, words)) : { ok: true };
    }
    if (!act) throw httpError(404, 'Нет такого действия');
    const r = done(await act(p.id, String(b?.v || '')));
    const news = { approve: ['approved', r.slot && ch.whenText(r.slot)], publish: ['published', r.link], skip: ['skipped'], unapprove: ['unapproved'] }[p.act];
    if (news) await tellAuthor(p.id, ...news);
    return r;
  });
  route('POST', '/api/tg-channel/hotel/:id', (q, p, b) => { ch.setHotelFacts(p.id, b?.facts); return { ok: true }; });
}
