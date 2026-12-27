// Панель → Характер: как бот разговаривает с клиентами. Настройки с живым примером, единая инструкция, экзамен, кому отвечает новый бот.
// Пользуется общими помощниками из app.js ($, api, esc, toast, fieldHtml, collect, busy, every…).
'use strict';

const CHAR_FIELDS = [
  { k: 'persona.ownerName', label: 'Чей помощник', hint: 'Бот скажет: «Муслим проверит и ответит вам лично»' },
  { k: 'persona.length', label: 'Длина ответов', type: 'select', options: [['short', 'Коротко, 1–3 фразы'], ['normal', 'Средне, 2–5 фраз'], ['detailed', 'Подробно']] },
  { k: 'persona.pace', label: 'Темп', type: 'select', options: [['fast', 'Быстро, секунды'], ['human', 'Как человек, 20–60 с'], ['slow', 'Не спеша, 1–3 мин']] },
  { k: 'persona.insha', label: '«Ин ша Аллах»', type: 'select', options: [['never', 'Не писать'], ['rare', 'Обещание, надежда'], ['free', 'Где уместно']] },
  { k: 'persona.address', label: '«Брат», «сестра»', type: 'select', options: [['never', 'Не писать'], ['mirror', 'Вслед за клиентом'], ['often', 'Можно «брат»']] },
  { k: 'persona.emoji', label: 'Смайлики', type: 'select', options: [['none', 'Без смайликов'], ['few', 'Редко'], ['many', 'Можно, один']] },
  { k: 'persona.questions', label: 'Вопросов за раз, не больше', type: 'select', options: [[1, '1'], [2, '2'], [3, '3']] },
  { k: 'persona.maxParts', label: 'Сообщений подряд, не больше', type: 'select', options: [[1, '1'], [2, '2'], [3, '3']] },
];
const CARE_FIELDS = [
  { k: 'care.draftAfterMin', label: 'Вы ведёте чат и молчите — черновик вам через (минут)', type: 'number' },
  { k: 'care.remindAfterMin', label: 'Обещали ответ — напомнить вам через (минут)', type: 'number', hint: '0 — не напоминать' },
  { k: 'care.digestText', label: 'Список «Ждут вашего ответа» — часы', ph: '10, 21' },
  { k: 'care.followupHours', label: 'Клиент получил цену и молчит — черновик напоминания через (часов)', type: 'number', hint: '0 — не предлагать. Без вашей кнопки не уходит' },
];
const SAMPLES = ['Ассаламу алейкум, есть отель недалеко от Харама на 5 ночей в марте?', 'Дорого у вас что-то', 'Маме 78 лет, ходить тяжело, переживаю', 'Вы робот?', 'Спасибо, подумаю'];
let charSample = SAMPLES[0], charAnswer = null;
const num1 = (n) => String(n || '').replace('.', ',');

function examHtml(e, running) {
  if (running) return `<p><span class="spin"></span> Идёт экзамен: ${running.done} из ${running.total}. Обычно это несколько минут, можно закрыть страницу.</p>`;
  if (!e) return '<p class="muted">Экзамена ещё не было.</p>';
  return `<p><b style="font-size:20px">${e.passed} из ${e.total}</b>${e.score ? ` · средняя оценка <b>${num1(e.score)}</b> из 5` : ''} <span class="muted small">${fTime(e.at)}</span>
    ${e.prev ? `<br><span class="small">Прошлый раз: ${e.prev.passed} из ${e.prev.total}${e.prev.score ? `, ${num1(e.prev.score)}` : ''}${e.better.length ? ` · <span class="tag green">лучше: ${e.better.length}</span>` : ''}${e.worse.length ? ` · <span class="tag red">хуже: ${e.worse.length}</span>` : ''}</span>` : ''}</p>
    ${e.rows.slice().sort((a, b) => a.ok - b.ok).map((r) => `<details class="lesson" style="display:block"><summary>${r.ok ? '✅' : '⚠️'} <b>${esc(r.title)}</b>${r.score ? ` <span class="tag">${r.score} из 5</span>` : ''}${r.problems.length ? ` <span class="err small">${esc(r.problems.join('; '))}</span>` : ''}</summary>
      <div class="small" style="padding:8px 0 4px 22px"><span class="muted">Клиент:</span> ${esc(r.says)}<br><span class="muted">Бот:</span> <span class="pre">${esc(r.answer || '(решил не отвечать)')}</span>${r.handoff ? '<br><span class="tag gold">позвал вас</span>' : ''}${r.note ? `<br><span class="muted">Замечание: ${esc(r.note)}</span>` : ''}</div></details>`).join('')}`;
}

