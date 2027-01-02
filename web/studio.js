// Панель → Студия: ролики для Instagram. Пользуется общими помощниками из app.js ($, api, esc, toast, modal, fieldHtml, collect, busy…).
'use strict';

const ST_STATUS = { draft: ['Черновик', ''], working: ['Делаю', 'blue'], ready: ['Готов — ждёт вас', 'gold'], queued: ['В очереди', 'blue'], publishing: ['Публикую', 'blue'], published: ['Опубликован', 'green'], error: ['Ошибка', 'red'] };
const ST_TABS = [['', '🎞 Ролики'], ['voice', '🎙 Голос'], ['look', '🎨 Вид ролика'], ['content', '📣 Контент и публикация'], ['setup', '🔌 Подключение']];
const fSec = (s) => `${Math.floor((s || 0) / 60)}:${String(Math.round((s || 0) % 60)).padStart(2, '0')}`;
const dot = (ok, warn) => `<span class="dot ${ok ? 'on' : warn ? 'wait' : 'bad'}"></span>`;

function rangeHtml(k, label, cfg, { min = 0, max = 1, step = 0.05, hint = '', fmt = (v) => v } = {}) {
  const v = getPath(cfg, k);
  return `<label class="f"><span>${esc(label)}: <b data-show="${k}">${esc(fmt(v))}</b></span><input type="range" data-k="${k}" min="${min}" max="${max}" step="${step}" value="${esc(v)}">${hint ? `<small class="muted">${hint}</small>` : ''}</label>`;
}
function bindRanges(el, fmts = {}) {
  $$('input[type=range]', el).forEach((i) => i.addEventListener('input', () => { const s = $(`[data-show="${i.dataset.k}"]`, el); if (s) s.textContent = (fmts[i.dataset.k] || ((x) => x))(i.value); }));
}
const colorHtml = (k, label, cfg) => `<label class="f"><span>${esc(label)}</span><input type="color" data-k="${k}" value="${esc(getPath(cfg, k) || '#ffffff')}"></label>`;

/** Загрузка файла с полосой прогресса (видео бывают большими). */
function uploadFile(url, file, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', url);
    x.setRequestHeader('x-wakil', '1');
    x.upload.onprogress = (e) => e.lengthComputable && onProgress?.(e.loaded / e.total);
    x.onload = () => { let j = null; try { j = JSON.parse(x.responseText); } catch {} if (x.status >= 200 && x.status < 300) resolve(j); else reject(new Error(j?.error || `Ошибка ${x.status}`)); };
    x.onerror = () => reject(new Error('Нет связи с Вакилем'));
    x.send(file);
  });
}

PAGES.studio = async (tab = '') => {
  const [d, s] = await Promise.all([api('/api/studio'), api('/api/settings')]);
  const c = s.config;
  if (!d.enabled) {
    main.innerHTML = `<div class="page-head"><div class="grow"><h1>🎬 Студия</h1><p class="muted">Ролики для Instagram из ваших видео и фото — с озвучкой и субтитрами</p></div></div>
      <div class="card"><h2>Что умеет Студия</h2>
        <ol><li>Вы присылаете в Telegram-бота Студии (или загружаете здесь) видео, фото и пишете, о чём ролик — текстом или голосом.</li>
        <li>ИИ смотрит материалы, выбирает лучшие моменты и пишет сценарий; голос озвучивает; программа монтирует вертикальный ролик с субтитрами, заголовком и переходами.</li>
        <li>Готовый ролик приходит вам на одобрение. «Опубликовать» — и он в Instagram; или в очередь по расписанию. Не понравилось — напишите, что поменять.</li></ol>
        <p class="muted">Голос — ElevenLabs (самый живой, от $6 в месяц), OpenAI или бесплатный голос компьютера. Сценарий пишет тот же ИИ, что отвечает клиентам (ваша подписка).</p>
        <button class="btn primary" id="stOn">Включить Студию</button></div>`;
    $('#stOn').onclick = async () => { await api('/api/settings', { studio: { enabled: true } }); location.hash = '#studio/setup'; route(); };
    return;
  }
  const working = d.projects.some((p) => ['working', 'publishing'].includes(p.status));
  const n = (d.counts.ready || 0);
  $('#b-studio').textContent = n || '';
  main.innerHTML = `<div class="page-head"><div class="grow"><h1>🎬 Студия</h1><p class="muted">Ролики для Instagram с озвучкой и субтитрами</p></div></div>
    <div class="tabs">${ST_TABS.map(([k, l]) => `<a href="#studio${k ? '/' + k : ''}" class="${k === tab ? 'active' : ''}">${l}</a>`).join('')}</div>
    <div id="stBody"></div>`;
  const body = $('#stBody');
  if (tab === 'voice') return studioVoice(body, c, d);
  if (tab === 'look') return studioLook(body, c, d);
  if (tab === 'content') return studioContent(body, c, d);
  if (tab === 'setup') return studioSetup(body, c, d);
  studioReels(body, c, d);
  if (working) every(3000, async () => { const nd = await api('/api/studio'); if (JSON.stringify(nd.projects.map((p) => [p.id, p.status, p.step])) !== JSON.stringify(d.projects.map((p) => [p.id, p.status, p.step]))) PAGES.studio(''); });
};

// ======================= РОЛИКИ =======================
function statusStrip(d) {
  const v = d.voice, b = d.bot;
  const parts = [
    `${dot(b.state === 'connected' && b.bound, b.state === 'connected')} Telegram-бот ${b.state === 'connected' ? (b.bound ? '@' + esc(b.bot) : 'ждёт привязки') : b.state === 'error' ? '— ' + esc(b.error) : 'не подключён'}`,
    `${dot(v.ready)} Голос: ${v.ready ? esc(v.voice || v.provider) : esc(v.error)}`,
    `${dot(d.ffmpeg.ready, true)} Монтаж: ${d.ffmpeg.ready ? 'готов' : 'программа скачается при первом ролике'}`,
    `${dot(d.publish.token && d.publish.publicUrl, true)} Публикация: ${d.publish.token && d.publish.publicUrl ? 'настроена' : 'не настроена — ролики можно выкладывать вручную'}`,
  ];
  return `<div class="card st-strip">${parts.map((p) => `<span>${p}</span>`).join('')}<a href="#studio/setup" class="small">настроить</a></div>`;
}

