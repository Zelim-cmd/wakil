// Панель → Поведение бота: слева говорите, что поменять, справа пробуете как клиент; ниже — кто решает, вопросы, правила, манера, оплата, инструкция, экзамен.
// Пользуется общими помощниками из app.js ($, api, esc, toast, fieldHtml, collect, busy, every…).
'use strict';

const CARE_FIELDS = [
  { k: 'care.draftAfterMin', label: 'Вы вели чат и замолчали: бот отвечает сам через (минут)', type: 'number', hint: 'Нажали «Отвечу сам»: бот не вмешивается, только готовит черновик' },
  { k: 'care.remindAfterMin', label: 'Клиент ждёт вашего ответа: напомнить вам через (минут)', type: 'number', hint: '0 — не напоминать' },
  { k: 'care.digestText', label: 'Список «Ждут вашего ответа»: часы', ph: '10, 21' },
  { k: 'care.followupHours', label: 'Клиент получил цену и молчит: черновик напоминания через (часов)', type: 'number', hint: '0 — не предлагать. Без вашей кнопки не уходит' },
];
const TRY_SAMPLES = ['Ассаламу алейкум, что есть недалеко от Харама на 5 ночей в январе, нас двое?', 'А скидку сделаете?', 'Как у вас оплата проходит?', 'Маме 78 лет, ходить тяжело, переживаю', 'Вы робот?'];
const BH_TABS = [['duties', 'Кто решает'], ['questions', 'Вопросы клиентов'], ['rules', 'Правила'], ['manner', 'Манера'], ['money', 'Оплата и курс'], ['instruction', 'Единая инструкция'], ['check', 'Проверка']];
let bhTab = 'duties', bh = null;
const num1 = (n) => String(n || '').replace('.', ',');
const teachView = (h) => h.map((x, i) => ({ id: `${i}-${x.at}`, dir: x.who === 'owner' ? 'out' : 'in', author: x.who === 'owner' ? 'owner' : 'teacher', text: x.text, at: x.at }));