PAGES.character = async () => {
  const d = await api('/api/character');
  const cfg = d.config;
  cfg.care.digestText = (cfg.care.digestHours || []).join(', ');
  main.innerHTML = `
    <div class="page-head"><div class="grow"><h1>Характер</h1><p class="muted">Как бот разговаривает с клиентами. Поменяйте настройку, нажмите «Показать ответ» и сразу увидите разницу. Клиенты увидят её после «Сохранить».</p></div><button class="btn primary" id="chSave">Сохранить</button></div>
    ${d.rollout === 'all' ? '' : `<div class="note" style="margin-bottom:14px">Новый бот отвечает только номерам для проверки${d.testers ? ` (${d.testers})` : ' — <b>номера ещё не указаны</b>'}, в «Проверить бота» и в чатах, где вы выбрали «Черновик мне». Остальным клиентам отвечает прежний.</div>`}
    <div class="grid c2" id="chForm">
      <div class="card"><h2>Манера</h2><div class="form-grid">${CHAR_FIELDS.map((f) => fieldHtml(f, cfg)).join('')}</div>
        ${fieldHtml({ k: 'persona.banned', label: 'Никогда не писать эти слова', type: 'textarea', rows: 2, ph: 'через запятую: к сожалению, уважаемый клиент' }, cfg)}
        ${fieldHtml({ k: 'persona.wishes', label: 'Пожелания своими словами', type: 'textarea', rows: 2, ph: 'Например: чаще предлагай два варианта — подешевле и поближе' }, cfg)}
        ${fieldHtml({ k: 'persona.form', label: 'Шаблон при оформлении (бот просит только недостающие строки)', type: 'textarea', rows: 7 }, cfg)}
      </div>
      <div><div class="card"><h2>Живой пример</h2>
          <label class="f"><span>Клиент пишет</span><textarea id="chSay" rows="2">${esc(charSample)}</textarea></label>
          <div class="row" style="margin-bottom:8px">${SAMPLES.map((s, i) => `<button class="btn sm" data-sample="${i}">${esc(s.length > 24 ? s.slice(0, 22) + '…' : s)}</button>`).join('')}</div>
          <button class="btn primary" id="chTry">Показать ответ</button> <span class="muted small">никому не отправляется</span>
          <div id="chAnswer"></div>
        </div>
        <div class="card"><h2>Когда клиент ждёт</h2>${CARE_FIELDS.map((f) => fieldHtml(f, cfg)).join('')}</div>
        <div class="card"><h2>Кому отвечает новый бот</h2>
          ${fieldHtml({ k: 'behavior.testPhones', label: 'Номера для проверки', ph: '79281234567, 966501234567', hint: 'WhatsApp-номера через запятую: ваш и Муслима' }, cfg)}
          <p>${d.rollout === 'all' ? '<span class="tag green">Отвечает всем клиентам</span>' : '<span class="tag gold">Только номерам для проверки</span>'}</p>
          <button class="btn ${d.rollout === 'all' ? '' : 'primary'}" id="chRoll">${d.rollout === 'all' ? 'Вернуть только номерам для проверки' : 'Включить для всех клиентов'}</button>
        </div></div>
    </div>
    <div class="card" style="margin-top:14px"><h2>Единая инструкция</h2>
      <p class="muted small">Условия работы одним текстом: бот читает их перед каждым ответом. Длинное сообщение помощнику в Telegram тоже собирается сюда и ждёт вашего «Принять». Цены отелей здесь не нужны, их место в карточках отелей.</p>
      ${d.draft ? `<div class="note info" style="margin-bottom:10px"><b>Новый вариант ждёт вас</b>${d.draft.notes ? `<div class="pre small" style="margin:6px 0">${esc(d.draft.notes)}</div>` : ''}
        <textarea id="insDraft" rows="16">${esc(d.draft.text)}</textarea>
        <div class="row" style="margin-top:8px"><button class="btn primary" id="insOk">Принять</button><button class="btn" id="insNo">Не надо</button></div></div>` : ''}
      ${d.instruction ? `<textarea id="insText" rows="16">${esc(d.instruction.text)}</textarea>
        <div class="row" style="margin-top:8px"><button class="btn primary" id="insSave">Сохранить инструкцию</button>${d.canRestore ? '<button class="btn" id="insBack">Вернуть прошлый вариант</button>' : ''}<span class="muted small">принята ${fTime(d.instruction.at)}</span></div>`
      : d.draft ? '' : '<p>Инструкции ещё нет.</p>'}
      <details style="margin-top:10px"><summary class="small">Собрать заново из уроков или дописать</summary>
        <textarea id="insAdd" rows="4" placeholder="Что добавить или изменить — обычными словами" style="margin:8px 0"></textarea><button class="btn sm" id="insCompose">Собрать новый вариант</button></details>
    </div>
    <div class="card"><div class="row"><h2 class="grow" style="margin:0">🎓 Экзамен</h2><button class="btn" id="exRun" ${d.examRunning ? 'disabled' : ''}>Начать экзамен</button></div>
      <p class="muted small">${d.examCount} типичных клиентов: торопится, сердится, везёт пожилую маму, просит скидку, пишет по-арабски… Запускайте после правок, чтобы увидеть, не стало ли хуже. Клиентам ничего не уходит.</p>
      <div id="exBox">${examHtml(d.exam, d.examRunning)}</div></div>`;

  const readForm = () => {
    const f = collect($('#chForm'));
    for (const k of ['questions', 'maxParts']) f.persona[k] = Number(f.persona[k]);
    f.care.digestHours = [...new Set(String(f.care.digestText || '').split(/[^\d]+/).filter(Boolean).map(Number).filter((h) => h >= 0 && h < 24))];
    delete f.care.digestText;
    return f;
  };
  const showAnswer = () => {
    if (!charAnswer) return;
    $('#chAnswer').innerHTML = `<div class="msgs" style="padding:12px 0 0;max-height:none">${charAnswer.parts.length ? charAnswer.parts.map((t) => `<div class="msg out"><div class="mt">${esc(t)}</div></div>`).join('') : '<div class="muted small">Бот решил, что отвечать не нужно.</div>'}</div>
      ${charAnswer.handoff ? `<div class="small" style="margin-top:6px">🔔 Позвал бы вас: ${esc(charAnswer.handoff)}</div>` : ''}${charAnswer.seconds && charAnswer.parts.length ? `<div class="muted small">Клиент получил бы ответ примерно через ${charAnswer.seconds} с</div>` : ''}`;
  };
  showAnswer();
  $('#chSay').oninput = (e) => { charSample = e.target.value; };
  $$('[data-sample]').forEach((b) => (b.onclick = () => { charSample = SAMPLES[b.dataset.sample]; $('#chSay').value = charSample; $('#chTry').click(); }));
  $('#chTry').onclick = () => busy($('#chTry'), async () => { charAnswer = await api('/api/character/try', { persona: readForm().persona, text: $('#chSay').value }); if ($('#chAnswer')) showAnswer(); });
  $('#chSave').onclick = () => busy($('#chSave'), async () => { await api('/api/settings', readForm()); toast('Сохранено'); route(); });
  $('#chRoll').onclick = () => {
    const all = d.rollout !== 'all';
    if (!confirm(all ? 'Новый бот начнёт отвечать всем клиентам. Включить?' : 'Клиентам снова будет отвечать прежний бот. Вернуть?')) return;
    busy($('#chRoll'), async () => { const r = await api('/api/character/rollout', { all }); toast(r.note); route(); });
  };
  if ($('#insOk')) $('#insOk').onclick = (e) => busy(e.target, async () => { await api('/api/instruction', { action: 'approve', text: $('#insDraft').value }); toast('Принято — бот работает по новой инструкции'); route(); });
  if ($('#insNo')) $('#insNo').onclick = (e) => busy(e.target, async () => { await api('/api/instruction', { action: 'drop' }); route(); });
  if ($('#insSave')) $('#insSave').onclick = (e) => busy(e.target, async () => { await api('/api/instruction', { action: 'save', text: $('#insText').value }); toast('Сохранено'); route(); });
  if ($('#insBack')) $('#insBack').onclick = (e) => { if (confirm('Вернуть прошлый вариант инструкции?')) busy(e.target, async () => { await api('/api/instruction', { action: 'restore' }); route(); }); };
  $('#insCompose').onclick = (e) => busy(e.target, async () => { await api('/api/instruction', { action: 'compose', text: $('#insAdd').value }); toast('Новый вариант готов — проверьте'); route(); });
  $('#exRun').onclick = () => busy($('#exRun'), async () => { await api('/api/exam', {}); route(); });
  if (d.examRunning) every(4000, async () => {
    const n = await api('/api/character');
    if (!$('#exBox')) return;
    $('#exBox').innerHTML = examHtml(n.exam, n.examRunning);
    if (!n.examRunning) { $('#exRun').disabled = false; d.examRunning = null; }
  });
};