function reelCard(p) {
  const [lbl, cls] = ST_STATUS[p.status] || [p.status, ''];
  const r = p.result || {};
  const v = p.hasVideo ? `<video src="/api/studio/file/${p.id}/video" ${p.hasCover ? `poster="/api/studio/file/${p.id}/cover"` : ''} controls playsinline preload="none"></video>` :
    `<div class="reel-ph">${p.status === 'working' ? '<span class="spin"></span>' : p.assets.length ? `📎 ${p.assets.length}` : '🎬'}</div>`;
  const btn = (act, text, kind = '') => `<button class="btn sm ${kind}" data-act="${act}" data-id="${p.id}">${text}</button>`;
  const hands = `<a class="btn sm" href="#reel/${p.id}">✂️ Править руками</a>`;
  let actions = '';
  if (p.status === 'draft') actions = btn('open', '📎 Материалы и задание', 'primary') + btn('delete', '🗑', 'danger');
  else if (p.status === 'working') actions = `<span class="muted small"><span class="spin"></span> ${esc(p.step || 'работаю')}…</span>`;
  else if (p.status === 'publishing') actions = `<span class="muted small"><span class="spin"></span> ${esc(p.step || 'публикую')}…</span>`;
  else if (p.status === 'ready') actions = btn('publish', '✅ Опубликовать', 'primary') + btn('queue', '🕐 В очередь') + hands + btn('revise', '✏️ Изменить словами') + btn('revoice', '🎙 Переозвучить') + btn('caption', '📝 Текст поста') + btn('open', '📎') + btn('download', '📥') + btn('delete', '🗑', 'danger');
  else if (p.status === 'queued') actions = `<span class="small">🕐 ${esc(new Date(p.scheduled_at).toLocaleString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }))}</span>` + btn('publish', 'Опубликовать сейчас') + btn('unqueue', 'Убрать из очереди') + btn('caption', '📝') + btn('download', '📥');
  else if (p.status === 'published') actions = (p.permalink ? `<a class="btn sm" href="${esc(p.permalink)}" target="_blank">Открыть в Instagram</a>` : '') + btn('download', '📥') + btn('delete', '🗑', 'danger');
  else if (p.status === 'error') actions = btn('build', '🔁 Собрать заново', 'primary') + (p.plan ? hands : '') + btn('open', '📎') + btn('delete', '🗑', 'danger');
  const ins = p.insights || {};
  const stats = p.status === 'published' && (ins.views || ins.reach) ? `<div class="small">👁 ${fNum(ins.views || ins.reach)} · ❤️ ${fNum(ins.likes)} · 💬 ${fNum(ins.comments)} · 🔖 ${fNum(ins.saved)}</div>` : '';
  return `<div class="reel">${v}<div class="reel-info">
    <div class="row"><b class="grow">${esc(p.title || (p.prompt ? p.prompt.slice(0, 50) : `Ролик #${p.id}`))}</b><span class="tag ${cls}">${lbl}</span></div>
    <div class="muted small">#${p.id} · ${fTime(p.updated_at || p.created_at)}${r.duration ? ` · ${fSec(r.duration)}` : ''}${r.voiceName ? ` · 🎙 ${esc(r.voiceName)}` : ''}${p.via === 'telegram' ? ' · из Telegram' : ''}</div>
    ${p.plan?.idea ? `<div class="small">${esc(p.plan.idea)}</div>` : ''}
    ${r.questions?.length ? `<div class="small gold">❓ ${r.questions.map(esc).join('<br>❓ ')}</div>` : ''}
    ${p.error ? `<div class="small err">${esc(p.error)}</div>` : ''}${stats}
    <div class="row wrap-btns">${actions}</div></div></div>`;
}

function studioReels(el, c, d) {
  const draft = d.projects.find((p) => p.status === 'draft' && p.via === 'panel');
  const list = d.projects.filter((p) => p !== draft);
  el.innerHTML = `${statusStrip(d)}
    <div class="card" id="newReel"><h2>➕ Новый ролик</h2>
      <p class="muted small">Добавьте видео и фото (можно сразу несколько), напишите, о чём ролик, и нажмите «Собрать». Удобнее с телефона — через Telegram-бота Студии.</p>
      <label class="drop" id="drop"><input type="file" id="nrFiles" multiple accept="video/*,image/*,.heic,.mov"><span>📁 Перетащите сюда видео и фото или нажмите, чтобы выбрать</span></label>
      <div id="nrList" class="small"></div>
      <label class="f"><span>О чём ролик (задание для ИИ)</span><textarea id="nrPrompt" rows="3" placeholder="Например: ролик про Swissôtel Makkah — вид на Каабу из номера, 50 м до Харама, цена от 1450 SAR за ночь. Для семей. Закончить призывом писать в Direct.">${esc(draft?.prompt || '')}</textarea></label>
      <div class="row"><button class="btn primary" id="nrBuild">🎬 Собрать ролик</button><span id="nrRes" class="small"></span></div>
    </div>
    <div class="reels">${list.length ? list.map(reelCard).join('') : '<div class="card muted">Роликов пока нет.</div>'}</div>`;
  // черновик из панели: что уже загружено
  let projectId = draft?.id || null;
  const showDraft = (p) => { $('#nrList').innerHTML = p?.assets?.length ? p.assets.map((a) => `<span class="chip">${a.kind === 'video' ? '🎞' : '🖼'} ${esc(a.name)}${a.kind === 'video' ? ` ${fSec(a.duration)}` : ''} <a href="#" data-del="${a.n}">✕</a></span>`).join(' ') : ''; bindDel(); };
  const bindDel = () => $$('[data-del]', $('#nrList')).forEach((a) => (a.onclick = async (e) => { e.preventDefault(); showDraft(await api(`/api/studio/projects/${projectId}/assets/${a.dataset.del}/delete`, {})); }));
  showDraft(draft);
  const ensure = async () => { if (!projectId) projectId = (await api('/api/studio/projects', { prompt: $('#nrPrompt').value })).id; return projectId; };
  const upload = async (files) => {
    const id = await ensure();
    let last = null;
    for (const [i, f] of [...files].entries()) {
      $('#nrRes').textContent = `Загружаю ${i + 1} из ${files.length}: ${f.name}…`;
      try { last = await uploadFile(`/api/studio/projects/${id}/upload?name=${encodeURIComponent(f.name)}`, f, (x) => { $('#nrRes').textContent = `Загружаю ${i + 1} из ${files.length}: ${f.name} — ${Math.round(x * 100)}%`; }); }
      catch (e) { toast(e.message, true); }
    }
    $('#nrRes').textContent = '';
    if (last) showDraft(last);
  };
  $('#nrFiles').onchange = (e) => upload(e.target.files);
  const drop = $('#drop');
  drop.ondragover = (e) => { e.preventDefault(); drop.classList.add('over'); };
  drop.ondragleave = () => drop.classList.remove('over');
  drop.ondrop = (e) => { e.preventDefault(); drop.classList.remove('over'); upload(e.dataTransfer.files); };
  $('#nrBuild').onclick = () => busy($('#nrBuild'), async () => {
    const id = await ensure();
    await api(`/api/studio/projects/${id}`, { prompt: $('#nrPrompt').value });
    await api(`/api/studio/projects/${id}/build`, {});
    toast('Собираю ролик — обычно 2–5 минут. Готовый появится ниже' + (d.bot.bound ? ' и придёт в Telegram' : ''));
    PAGES.studio('');
  });
  $$('[data-act]', el).forEach((b) => (b.onclick = () => reelAction(b, b.dataset.act, Number(b.dataset.id), d)));
}

async function reelAction(btn, act, id, d) {
  const p = d.projects.find((x) => x.id === id);
  const reload = () => PAGES.studio('');
  if (act === 'publish') {
    if (!d.publish.token || !d.publish.publicUrl) return modal(`<h2>Публикация ещё не настроена</h2><p>Чтобы Вакиль публиковал сам, нужны ключ Instagram с правом публикации и адрес в интернете (ngrok). Как настроить — вкладка «Подключение».</p><p>А пока можно выложить вручную: скачайте ролик и опубликуйте в приложении Instagram, текст поста скопируйте ниже.</p><textarea rows="8" readonly style="width:100%">${esc(p.caption)}</textarea><div class="row" style="margin-top:10px"><a class="btn primary" href="/api/studio/file/${id}/video?download=1">📥 Скачать ролик</a><button class="btn" id="cpCap">Скопировать текст</button></div>`, (m) => { $('#cpCap', m).onclick = () => { navigator.clipboard.writeText(p.caption); toast('Текст скопирован'); }; });
    if (!confirm(`Опубликовать «${p.title}» в Instagram сейчас?`)) return;
    await busy(btn, () => api(`/api/studio/projects/${id}/publish`, {}));
    toast('Публикую — это 1–3 минуты'); return reload();
  }
  if (act === 'queue') { const r = await busy(btn, () => api(`/api/studio/projects/${id}/queue`, {})); if (r) toast(`В очереди: ${new Date(r.scheduled_at).toLocaleString('ru-RU', { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`); return reload(); }
  if (act === 'unqueue') { await api(`/api/studio/projects/${id}/unqueue`, {}); return reload(); }
  if (act === 'build') { await busy(btn, () => api(`/api/studio/projects/${id}/build`, {})); return reload(); }
  if (act === 'revoice') { await busy(btn, () => api(`/api/studio/projects/${id}/build`, { replan: false })); toast('Переозвучиваю с текущими настройками голоса'); return reload(); }
  if (act === 'download') { location.href = `/api/studio/file/${id}/video?download=1`; return; }
  if (act === 'delete') { if (!confirm('Удалить ролик и его материалы?')) return; await api(`/api/studio/projects/${id}/delete`, {}); return reload(); }
  if (act === 'revise') {
    return modal(`<h2>✏️ Что изменить?</h2><p class="muted small">ИИ перепишет сценарий с учётом ваших слов и смонтирует заново. Например: «короче, секунд 20», «другой заголовок, про семьи», «больше про вид из окна», «убери фото с лифтом», «начни с видео Харама».</p>
      <textarea id="rvText" rows="4" style="width:100%"></textarea>
      ${p.plan ? `<details style="margin-top:8px"><summary class="muted small">Текущий сценарий</summary><div class="small">${p.plan.hook ? `<b>Заголовок:</b> ${esc(p.plan.hook)}<br>` : ''}${p.plan.scenes.map((s, i) => `${i + 1}. [материал ${s.asset}] ${esc(s.say || '(без голоса)')}${s.text ? ` <i>— на экране: ${esc(s.text)}</i>` : ''}`).join('<br>')}</div></details>` : ''}
      <div class="row" style="margin-top:10px"><button class="btn primary" id="rvGo">Переделать</button></div>`, (m) => {
      $('#rvGo', m).onclick = () => busy($('#rvGo', m), async () => { const t = $('#rvText', m).value.trim(); if (!t) return toast('Напишите, что поменять', true); await api(`/api/studio/projects/${id}/build`, { feedback: t }); closeModal(); toast('Переделываю — пара минут'); reload(); });
    });
  }
  if (act === 'caption') {
    return modal(`<h2>📝 Текст поста</h2><p class="muted small">Так будет подписан ролик в Instagram (до 2200 знаков, хэштеги в конце).</p><textarea id="cpText" rows="12" style="width:100%">${esc(p.caption)}</textarea><div class="row" style="margin-top:10px"><button class="btn primary" id="cpSave">Сохранить</button><button class="btn" id="cpReset">Вернуть текст ИИ</button><span class="muted small" id="cpLen"></span></div>`, (m) => {
      const len = () => { $('#cpLen', m).textContent = `${$('#cpText', m).value.length} / 2200`; };
      $('#cpText', m).oninput = len; len();
      $('#cpSave', m).onclick = async () => { await api(`/api/studio/projects/${id}`, { caption: $('#cpText', m).value }); closeModal(); toast('Сохранено'); reload(); };
      $('#cpReset', m).onclick = async () => { const r = await api(`/api/studio/projects/${id}/caption/reset`, {}); $('#cpText', m).value = r.caption; len(); };
    });
  }
  if (act === 'open') {
    const pr = await api(`/api/studio/projects/${id}`);
    return modal(`<h2>📎 Материалы ролика #${id}</h2>
      <div class="assets">${pr.assets.map((a) => `<div class="asset">${a.kind === 'video' ? `<video src="/api/studio/file/${id}/asset${a.n}" preload="metadata" muted playsinline controls></video>` : `<img src="/api/studio/file/${id}/asset${a.n}">`}<div class="small">${a.n}. ${esc(a.name)}${a.kind === 'video' ? ` · ${fSec(a.duration)}` : ''}</div>${pr.status === 'draft' || pr.status === 'error' || pr.status === 'ready' ? `<a href="#" class="small err" data-rm="${a.n}">убрать</a>` : ''}</div>`).join('') || '<p class="muted">Материалов нет.</p>'}</div>
      <label class="f" style="margin-top:10px"><span>Задание для ИИ</span><textarea id="opPrompt" rows="3" style="width:100%">${esc([pr.prompt, ...pr.notes].filter(Boolean).join('\n'))}</textarea></label>
      <div class="row"><label class="btn"><input type="file" id="opAdd" multiple accept="video/*,image/*,.heic,.mov" hidden>➕ Добавить</label><button class="btn primary" id="opBuild">🎬 Собрать${pr.status === 'ready' ? ' заново' : ''}</button><span id="opRes" class="small"></span></div>`, (m) => {
      $$('[data-rm]', m).forEach((a) => (a.onclick = async (e) => { e.preventDefault(); await api(`/api/studio/projects/${id}/assets/${a.dataset.rm}/delete`, {}); closeModal(); reelAction(btn, 'open', id, d); }));
      $('#opAdd', m).onchange = async (e) => {
        for (const f of e.target.files) { $('#opRes', m).textContent = `Загружаю ${f.name}…`; try { await uploadFile(`/api/studio/projects/${id}/upload?name=${encodeURIComponent(f.name)}`, f, (x) => { $('#opRes', m).textContent = `${f.name}: ${Math.round(x * 100)}%`; }); } catch (er) { toast(er.message, true); } }
        closeModal(); reelAction(btn, 'open', id, d);
      };
      $('#opBuild', m).onclick = () => busy($('#opBuild', m), async () => { await api(`/api/studio/projects/${id}`, { prompt: $('#opPrompt', m).value }); await api(`/api/studio/projects/${id}/build`, {}); closeModal(); reload(); });
    });
  }
}

// ======================= ГОЛОС =======================
const TONES = [
  ['🤲 Тёплый гид', 'Тепло, спокойно и уважительно, как опытный гид по Мекке и Медине. Без спешки, с паузами после важного.', { stability: 0.5, style: 0.25, speed: 0.98 }],
  ['🔥 Энергичная реклама', 'Бодро и уверенно, с улыбкой в голосе, как ведущий рекламного ролика. Короткие фразы, акцент на выгоде.', { stability: 0.35, style: 0.5, speed: 1.08 }],
  ['🕊 Душевно и тихо', 'Мягко, негромко и душевно, с благоговением к святым местам. Медленно, с длинными паузами.', { stability: 0.7, style: 0.15, speed: 0.92 }],
  ['💼 Деловой', 'Чётко, по делу и доброжелательно, как менеджер, который ценит время клиента. Ровный темп.', { stability: 0.75, style: 0.05, speed: 1.02 }],
];

function studioVoice(el, c, d) {
  const v = c.studio.voice;
  const pr = v.provider;
  el.innerHTML = `<div class="grid c2" id="vForm">
    <div class="card"><h2>🎙 Кто озвучивает</h2>
      ${fieldHtml({ k: 'studio.voice.provider', label: 'Сервис озвучки', type: 'select', options: Object.entries(d.providers) }, c)}
      ${pr === 'gemini' ? `
        ${fieldHtml({ k: 'studio.voice.gemini.voice', label: 'Голос', type: 'select', options: d.geminiVoices }, c)}
        ${d.voice.ready || d.voice.provider !== 'gemini' ? '' : `<div class="note">${esc(d.voice.error)}</div>`}
        <p class="muted small">Ключ тот же, что в «Подключения → ИИ», отдельный не нужен. Голос бесплатный, но с дневным лимитом. Google может использовать присланный текст, поэтому сюда уходит только текст ролика. Интонацию Gemini берёт из поля «Как говорить» справа. Голос для роликов канала выбирают на странице <a href="#channel">«Канал»</a>.</p>` : ''}
      ${pr === 'elevenlabs' ? `
        ${fieldHtml({ k: 'studio.voice.elevenlabs.apiKey', label: 'Ключ ElevenLabs', type: 'password', hint: 'Возьмите на <a href="https://elevenlabs.io/app/settings/api-keys" target="_blank">elevenlabs.io → Settings → API Keys</a>. Тариф Starter ($6/мес) — 30 000 знаков ≈ 40 роликов, с правом коммерческого использования и своим голосом.' }, c)}
        <p class="small" id="elUsage"></p>
        <div class="f"><span>Голос</span><div class="row"><b id="elVoice">${esc(v.elevenlabs.voiceName || 'не выбран')}</b><button class="btn sm" id="elPick">Выбрать голос…</button></div></div>
        <label class="f"><span>Модель</span><select data-k="studio.voice.elevenlabs.model" id="elModel"><option value="auto">Лучшая с русским (сама)</option>${v.elevenlabs.model && v.elevenlabs.model !== 'auto' ? `<option value="${esc(v.elevenlabs.model)}" selected>${esc(v.elevenlabs.model)}</option>` : ''}</select><small class="muted">v3/v4 — самые выразительные, понимают теги интонации; Multilingual v2 — ровнее и стабильнее; Flash — дешевле вдвое.</small></label>
        ${rangeHtml('studio.voice.elevenlabs.stability', 'Стабильность', c, { hint: 'Меньше — живее и эмоциональнее (но иногда «играет»); больше — ровнее и спокойнее' })}
        ${rangeHtml('studio.voice.elevenlabs.similarity', 'Похожесть на образец голоса', c, { hint: 'Выше — точнее тембр; слишком высоко может тянуть шумы записи' })}
        ${rangeHtml('studio.voice.elevenlabs.style', 'Выразительность', c, { hint: 'Усиливает характер и подачу голоса. 0 — нейтрально' })}
        ${rangeHtml('studio.voice.elevenlabs.speed', 'Скорость', c, { min: 0.7, max: 1.2, step: 0.01, fmt: (x) => `${Number(x).toFixed(2)}×` })}
        ${fieldHtml({ k: 'studio.voice.elevenlabs.speakerBoost', label: 'Усиление голоса (чище и ближе)', type: 'check' }, c)}
        ${fieldHtml({ k: 'studio.voice.elevenlabs.tags', label: 'Теги интонации: ИИ сам расставит [warmly], [excited], [whispers], паузы (модели v3/v4)', type: 'check' }, c)}` : ''}
      ${pr === 'openai' ? `
        ${fieldHtml({ k: 'studio.voice.openai.apiKey', label: 'Ключ OpenAI', type: 'password', hint: '<a href="https://platform.openai.com/api-keys" target="_blank">platform.openai.com/api-keys</a> — нужен пополненный баланс API (подписка ChatGPT его не даёт). Ролик стоит несколько центов.' }, c)}
        ${fieldHtml({ k: 'studio.voice.openai.voice', label: 'Голос', type: 'select', options: d.openaiVoices.map((x) => [x, x]) }, c)}
        ${rangeHtml('studio.voice.openai.speed', 'Скорость', c, { min: 0.8, max: 1.2, step: 0.01, fmt: (x) => `${Number(x).toFixed(2)}×` })}
        <p class="muted small">Интонацию OpenAI берёт из поля «Как говорить» справа — пишите словами.</p>` : ''}
      ${pr === 'system' ? `
        <label class="f"><span>Голос компьютера</span><select data-k="studio.voice.system.voice" id="sysVoice"><option value="">по умолчанию</option></select></label>
        ${rangeHtml('studio.voice.system.rate', 'Скорость (слов в минуту)', c, { min: 120, max: 260, step: 5 })}
        <div class="note">Бесплатно, но звучит как робот — для пробы. Для настоящих роликов выберите Gemini или ElevenLabs.</div>` : ''}
    </div>
    <div class="card"><h2>🎭 Как говорить</h2>
      <div class="chips">${TONES.map((t, i) => `<button class="btn sm" data-tone="${i}">${t[0]}</button>`).join('')}</div>
      ${fieldHtml({ k: 'studio.voice.tone', label: 'Интонация и тон (для сценария и голоса)', type: 'textarea', rows: 3 }, c)}
      ${fieldHtml({ k: 'studio.voice.dictionary', label: 'Произношение: как читать трудные слова', type: 'textarea', rows: 5, hint: 'По строке: <code>как написано = как произносить</code>. Субтитры покажут как написано. Например: <code>Swissôtel = Свиссотель</code>, <code>Хиджра = Хи́джра</code>' }, c)}
      <h3 style="margin-top:12px">▶ Прослушать</h3>
      <textarea id="vtText" rows="2" style="width:100%">[warmly] Ассаламу алейкум! Отель в пяти минутах от Харама, с видом на Каабу. Пишите — подберём номер под ваши даты.</textarea>
      <div class="row" style="margin-top:6px"><button class="btn" id="vtPlay">▶ Прослушать с этими настройками</button><span id="vtRes" class="small"></span></div>
      <audio id="vtAudio" controls style="width:100%;margin-top:8px" class="hidden"></audio>
      <h3 style="margin-top:14px">💾 Наборы голоса</h3>
      <p class="muted small">Сохраните удачные настройки под именем — в Telegram-боте ролик можно будет переозвучить другим набором одной кнопкой.</p>
      <div id="vPresets">${(v.presets || []).map((p, i) => `<div class="row lesson"><span class="grow">🎙 ${esc(p.name)} <span class="muted small">${esc(p.voice?.provider === 'gemini' ? `Gemini, ${p.voice.gemini?.voice || ''}` : p.voice?.provider === 'elevenlabs' ? p.voice.elevenlabs?.voiceName || '' : p.voice?.provider || '')}</span></span><button class="btn sm" data-papply="${i}">Применить</button><button class="btn sm danger" data-pdel="${i}">✕</button></div>`).join('') || '<p class="muted small">Пока нет.</p>'}</div>
      <div class="row"><input id="pName" placeholder="Название, например «Тёплый гид»" class="grow"><button class="btn" id="pSave">Сохранить текущие</button></div>
    </div></div>
    <div class="row" style="margin-top:14px"><button class="btn primary" id="vSave">Сохранить</button></div>`;
  bindRanges(el, { 'studio.voice.elevenlabs.speed': (x) => `${Number(x).toFixed(2)}×`, 'studio.voice.openai.speed': (x) => `${Number(x).toFixed(2)}×` });
  const save = async (quiet) => { await api('/api/settings', collect($('#vForm'))); if (!quiet) toast('Сохранено'); };
  $('#vSave').onclick = () => busy($('#vSave'), () => save());
  $('[data-k="studio.voice.provider"]').onchange = async () => { await save(true); PAGES.studio('voice'); };
  $$('[data-tone]', el).forEach((b) => (b.onclick = () => {
    const t = TONES[Number(b.dataset.tone)];
    $('[data-k="studio.voice.tone"]').value = t[1];
    for (const [k, val] of Object.entries(t[2])) { const i = $(`[data-k="studio.voice.elevenlabs.${k}"]`); if (i) { i.value = val; i.dispatchEvent(new Event('input')); } }
    const os = $('[data-k="studio.voice.openai.speed"]'); if (os) { os.value = t[2].speed; os.dispatchEvent(new Event('input')); }
    toast('Подставил — послушайте и сохраните');
  }));
  $('#vtPlay').onclick = () => busy($('#vtPlay'), async () => {
    $('#vtRes').textContent = 'Озвучиваю…';
    const form = collect($('#vForm')).studio.voice;
    const r = await api('/api/studio/voice/test', { text: $('#vtText').value, voice: form });
    $('#vtRes').textContent = r.chars ? `${r.chars} знаков${r.model ? ' · ' + r.model : ''}` : r.model || '';
    const a = $('#vtAudio'); a.src = r.url; a.classList.remove('hidden'); a.play().catch(() => {});
  });
  $('#pSave').onclick = () => busy($('#pSave'), async () => { await save(true); await api('/api/studio/presets', { name: $('#pName').value }); toast('Набор сохранён'); PAGES.studio('voice'); });
  $$('[data-papply]', el).forEach((b) => (b.onclick = async () => { await api('/api/studio/presets/apply', { index: Number(b.dataset.papply) }); toast('Применил'); PAGES.studio('voice'); }));
  $$('[data-pdel]', el).forEach((b) => (b.onclick = async () => { if (confirm('Удалить набор?')) { await api('/api/studio/presets/delete', { index: Number(b.dataset.pdel) }); PAGES.studio('voice'); } }));
  if (pr === 'system') api('/api/studio/voice/system').then((list) => { const sel = $('#sysVoice'); if (!sel) return; sel.innerHTML = '<option value="">по умолчанию</option>' + list.map((x) => `<option ${x === v.system.voice ? 'selected' : ''}>${esc(x)}</option>`).join(''); }).catch(() => {});
  if (pr === 'elevenlabs' && v.elevenlabs.apiKey) {
    api('/api/studio/voice/usage').then((u) => { $('#elUsage').innerHTML = `Тариф ${esc(u.tier)}: использовано ${fNum(u.used)} из ${fNum(u.limit)} знаков${u.resetAt ? ` (обновится ${new Date(u.resetAt).toLocaleDateString('ru-RU')})` : ''}`; }).catch((e) => { $('#elUsage').innerHTML = `<span class="err">${esc(e.message)}</span>`; });
    api('/api/studio/voice/models').then((list) => {
      const sel = $('#elModel'); if (!sel) return;
      sel.innerHTML = '<option value="auto">Лучшая с русским (сама)</option>' + list.filter((m) => m.ru).map((m) => `<option value="${esc(m.id)}" ${m.id === v.elevenlabs.model ? 'selected' : ''}>${esc(m.name)}${m.tags ? ' — теги интонации' : ''}</option>`).join('');
    }).catch(() => {});
  }
  $('#elPick') && ($('#elPick').onclick = async () => { await save(true); voicePicker(); });
}

async function voicePicker() {
  const pick = async (id, name) => { await api('/api/settings', { studio: { voice: { elevenlabs: { voiceId: id, voiceName: name } } } }); closeModal(); toast(`Голос: ${name}`); PAGES.studio('voice'); };
  const item = (v, act) => `<div class="voice-item"><div class="grow"><b>${esc(v.name)}</b> <span class="muted small">${esc([v.gender, v.age, v.accent, v.useCase, v.category].filter(Boolean).join(' · '))}</span>${v.descr ? `<div class="small muted">${esc(v.descr).slice(0, 140)}</div>` : ''}</div>${v.preview ? `<button class="btn sm" data-prev="${esc(v.preview)}">▶</button>` : ''}${act}</div>`;
  modal(`<h2>Выбор голоса ElevenLabs</h2>
    <div class="tabs small-tabs"><a href="#" data-vt="mine" class="active">Мои голоса</a><a href="#" data-vt="lib">Библиотека: русские голоса</a><a href="#" data-vt="clone">Свой голос</a></div>
    <div id="vpBody"><span class="spin"></span></div><audio id="vpAudio" class="hidden"></audio>`, (m) => {
    const body = $('#vpBody', m);
    const bindPrev = () => $$('[data-prev]', body).forEach((b) => (b.onclick = () => { const a = $('#vpAudio', m); a.src = b.dataset.prev; a.play().catch(() => {}); }));
    const mine = async () => {
      body.innerHTML = '<span class="spin"></span>';
      try {
        const list = await api('/api/studio/voice/voices');
        body.innerHTML = list.map((v) => item(v, `<button class="btn sm primary" data-pick="${esc(v.id)}" data-name="${esc(v.name)}">Выбрать</button>`)).join('') || '<p class="muted">Своих голосов нет — найдите в библиотеке.</p>';
        $$('[data-pick]', body).forEach((b) => (b.onclick = () => pick(b.dataset.pick, b.dataset.name)));
        bindPrev();
      } catch (e) { body.innerHTML = `<p class="err">${esc(e.message)}</p>`; }
    };
    const lib = async (q = '', gender = '', age = '') => {
      body.innerHTML = `<div class="row"><input id="lq" class="grow" placeholder="Поиск: тёплый, рассказчик, диктор…" value="${esc(q)}"><select id="lg"><option value="">любой пол</option><option value="male" ${gender === 'male' ? 'selected' : ''}>мужской</option><option value="female" ${gender === 'female' ? 'selected' : ''}>женский</option></select><select id="la"><option value="">любой возраст</option><option value="young" ${age === 'young' ? 'selected' : ''}>молодой</option><option value="middle_aged" ${age === 'middle_aged' ? 'selected' : ''}>средний</option><option value="old" ${age === 'old' ? 'selected' : ''}>пожилой</option></select><button class="btn" id="lgo">Найти</button></div><div id="lres"><span class="spin"></span></div>`;
      $('#lgo', body).onclick = () => lib($('#lq', body).value, $('#lg', body).value, $('#la', body).value);
      try {
        const r = await api(`/api/studio/voice/library?q=${encodeURIComponent(q)}&gender=${gender}&age=${age}`);
        $('#lres', body).innerHTML = r.voices.map((v) => item(v, `<button class="btn sm primary" data-add="${esc(v.id)}" data-owner="${esc(v.owner)}" data-name="${esc(v.name)}">Добавить и выбрать</button>`)).join('') || '<p class="muted">Ничего не нашлось.</p>';
        $$('[data-add]', body).forEach((b) => (b.onclick = () => busy(b, async () => { const r2 = await api('/api/studio/voice/add', { owner: b.dataset.owner, id: b.dataset.add, name: b.dataset.name }); await pick(r2.id, b.dataset.name); })));
        bindPrev();
      } catch (e) { $('#lres', body).innerHTML = `<p class="err">${esc(e.message)}</p>`; }
    };
    const clone = () => {
      body.innerHTML = `<p>Запишите 1–3 минуты своей речи — спокойно, как рассказываете клиенту, без музыки и эха (можно голосовым в телефоне, потом сохранить файл). ElevenLabs сделает голос, похожий на ваш. Нужен тариф Starter или выше.</p>
        <label class="f"><span>Название</span><input id="clName" value="Мой голос"></label>
        <label class="f"><span>Запись (MP3, M4A, WAV, OGG)</span><input type="file" id="clFile" accept="audio/*,.m4a,.ogg,.opus"></label>
        <p class="muted small">Используйте только свой голос или голос человека, который дал на это согласие.</p>
        <button class="btn primary" id="clGo">Создать голос</button><span id="clRes" class="small"></span>`;
      $('#clGo', body).onclick = () => busy($('#clGo', body), async () => {
        const f = $('#clFile', body).files[0];
        if (!f) return toast('Выберите файл записи', true);
        $('#clRes', body).textContent = ' Загружаю и создаю голос…';
        const r = await uploadFile(`/api/studio/voice/clone?name=${encodeURIComponent($('#clName', body).value)}&file=${encodeURIComponent(f.name)}`, f);
        await pick(r.id, $('#clName', body).value);
      });
    };
    $$('[data-vt]', m).forEach((a) => (a.onclick = (e) => { e.preventDefault(); $$('[data-vt]', m).forEach((x) => x.classList.toggle('active', x === a)); ({ mine, lib, clone })[a.dataset.vt](); }));
    mine();
  });
}

// ======================= ВИД РОЛИКА =======================
function studioLook(el, c, d) {
  const sub = c.studio.subtitles, vid = c.studio.video;
  el.innerHTML = `<div class="grid c2" id="lkForm">
    <div class="card"><h2>💬 Субтитры и надписи</h2>
      <div class="row top"><div class="grow" style="min-width:240px">
        ${fieldHtml({ k: 'studio.subtitles.enabled', label: 'Субтитры', type: 'check' }, c)}
        ${fieldHtml({ k: 'studio.subtitles.preset', label: 'Вид', type: 'select', options: [['highlight', 'Крупно, текущее слово цветом'], ['karaoke', 'Караоке: слова заливаются цветом'], ['plain', 'Фразами, без подсветки'], ['box', 'Фразами на плашке']] }, c)}
        ${fieldHtml({ k: 'studio.subtitles.font', label: 'Шрифт', type: 'select', options: [['Montserrat ExtraBold', 'Montserrat ExtraBold'], ['Montserrat Black', 'Montserrat Black (жирнее)'], ['Montserrat Bold', 'Montserrat Bold (тоньше)']] }, c)}
        ${rangeHtml('studio.subtitles.size', 'Размер', c, { min: 50, max: 130, step: 2 })}
        <div class="form-grid">${colorHtml('studio.subtitles.color', 'Цвет', c)}${colorHtml('studio.subtitles.highlight', 'Подсветка', c)}${colorHtml('studio.subtitles.outline', 'Обводка', c)}</div>
        ${rangeHtml('studio.subtitles.outlineWidth', 'Толщина обводки', c, { min: 0, max: 14, step: 1 })}
        ${fieldHtml({ k: 'studio.subtitles.position', label: 'Где', type: 'select', options: [['bottom', 'Внизу'], ['middle', 'По центру'], ['top', 'Вверху']] }, c)}
        ${rangeHtml('studio.subtitles.margin', 'Отступ от края, % высоты', c, { min: 5, max: 45, step: 1, hint: 'Внизу ниже 20% субтитры закроет подпись Instagram' })}
        ${rangeHtml('studio.subtitles.perLine', 'Слов на экране', c, { min: 1, max: 5, step: 1 })}
        ${fieldHtml({ k: 'studio.subtitles.uppercase', label: 'ЗАГЛАВНЫМИ БУКВАМИ', type: 'check' }, c)}
        <div class="form-grid">${colorHtml('studio.subtitles.hookColor', 'Заголовок: текст', c)}${colorHtml('studio.subtitles.hookBox', 'Заголовок: плашка', c)}</div>
      </div><div class="sub-prev"><img id="subPrev" alt=""><button class="btn sm" id="subRef">Обновить пример</button></div></div>
    </div>
    <div class="card"><h2>🎞 Монтаж</h2>
      ${fieldHtml({ k: 'studio.video.length', label: 'Длина ролика', type: 'select', options: [['auto', 'Как получится (обычно 20–40 с)'], ['15', 'Около 15 с'], ['30', 'Около 30 с'], ['45', 'Около 45 с'], ['60', 'Около минуты'], ['90', 'Около полутора минут']] }, c)}
      ${fieldHtml({ k: 'studio.video.fill', label: 'Горизонтальное видео', type: 'select', options: [['auto', 'Сам: вертикальное — во весь экран, горизонтальное — на размытом фоне'], ['blur', 'Всегда целиком на размытом фоне'], ['crop', 'Всегда обрезать во весь экран']] }, c)}
      <div class="form-grid">${fieldHtml({ k: 'studio.video.transition', label: 'Переходы', type: 'select', options: [['fade', 'Плавное растворение'], ['cut', 'Резкая склейка'], ['slide', 'Сдвиг'], ['zoom', 'Приближение'], ['dissolve', 'Рассыпание'], ['mix', 'Разные']] }, c)}
      ${rangeHtml('studio.video.transitionSec', 'Длина перехода, с', c, { min: 0.15, max: 0.8, step: 0.05 })}</div>
      ${fieldHtml({ k: 'studio.video.motion', label: 'Плавное движение камеры по фото', type: 'check' }, c)}
      ${fieldHtml({ k: 'studio.video.color', label: 'Чуть ярче и сочнее цвета', type: 'check' }, c)}
      ${rangeHtml('studio.video.origVolume', 'Звук из видео под голосом, %', c, { min: 0, max: 100, step: 5 })}
      ${rangeHtml('studio.video.origVolumeNoVoice', 'Звук из видео, где голоса нет, %', c, { min: 0, max: 100, step: 5 })}
      ${fieldHtml({ k: 'studio.video.outroText', label: 'Постоянная концовка на экране', ph: 'Пишите в Direct «УМРА» | +966 50 000 0000', hint: 'Пусто — короткий призыв придумает ИИ. Знак | — перенос строки.' }, c)}
      ${rangeHtml('studio.video.outroSec', 'Концовка, секунд', c, { min: 1, max: 6, step: 0.5 })}
      <h3 style="margin-top:12px">🎵 Музыка</h3>
      ${fieldHtml({ k: 'studio.video.music.enabled', label: 'Фоновая музыка (по умолчанию выключена)', type: 'check', hint: 'Своя музыка или нашиды, на которые у вас есть права. Под голосом сама притихает.' }, c)}
      <label class="f"><span>Трек</span><select data-k="studio.video.music.file"><option value="*">Случайный из загруженных</option>${d.music.map((m) => `<option ${m === vid.music?.file ? 'selected' : ''}>${esc(m)}</option>`).join('')}</select></label>
      ${rangeHtml('studio.video.music.volume', 'Громкость музыки, %', c, { min: 0, max: 60, step: 1 })}
      <div class="row"><label class="btn sm"><input type="file" id="musUp" accept="audio/*,.m4a,.mp3,.wav,.ogg,.flac" hidden multiple>➕ Загрузить музыку</label>${d.music.map((m) => `<span class="chip">${esc(m)} <a href="#" data-mdel="${esc(m)}">✕</a></span>`).join('')}</div>
      <h3 style="margin-top:12px">🏷 Логотип</h3>
      <div class="row">${d.logo ? `<img src="/api/studio/logo?t=${Date.now()}" class="logo-prev"><button class="btn sm danger" id="logoDel">Убрать</button>` : '<span class="muted small">Нет логотипа</span>'}<label class="btn sm"><input type="file" id="logoUp" accept="image/png,image/jpeg,image/webp" hidden>${d.logo ? 'Заменить' : '➕ Загрузить PNG'}</label></div>
      <div class="form-grid">${fieldHtml({ k: 'studio.video.logo.position', label: 'Где', type: 'select', options: [['top-right', 'Справа вверху'], ['top-left', 'Слева вверху'], ['bottom-right', 'Справа внизу'], ['bottom-left', 'Слева внизу']] }, c)}
      ${rangeHtml('studio.video.logo.size', 'Размер, % ширины', c, { min: 5, max: 40, step: 1 })}${rangeHtml('studio.video.logo.opacity', 'Непрозрачность, %', c, { min: 10, max: 100, step: 5 })}</div>
    </div></div>
    <div class="row" style="margin-top:14px"><button class="btn primary" id="lkSave">Сохранить</button></div>`;
  bindRanges(el);
  const form = () => { const f = collect($('#lkForm')); if (f.studio.video.length !== 'auto') f.studio.video.length = Number(f.studio.video.length); return f; };
  const refresh = async () => { try { const r = await api('/api/studio/preview', { subtitles: form().studio.subtitles }); $('#subPrev').src = r.url + '?t=' + Date.now(); } catch (e) { toast(e.message, true); } };
  let timer = null;
  $$('[data-k^="studio.subtitles"]', el).forEach((i) => i.addEventListener('change', () => { clearTimeout(timer); timer = setTimeout(refresh, 300); }));
  $('#subRef').onclick = refresh;
  refresh();
  $('#lkSave').onclick = () => busy($('#lkSave'), async () => { await api('/api/settings', form()); toast('Сохранено — так будут выглядеть следующие ролики'); });
  $('#musUp').onchange = async (e) => { for (const f of e.target.files) { try { await uploadFile(`/api/studio/music/upload?name=${encodeURIComponent(f.name)}`, f); } catch (er) { toast(er.message, true); } } await api('/api/settings', form()); PAGES.studio('look'); };
  $$('[data-mdel]', el).forEach((a) => (a.onclick = async (e) => { e.preventDefault(); await api('/api/studio/music/delete', { name: a.dataset.mdel }); PAGES.studio('look'); }));
  $('#logoUp').onchange = async (e) => { const f = e.target.files[0]; if (!f) return; await api('/api/settings', form()); try { await uploadFile(`/api/studio/logo/upload?name=${encodeURIComponent(f.name)}`, f); } catch (er) { return toast(er.message, true); } PAGES.studio('look'); };
  $('#logoDel') && ($('#logoDel').onclick = async () => { await api('/api/studio/logo/delete', {}); PAGES.studio('look'); });
}

// ======================= КОНТЕНТ И ПУБЛИКАЦИЯ =======================
function studioContent(el, c) {
  el.innerHTML = `<div class="grid c2" id="ctForm">
    <div class="card"><h2>📣 О чём и как пишем</h2>
      ${fieldHtml({ k: 'studio.content.language', label: 'Язык роликов', type: 'select', options: [['ru', 'Русский'], ['en', 'Английский'], ['ar', 'Арабский'], ['tr', 'Турецкий'], ['kk', 'Казахский'], ['uz', 'Узбекский']] }, c)}
      ${fieldHtml({ k: 'studio.content.about', label: 'Об аккаунте: что вы предлагаете и для кого', type: 'textarea', rows: 3, ph: 'Отели в Мекке и Медине для паломников из России и СНГ: подбор под даты и бюджет, семьи и группы.' }, c)}
      ${fieldHtml({ k: 'studio.content.style', label: 'Стиль текста', type: 'textarea', rows: 3 }, c)}
      ${fieldHtml({ k: 'studio.content.cta', label: 'Призыв в конце', ph: 'Пишите в Direct — подберём отель под ваши даты' }, c)}
      ${fieldHtml({ k: 'studio.content.hashtags', label: 'Постоянные хэштеги', ph: '#умра #мекка' }, c)}
      ${fieldHtml({ k: 'studio.content.rules', label: 'Правила: чего не делать', type: 'textarea', rows: 3 }, c)}
      ${fieldHtml({ k: 'studio.content.prices', label: 'Можно называть цены из карточек отелей (только с актуальной датой)', type: 'check' }, c)}
    </div>
    <div class="card"><h2>🗓 Публикация</h2>
      ${fieldHtml({ k: 'studio.publish.mode', label: 'Готовый ролик', type: 'select', options: [['approve', 'Сначала мне на одобрение (рекомендую)'], ['auto', 'Сразу в очередь публикаций']] }, c)}
      ${fieldHtml({ k: 'studio.publish.times', label: 'Когда публиковать из очереди', ph: '10:00, 19:00', hint: 'По часовому поясу компании (Настройки). Через запятую.' }, c)}
      <div class="form-grid">${fieldHtml({ k: 'studio.publish.maxPerDay', label: 'Не больше роликов в день', type: 'number' }, c)}${fieldHtml({ k: 'studio.publish.keepDays', label: 'Удалять исходники через (дней после публикации)', type: 'number' }, c)}</div>
      ${fieldHtml({ k: 'studio.publish.shareToFeed', label: 'Показывать ролик и в ленте профиля', type: 'check' }, c)}
      ${fieldHtml({ k: 'studio.publish.aiLabel', label: 'Отмечать «создано с помощью ИИ»', type: 'check', hint: 'Озвучка сделана ИИ. Instagram просит отмечать такой контент; без отметки он может поставить её сам.' }, c)}
      <h3 style="margin-top:12px">Проверка публикации</h3>
      <p class="muted small">Instagram забирает видео по ссылке, поэтому нужны: ключ Instagram с правом публикации и адрес в интернете (ngrok) — оба в «Подключениях».</p>
      <button class="btn" id="chk">Проверить</button><div id="chkRes" class="small" style="margin-top:8px"></div>
    </div></div>
    <div class="row" style="margin-top:14px"><button class="btn primary" id="ctSave">Сохранить</button></div>`;
  $('#ctSave').onclick = () => busy($('#ctSave'), async () => { await api('/api/settings', collect($('#ctForm'))); toast('Сохранено'); });
  $('#chk').onclick = () => busy($('#chk'), async () => {
    const r = await api('/api/studio/check', {});
    $('#chkRes').innerHTML = `<div>${dot(r.token)} Ключ Instagram ${r.token ? 'есть' : 'не указан (Подключения → Instagram)'}</div>
      <div>${dot(r.permission)} Право публиковать ${r.permission ? `есть${r.username ? ' — @' + esc(r.username) : ''}${r.quota ? ` (сегодня ${r.quota.used} из ${r.quota.total})` : ''}` : 'не подтверждено'}</div>
      <div>${dot(r.reachable)} Адрес в интернете ${r.publicUrl ? esc(r.publicUrl) : 'не указан'} ${r.reachable ? 'работает' : 'не отвечает'}</div>
      ${r.error ? `<div class="err" style="margin-top:6px">${esc(r.error)}</div>` : r.ready ? '<div class="ok" style="margin-top:6px">✅ Всё готово: Вакиль может публиковать сам.</div>' : ''}`;
  });
}

// ======================= ПОДКЛЮЧЕНИЕ =======================
function studioSetup(el, c, d) {
  const b = d.bot;
  let tg;
  if (!c.studio.telegram?.token) tg = `<ol>
      <li>В Telegram откройте <a href="https://t.me/BotFather" target="_blank"><b>@BotFather</b></a> → <code>/newbot</code>. Это должен быть <b>новый бот</b>, не тот, что у помощника Вакиля.</li>
      <li>Имя — например «Студия Умра-Сервис», адрес заканчивается на <code>bot</code>.</li>
      <li>Скопируйте токен сюда:</li></ol>
    <div class="row"><input id="sbToken" class="grow" placeholder="123456789:AAH…" autocomplete="off"><button class="btn primary" id="sbSave">Подключить</button></div>`;
  else if (b.state === 'error') tg = `<p>${dot(false)} ${esc(b.error)}</p><div class="row"><input id="sbToken" class="grow" placeholder="Новый токен от @BotFather" autocomplete="off"><button class="btn primary" id="sbSave">Сохранить</button><button class="btn danger" id="sbOff">Отключить</button></div>`;
  else if (!b.bound) tg = `<p>${dot(false, true)} Бот @${esc(b.bot)} подключён. Откройте ссылку на телефоне и нажмите <b>«Start»</b>:</p><p><a class="btn primary" href="${esc(b.link)}" target="_blank">Открыть @${esc(b.bot)} в Telegram</a></p><p class="muted small">Ссылка с секретным кодом — привязаться может только тот, у кого она есть.</p>`;
  else tg = `<p>${dot(true)} Работает: @${esc(b.bot)} — ${esc(b.ownerName || 'вы')}.</p><p class="small">Присылайте видео и фото, пишите или говорите, о чём ролик, — «🎬 Собрать». Команды: /new, /go, /list, /queue, /voice, /help.</p><div class="row"><button class="btn" id="sbUnbind">Отвязать мой Telegram</button><button class="btn danger" id="sbOff">Отключить бота</button></div>`;
  el.innerHTML = `${statusStrip(d)}
    <div class="card"><h2>✈️ Telegram-бот Студии</h2><p class="muted">Сюда вы присылаете материалы и получаете готовые ролики с кнопками. Отдельный бот — чтобы ролики не смешивались с уведомлениями о клиентах.</p>${tg}</div>
    <div class="card"><h2>✅ Что нужно для работы</h2><ol>
      <li>${dot(d.voice.ready)} <b>Голос</b> — вкладка «Голос»: ключ ElevenLabs и выбранный голос. ${d.voice.ready ? '' : esc(d.voice.error)}</li>
      <li>${dot(d.ffmpeg.ready, true)} <b>Программа монтажа</b> — ставится сама вместе с Вакилем. ${d.ffmpeg.ready ? 'Готова.' : esc(d.ffmpeg.error)}</li>
      <li>${dot(true)} <b>ИИ для сценария</b> — тот же, что отвечает клиентам (Подключения → ИИ).</li>
      <li>${dot(d.publish.token && d.publish.publicUrl, true)} <b>Публикация в Instagram</b> (по желанию) — ключ Instagram с правом <code>instagram_business_content_publish</code> и адрес в интернете (ngrok). Без этого ролики можно скачивать и выкладывать вручную. Пошагово — <code>docs/studio.md</code>.</li></ol>
      <div class="row"><button class="btn danger" id="stOff">Выключить Студию</button></div></div>`;
  $('#sbSave') && ($('#sbSave').onclick = () => busy($('#sbSave'), async () => { await api('/api/settings', { studio: { telegram: { token: $('#sbToken').value.trim() } } }); await new Promise((r) => setTimeout(r, 1500)); PAGES.studio('setup'); }));
  $('#sbOff') && ($('#sbOff').onclick = async () => { if (confirm('Отключить бота Студии?')) { await api('/api/settings', { studio: { telegram: { token: '', ownerChatId: '' } } }); PAGES.studio('setup'); } });
  $('#sbUnbind') && ($('#sbUnbind').onclick = async () => { if (confirm('Отвязать ваш Telegram от бота Студии?')) { await api('/api/studio/telegram/unbind', {}); PAGES.studio('setup'); } });
  $('#stOff').onclick = async () => { if (confirm('Выключить Студию? Ролики и настройки сохранятся.')) { await api('/api/settings', { studio: { enabled: false } }); PAGES.studio(''); } };
  if (b.state === 'connected' && !b.bound) every(3000, async () => { const nd = await api('/api/studio'); if (nd.bot.bound) PAGES.studio('setup'); });
}