// ---------- предложения: «понял так», сейчас и станет ----------
function proposalHtml(p) {
  if (p.status === 'applied') return `<div class="lesson"><div class="txt">${p.lines.map(esc).join('\n')}<br><small class="muted">применено ${fTime(p.decided_at)}</small></div><button class="btn sm" data-pact="undo" data-pid="${p.id}">Отменить</button></div>`;
  const wait = p.status === 'preparing';
  return `<div class="card prop"><div class="row"><h2 class="grow" style="margin:0">${p.source === 'review' ? '💡 Бот предлагает научиться' : '🧠 Бот понял так'}</h2>${p.from ? `<span class="tag">${esc(p.from)}</span>` : ''}</div>
    <p class="pre" style="margin:8px 0">${esc(p.source === 'review' ? p.words : p.understood)}</p>
    <ul style="margin:0 0 10px;padding-left:20px">${p.lines.map((l) => `<li>${esc(l)}</li>`).join('')}</ul>
    ${wait ? '<p class="muted"><span class="spin"></span> Готовлю пример: как бот ответит сейчас и как станет. Обычно меньше минуты.</p>' : ''}
    ${p.examples.map((e) => `<div class="ba"><div class="msg">${esc(e.client)}</div><div class="ba2"><div><small class="muted">Сейчас</small><div class="msg out was">${esc(e.before)}</div></div><div><small class="muted">Станет</small><div class="msg out">${esc(e.after)}</div></div></div></div>`).join('')}
    ${!wait && !p.examples.length ? '<p class="muted small">Пример ответа подготовить не получилось. Можно попробовать в пробном чате.</p>' : ''}
    <div class="row" style="margin-top:10px"><button class="btn primary" data-pact="apply" data-pid="${p.id}" ${wait ? 'disabled' : ''}>Применить</button>
      <button class="btn" data-pact="try" data-pid="${p.id}">${bh.trial === p.id ? 'Убрать из пробного чата' : 'Попробовать в чате'}</button><button class="btn" data-pact="skip" data-pid="${p.id}">Не надо</button></div>
    <div class="row" style="margin-top:8px"><input class="grow" data-pwords="${p.id}" placeholder="Понял не так? Напишите, как надо"><button class="btn sm" data-pact="revise" data-pid="${p.id}">Исправить</button></div></div>`;
}
function drawProposals() {
  const el = $('#bhProps'); if (!el) return;
  const typing = $$('[data-pwords]', el).some((i) => i.value || i === document.activeElement);
  if (typing) return;
  const wait = bh.proposals.filter((p) => p.status !== 'applied'), done = bh.proposals.filter((p) => p.status === 'applied');
  el.innerHTML = wait.map(proposalHtml).join('') + (done.length ? `<details class="card"><summary>Что вы применили за месяц: ${done.length}</summary>${done.map(proposalHtml).join('')}</details>` : '');
  $$('[data-pact]', el).forEach((b) => (b.onclick = () => busy(b, async () => {
    const id = b.dataset.pid, action = b.dataset.pact, words = $(`[data-pwords="${id}"]`)?.value;
    const r = await api(`/api/proposals/${id}`, { action, words });
    if (action === 'revise') { $(`[data-pwords="${id}"]`).value = ''; if (!r.id) toast(r.understood || 'Менять тут нечего'); }
    toast({ apply: 'Применено. Бот уже отвечает по-новому', skip: 'Хорошо, не меняю', undo: 'Вернул, как было', try: r.trial ? 'Пробный чат отвечает с этим изменением' : 'Пробный чат снова как у клиентов', revise: 'Понял, готовлю новый пример' }[action]);
    await reloadBehavior();
  })));
}
async function reloadBehavior({ tab = true } = {}) {
  bh = await api('/api/behavior');
  bh.config.care.digestText = (bh.config.care.digestHours || []).join(', ');
  if (!$('#bhProps')) return;
  drawProposals();
  $('#bhTrial').innerHTML = bh.trial ? `<div class="note info">Пробный чат отвечает с изменением, которое ещё не применено.</div>` : '';
  drawTabs();
  if (tab) drawTab();
  refreshOverview();
}

