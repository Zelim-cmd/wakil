// Панель → Канал: подключение, «Стоп», посты на неделю с обложками, ролики и голос для них, идеи роликов и склад кадров, факты об отелях, как писать.
// Пользуется общими помощниками из app.js ($, api, esc, toast, fieldHtml, collect, busy, every…).
'use strict';

const chDot = (on, wait) => `<span class="dot ${on ? 'on' : wait ? 'wait' : 'bad'}"></span>`;
const CH_DAYS = [[1, 'Пн'], [2, 'Вт'], [3, 'Ср'], [4, 'Чт'], [5, 'Пт'], [6, 'Сб'], [0, 'Вс']];

/** Три шага подключения: показываем только тот, который сейчас нужен. */
function chConnectHtml(d) {
  const b = d.bot, c = d.settings;
  const tokenRow = `<div class="row"><input id="chToken" class="grow" placeholder="123456789:AAH…" autocomplete="off"><button class="btn primary" id="chTokenSave">Подключить</button></div>`;
  if (!c.hasToken) return `<div class="card"><h2>Шаг 1 из 3. Бот канала</h2><ol>
      <li>В Telegram откройте <a href="https://t.me/BotFather" target="_blank" rel="noopener"><b>@BotFather</b></a> и отправьте <code>/newbot</code>. Нужен <b>новый</b> бот, не тот, что у помощника.</li>
      <li>Назовите его, например, «Канал Харамейн». Адрес бота должен заканчиваться на <code>bot</code>.</li>
      <li>Скопируйте длинный ключ из ответа и вставьте сюда:</li></ol>${tokenRow}</div>`;
  if (b.state === 'error') return `<div class="card"><h2>Шаг 1 из 3. Бот канала</h2><p>${chDot(false)} ${esc(b.error)}</p>${tokenRow}</div>`;
  if (!b.bound) return `<div class="card"><h2>Шаг 2 из 3. Познакомьтесь с ботом</h2><p>Откройте бота и нажмите <b>Start</b>. Ссылка с секретным кодом, поэтому хозяином станете только вы.</p>
      <p><a class="btn primary" href="${esc(b.link)}" target="_blank" rel="noopener">Открыть @${esc(b.bot)}</a></p><button class="btn small" id="chTokenOff">Взять другого бота</button></div>`;
  if (!c.chatId) return `<div class="card"><h2>Шаг 3 из 3. Канал</h2><ol>
      <li>Откройте свой канал, нажмите на его название, потом «Администраторы» и «Добавить администратора».</li>
      <li>Найдите <b>@${esc(b.bot)}</b>. Из прав оставьте только <b>«Публикация сообщений»</b>.</li>
      <li>Бот сам спросит вас в Telegram, подключить ли канал. Нажмите «Да».</li></ol>
    <details><summary class="small">Бот не спросил?</summary><div class="row" style="margin-top:8px"><input id="chAddr" class="grow" placeholder="@адрес_канала" autocomplete="off"><button class="btn" id="chOn">Подключить по адресу</button></div></details></div>`;
  return `<div class="card"><p style="margin:0">${chDot(b.state === 'connected', true)} Канал <b>${esc(c.title)}</b>${c.username ? ` · <a href="https://t.me/${esc(c.username)}" target="_blank" rel="noopener">t.me/${esc(c.username)}</a>` : ' (закрытый)'}, бот @${esc(b.bot)}${b.state === 'connected' ? '' : `. ${esc(b.error || 'подключаюсь')}`}</p>
    <details style="margin-top:8px"><summary class="small">Отключить</summary><div class="row" style="margin-top:8px"><button class="btn" id="chOff">Отключить канал</button><button class="btn" id="chTokenOff">Сменить бота</button></div></details></div>`;
}
/** Ссылка-приглашение, пока страница открыта: перерисовка её не стирает. */
let chInvite = '';
/** Кто кроме владельца готовит посты через бота. */
const chPeopleHtml = (d) => `<div class="card" id="chPeople"><h2>Кто работает с ботом</h2>
    <p class="muted small">У приглашённых в боте такие же права, как у вас: они готовят, меняют и выпускают посты, останавливают канал и приглашают других. Приглашайте тех, кому доверяете.</p>
    <div class="lesson"><div class="txt"><b>${esc(d.bot.ownerName || 'Вы')}</b><div class="muted small">Владелец. Закрыть вам доступ нельзя</div></div></div>
    ${d.people.map((p) => `<div class="lesson" data-person="${esc(p.id)}"><div class="txt"><b>${esc(p.name)}</b><div class="muted small">Права такие же, как у вас</div></div>
      <button class="btn small" data-remove>Закрыть доступ</button></div>`).join('')}
    ${chInvite ? `<div class="ch-note" style="margin-top:10px"><div class="small">Отправьте эту ссылку человеку. Она на одного и действует 3 дня.</div><div class="row" style="margin-top:6px"><input class="grow" id="chInviteLink" readonly value="${esc(chInvite)}"><button class="btn" id="chCopy">Скопировать</button></div></div>` : ''}
    <button class="btn" id="chInviteGo" style="margin-top:10px">➕ Пригласить человека</button></div>`;