// ---------- вкладки ----------
function drawTabs() {
  const n = { questions: bh.questions.length, rules: bh.lessons.filter((l) => l.status === 'proposed').length, instruction: bh.draft ? 1 : 0, money: bh.rates.old ? 1 : 0 };
  $('#bhTabs').innerHTML = BH_TABS.map(([k, l]) => `<a href="javascript:void 0" data-bt="${k}" class="${k === bhTab ? 'active' : ''}">${l}${n[k] ? ` <span class="tag gold">${n[k]}</span>` : ''}</a>`).join('');
  $$('[data-bt]').forEach((a) => (a.onclick = () => { bhTab = a.dataset.bt; drawTabs(); drawTab(); $('#bhTabs').scrollIntoView({ behavior: 'smooth', block: 'start' }); }));
}
const TAB = {
  duties: () => `<div class="card"><p class="muted">По каждой теме выберите, что делает бот. «Спрашивает вас»: вопрос придёт в Telegram, вы ответите, и бот сам передаст ответ клиенту.</p>
    <div class="table-wrap"><table class="duties"><tr><th>Тема</th>${Object.values(bh.modes).map((m) => `<th>${esc(m)}</th>`).join('')}</tr>
    ${bh.topics.map((t) => `<tr><td><b>${esc(t.label)}</b><br><small class="muted" data-dhint="${t.key}">${esc(t.ui[bh.duties[t.key]])}</small></td>${Object.keys(bh.modes).map((m) => `<td><input type="radio" name="d_${t.key}" value="${m}" title="${esc(t.ui[m])}" aria-label="${esc(`${t.label}: ${bh.modes[m]}`)}" ${bh.duties[t.key] === m ? 'checked' : ''}></td>`).join('')}</tr>`).join('')}
    ${bh.always.map((a) => `<tr class="muted"><td>${esc(a)}</td><td></td><td></td><td>всегда вы</td></tr>`).join('')}</table></div>
    <label class="f" style="max-width:260px;margin-top:10px"><span>Большая группа: со скольких человек</span><input type="number" min="2" id="dGroup" value="${bh.config.behavior.groupFrom}"></label>
    <button class="btn primary" id="dSave">Сохранить</button></div>`,
  questions: () => `<div class="card"><p class="muted">Чего бот не знал. Если клиент ещё ждёт, бот передаст ему ваш ответ своими словами. Если ответ годится всем, запомнит.</p>
    ${bh.questions.map((q) => `<div class="lesson" style="flex-direction:column;align-items:stretch"><div>${q.live ? '<span class="tag gold">клиент ждёт</span> ' : ''}<b>${esc(q.text)}</b> <small class="muted">${fTime(q.at)}${q.contact_id ? ` · <a href="#chat/${q.contact_id}">${esc(nameOf({ ...q, id: q.contact_id }))}</a>` : ''}</small></div>
      <div class="row"><input class="grow" data-qa="${q.id}" placeholder="Ваш ответ"><button class="btn sm primary" data-qsave="${q.id}">${q.live ? 'Передать клиенту' : 'Запомнить'}</button><button class="btn sm" data-qign="${q.id}">Не важно</button></div></div>`).join('') || '<p>Вопросов нет.</p>'}</div>`,
  rules: () => {
    const prop = bh.lessons.filter((l) => l.status === 'proposed'), act = bh.lessons.filter((l) => l.status === 'active');
    const kind = { example: 'пример', faq: 'вопрос и ответ', rule: 'правило' };
    return `${prop.length ? `<div class="card"><h2>Старые предложения <span class="tag gold">${prop.length}</span></h2><p class="muted small">Остались от прежнего обучения. Проверьте цены и сроки: они могли устареть.</p>
      ${prop.map((l) => `<div class="lesson"><div class="txt">${esc(l.text)}${l.why ? `<br><small class="muted">Почему: ${esc(l.why)}</small>` : ''}</div><button class="btn sm primary" data-ok="${l.id}">Да</button><button class="btn sm danger" data-no="${l.id}">Нет</button></div>`).join('')}</div>` : ''}
    <div class="card"><h2>Правила, которым бот следует <span class="tag">${act.length}</span></h2><p class="muted small">Сверх единой инструкции. Новое правило скажите словами слева вверху: бот покажет, как понял, и пример.</p>
      ${act.map((l) => `<div class="lesson"><div class="txt">${esc(l.text)}</div><span class="tag">${kind[l.kind] || ''}</span><button class="btn sm" data-edit="${l.id}" title="Изменить">✎</button><button class="btn sm danger" data-del="${l.id}" title="Удалить">✕</button></div>`).join('') || '<p class="muted">Пока нет.</p>'}</div>`;
  },
  manner: () => {
    const opt = (k) => Object.entries(bh.manner[k].options);
    return `<div class="grid c2"><div class="card" id="mForm"><h2>Манера</h2>
      ${fieldHtml({ k: 'persona.ownerName', label: 'Чей помощник' }, bh.config)}
      <div class="form-grid">${['length', 'pace', 'insha', 'address', 'emoji', 'questions', 'maxParts'].map((k) => fieldHtml({ k: `persona.${k}`, label: bh.manner[k].label, type: 'select', options: opt(k) }, bh.config)).join('')}</div>
      ${fieldHtml({ k: 'persona.banned', label: 'Никогда не писать эти слова', type: 'textarea', rows: 2, ph: 'через запятую: к сожалению, уважаемый клиент' }, bh.config)}
      ${fieldHtml({ k: 'persona.wishes', label: 'Пожелания своими словами', type: 'textarea', rows: 2, ph: 'Например: чаще предлагай два варианта, подешевле и поближе' }, bh.config)}
      ${fieldHtml({ k: 'persona.form', label: 'Шаблон при оформлении (бот просит только недостающие строки)', type: 'textarea', rows: 7 }, bh.config)}</div>
      <div><div class="card" id="cForm"><h2>Когда клиент ждёт</h2>${CARE_FIELDS.map((f) => fieldHtml(f, bh.config)).join('')}</div>
      <button class="btn primary" id="mSave" style="margin-top:14px">Сохранить</button></div></div>`;
  },
  money: () => {
    const r = bh.rates, rm = bh.config.business.ramadan || {};
    return `<div class="grid c2"><div class="card"><h2>Реквизиты</h2><p class="muted small">Бот их не видит и сам не пишет. Клиент готов платить: вам в Telegram придёт кнопка, и реквизиты уйдут ему точно как здесь.</p>
      <div id="rqList">${(bh.config.business.requisites.length ? bh.config.business.requisites : [{ name: '', text: '' }]).map(rqRow).join('')}</div>
      <div class="row"><button class="btn sm" id="rqAdd">＋ Ещё реквизиты</button><button class="btn primary right" id="rqSave">Сохранить реквизиты</button></div></div>
      <div><div class="card"><h2>Курс</h2><p class="muted small">Попросят в рублях или USDT: бот переведёт «примерно» и добавит, что точный курс будет в день оплаты.</p>
        <div class="form-grid"><label class="f"><span>1 риял = сколько рублей</span><input id="rtRub" inputmode="decimal" value="${r.rub ? num1(r.rub) : ''}" placeholder="не задан"></label><label class="f"><span>1 USDT = сколько риялов</span><input id="rtUsdt" inputmode="decimal" value="${r.usdt ? num1(r.usdt) : ''}" placeholder="не задан"></label></div>
        <p class="small ${r.old ? 'err' : 'muted'}">${r.at ? `Поставлен ${fTime(r.at)}${r.old ? '. Прошло больше недели, проверьте' : ''}` : 'Пока не задан: бот скажет, что посчитаем в день оплаты.'}</p><button class="btn primary" id="rtSave">Сохранить курс</button></div>
      <div class="card" style="margin-top:14px"><h2>Рамадан</h2><p class="muted small">Первые 20 ночей бот считает по ночам, последние 10 предлагает пакетом.</p>
        <div class="form-grid"><label class="f"><span>Первая ночь</span><input type="date" id="rmFrom" value="${esc(rm.from || '')}"></label><label class="f"><span>Начало последних 10 ночей</span><input type="date" id="rmLast" value="${esc(rm.lastFrom || '')}"></label><label class="f"><span>Выезд после последней ночи</span><input type="date" id="rmTo" value="${esc(rm.to || '')}"></label></div><button class="btn" id="rmSave">Сохранить даты</button></div></div></div>`;
  },
  instruction: () => `<div class="card"><p class="muted">Условия работы одним текстом: бот читает их перед каждым ответом. Длинное сообщение помощнику в Telegram тоже собирается сюда и ждёт вашего «Принять». Цены отелей здесь не нужны, их место в карточках.</p>
    ${bh.draft ? `<div class="note info" style="margin-bottom:10px"><b>Новый вариант ждёт вас</b>${bh.draft.notes ? `<div class="pre small" style="margin:6px 0">${esc(bh.draft.notes)}</div>` : ''}
      <textarea id="insDraft" rows="18">${esc(bh.draft.text)}</textarea><div class="row" style="margin-top:8px"><button class="btn primary" id="insOk">Принять</button><button class="btn" id="insNo">Не надо</button></div></div>` : ''}
    ${bh.instruction ? `<textarea id="insText" rows="18">${esc(bh.instruction.text)}</textarea><div class="row" style="margin-top:8px"><button class="btn primary" id="insSave">Сохранить инструкцию</button>${bh.canRestore ? '<button class="btn" id="insBack">Вернуть прошлый вариант</button>' : ''}<span class="muted small">принята ${fTime(bh.instruction.at)}</span></div>` : bh.draft ? '' : '<p>Инструкции ещё нет.</p>'}
    <details style="margin-top:10px"><summary class="small">Собрать заново из правил или дописать</summary><textarea id="insAdd" rows="4" placeholder="Что добавить или изменить, обычными словами" style="margin:8px 0"></textarea><button class="btn sm" id="insCompose">Собрать новый вариант</button></details></div>`,
  check: () => `<div class="grid c2"><div class="card"><div class="row"><h2 class="grow" style="margin:0">🎓 Экзамен</h2><button class="btn" id="exRun" ${bh.examRunning ? 'disabled' : ''}>Начать экзамен</button></div>
      <p class="muted small">${bh.examCount} типичных клиентов: торопится, сердится, везёт пожилую маму, просит скидку… Запускайте после изменений, чтобы увидеть, не стало ли хуже. Клиентам ничего не уходит.</p><div id="exBox">${examHtml(bh.exam, bh.examRunning)}</div></div>
    <div><div class="card"><div class="row"><h2 class="grow" style="margin:0">Разбор дня</h2><button class="btn sm" id="rvRun">Разобрать сейчас</button></div><p class="muted small">Каждый вечер бот перечитывает переписку, находит ошибки и смотрит, как отвечали вы. Что он предложит, появится выше и в Telegram, решаете вы.</p>
      <div class="pre" id="rvOut">${bh.lastReview ? `<small class="muted">${fTime(bh.lastReview.at)}</small>\n${esc(bh.lastReview.report)}` : '<span class="muted">Ещё не было.</span>'}</div></div>
    <div class="card" style="margin-top:14px"><h2>Кому отвечает бот</h2><div id="tpForm">${fieldHtml({ k: 'behavior.testPhones', label: 'Номера для проверки', ph: '79281234567, 966501234567', hint: 'Им бот отвечает, даже когда выключен для клиентов' }, bh.config)}</div>
      <p>${bh.rollout === 'all' ? '<span class="tag green">Отвечает всем клиентам</span>' : `<span class="tag gold">Только номерам для проверки${bh.testers ? `: ${bh.testers}` : ''}</span>`}</p>
      <div class="row"><button class="btn" id="tpSave">Сохранить номера</button><button class="btn ${bh.rollout === 'all' ? '' : 'primary'}" id="chRoll">${bh.rollout === 'all' ? 'Вернуть только номерам для проверки' : 'Включить для всех клиентов'}</button></div></div></div></div>`,
};
const rqRow = (r) => `<div class="rq"><div class="row"><input class="grow" data-rq="name" value="${esc(r.name || '')}" placeholder="Название кнопки: Сбербанк, USDT"><button class="btn sm danger" data-rqdel title="Убрать">✕</button></div><textarea data-rq="text" rows="3" placeholder="Текст, который получит клиент">${esc(r.text || '')}</textarea></div>`;
function examHtml(e, running) {
  if (running) return `<p><span class="spin"></span> Идёт экзамен: ${running.done} из ${running.total}. Обычно это несколько минут, можно закрыть страницу.</p>`;
  if (!e) return '<p class="muted">Экзамена ещё не было.</p>';
  return `<p><b style="font-size:20px">${e.passed} из ${e.total}</b>${e.score ? ` · средняя оценка <b>${num1(e.score)}</b> из 5` : ''} <span class="muted small">${fTime(e.at)}</span>
    ${e.prev ? `<br><span class="small">Прошлый раз: ${e.prev.passed} из ${e.prev.total}${e.prev.score ? `, ${num1(e.prev.score)}` : ''}${e.better.length ? ` · <span class="tag green">лучше: ${e.better.length}</span>` : ''}${e.worse.length ? ` · <span class="tag red">хуже: ${e.worse.length}</span>` : ''}</span>` : ''}</p>
    ${e.rows.slice().sort((a, b) => a.ok - b.ok).map((r) => `<details class="lesson" style="display:block"><summary>${r.ok ? '✅' : '⚠️'} <b>${esc(r.title)}</b>${r.score ? ` <span class="tag">${r.score} из 5</span>` : ''}${r.problems.length ? ` <span class="err small">${esc(r.problems.join('; '))}</span>` : ''}</summary>
      <div class="small" style="padding:8px 0 4px 22px"><span class="muted">Клиент:</span> ${esc(r.says)}<br><span class="muted">Бот:</span> <span class="pre">${esc(r.answer || '(решил не отвечать)')}</span>${r.handoff ? '<br><span class="tag gold">передал вам</span>' : ''}${r.asked ? `<br><span class="tag blue">спросил бы вас: ${esc(r.asked)}</span>` : ''}${r.note ? `<br><span class="muted">Замечание: ${esc(r.note)}</span>` : ''}</div></details>`).join('')}`;
}