/** Ролики в работе и те, что не собрались. Обновляется на месте, не трогая остальную страницу. */
const chReelsHtml = (d) => d.reels.map((r) => `<div class="lesson" data-reel="${r.id}"><div class="txt">${r.busy ? '<span class="spin"></span> ' : '⚠️ '}<b>${esc(r.title)}</b><div class="muted small">${r.busy ? `${esc(r.step || 'начинаю')}. Обычно это несколько минут, страницу можно закрыть` : `${esc(r.error)}${r.post ? '. Прежний ролик остался в посте' : ''}`}${r.author ? `. Готовит: ${esc(r.author)}` : ''}</div>${r.busy ? '' : `<div class="row" style="margin-top:8px"><button class="btn small primary" data-do="retry">Собрать ещё раз</button>${r.edit ? `<a class="btn small" href="#reel/${r.id}">✂️ Править руками</a>` : ''}${r.ways.system ? '<button class="btn small" data-do="system">Голосом компьютера</button>' : ''}${r.ways.place ? '<button class="btn small" data-do="place">С живым звуком, без диктора</button>' : ''}${r.ways.drop ? '<button class="btn small" data-do="drop">Убрать</button>' : ''}</div>`}</div></div>`).join('');
/** Идеи роликов из того, что лежит на складе. Без «Сделай» ничего не собирается. */
const chIdeasHtml = (d) => (d.ideas.length ? `<div class="card"><h2>Идеи роликов</h2>
    <p class="muted small">Кадры для них уже есть на складе, снимать ничего не нужно. Готовый ролик тоже будет ждать вашей кнопки.</p>
    ${d.ideas.map((i) => `<div class="lesson ch-idea" data-idea="${i.id}"><div class="ch-strip">${i.clips.slice(0, 3).map((c) => `<img src="/api/tg-channel/clip/${c}/thumb" alt="" loading="lazy">`).join('')}</div>
      <div class="txt"><b>${esc(i.title)}</b><div class="muted small">${esc(i.hotel)}</div><div class="small">${esc(i.about)}</div>
      <div class="row" style="margin-top:8px"><button class="btn small primary" data-idea-act="do">Сделай</button><button class="btn small" data-idea-act="no">Не надо</button></div></div></div>`).join('')}</div>` : '');
/** Какой отель открыт на складе. 0 — кадры без отеля. */
let chShelf = null;
const chDay = (ms) => new Date(ms).toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
function chStockHtml(s, last) {
  const h = s.hotels.find((x) => x.id === chShelf), clips = chShelf ? h?.clips || [] : s.lost, gb = (n) => (n / 1024 ** 3).toLocaleString('ru-RU', { maximumFractionDigits: 1 });
  return `<div class="row"><h2 class="grow" style="margin:0">Склад кадров</h2><span class="muted small">Занято ${gb(s.size)} из ${gb(s.limit)} ГБ</span></div>
    <p class="muted small">Кадры из ваших роликов хранятся здесь по отелям, и бот берёт их в новые ролики. Сам он отсюда ничего не удаляет.</p>
    ${last ? `<div class="ch-note small" style="white-space:pre-wrap;margin-bottom:10px">${esc(last)}</div>` : ''}
    ${s.hotels.length || s.lost.length ? `<label class="f"><span>Отель</span><select id="chShelfPick">${s.lost.length ? `<option value="0" ${chShelf === 0 ? 'selected' : ''}>Без отеля: ${s.lost.length}</option>` : ''}${s.hotels.map((x) => `<option value="${x.id}" ${x.id === chShelf ? 'selected' : ''}>${x.lack.length ? '' : '✅ '}${esc(x.name)}: ${x.lack.length === s.total ? 'не снят' : x.lack.length ? `нет ${x.lack.length} из ${s.total}` : 'всё снято'}</option>`).join('')}</select></label>` : '<p class="muted">Карточек отелей Мекки пока нет.</p>'}
    ${chShelf === 0 && s.lost.length ? '<p class="small">Бот не понял, какой это отель. Нажмите на кадр и выберите отель.</p>' : ''}
    ${h ? `<div class="row ch-shots">${h.have.map((x) => `<span class="tag green">✓ ${esc(x)}</span>`).join('')}${h.lack.map((x) => `<span class="tag">нет: ${esc(x)}</span>`).join('')}</div>` : ''}
    ${clips.length ? `<div class="ch-clips">${clips.map((c) => `<button class="ch-clip" data-clip="${c.id}"><img src="/api/tg-channel/clip/${c.id}/thumb" alt="${esc(c.places)}" loading="lazy"><b>${esc(c.places)}</b><span class="muted small">${c.kind === 'video' ? `видео ${c.seconds} с` : 'фото'}, ${chDay(c.at)}</span></button>`).join('')}</div>` : h ? '<p class="muted small">Кадров этого отеля пока нет.</p>' : ''}
    ${h?.text ? `<details style="margin-top:10px"><summary class="small">Сообщение для того, кто снимает</summary><div class="ch-note small" id="chShotText" style="white-space:pre-wrap;margin-top:8px">${esc(h.text)}</div><button class="btn small" id="chShotCopy" style="margin-top:8px">Скопировать</button></details>` : ''}`;
}
const chLessonsHtml = ({ lessons: l }) => `<h2>Уроки для роликов</h2>
    <p class="muted small">Так бот делает все ролики. Поправите ролик словами, и он спросит, запомнить ли это на будущее. Сам он ничего не запоминает.</p>
    ${l.map((x) => `<div class="lesson"><div class="txt">${esc(x.text)}${x.from ? `<div class="muted small">От кого: ${esc(x.from)}</div>` : ''}</div><button class="btn small" data-lesson-drop="${x.id}">Убрать</button></div>`).join('') || '<p class="muted small">Пока пусто.</p>'}`;