const BIND = {
  duties() {
    $$('.duties input').forEach((i) => (i.onchange = () => { const k = i.name.slice(2); $(`[data-dhint="${k}"]`).textContent = bh.topics.find((t) => t.key === k).ui[i.value]; }));
    $('#dSave').onclick = (e) => busy(e.target, async () => { await api('/api/behavior', { duties: Object.fromEntries($$('.duties input:checked').map((i) => [i.name.slice(2), i.value])), behavior: { groupFrom: Number($('#dGroup').value) || 10 } }); toast('Сохранено. Бот уже работает так'); await reloadBehavior(); });
  },
  questions() {
    $$('[data-qsave]').forEach((b) => (b.onclick = () => busy(b, async () => {
      const r = await api(`/api/questions/${b.dataset.qsave}`, { answer: $(`[data-qa="${b.dataset.qsave}"]`).value });
      toast(r.sent ? `Передал клиенту: «${r.sent.slice(0, 120)}»` : 'Запомнил'); await reloadBehavior();
    })));
    $$('[data-qign]').forEach((b) => (b.onclick = () => busy(b, async () => { await api(`/api/questions/${b.dataset.qign}`, { ignore: true }); await reloadBehavior(); })));
  },
  rules() {
    const set = (sel, body) => $$(`[${sel}]`).forEach((b) => (b.onclick = () => busy(b, async () => { await api(`/api/lessons/${b.getAttribute(sel)}`, body); await reloadBehavior(); })));
    set('data-ok', { status: 'active' }); set('data-no', { status: 'rejected' });
    $$('[data-del]').forEach((b) => (b.onclick = () => { if (confirm('Удалить правило?')) busy(b, async () => { await api(`/api/lessons/${b.dataset.del}/delete`, {}); await reloadBehavior(); }); }));
    $$('[data-edit]').forEach((b) => (b.onclick = () => {
      const l = bh.lessons.find((x) => String(x.id) === b.dataset.edit);
      modal(`<h2>Правило</h2><textarea id="leText" rows="6">${esc(l.text)}</textarea><div class="row" style="margin-top:10px"><button class="btn primary" id="leSave">Сохранить</button><button class="btn" data-close>Отмена</button></div>`, () => {
        $('#leSave').onclick = (e) => busy(e.target, async () => { await api(`/api/lessons/${l.id}`, { text: $('#leText').value }); closeModal(); await reloadBehavior(); });
      });
    }));
  },
  manner() {
    $('#mSave').onclick = (e) => busy(e.target, async () => {
      const f = { ...collect($('#mForm')), ...collect($('#cForm')) };
      for (const k of ['questions', 'maxParts']) f.persona[k] = Number(f.persona[k]);
      f.care.digestHours = [...new Set(String(f.care.digestText || '').split(/[^\d]+/).filter(Boolean).map(Number).filter((h) => h >= 0 && h < 24))];
      await api('/api/behavior', f); toast('Сохранено'); await reloadBehavior();
    });
  },
  money() {
    const bindDel = () => $$('[data-rqdel]').forEach((b) => (b.onclick = () => b.closest('.rq').remove()));
    bindDel();
    $('#rqAdd').onclick = () => { $('#rqList').insertAdjacentHTML('beforeend', rqRow({})); bindDel(); };
    $('#rqSave').onclick = (e) => busy(e.target, async () => { await api('/api/behavior', { requisites: $$('.rq').map((r) => ({ name: $('[data-rq=name]', r).value, text: $('[data-rq=text]', r).value })) }); toast('Реквизиты сохранены'); await reloadBehavior(); });
    $('#rtSave').onclick = (e) => busy(e.target, async () => { await api('/api/behavior', { rates: { rub: $('#rtRub').value.trim() || 0, usdt: $('#rtUsdt').value.trim() || 0 } }); toast('Курс сохранён'); await reloadBehavior(); });
    $('#rmSave').onclick = (e) => busy(e.target, async () => { await api('/api/behavior', { ramadan: { from: $('#rmFrom').value, lastFrom: $('#rmLast').value, to: $('#rmTo').value } }); toast('Даты сохранены'); await reloadBehavior(); });
  },
  instruction() {
    const act = (id, body, note) => { const b = $(id); if (b) b.onclick = () => busy(b, async () => { await api('/api/instruction', body()); if (note) toast(note); await reloadBehavior(); }); };
    act('#insOk', () => ({ action: 'approve', text: $('#insDraft').value }), 'Принято. Бот работает по новой инструкции');
    act('#insNo', () => ({ action: 'drop' }));
    act('#insSave', () => ({ action: 'save', text: $('#insText').value }), 'Сохранено');
    act('#insCompose', () => ({ action: 'compose', text: $('#insAdd').value }), 'Новый вариант готов, проверьте');
    if ($('#insBack')) $('#insBack').onclick = (e) => { if (confirm('Вернуть прошлый вариант инструкции?')) busy(e.target, async () => { await api('/api/instruction', { action: 'restore' }); await reloadBehavior(); }); };
  },
  check() {
    $('#exRun').onclick = (e) => busy(e.target, async () => { await api('/api/exam', {}); await reloadBehavior(); });
    $('#rvRun').onclick = (e) => busy(e.target, async () => { $('#rvOut').textContent = 'Перечитываю переписку за сутки… Это может занять несколько минут.'; const r = await api('/api/review', { hours: 24 }); if (!r.ok) toast(`Не получилось: ${r.message}`, true); await reloadBehavior(); });
    $('#tpSave').onclick = (e) => busy(e.target, async () => { await api('/api/behavior', collect($('#tpForm'))); toast('Сохранено'); await reloadBehavior(); });
    $('#chRoll').onclick = (e) => {
      const all = bh.rollout !== 'all';
      if (!confirm(all ? 'Бот начнёт отвечать всем клиентам. Включить?' : 'Бот будет отвечать только номерам для проверки, остальным ответит прежний. Вернуть?')) return;
      busy(e.target, async () => { const r = await api('/api/behavior/rollout', { all }); toast(r.note); await reloadBehavior(); });
    };
  },
};
function drawTab() { $('#bhTab').innerHTML = TAB[bhTab](); BIND[bhTab](); }

/** Клиент ждёт ответа на этот вопрос: передаём только после подтверждения. */
function passModal(q) {
  modal(`<h2>Передать клиенту?</h2><p class="muted">Клиент ждёт ответа: «${esc(q.question)}». Бот передаст своими словами.</p><textarea id="psText" rows="4">${esc(q.answer)}</textarea>
    <div class="row" style="margin-top:10px"><button class="btn primary" id="psSend">Передать</button><button class="btn" data-close>Не передавать</button></div>`, () => {
    $('#psSend').onclick = (e) => busy(e.target, async () => { const r = await api(`/api/questions/${q.id}`, { answer: $('#psText').value }); closeModal(); toast(r.sent ? 'Передал клиенту' : 'Запомнил'); await reloadBehavior(); });
  });
}

// ---------- страница ----------
PAGES.behavior = async (arg) => {
  if (TAB[arg]) bhTab = arg;
  bh = await api('/api/behavior');
  bh.config.care.digestText = (bh.config.care.digestHours || []).join(', ');
  main.innerHTML = `
    <div class="page-head"><div class="grow"><h1>Поведение бота</h1><p class="muted">Слева скажите, что поменять. Справа напишите как клиент и проверьте. Новое правило начнёт действовать, когда вы нажмёте «Применить».</p></div></div>
    <div class="grid c2 bh-top">
      <div class="card conv teach"><div class="conv-head row"><h2 class="grow" style="margin:0">Скажите, что поменять</h2><button class="btn sm" id="tClear">Очистить</button></div>
        <div class="msgs" id="tMsgs"></div>
        <div class="composer"><textarea id="tText" placeholder="Например: про скидку спрашивай меня, а завтрак предлагай сразу"></textarea><button class="btn primary" id="tSend">Сказать</button></div></div>
      <div class="card conv"><div class="conv-head row"><h2 class="grow" style="margin:0">Пробный чат: вы — клиент</h2><button class="btn sm" id="tsReset">Начать заново</button></div>
        <div id="bhTrial"></div><div class="msgs" id="tsMsgs"></div>
        <div class="row samples">${TRY_SAMPLES.map((s, i) => `<button class="btn sm" data-sample="${i}" title="${esc(s)}">${esc(s.length > 26 ? s.slice(0, 24) + '…' : s)}</button>`).join('')}</div>
        <div class="composer"><textarea id="tsText" placeholder="Напишите как клиент"></textarea><button class="btn primary" id="tsSend">Отправить</button></div></div>
    </div>
    <div id="bhProps"></div>
    <div class="tabs" id="bhTabs" style="margin-top:18px"></div><div id="bhTab"></div>`;
  const drawTeach = (typing = false, extra = []) => renderMessages(teachView([...bh.history, ...extra]), $('#tMsgs'), { noFix: true, typing, empty: 'Говорите обычными словами: «не предлагай отели дальше километра», «отвечай короче», «про группы сразу зови меня».' });
  drawTeach(); drawProposals(); drawTabs(); drawTab();
  $('#bhTrial').innerHTML = bh.trial ? '<div class="note info">Пробный чат отвечает с изменением, которое ещё не применено.</div>' : '';

  const teach = () => busy($('#tSend'), async () => {
    const text = $('#tText').value.trim(); if (!text) return;
    drawTeach(true, [{ who: 'owner', text, at: Date.now() }]);
    $('#tText').value = '';
    const r = await api('/api/teach', { text });
    await reloadBehavior({ tab: !$('#bhTab').contains(document.activeElement) });
    drawTeach();
    if (!r.ok) toast(r.reply, true);
    else if (r.done?.length) toast(`Сделано: ${r.done.join('; ')}`);
    if (r.batch) toast('Цены ждут вашего «Верно»: «Отели и знания»');
    for (const q of r.pass || []) passModal(q);
  }).finally(() => $('#tMsgs') && drawTeach());
  $('#tSend').onclick = teach;
  $('#tClear').onclick = async () => { await api('/api/teach/clear', {}); bh.history = []; drawTeach(); };
  onEnter($('#tText'), teach);

  // пробный чат
  let waiting = false;
  const load = async () => {
    const d = await api('/api/test');
    if (!$('#tsMsgs')) return;
    waiting = d.messages.at(-1)?.dir === 'in';
    renderMessages(d.messages, $('#tsMsgs'), { typing: waiting, empty: 'Бот ответит так же, как ответил бы в WhatsApp. Не понравился ответ — нажмите под ним «Не так».' });
  };
  await load();
  every(1500, () => { if (waiting) load(); });
  every(3000, async () => { if (bh.proposals.some((p) => p.status === 'preparing')) await reloadBehavior({ tab: false }); if (bh.examRunning && bhTab === 'check') await reloadBehavior(); });
  const send = async (text = $('#tsText').value.trim()) => { if (!text) return; $('#tsText').value = ''; await api('/api/test/send', { text }); await load(); };
  $('#tsSend').onclick = () => send();
  onEnter($('#tsText'), () => send());
  $$('[data-sample]').forEach((b) => (b.onclick = () => send(TRY_SAMPLES[b.dataset.sample])));
  $('#tsReset').onclick = async () => { await api('/api/test/reset', {}); $('#tsMsgs').dataset.key = ''; await load(); };
};
const onEnter = (el, fn) => { el.onkeydown = (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); fn(); } }; };
// прежние адреса страниц
for (const [old, tab] of [['learn', 'questions'], ['character', 'manner'], ['test', '']]) PAGES[old] = async () => { if (tab) bhTab = tab; location.replace('#behavior'); };