const chVoiceHtml = ({ voice: v }) => `<h2>Голос для роликов</h2>
    <p class="small">${v.chosen ? `Ролики читает: <b>${esc(v.name)}</b>` : 'Голос ещё не выбран. Послушайте и выберите: он будет читать все новые ролики.'}</p>
    ${v.providers.find((p) => p.key === 'gemini').ready ? '' : '<div class="ch-note warn small">Нужен бесплатный ключ Gemini. Вставьте его на странице <a href="#connect">«Подключения»</a>, в разделе «ИИ», и вернитесь сюда.</div>'}
    ${v.error ? `<div class="ch-note bad small">Записать не вышло: ${esc(v.error)}</div>` : ''}
    ${v.samples.some((s) => s.url) ? v.samples.map((s) => `<div class="ch-voice"><div><b>${esc(s.id)}</b> <span class="muted small">${esc(s.about)}</span></div>${s.url ? `<audio controls preload="none" src="${s.url}"></audio>` : '<span class="muted small">записываю…</span>'}
      ${v.chosen && v.voice === s.id ? '<span class="tag green">Голос канала</span>' : `<button class="btn small" data-voice="${s.id}">Выбрать</button>`}</div>`).join('') : ''}
    ${v.sampling ? '<p class="muted small"><span class="spin"></span> Записываю голоса, это минута-две</p>' : v.samples.every((s) => s.url) ? '' : `<button class="btn" data-samples ${v.providers.find((p) => p.key === 'gemini').ready ? '' : 'disabled'}>🎙 Записать шесть голосов на пробу</button>`}
    <details style="margin-top:10px"><summary class="small">Другой голос: платный или компьютера</summary>${v.providers.filter((p) => p.key !== 'gemini').map((p) => `<div class="ch-voice"><div><b>${esc(p.label)}</b> <span class="muted small">${p.ready ? esc(p.voice || '') : esc(p.error)}</span></div>
      ${v.chosen && v.provider === p.key ? '<span class="tag green">Голос канала</span>' : `<button class="btn small" data-provider="${p.key}" ${p.ready ? '' : 'disabled'}>Выбрать</button>`}</div>`).join('')}
      <p class="muted small">Ключ и сам голос для них настраивают на странице <a href="#studio/voice">«Студия → Голос»</a>.</p></details>`;
const chList = (cls, list) => (list.length ? `<div class="small ch-note ${cls}">${list.map((x) => `<div>${esc(x)}</div>`).join('')}</div>` : '');
function chPostHtml(p) {
  const wait = p.status === 'pending';
  return `<div class="card ch-post" data-id="${p.id}">
    ${p.video ? (p.video.url ? `<video class="ch-video" src="${p.video.url}" ${p.video.poster ? `poster="${p.video.poster}" preload="none"` : 'preload="metadata"'} controls playsinline></video>` : '<div class="ch-nocover">Видео из Telegram, здесь не показать</div>') : p.cover ? `<img src="/api/tg-channel/cover/${p.id}?v=${esc(p.cover)}" alt="Обложка поста" loading="lazy">` : '<div class="ch-nocover">Обложки нет</div>'}
    <div class="ch-body"><div class="row"><span class="tag ${wait ? 'gold' : 'green'}">${wait ? 'Ждёт вас' : p.status === 'approved' ? 'Одобрен' : 'Публикуется'}</span><span class="muted small grow">${p.from ? `Готовит: ${esc(p.from)}` : esc(p.rubric)}</span></div>
      <div class="small"><b>${esc(p.when || (p.own ? 'выйдет, когда вы подтвердите' : 'день не выбран'))}</b></div>
      <div class="ch-text ${p.rich ? 'rich' : ''}">${p.html}</div>
      ${p.extra.length ? `<div class="ch-extra">${p.extra.map((x) => (x.kind === 'video' ? '<div class="ch-nocover">Ещё видео</div>' : `<img src="${x.url}" alt="Фото к посту" loading="lazy">`)).join('')}</div>` : ''}
      ${p.buttons.length ? `<div class="row">${p.buttons.map((b) => `<span class="tag blue">${esc(b)}</span>`).join('')}</div>` : ''}
      ${p.error ? chList('bad', [p.error]) : ''}${chList('bad', p.hard)}${chList('warn', p.soft)}${p.questions.length ? chList('', p.questions.map((q) => `Не знаю: ${q}`)) : ''}${chList('', p.notes)}
      ${(p.reel?.lessons || []).map((l) => `<div class="ch-note"><div class="small">Запомнить это для следующих роликов?</div><b>${esc(l.text)}</b>${l.instead ? `<div class="small muted">Прежний урок забудет: ${esc(l.instead)}</div>` : ''}<div class="row" style="margin-top:8px"><button class="btn small primary" data-learn="${l.id}">Запомнить</button><button class="btn small" data-once="${l.id}">Только для этого ролика</button></div></div>`).join('')}
      <div class="row ch-acts">${wait && p.reel ? `<button class="btn primary" data-act="publish" ${p.hard.length ? 'disabled' : ''}>Опубликовать сейчас</button><button class="btn" data-act="approve" ${p.hard.length ? 'disabled' : ''}>На ближайший день</button>${p.reel.busy ? '' : `<a class="btn" href="#reel/${p.reel.id}">✂️ Править руками</a><button class="btn" data-act="reel">Изменить словами</button>`}<button class="btn" data-act="revise">Изменить текст</button><button class="btn" data-act="another">Другой текст</button>${p.reel.busy || !p.reel.sound ? '' : `<button class="btn" data-act="sound">${p.reel.sound === 'place' ? 'Живой звук вместо диктора' : 'Озвучить диктором'}</button>`}${p.reel.spare && !p.reel.busy ? '<button class="btn" data-act="spare">Вернуть голос канала</button>' : ''}<button class="btn" data-act="skip">Не надо</button>`
        : wait && p.own ? `<button class="btn primary" data-act="publish" ${p.hard.length ? 'disabled' : ''}>Опубликовать сейчас</button><button class="btn" data-act="approve" ${p.hard.length ? 'disabled' : ''}>На ближайший день</button><button class="btn" data-act="revise">Изменить</button><button class="btn" data-act="another">Другой вариант</button>${p.video ? '' : '<button class="btn" data-act="photo">Другая обложка</button>'}${p.extra.length || p.hidden ? `<button class="btn" data-act="extras">${p.hidden ? 'Вернуть фото' : 'Без остальных фото'}</button>` : ''}<button class="btn" data-act="skip">Не надо</button>`
        : wait ? `<button class="btn primary" data-act="approve" ${p.hard.length ? 'disabled' : ''}>Одобрить</button><button class="btn" data-act="publish" ${p.hard.length ? 'disabled' : ''}>Опубликовать сейчас</button><button class="btn" data-act="revise">Изменить</button><button class="btn" data-act="another">Другой пост</button><button class="btn" data-act="photo">Другое фото</button><button class="btn" data-act="skip">Не надо</button>`
        : p.status === 'approved' ? `<button class="btn primary" data-act="publish" ${p.hard.length ? 'disabled' : ''}>Опубликовать сейчас</button><button class="btn" data-act="unapprove">Снять</button>` : ''}</div></div></div>`;
}

PAGES.channel = async () => {
  const d = await api('/api/tg-channel'), c = d.settings, cfg = { tgChannel: c };
  const ready = c.hasToken && d.bot.bound && c.chatId, lacks = d.rubrics.filter((r) => r.problem);
  const waiting = d.coming.filter((p) => p.status === 'pending' && !p.own && !p.hard.length).length;
  main.innerHTML = `<div class="page-head"><div class="grow"><h1>Канал</h1><p class="muted">Посты об отелях без цен и рекламы. Без вашего подтверждения в канал не уходит ничего.</p></div>
      ${ready ? `<button class="btn ${d.paused ? 'primary' : 'danger'}" id="chPause">${d.paused ? '▶️ Включить канал' : '⏸ Стоп'}</button>` : ''}</div>
    ${d.paused ? '<div class="card ch-note warn">Канал остановлен: ничего не выходит. Одобренные посты сохранены.</div>' : ''}
    ${chConnectHtml(d)}
    <div class="card"><h2>Пост из вашего материала</h2>
      <p class="muted small">Приложите текст, фото, видео, PDF или Word и напишите, какой пост хотите. Пост появится ниже: поправьте его и подтвердите. То же самое можно прислать боту в Telegram.</p>
      <label class="f"><span>Какой пост сделать</span><textarea id="chOwnWords" rows="4" placeholder="Например: сделай короткий пост про автобус до Харама, для тех, кто едет с родителями"></textarea></label>
      <div class="row"><label class="btn">📎 Выбрать файлы<input type="file" id="chOwnFiles" multiple hidden accept="video/*,image/*,.pdf,.docx,.doc,.xlsx,.txt,.rtf,.odt"></label><span class="small muted grow" id="chOwnList">Файлы не выбраны</span></div>
      <button class="btn primary" id="chOwn" style="margin-top:10px">Сделать пост</button></div>
    <div class="card" id="chReel"><h2>Ролик из ваших видео и фото</h2>
      <p class="muted small">Приложите видео и фото и напишите, о чём ролик. Бот сам выберет кадры, озвучит и поставит ролик в пост. Здесь можно загружать и большие видео, до 1 ГБ каждое.</p>
      <label class="f"><span>О чём ролик</span><textarea id="chReelWords" rows="3" placeholder="Например: дорога от отеля до Харама, для тех, кто едет с родителями"></textarea></label>
      <details><summary class="small">Есть свой текст или сценарий</summary>
        <label class="f" style="margin-top:8px"><span>Текст для диктора. Прочитает слово в слово</span><textarea id="chReelSpeech" rows="4"></textarea></label>
        <label class="f"><span>Сценарий: какие кадры и в каком порядке</span><textarea id="chReelScript" rows="4" placeholder="1. Вход в отель, голос: «Выходим из отеля»&#10;2. Дорога&#10;3. Ворота Харама"></textarea></label></details>
      <div class="row" style="margin-top:8px"><label class="btn">🎬 Выбрать видео и фото<input type="file" id="chReelFiles" multiple hidden accept="video/*,image/*,.heic,.pdf,.docx,.txt"></label><span class="small muted grow" id="chReelList">Файлы не выбраны</span></div>
      <div class="row" style="margin-top:10px"><button class="btn primary" id="chReelGo">Смонтировать ролик</button><button class="btn" id="chStoreGo">📦 Только на склад</button></div>
      <p class="muted small" style="margin:8px 0 0">Кнопка «Только на склад» сохранит съёмку без ролика. Напишите выше, какой это отель.</p>
      <div id="chReels" style="margin-top:10px">${chReelsHtml(d)}</div></div>
    <div id="chIdeas">${chIdeasHtml(d)}</div>
    <div class="card"><div class="row"><h2 class="grow" style="margin:0;min-width:180px">Посты на неделю</h2>
      ${d.making ? '<span class="muted"><span class="spin"></span> Пишу посты, на каждый минута-две</span>' : `${waiting > 1 ? `<button class="btn" id="chAll">Одобрить все (${waiting})</button>` : ''}<button class="btn primary" id="chBatch">Собрать пачку</button>`}</div>
      ${d.coming.length ? '' : '<p class="muted">Пока пусто. Нажмите «Собрать пачку»: бот напишет по посту на каждый день выхода.</p>'}
      ${!d.making && d.batch?.problems?.length ? `<div class="small ch-note ${d.batch.made ? 'warn' : 'bad'}" style="margin-top:8px"><b>${d.batch.made ? 'В последней пачке не всё получилось' : 'Последняя пачка не собралась'}:</b>${d.batch.problems.map((p) => `<div>${esc(p)}</div>`).join('')}</div>` : ''}
      ${lacks.length ? `<details style="margin-top:8px"><summary class="small">Чего не хватает для рубрик (${lacks.length})</summary>${lacks.map((r) => `<div class="small">«${esc(r.label)}»: ${esc(r.problem)}</div>`).join('')}</details>` : ''}</div>
    <div class="ch-posts">${[...d.coming].sort((a, b) => (b.own && !b.when) - (a.own && !a.when) || (a.own && !a.when ? b.id - a.id : 0)).map(chPostHtml).join('')}</div>
    <div class="card" id="chStock" style="margin-top:14px"><h2>Склад кадров</h2><p class="muted small"><span class="spin"></span> Открываю</p></div>
    <div class="grid c2" style="margin-top:14px"><div>
      ${c.hasToken && d.bot.bound ? chPeopleHtml(d) : ''}
      <div class="card" id="chVoice">${chVoiceHtml(d)}</div>
      <div class="card"><div id="chLessons">${chLessonsHtml(d)}</div>
        <div class="row" style="margin-top:10px"><input class="grow" id="chLessonText" maxlength="200" placeholder="Например: меньше надписей"><button class="btn" id="chLessonAdd">Добавить</button></div></div>
      <div class="card"><h2>Один пост на выбор</h2>
        <label class="f"><span>Рубрика</span><select id="chRubric">${d.rubrics.map((r) => `<option value="${r.key}">${esc(r.label)}: ${esc(r.about)}</option>`).join('')}</select></label>
        <label class="f" id="chHotelRow"><span>Отель</span><select id="chHotel"><option value="">пусть выберет бот</option>${d.hotels.map((h) => `<option value="${h.id}">${esc(h.name)}${h.distance ? '' : ' (нет расстояния)'}</option>`).join('')}</select></label>
        <label class="f"><span>Ваши слова или материал</span><textarea id="chWords" rows="3" placeholder="Например: лифты медленные перед намазом, завтрак с 5 утра"></textarea></label>
        <button class="btn primary" id="chMake" ${d.making ? 'disabled' : ''}>Написать</button></div>
      <div class="card"><h2>Факты об отелях для постов</h2><p class="muted small">Пишите только проверенное: дорога, лифты, номера, завтрак, минусы. Клиентам в переписке бот это не показывает.</p>
        ${d.hotels.length ? `<label class="f"><span>Отель</span><select id="chFactHotel">${d.hotels.map((h) => `<option value="${h.id}">${h.facts ? '✅ ' : ''}${esc(h.name)}</option>`).join('')}</select></label>
        <p class="small muted" id="chFactInfo"></p><label class="f"><span>Факты</span><textarea id="chFacts" rows="6" placeholder="Дорога в гору, с коляской тяжело&#10;Обычные номера до 4 человек"></textarea></label><button class="btn" id="chFactSave">Сохранить факты</button>` : '<p class="muted">Карточек отелей Мекки пока нет.</p>'}</div>
      <div class="card"><h2>Уже в канале</h2>${d.done.map((p) => `<div class="lesson"><div class="txt"><b>${esc(p.title)}</b><div class="muted small">${esc(p.rubric)}, ${fTime(p.at)}</div></div>${p.link ? `<a class="btn small" href="${esc(p.link)}" target="_blank" rel="noopener">Открыть</a>` : ''}</div>`).join('') || '<p class="muted small">Пока ничего не выходило.</p>'}</div>
    </div><div><div class="card" id="chForm"><h2>Настройки</h2>
      <div class="f"><span>Дни выхода</span><div class="row">${CH_DAYS.map(([v, l]) => `<label class="check" style="margin:0"><input type="checkbox" data-day="${v}" ${(c.days || []).map(Number).includes(v) ? 'checked' : ''}> ${l}</label>`).join('')}</div></div>
      ${fieldHtml({ k: 'tgChannel.time', label: 'Время выхода, по Москве', ph: '20:00' }, cfg)}
      ${fieldHtml({ k: 'tgChannel.autoBatch', label: 'Каждую субботу в 12:00 самому присылать пачку на неделю', type: 'check' }, cfg)}
      ${fieldHtml({ k: 'tgChannel.rich', label: 'Красивый вид: заголовки, таблица, списки', type: 'check', hint: 'Виден в свежем Telegram. В старом вместо поста будет просьба обновить приложение.' }, cfg)}
      ${fieldHtml({ k: 'tgChannel.whatsapp', label: 'WhatsApp для кнопки под постом', ph: '7 999 000-00-00' }, cfg)}
      ${fieldHtml({ k: 'tgChannel.telegram', label: 'Telegram для кнопки под постом', ph: '@haramain_irs' }, cfg)}
      ${fieldHtml({ k: 'tgChannel.name', label: 'Название на обложке', hint: 'Пока канал не подключён. Потом берётся имя самого канала.' }, cfg)}
      ${fieldHtml({ k: 'tgChannel.voice', label: 'Как писать посты', type: 'textarea', rows: 4, ph: 'Опишите словами или вставьте один-два поста, которые вам нравятся' }, cfg)}
      ${fieldHtml({ k: 'tgChannel.rules', label: 'Ваши правила для постов', type: 'textarea', rows: 4, ph: 'Например: всегда писать, есть ли автобус' }, cfg)}
      ${fieldHtml({ k: 'tgChannel.facts', label: 'Проверенные факты для рубрики «Вопросы и сезон»', type: 'textarea', rows: 5, ph: 'Например: заезд в отелях Мекки обычно с 16:00' }, cfg)}
      <button class="btn primary" id="chSave">Сохранить</button></div></div></div>`;

  const on = (id, fn) => { const el = $(id); if (el) el.onclick = () => busy(el, fn); };
  const post = async (url, body = {}, msg = '') => { const r = await api(`/api/tg-channel/${url}`, body); if (msg) toast(msg); return r; };
  const redraw = async () => { const y = main.scrollTop, w = window.scrollY; await PAGES.channel(); main.scrollTop = y; window.scrollTo(0, w); };
  on('#chTokenSave', async () => { const r = await post('token', { token: $('#chToken').value }); if (r.bot.state === 'error') toast(r.bot.error, true); await redraw(); });
  on('#chTokenOff', async () => { if (confirm('Отключить этого бота? Канал и привязку нужно будет сделать заново, посты сохранятся.')) { await post('token', { token: '' }); await redraw(); } });
  on('#chOn', async () => { const r = await post('connect', { chat: $('#chAddr').value }); toast(`Подключён: ${r.title}`); await redraw(); });
  on('#chOff', async () => { if (confirm('Отключить канал? Посты в нём останутся, новые выходить не будут.')) { await post('disconnect'); await redraw(); } });
  on('#chPause', async () => { await post('pause', { on: !d.paused }, d.paused ? 'Канал снова работает' : 'Остановил, ничего не выйдет'); await redraw(); });
  on('#chBatch', async () => { await post('batch', {}, 'Собираю. Посты появятся здесь по одному'); await redraw(); });
  on('#chAll', async () => {
    let ok = 0; const bad = [];
    for (const p of d.coming.filter((x) => x.status === 'pending' && !x.own && !x.hard.length)) { try { await post(`post/${p.id}/approve`); ok++; } catch (e) { bad.push(e.message); } }
    toast(bad.length ? `Одобрено: ${ok}. ${bad[0]}` : `Одобрено: ${ok}`, !!bad.length); await redraw();
  });
  /** Загрузить файлы по одному; что происходит — в строке под кнопкой. */
  const sendFiles = async (files, line, what = '') => {
    const out = [];
    for (const [i, f] of [...files].entries()) out.push({ name: f.name, id: (await uploadFile(`/api/tg-channel/material?name=${encodeURIComponent(f.name)}${what && `&for=${what}`}`, f, (x) => { line.textContent = `Загружаю ${i + 1} из ${files.length}: ${Math.round(x * 100)}%`; })).id });
    return out;
  };
  const showFiles = (input, line) => { input.onchange = () => { line.textContent = [...input.files].map((f) => f.name).join(', ') || 'Файлы не выбраны'; }; };
  showFiles($('#chOwnFiles'), $('#chOwnList'));
  on('#chOwn', async () => {
    const words = $('#chOwnWords').value;
    if (!words.trim() && !$('#chOwnFiles').files.length) throw new Error('Приложите материал или напишите, какой пост хотите');
    const files = await sendFiles($('#chOwnFiles').files, $('#chOwnList'));
    $('#chOwnList').textContent = 'Читаю материал и пишу пост, это минута-две';
    let r;
    try { r = await post('own', { files, words }, 'Готово, пост ниже'); } catch (e) { showFiles($('#chOwnFiles'), $('#chOwnList')); $('#chOwnFiles').onchange(); throw e; }
    await redraw();
    $(`.ch-post[data-id="${r.id}"]`)?.scrollIntoView({ behavior: 'smooth', block: 'start' });
  });
  showFiles($('#chReelFiles'), $('#chReelList'));
  const sendReel = (where, done) => async () => {
    const files = $('#chReelFiles').files, line = $('#chReelList');
    if (!files.length) throw new Error('Выберите видео или фото');
    try {
      const sent = await sendFiles(files, line, 'reel');
      line.textContent = 'Проверяю файлы';
      await post(where, { files: sent, words: $('#chReelWords').value, speech: $('#chReelSpeech').value, script: $('#chReelScript').value }, done);
    } catch (e) { $('#chReelFiles').onchange(); throw e; }
    await redraw();
  };
  on('#chReelGo', sendReel('reel', 'Начал. Готовый пост появится ниже'));
  on('#chStoreGo', sendReel('store', 'Начал. Кадры появятся на складе ниже'));
  // склад перечитываем, только когда на нём что-то изменилось
  let stock = null, mark = '', last = '';
  const drawStock = async (n = null, force = false) => {
    if (n && !force && n.stock.mark === mark && n.stock.last === last) return;
    if (n) { mark = n.stock.mark; last = n.stock.last; }
    stock = await api('/api/tg-channel/clips');
    showStock();
  };
  const showStock = () => {
    const el = $('#chStock');
    if (!el) return;
    if (chShelf === null || (chShelf ? !stock.hotels.some((h) => h.id === chShelf) : !stock.lost.length)) chShelf = stock.lost.length ? 0 : stock.hotels[0]?.id ?? 0;
    const open = el.querySelector('details')?.open;
    el.innerHTML = chStockHtml(stock, last);
    if (open && el.querySelector('details')) el.querySelector('details').open = true;
    if ($('#chShelfPick')) $('#chShelfPick').onchange = (e) => { chShelf = Number(e.target.value); showStock(); };
    if ($('#chShotCopy')) $('#chShotCopy').onclick = async () => { const t = $('#chShotText'); getSelection().selectAllChildren(t); await navigator.clipboard.writeText(t.textContent).catch(() => document.execCommand('copy')); getSelection().removeAllRanges(); toast('Скопировано, можно отправлять'); };
  };
  drawStock(d).catch((e) => { if ($('#chStock')) $('#chStock').innerHTML = `<h2>Склад кадров</h2><p class="muted">${esc(e.message)}</p>`; });
  $('#chStock').onclick = (e) => {
    const id = Number(e.target.closest('[data-clip]')?.dataset.clip), c = [...stock?.lost || [], ...(stock?.hotels || []).flatMap((h) => h.clips)].find((x) => x.id === id);
    if (!c) return;
    const src = `/api/tg-channel/clip/${c.id}`;
    modal(`<h2>${esc(c.places[0].toUpperCase() + c.places.slice(1))}</h2>
      ${c.kind === 'video' ? `<video class="ch-video" src="${src}/file" poster="${src}/thumb" preload="none" controls playsinline></video>` : `<img class="ch-photo" src="${src}/file" alt="">`}
      <p class="small">${c.about.map(esc).join('<br>')}</p>
      <p class="muted small">Прислано ${chDay(c.at)}${c.from ? `, от кого: ${esc(c.from)}` : ''}. ${c.used ? `Был в роликах: ${c.used}` : 'В роликах ещё не был'}. Занимает ${c.mb.toLocaleString('ru-RU')} МБ.</p>
      <label class="f"><span>Отель</span><select id="chClipHotel">${c.hotel ? '' : '<option value="">выберите отель</option>'}${stock.hotels.map((h) => `<option value="${h.id}" ${h.id === c.hotel ? 'selected' : ''}>${esc(h.name)}</option>`).join('')}</select></label>
      <div class="row" style="margin-top:10px"><button class="btn primary" id="chClipSave">Сохранить</button><button class="btn danger" id="chClipDrop">Убрать со склада</button><button class="btn" data-close>Закрыть</button></div>`, () => {
      $('#chClipSave').onclick = () => busy($('#chClipSave'), async () => { await post(`clip/${c.id}/hotel`, { hotel: Number($('#chClipHotel').value) }, 'Сохранено'); closeModal(); await drawStock(await api('/api/tg-channel'), true); });
      $('#chClipDrop').onclick = () => (confirm('Убрать этот кадр насовсем? Готовые ролики с ним останутся.') ? busy($('#chClipDrop'), async () => { await post(`clip/${c.id}/drop`, {}, 'Убрал'); closeModal(); await drawStock(await api('/api/tg-channel'), true); }) : undefined);
    });
  };
  $('#chIdeas').onclick = (e) => {
    const b = e.target.closest('[data-idea-act]'), act = b?.dataset.ideaAct;
    return b ? busy(b, async () => { await post(`idea/${b.closest('[data-idea]').dataset.idea}/${act}`, {}, act === 'do' ? 'Начал. Готовый пост появится ниже' : 'Хорошо, не делаю'); await fresh(); }) : undefined;
  };
  // ролики в работе и голоса перерисовываем сами по себе, поэтому нажатия ловит вся карточка
  const inPlace = (n) => {
    for (const [id, html] of [['#chReels', chReelsHtml(n)], ['#chVoice', chVoiceHtml(n)], ['#chLessons', chLessonsHtml(n)], ['#chIdeas', chIdeasHtml(n)]]) { const el = $(id); if (el && el.dataset.html !== html && ![...el.querySelectorAll('audio')].some((a) => !a.paused)) { const open = el.querySelector('details')?.open; el.innerHTML = html; el.dataset.html = html; if (open) el.querySelector('details').open = true; } }
  };
  const fresh = async () => inPlace(await api('/api/tg-channel'));
  $('#chReels').dataset.html = chReelsHtml(d); $('#chVoice').dataset.html = chVoiceHtml(d); $('#chLessons').dataset.html = chLessonsHtml(d); $('#chIdeas').dataset.html = chIdeasHtml(d);
  $('#chReels').onclick = (e) => {
    const b = e.target.closest('[data-do]'), id = b?.closest('[data-reel]').dataset.reel;
    if (!b || (b.dataset.do === 'drop' && !confirm('Убрать этот ролик? Присланные для него файлы тоже удалятся.'))) return undefined;
    return busy(b, async () => { await post(`reel/${id}/${b.dataset.do}`, {}, b.dataset.do === 'drop' ? 'Убрал' : 'Собираю'); await fresh(); });
  };
  $('#chVoice').onclick = (e) => {
    const b = e.target.closest('[data-voice],[data-provider],[data-samples]');
    if (!b) return undefined;
    return busy(b, async () => {
      if (b.dataset.samples !== undefined) await post('voice-samples', {}, 'Записываю');
      else { const r = await post('voice', b.dataset.voice ? { provider: 'gemini', voice: b.dataset.voice } : { provider: b.dataset.provider }); toast(`Ролики будет читать: ${r.name}`); $$('#chVoice audio').forEach((a) => a.pause()); }
      await fresh();
    });
  };
  on('#chLessonAdd', async () => { const el = $('#chLessonText'); await post('lesson', { text: el.value }, 'Запомнил'); el.value = ''; await fresh(); });
  $('#chLessons').onclick = (e) => { const b = e.target.closest('[data-lesson-drop]'); return b ? busy(b, async () => { await post(`lesson/${b.dataset.lessonDrop}/drop`, {}, 'Убрал'); await fresh(); }) : undefined; };
  $$('.ch-post [data-learn], .ch-post [data-once]').forEach((b) => (b.onclick = () => busy(b, async () => { const keep = b.dataset.learn; await post(`lesson/${keep || b.dataset.once}/${keep ? 'keep' : 'drop'}`, {}, keep ? 'Запомнил' : 'Хорошо, только здесь'); await redraw(); })));
  // играет только одна проба
  $('#chVoice').addEventListener('play', (e) => $$('#chVoice audio').forEach((a) => a !== e.target && a.pause()), true);
  on('#chInviteGo', async () => { chInvite = (await post('invite')).link; await redraw(); });
  on('#chCopy', async () => { const el = $('#chInviteLink'); el.select(); await navigator.clipboard.writeText(el.value).catch(() => document.execCommand('copy')); toast('Ссылка скопирована'); });
  $$('#chPeople [data-remove]').forEach((b) => (b.onclick = () => {
    const id = b.closest('[data-person]').dataset.person, name = d.people.find((p) => p.id === id).name;
    if (!confirm(`Закрыть доступ: ${name}? Готовые посты останутся.`)) return undefined;
    return busy(b, async () => { await post(`people/${id}/remove`, {}, 'Доступ закрыт'); await redraw(); });
  }));
  on('#chMake', async () => { await post('make', { rubric: $('#chRubric').value, hotelId: $('#chHotelRow').hidden ? 0 : Number($('#chHotel').value), words: $('#chWords').value }, 'Готово'); await redraw(); });
  on('#chSave', async () => { const b = collect($('#chForm')); b.tgChannel.days = $$('[data-day]:checked', $('#chForm')).map((i) => Number(i.dataset.day)); await post('settings', b, 'Сохранено'); });
  $('#chRubric').onchange = () => { $('#chHotelRow').hidden = !['honest', 'road'].includes($('#chRubric').value); };
  if ($('#chFactHotel')) {
    const cur = () => d.hotels.find((h) => h.id === Number($('#chFactHotel').value));
    const show = () => { const h = cur(); $('#chFacts').value = h.facts; $('#chFactInfo').textContent = `До Харама: ${h.distance || 'не указано'}. Фото: ${h.photos || 'нет'}.`; };
    $('#chFactHotel').onchange = show; show();
    on('#chFactSave', async () => { const h = cur(); await post(`hotel/${h.id}`, { facts: $('#chFacts').value }, 'Сохранено'); h.facts = $('#chFacts').value.trim(); });
  }
  const p0 = (id) => d.coming.find((p) => p.id === Number(id));
  $$('.ch-post [data-act]').forEach((b) => (b.onclick = () => {
    const id = b.closest('.ch-post').dataset.id, act = b.dataset.act;
    if (act === 'revise') return modal(`<h2>Что поправить?</h2><textarea id="chFix" rows="5" placeholder="Например: короче, и добавь, что лифты медленные&#10;Или готовый текст: «Текст: …», первая строка станет заголовком"></textarea>
      ${p0(id)?.own && !p0(id).reel ? '<div class="row" style="margin-top:8px"><label class="btn">📎 Добавить файлы<input type="file" id="chFixFiles" multiple hidden accept="video/*,image/*,.pdf,.docx,.doc,.xlsx,.txt,.rtf,.odt"></label><span class="small muted grow" id="chFixList">Файлы не выбраны</span></div>' : ''}
      <div class="row" style="margin-top:10px"><button class="btn primary" id="chFixGo">Переписать</button><button class="btn" data-close>Отмена</button></div>`, () => {
      if ($('#chFixFiles')) showFiles($('#chFixFiles'), $('#chFixList'));
      $('#chFixGo').onclick = () => busy($('#chFixGo'), async () => { const files = $('#chFixFiles') ? await sendFiles($('#chFixFiles').files, $('#chFixList')) : []; await post(`post/${id}/revise`, { part: 'text', words: $('#chFix').value, files }, 'Переписал'); closeModal(); await redraw(); });
    });
    if (act === 'reel') return modal(`<h2>Что поправить в ролике?</h2><textarea id="chFix" rows="4" placeholder="Например: начни с Харама, голос спокойнее, короче"></textarea>
      <details style="margin-top:8px"><summary class="small">Другой текст или сценарий</summary><label class="f" style="margin-top:8px"><span>Текст для диктора. Прочитает слово в слово</span><textarea id="chFixSpeech" rows="4"></textarea></label><label class="f"><span>Сценарий</span><textarea id="chFixScript" rows="3"></textarea></label></details>
      <div class="row" style="margin-top:8px"><label class="btn">🎬 Добавить видео и фото<input type="file" id="chFixFiles" multiple hidden accept="video/*,image/*,.heic"></label><span class="small muted grow" id="chFixList">Файлы не выбраны</span></div>
      <div class="row" style="margin-top:10px"><button class="btn primary" id="chFixGo">Пересобрать</button><button class="btn" data-close>Отмена</button></div>`, () => {
      showFiles($('#chFixFiles'), $('#chFixList'));
      $('#chFixGo').onclick = () => busy($('#chFixGo'), async () => { const files = await sendFiles($('#chFixFiles').files, $('#chFixList'), 'reel'); await post(`post/${id}/revise`, { part: 'reel', words: $('#chFix').value, speech: $('#chFixSpeech').value, script: $('#chFixScript').value, files }, 'Пересобираю'); closeModal(); await redraw(); });
    });
    if (act === 'sound' || act === 'spare') return busy(b, async () => { const r = p0(id).reel; await (act === 'sound' ? post(`post/${id}/sound`, { sound: r.sound }, 'Меняю звук') : post(`reel/${r.id}/voice`, {}, 'Меняю голос')); await redraw(); });
    if (act === 'publish' && !confirm(`Опубликовать «${p0(id).title}» в канале прямо сейчас?`)) return undefined;
    return busy(b, async () => { await post(`post/${id}/${act}`, { v: p0(id).v }, { approve: 'Одобрено', publish: 'Опубликован', skip: 'Убрал', another: 'Написал другой' }[act] || ''); await redraw(); });
  }));
  // пока бот пишет или ждём шага в Telegram — страница обновляется сама, но не под руками
  const sign = (x) => JSON.stringify([x.people, x.making, x.bot.bound, x.bot.state, x.settings.chatId, x.coming.map((p) => [p.id, p.v, p.status, p.cover, p.reel?.busy, p.reel?.sound, p.reel?.lessons.length]), x.done.length]);
  const was = sign(d);
  chWatch = async () => {
    if (!location.hash.startsWith('#channel') || !$('#modal').classList.contains('hidden')) return;
    const n = await api('/api/tg-channel').catch(() => null);
    if (!n || !$('#chReels')) return;
    inPlace(n);
    if (document.activeElement?.id !== 'chShelfPick') await drawStock(n).catch(() => {});
    // набранное пожелание, выбранные файлы и просмотр ролика не прерываем
    const typed = ['#chOwnWords', '#chReelWords', '#chReelSpeech', '#chReelScript', '#chLessonText'].some((x) => $(x)?.value.trim()) || ['#chOwnFiles', '#chReelFiles'].some((x) => $(x)?.files.length);
    if (typed || /^(TEXTAREA|INPUT|SELECT)$/.test(document.activeElement?.tagName || '') || $$('video, audio').some((v) => !v.paused)) return;
    if (sign(n) === was) return;
    if (n.people.length > d.people.length) chInvite = '';           // по ссылке уже подключились
    await redraw();
  };
  if (!pageTimers.length) every(4000, () => chWatch());
};
let chWatch = async () => {};
