/* app.js — 线性 Todo 前端逻辑（原生 JS，无构建步骤） */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];

let state = [];          // 看板状态
let activeTask = null;   // 当前打开的任务 {boardId, taskId}
let searchTerm = '';
let view = 'board';      // board | project | calendar | today
let activeBoardId = null;// 项目详情视图当前打开的项目（版块）id
let calMonth;            // 必须在 todayYMD 定义之后才能初始化，否则触发 TDZ 报错

// localStorage 在部分环境（隐私模式/被禁用）会抛 SecurityError，统一安全封装
const savePref = (k, v) => { try { localStorage.setItem(k, v); } catch (e) {} };
const getPref = (k) => { try { return localStorage.getItem(k); } catch (e) { return null; } };

const todayYMD = () => {
  const d = new Date();
  const o = d.getTimezoneOffset();
  return new Date(d.getTime() - o * 60000).toISOString().slice(0, 10);
};
// todayYMD 已定义，此时才能安全初始化 calMonth
calMonth = todayYMD().slice(0, 7);

// ===== 本地数据层（替代原 HTTP API）：内存 CRUD + 加密持久化到 Supabase =====
const recompute = (boards) => {
  for (const b of boards) {
    for (const t of b.tasks) {
      let allPrevDone = true;
      for (const s of t.steps) {
        s.revealed = allPrevDone;
        s.done = !!s.done;
        allPrevDone = allPrevDone && s.done;
      }
      t.doneCount = t.steps.filter(s => s.done).length;
      t.total = t.steps.length;
    }
  }
  return boards;
};
const attachProgress = (t) => {
  let allPrevDone = true;
  for (const s of t.steps) { s.revealed = allPrevDone; s.done = !!s.done; allPrevDone = allPrevDone && s.done; }
  t.doneCount = t.steps.filter(s => s.done).length;
  t.total = t.steps.length;
  return t;
};
const getToday = (doc) => {
  const tdy = todayYMD();
  const rows = [];
  for (const b of doc.boards) for (const t of b.tasks) {
    if (t.due_date && t.due_date <= tdy) rows.push({ id: t.id, board_id: t.board_id, title: t.title, description: t.description, due_date: t.due_date, board_name: b.name });
  }
  rows.forEach(attachProgress);
  return { today: rows.filter(t => t.due_date === tdy), overdue: rows.filter(t => t.due_date < tdy) };
};
const getCalendar = (doc, month) => {
  const rows = [];
  for (const b of doc.boards) for (const t of b.tasks) {
    if (t.due_date && t.due_date.startsWith(month)) rows.push({ id: t.id, title: t.title, due_date: t.due_date, board_id: t.board_id, board_name: b.name });
  }
  const map = {};
  for (const r of rows) (map[r.due_date] || (map[r.due_date] = [])).push(r);
  return map;
};
const generateBackupMarkdown = (doc) => {
  let md = '# 线性Todo · 操作备份与避坑手册\n\n';
  md += `> 生成时间：${new Date().toISOString()}\n\n`;
  md += '## 一、当前看板状态\n\n';
  for (const b of doc.boards) {
    md += `### 版块：${b.name}\n`;
    if (b.tasks.length === 0) md += '_（暂无任务）_\n';
    for (const t of b.tasks) {
      md += `- **任务：${t.title}** （${t.steps.filter(s => s.done).length}/${t.steps.length} 步完成）\n`;
      for (const s of t.steps) {
        const icon = s.done ? '✅' : (s.revealed ? '⬜' : '🔒');
        md += `  ${icon} ${s.title}${s.note ? ` ｜ 避坑：${s.note}` : ''}\n`;
      }
    }
    md += '\n';
  }
  md += '## 二、操作日志（避坑与教学素材）\n\n';
  if (!doc.operations.length) md += '_（暂无操作记录）_\n';
  for (const o of doc.operations) md += `- [${o.created_at}] ${o.summary}${o.lesson ? ` ｜ 经验：${o.lesson}` : ''}\n`;
  return md;
};
// Keep array order and persisted positions in sync, including partial lists.
const applyOrder = (items, ids = []) => {
  const remaining = new Map(items.map(item => [item.id, item]));
  let index = 0;
  for (const id of ids) {
    if (!remaining.has(id)) continue;
    items[index++] = remaining.get(id);
    remaining.delete(id);
  }
  for (const item of remaining.values()) items[index++] = item;
  items.forEach((item, i) => item.position = i + 1);
};

const insertStep = (doc, t, title, description, afterStepId, nextId) => {
  let insertIndex = t.steps.length;
  if (afterStepId != null) { const i = t.steps.findIndex(s => s.id === afterStepId); if (i >= 0) insertIndex = i + 1; }
  const newId = nextId('step');
  t.steps.splice(insertIndex, 0, { id: newId, title, description, position: insertIndex + 1, note: '', done: false, done_at: null });
  for (let i = insertIndex + 1; i < t.steps.length; i++) t.steps[i].position = i + 1;
  return newId;
};

// 路由所有原 /api/* 调用到本地内存 + Supabase 加密持久化
const api = async (method, url, body) => {
  if (method !== 'GET' && LTStore.canEdit && !LTStore.canEdit()) throw Error('当前看板不可编辑');
  const doc = LTStore.getDoc();
  const path = url.split('?')[0];
  const q = new URLSearchParams(url.includes('?') ? url.split('?')[1] : '');
  const persist = () => LTStore.schedulePersist();
  const logOp = (summary, lesson = '') => {
    doc.operations.unshift({ created_at: new Date().toISOString(), summary, lesson });
    if (doc.operations.length > 300) doc.operations.length = 300;
  };
  const nextId = (k) => ++doc.seq[k];
  const findBoard = (id) => doc.boards.find(b => b.id === id);
  const findTask = (id) => { for (const b of doc.boards) { const t = b.tasks.find(x => x.id === id); if (t) return t; } return null; };
  const findStep = (id) => { for (const b of doc.boards) for (const t of b.tasks) { const s = t.steps.find(x => x.id === id); if (s) return s; } return null; };
  const m = (re) => url.match(re);

  if (path === '/api/state') return recompute(doc.boards).map(b => ({ ...b, tasks: b.tasks.slice() }));
  if (path === '/api/operations') return doc.operations.slice();
  if (path === '/api/ima/backup') return { markdown: generateBackupMarkdown(doc) };
  if (path === '/api/today') return getToday(doc);
  if (path === '/api/calendar') return getCalendar(doc, q.get('month') || todayYMD().slice(0, 7));

  let mm;
  if (path === '/api/boards' && method === 'POST') {
    const name = (body.name || '').trim(); if (!name) throw new Error('版块名称不能为空');
    const id = nextId('board'); doc.boards.push({ id, name, position: doc.boards.length + 1, tasks: [] });
    logOp(`新建版块「${name}」`); persist(); return { id, name, position: doc.boards.length };
  }
  if ((mm = m(/^\/api\/boards\/order$/)) && method === 'PUT') {
    applyOrder(doc.boards, body.ids); persist(); return { ids: body.ids };
  }
  if ((mm = m(/^\/api\/boards\/(\d+)$/)) && method === 'PUT') {
    const b = findBoard(+mm[1]); if (!b) throw new Error('版块不存在');
    const name = (body.name || '').trim(); if (!name) throw new Error('版块名称不能为空');
    b.name = name; logOp(`重命名版块为「${name}」`); persist(); return { id: b.id, name };
  }
  if ((mm = m(/^\/api\/boards\/(\d+)$/)) && method === 'DELETE') {
    const b = findBoard(+mm[1]); if (!b) throw new Error('版块不存在');
    doc.boards = doc.boards.filter(x => x.id !== +mm[1]); logOp(`删除版块「${b.name}」及其下任务`); persist(); return { id: +mm[1] };
  }
  if ((mm = m(/^\/api\/boards\/(\d+)\/tasks$/)) && method === 'POST') {
    const b = findBoard(+mm[1]); if (!b) throw new Error('版块不存在');
    const title = (body.title || '').trim(); if (!title) throw new Error('任务标题不能为空');
    const id = nextId('task'); const t = { id, board_id: +mm[1], title, description: body.description || '', due_date: body.dueDate || null, position: b.tasks.length + 1, steps: [] };
    b.tasks.push(t); logOp(`在版块「${b.name}」新建任务「${title}」${body.dueDate ? '（截止 ' + body.dueDate + '）' : ''}`); persist(); return { id, boardId: +mm[1], title, description: t.description, dueDate: t.due_date, position: t.position };
  }
  if ((mm = m(/^\/api\/tasks\/(\d+)$/)) && method === 'PUT') {
    const t = findTask(+mm[1]); if (!t) throw new Error('任务不存在');
    if (body.title !== undefined) t.title = body.title.trim();
    if (body.description !== undefined) t.description = body.description;
    if (body.dueDate !== undefined) t.due_date = body.dueDate || null;
    if (body.boardId && body.boardId !== t.board_id) {
      const nb = findBoard(+body.boardId);
      if (nb) { nb.tasks.push(t); const ob = findBoard(t.board_id); if (ob) ob.tasks = ob.tasks.filter(x => x.id !== t.id); t.board_id = +body.boardId; t.position = nb.tasks.length; }
    }
    logOp(`编辑任务「${t.title}」`); persist(); return { id: t.id, title: t.title, description: t.description, dueDate: t.due_date, boardId: t.board_id };
  }
  if ((mm = m(/^\/api\/tasks\/(\d+)$/)) && method === 'DELETE') {
    const t = findTask(+mm[1]); if (!t) throw new Error('任务不存在');
    const b = findBoard(t.board_id); if (b) b.tasks = b.tasks.filter(x => x.id !== +mm[1]);
    logOp(`删除任务「${t.title}」`); persist(); return { id: +mm[1] };
  }
  if ((mm = m(/^\/api\/tasks\/order$/)) && method === 'PUT') {
    const b = findBoard(+body.boardId);
    if (b) { applyOrder(b.tasks, body.ids); persist(); }
    return { boardId: body.boardId, ids: body.ids };
  }
  if ((mm = m(/^\/api\/tasks\/(\d+)\/steps$/)) && method === 'POST') {
    const t = findTask(+mm[1]); if (!t) throw new Error('任务不存在');
    const title = (body.title || '').trim(); if (!title) throw new Error('步骤标题不能为空');
    const newId = insertStep(doc, t, title, body.description || '', body.after_step_id != null ? +body.after_step_id : null, nextId);
    logOp(`为任务「${t.title}」新增线性步骤「${title}」`); persist(); return { id: newId, taskId: +mm[1], title };
  }
  if ((mm = m(/^\/api\/steps\/(\d+)$/)) && method === 'PUT') {
    const s = findStep(+mm[1]); if (!s) throw new Error('步骤不存在');
    if (body.title !== undefined) s.title = body.title.trim();
    if (body.description !== undefined) s.description = body.description;
    if (body.note !== undefined) s.note = body.note;
    logOp(`编辑步骤「${s.title}」`); persist(); return { id: s.id, title: s.title, description: s.description, note: s.note };
  }
  if ((mm = m(/^\/api\/steps\/(\d+)\/toggle$/)) && method === 'POST') {
    const s = findStep(+mm[1]); if (!s) throw new Error('步骤不存在');
    s.done = !!body.done; s.done_at = s.done ? new Date().toISOString() : null;
    if (body.lesson && s.done) s.note = (s.note ? s.note + ' ｜ ' : '') + '经验:' + body.lesson;
    logOp(`${s.done ? '完成' : '取消完成'}步骤「${s.title}」${body.lesson ? ' ｜ ' + body.lesson : ''}`, body.lesson || ''); persist(); return { id: s.id, done: s.done };
  }
  if ((mm = m(/^\/api\/steps\/(\d+)$/)) && method === 'DELETE') {
    const s = findStep(+mm[1]); if (!s) throw new Error('步骤不存在');
    for (const b of doc.boards) for (const t of b.tasks) { const i = t.steps.findIndex(x => x.id === +mm[1]); if (i >= 0) { t.steps.splice(i, 1); t.steps.forEach((step, j) => step.position = j + 1); logOp(`删除任务「${t.title}」的步骤「${s.title}」`); break; } }
    persist(); return { id: +mm[1] };
  }
  if ((mm = m(/^\/api\/steps\/order$/)) && method === 'PUT') {
    const t = findTask(+body.taskId);
    if (t) { applyOrder(t.steps, body.ids); persist(); }
    return { taskId: body.taskId, ids: body.ids };
  }
  throw new Error('未知请求: ' + method + ' ' + url);
};

const toast = (msg) => {
  const t = $('#toast');
  t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.add('hidden'), 1800);
};

// 顶层刷新：按当前视图拉数据并渲染
const refresh = async () => {
  if (view === 'board') { state = await api('GET', '/api/state'); renderBoard(); }
  else if (view === 'project') { state = await api('GET', '/api/state'); renderProject(); renderSidebarProjects(); }
  else if (view === 'calendar') { await renderCalendar(); }
  else if (view === 'today') { await renderToday(); }
};
const loadState = refresh;

// ---------- 渲染看板 ----------
const renderBoard = () => {
  const board = $('#view-board');
  board.innerHTML = '';
  const term = searchTerm.trim().toLowerCase();

  state.forEach(b => {
    const tasks = b.tasks.filter(t => {
      if (!term) return true;
      if (t.title.toLowerCase().includes(term)) return true;
      return t.steps.some(s => s.title.toLowerCase().includes(term));
    });

    const col = document.createElement('div');
    col.className = 'column';
    col.dataset.boardId = b.id;
    col.innerHTML = `
      <div class="col-head">
        <div class="col-title"><span class="folder-ico">📁</span>${esc(b.name)} <span class="count">${tasks.length}</span></div>
        <div class="col-menu">
          <button data-act="rename-board" data-id="${b.id}" title="重命名">✎</button>
          <button data-act="del-board" data-id="${b.id}" title="删除">🗑</button>
        </div>
      </div>
      <div class="col-body" data-board="${b.id}"></div>
      <div class="col-add"><button class="add-card" data-act="add-task" data-id="${b.id}">＋ 添加任务</button></div>`;

    const body = $('.col-body', col);
    tasks.forEach(t => body.appendChild(renderCard(b.id, t)));

    body.addEventListener('dragover', e => e.preventDefault());
    body.addEventListener('drop', e => {
      e.preventDefault();
      const id = +e.dataTransfer.getData('taskId');
      if (id) handleDrop(id, b.id, null);
    });

    board.appendChild(col);
  });

  renderSidebarProjects();
};

// 侧边栏"我的项目"列表
const renderSidebarProjects = () => {
  const wrap = $('#side-projects');
  if (!wrap) return;
  wrap.innerHTML = '';
  state.forEach(b => {
    const item = document.createElement('a');
    item.className = 'nav-item' + (view === 'project' && b.id === activeBoardId ? ' active' : '');
    item.dataset.boardId = b.id;
    item.innerHTML = `<span class="ico">#</span><span>${esc(b.name)}</span><span class="count">${b.tasks.length}</span>`;
    item.addEventListener('click', () => openProject(b.id));
    wrap.appendChild(item);
  });
};

// 日期样式：今日 / 逾期 / 未来
const dueClass = (ymd) => {
  if (!ymd) return '';
  const tdy = todayYMD();
  if (ymd < tdy) return 'overdue';
  if (ymd === tdy) return 'today';
  return '';
};
// 日期本地化展示（YYYY-MM-DD → M月D日 周X）
const fmtDue = (ymd) => {
  if (!ymd) return '';
  const d = new Date(ymd + 'T00:00:00');
  const w = ['日', '一', '二', '三', '四', '五', '六'][d.getDay()];
  return `${d.getMonth() + 1}月${d.getDate()}日`;
};

const renderCard = (boardId, t) => {
  const card = document.createElement('div');
  card.className = 'card';
  card.draggable = !LTStore.canEdit || LTStore.canEdit();
  const pct = t.total ? Math.round(t.doneCount / t.total * 100) : 0;
  const dueHTML = t.due_date
    ? `<div class="card-due ${dueClass(t.due_date)}">📅 ${esc(fmtDue(t.due_date))}</div>`
    : '';
  const descHTML = t.description ? `<div class="card-desc">${esc(t.description)}</div>` : '';
  const progHTML = t.total > 0
    ? `<div class="card-meta">
        <div class="progress"><i style="width:${pct}%"></i></div>
        <span>${t.doneCount}/${t.total}</span>
       </div>`
    : '';
  card.innerHTML = `
    <div class="card-row">
        <div class="card-check" data-act="quick-toggle" data-id="${t.id}"></div>
        <div class="card-body">
          <div class="card-title">${esc(t.title)}</div>
          ${descHTML}
        </div>
      </div>
      <div class="card-foot">
        ${dueHTML}
        ${progHTML}
      </div>`;
  card.addEventListener('click', e => {
    if (e.target.closest('[data-act="quick-toggle"]')) return; // checkbox 单独处理
    openTask(boardId, t.id);
  });
  // 卡片圆形 checkbox：当前只是占位（避免误触打开任务），任务真正完成走详情弹窗
  card.addEventListener('dragstart', e => e.dataTransfer.setData('taskId', t.id));
  card.addEventListener('dragover', e => e.preventDefault());
  card.addEventListener('drop', e => {
    e.preventDefault(); e.stopPropagation();
    const id = +e.dataTransfer.getData('taskId');
    if (id) handleDrop(id, boardId, t.id);
  });
  return card;
};

const handleDrop = async (movedId, targetBoardId, beforeTaskId) => {
  if (LTStore.canEdit && !LTStore.canEdit()) return;
  const fromBoard = state.find(b => b.tasks.some(t => t.id === movedId));
  if (!fromBoard) return;
  const moved = fromBoard.tasks.find(t => t.id === movedId);
  fromBoard.tasks = fromBoard.tasks.filter(t => t.id !== movedId);
  const tb = state.find(b => b.id === targetBoardId);
  if (beforeTaskId == null) {
    tb.tasks.push(moved);
  } else {
    const idx = tb.tasks.findIndex(t => t.id === beforeTaskId);
    tb.tasks.splice(idx, 0, moved);
  }
  renderBoard();
  try {
    await api('PUT', `/api/tasks/${movedId}`, { boardId: targetBoardId });
    await api('PUT', '/api/tasks/order', { boardId: targetBoardId, ids: tb.tasks.map(t => t.id) });
    if (fromBoard.id !== targetBoardId) {
      await api('PUT', '/api/tasks/order', { boardId: fromBoard.id, ids: fromBoard.tasks.map(t => t.id) });
    }
  } catch (e) { toast('移动失败：' + e.message); loadState(); }
};

// ---------- 任务详情 / 线性步骤 ----------
const openTask = async (boardId, taskId) => {
  activeTask = { boardId, taskId };
  state = await api('GET', '/api/state');
  const b = state.find(x => x.id === boardId);
  const t = b && b.tasks.find(x => x.id === taskId);
  if (!t) return;
  $('#task-crumb').textContent = `版块：${b.name}`;
  $('#task-title').value = t.title;
  $('#task-desc').value = t.description || '';
  $('#task-due').value = t.due_date || '';
  renderSteps();
  $('#task-modal').classList.remove('hidden');
};

const renderSteps = () => {
  const { boardId, taskId } = activeTask;
  const t = state.find(b => b.id === boardId).tasks.find(x => x.id === taskId);
  const wrap = $('#steps');
  wrap.innerHTML = '';
  if (t.steps.length === 0) {
    wrap.innerHTML = '<div style="color:var(--muted);padding:8px 0">还没有步骤，点右上角「＋ 步骤」添加。</div>';
    return;
  }
  t.steps.forEach((s, i) => {
    const el = document.createElement('div');
    el.className = 'step ' + (s.done ? 'done' : (s.revealed ? '' : 'locked'));
    const idxLabel = s.done ? '✓' : (i + 1);
    let actions = '';
    if (s.revealed) {
      actions = `
        <button data-act="toggle" data-id="${s.id}" data-done="${s.done ? 0 : 1}">${s.done ? '↺ 取消' : '✓ 完成'}</button>
        <button data-act="edit-step" data-id="${s.id}">✎ 改名</button>
        <button data-act="note-step" data-id="${s.id}">📝 避坑</button>
        <button data-act="insert-step" data-id="${s.id}">＋ 其后插入</button>
        ${i > 0 ? `<button data-act="up-step" data-id="${s.id}">↑</button>` : ''}
        ${i < t.steps.length - 1 ? `<button data-act="down-step" data-id="${s.id}">↓</button>` : ''}
        <button data-act="del-step" data-id="${s.id}">🗑</button>`;
    } else {
      actions = `<span style="color:var(--muted);font-size:11px">🔒 完成上一步后解锁</span>`;
    }
    el.innerHTML = `
      <div class="step-dot">${idxLabel}</div>
      <div class="step-body">
        <div class="step-title" data-title="${s.id}">${esc(s.title)}</div>
        ${s.note ? `<div class="step-note">⚠ 避坑：${esc(s.note)}</div>` : ''}
        <div class="step-actions">${actions}</div>
      </div>`;
    wrap.appendChild(el);
  });
};

$('#steps').addEventListener('click', async e => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = +btn.dataset.id;
  const act = btn.dataset.act;
  try {
    if (act === 'toggle') {
      let lesson = '';
      if (btn.dataset.done === '1') {
        lesson = prompt('完成此步，可记录一条避坑/经验（留空跳过）：') || '';
      }
      await api('POST', `/api/steps/${id}/toggle`, { done: btn.dataset.done === '1', lesson });
    } else if (act === 'edit-step') {
      const s = findStep(id);
      const name = prompt('修改步骤名称：', s.title);
      if (name && name.trim()) await api('PUT', `/api/steps/${id}`, { title: name.trim() });
    } else if (act === 'note-step') {
      const s = findStep(id);
      const note = prompt('记录避坑 / 经验笔记：', s.note || '');
      if (note !== null) await api('PUT', `/api/steps/${id}`, { note });
    } else if (act === 'insert-step') {
      const title = prompt('在「' + findStep(id).title + '」之后插入新步骤：');
      if (title && title.trim()) {
        await api('POST', `/api/tasks/${activeTask.taskId}/steps`, { title: title.trim(), after_step_id: id });
      }
    } else if (act === 'del-step') {
      if (confirm('确认删除该步骤？')) await api('DELETE', `/api/steps/${id}`);
    } else if (act === 'up-step' || act === 'down-step') {
      await reorderStep(id, act === 'up-step' ? -1 : 1);
    }
    await loadState();
    if (activeTask) renderSteps();
  } catch (err) { toast('操作失败：' + err.message); }
});

const reorderStep = async (id, dir) => {
  const t = state.find(b => b.id === activeTask.boardId).tasks.find(x => x.id === activeTask.taskId);
  const idx = t.steps.findIndex(s => s.id === id);
  const ni = idx + dir;
  if (ni < 0 || ni >= t.steps.length) return;
  const ids = t.steps.map(s => s.id);
  [ids[idx], ids[ni]] = [ids[ni], ids[idx]];
  await api('PUT', '/api/steps/order', { taskId: activeTask.taskId, ids });
};

const findStep = (id) => {
  const t = state.find(b => b.id === activeTask.boardId).tasks.find(x => x.id === activeTask.taskId);
  return t.steps.find(s => s.id === id);
};

$('#task-title').addEventListener('change', async () => {
  await api('PUT', `/api/tasks/${activeTask.taskId}`, { title: $('#task-title').value });
  await loadState();
});
$('#task-desc').addEventListener('change', async () => {
  await api('PUT', `/api/tasks/${activeTask.taskId}`, { description: $('#task-desc').value });
});
$('#task-due').addEventListener('change', async () => {
  await api('PUT', `/api/tasks/${activeTask.taskId}`, { dueDate: $('#task-due').value || null });
  await loadState();
});

$('#btn-add-step').addEventListener('click', async () => {
  const title = prompt('新步骤名称（追加到末尾）：');
  if (title && title.trim()) {
    await api('POST', `/api/tasks/${activeTask.taskId}/steps`, { title: title.trim() });
    await loadState(); renderSteps();
  }
});
$('#btn-del-task').addEventListener('click', async () => {
  if (confirm('确认删除该任务及其所有步骤？')) {
    await api('DELETE', `/api/tasks/${activeTask.taskId}`);
    $('#task-modal').classList.add('hidden');
    await loadState();
  }
});

// ---------- 日历视图 ----------
const prevMonth = (ym) => { let [y, m] = ym.split('-').map(Number); m--; if (m === 0) { m = 12; y--; } return `${y}-${String(m).padStart(2, '0')}`; };
const nextMonth = (ym) => { let [y, m] = ym.split('-').map(Number); m++; if (m === 13) { m = 1; y++; } return `${y}-${String(m).padStart(2, '0')}`; };

const renderCalendar = async () => {
  const month = calMonth;
  const map = await api('GET', '/api/calendar?month=' + month);
  const [y, m] = month.split('-').map(Number);
  const startDow = new Date(y, m - 1, 1).getDay();
  const daysInMonth = new Date(y, m, 0).getDate();
  const tdy = todayYMD();
  const wrap = $('#view-calendar');
  let html = `<div class="cal-head">
    <button class="btn small" id="cal-prev">‹ 上月</button>
    <div class="cal-title">${y} 年 ${m} 月</div>
    <button class="btn small" id="cal-next">下月 ›</button>
    <button class="btn small" id="cal-today">回到今天</button>
  </div><div class="cal-grid">`;
  ['日', '一', '二', '三', '四', '五', '六'].forEach(w => { html += `<div class="cal-w">${w}</div>`; });
  const cells = [];
  for (let i = 0; i < startDow; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(d);
  cells.forEach(d => {
    if (d == null) { html += `<div class="cal-cell empty"></div>`; return; }
    const mm = String(m).padStart(2, '0');
    const dd = String(d).padStart(2, '0');
    const ymd = `${y}-${mm}-${dd}`;
    const items = map[ymd] || [];
    const isToday = ymd === tdy ? ' today' : '';
    html += `<div class="cal-cell${isToday}"><div class="cal-day">${d}</div>`;
    items.forEach(it => {
      html += `<div class="cal-chip" data-board="${it.board_id}" data-task="${it.id}">${esc(it.title)}<span class="cal-board">${esc(it.board_name)}</span></div>`;
    });
    html += `</div>`;
  });
  html += `</div>`;
  wrap.innerHTML = html;
  $('#cal-prev').onclick = () => { calMonth = prevMonth(month); refresh(); };
  $('#cal-next').onclick = () => { calMonth = nextMonth(month); refresh(); };
  $('#cal-today').onclick = () => { calMonth = todayYMD().slice(0, 7); refresh(); };
  $$('.cal-chip', wrap).forEach(c => c.addEventListener('click', () => openTask(+c.dataset.board, +c.dataset.task)));
};

// ---------- 今日视图 ----------
const renderToday = async () => {
  const { today, overdue } = await api('GET', '/api/today');
  const wrap = $('#view-today');
  const sec = (title, list, cls) => {
    if (!list.length) return `<div class="today-sec ${cls}"><h3>${title}</h3><div class="today-empty">暂无</div></div>`;
    const items = list.map(t => {
      const pct = t.total ? Math.round(t.doneCount / t.total * 100) : 0;
      return `<div class="today-item" data-board="${t.board_id}" data-task="${t.id}">
        <div class="today-main"><span class="today-title">${esc(t.title)}</span><span class="today-board">${esc(t.board_name)}</span></div>
        <div class="today-meta"><div class="progress"><i style="width:${pct}%"></i></div><span>${t.doneCount}/${t.total}</span></div>
      </div>`;
    }).join('');
    return `<div class="today-sec ${cls}"><h3>${title}（${list.length}）</h3>${items}</div>`;
  };
  wrap.innerHTML = sec('已逾期', overdue, 'overdue') + sec('今天', today, '');
  $$('.today-item', wrap).forEach(el => el.addEventListener('click', () => openTask(+el.dataset.board, +el.dataset.task)));
};

// ---------- 项目详情视图：一列 = 一个任务，纵向展开完整线性流水线 ----------
const openProject = (boardId) => {
  activeBoardId = boardId;
  switchView('project');
};

// 单个任务的流水线列（HTML 字符串）
const renderTaskFlow = (t) => {
  const pct = t.total ? Math.round(t.doneCount / t.total * 100) : 0;
  const dueHTML = t.due_date
    ? `<div class="flow-due ${dueClass(t.due_date)}">📅 ${esc(fmtDue(t.due_date))}</div>`
    : '';
  const stepsHTML = t.steps.length
    ? t.steps.map((s, i) => {
        const cls = s.done ? 'done' : (s.revealed ? 'current' : 'locked');
        const dot = s.done ? '✓' : (s.revealed ? (i + 1) : '🔒');
        const noteHTML = s.note ? `<div class="fs-note">⚠ ${esc(s.note)}</div>` : '';
        return `<div class="flow-step ${cls}" data-step="${s.id}" data-task="${t.id}"
                     data-done="${s.done ? 1 : 0}" data-revealed="${s.revealed ? 1 : 0}">
                  <div class="fs-dot">${dot}</div>
                  <div class="fs-body">
                    <div class="fs-title">${esc(s.title)}</div>
                    ${noteHTML}
                  </div>
                </div>`;
      }).join('')
    : `<div class="flow-empty">未设置步骤</div>`;

  return `<div class="flow-col" data-task="${t.id}">
      <div class="flow-head" data-task="${t.id}">
        <div class="flow-title">${esc(t.title)}</div>
        ${dueHTML}
        <div class="flow-prog">
          <div class="progress"><i style="width:${pct}%"></i></div>
          <span>${t.doneCount}/${t.total}</span>
        </div>
      </div>
      <div class="flow-steps">${stepsHTML}</div>
      <div class="flow-add">
        <input class="flow-add-input" type="text" data-task="${t.id}" placeholder="＋ 添加步骤，回车确认" />
      </div>
    </div>`;
};

const renderProject = () => {
  const wrap = $('#view-project');
  if (!wrap) return;
  const b = state.find(x => x.id === activeBoardId);
  if (!b) { switchView('board'); return; }   // 项目被删除则退回看板

  const totalSteps = b.tasks.reduce((n, t) => n + t.steps.length, 0);
  const doneSteps = b.tasks.reduce((n, t) => n + t.steps.filter(s => s.done).length, 0);
  const pct = totalSteps ? Math.round(doneSteps / totalSteps * 100) : 0;

  let html = `<div class="proj-head">
      <div>
        <div class="proj-name">📁 ${esc(b.name)}</div>
        <div class="proj-stat">${b.tasks.length} 个任务 · 步骤 ${doneSteps}/${totalSteps}</div>
      </div>
      <div class="proj-head-r">
        <div class="progress wide"><i style="width:${pct}%"></i></div>
        <span class="proj-pct">${pct}%</span>
        <button class="btn small" data-act="add-task" data-id="${b.id}">＋ 添加任务</button>
      </div>
    </div>`;

  if (!b.tasks.length) {
    html += `<div class="proj-empty">该项目还没有任务，点右上角「＋ 添加任务」创建第一个。</div>`;
    wrap.innerHTML = html;
    return;
  }

  html += `<div class="proj-cols">${b.tasks.map(renderTaskFlow).join('')}</div>`;
  wrap.innerHTML = html;
};

// 项目详情视图内的交互：点标题开任务弹窗；点已解锁步骤直接勾选/取消；点锁定步骤提示
$('#view-project').addEventListener('click', async e => {
  const btn = e.target.closest('button[data-act]');
  if (btn && btn.dataset.act === 'add-task') {
    const sel = $('#new-task-board');
    sel.innerHTML = state.map(x => `<option value="${x.id}" ${x.id === +btn.dataset.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
    $('#new-task-title').value = '';
    $('#task-new-modal').classList.remove('hidden');
    setTimeout(() => $('#new-task-title').focus(), 50);
    return;
  }

  const step = e.target.closest('.flow-step');
  if (step) {
    if (step.dataset.revealed !== '1') return toast('🔒 完成上一步后才会解锁');
    const id = +step.dataset.step;
    const willDone = step.dataset.done !== '1';
    let lesson = '';
    if (willDone) lesson = prompt('完成此步，可记录一条避坑/经验（留空跳过）：') || '';
    try {
      await api('POST', `/api/steps/${id}/toggle`, { done: willDone, lesson });
      await refresh();
    } catch (err) { toast('操作失败：' + err.message); }
    return;
  }

  const head = e.target.closest('.flow-head');
  if (head && activeBoardId) openTask(activeBoardId, +head.dataset.task);
});

// 列底输入框：直接给该任务追加步骤（回车提交，Esc 清空），无需打开任务弹窗
$('#view-project').addEventListener('keydown', async e => {
  const input = e.target.closest('.flow-add-input');
  if (!input) return;
  if (e.key === 'Escape') { input.value = ''; input.blur(); return; }
  if (e.key !== 'Enter') return;
  const title = input.value.trim();
  if (!title) return;
  const taskId = +input.dataset.task;
  input.disabled = true;
  try {
    await api('POST', `/api/tasks/${taskId}/steps`, { title });
    await refresh();
    const again = $(`#view-project .flow-add-input[data-task="${taskId}"]`);
    if (again) again.focus();   // 连续添加时保持焦点
  } catch (err) {
    toast('添加失败：' + err.message);
    input.disabled = false;
  }
});

// ---------- 视图切换 ----------
const switchView = (v) => {
  view = v;
  $$('.view-tab').forEach(x => x.classList.toggle('active', x.dataset.view === v));
  $('#view-board').classList.toggle('hidden', v !== 'board');
  $('#view-project').classList.toggle('hidden', v !== 'project');
  $('#view-calendar').classList.toggle('hidden', v !== 'calendar');
  $('#view-today').classList.toggle('hidden', v !== 'today');

  // 顶栏面包屑：项目详情下显示项目名，其余显示「我的项目」
  const cur = $('.crumb-cur');
  const back = $('.crumb-back');
  if (v === 'project') {
    const b = state.find(x => x.id === activeBoardId);
    if (cur) cur.textContent = b ? b.name : '我的项目';
    if (back) back.style.visibility = 'visible';
  } else {
    if (cur) cur.textContent = '我的项目';
    if (back) back.style.visibility = 'hidden';
  }
  refresh();
};
$$('.view-tab').forEach(b => b.addEventListener('click', () => switchView(b.dataset.view)));

// 面包屑返回箭头：从项目详情退回看板
$('.crumb-back').addEventListener('click', () => {
  if (view === 'project') switchView('board');
});

// ---------- 顶栏 / 版块操作 ----------
$('#btn-add-board').addEventListener('click', () => {
  $('#board-name').value = '';
  $('#board-modal').classList.remove('hidden');
  setTimeout(() => $('#board-name').focus(), 50);
});
$('#btn-save-board').addEventListener('click', async () => {
  const name = $('#board-name').value.trim();
  if (!name) return toast('版块名称不能为空');
  try {
    await api('POST', '/api/boards', { name });
    $('#board-modal').classList.add('hidden');
    await loadState();
  } catch (err) { toast('创建失败：' + err.message); }
});
$('#board-name').addEventListener('keydown', e => { if (e.key === 'Enter') $('#btn-save-board').click(); });

// 新建任务弹窗（入口：看板列底部 / 项目详情页头部的「＋ 添加任务」）
$('#btn-save-task').addEventListener('click', async () => {
  const title = $('#new-task-title').value.trim();
  const boardId = +$('#new-task-board').value;
  if (!title) return toast('任务标题不能为空');
  try {
    await api('POST', `/api/boards/${boardId}/tasks`, { title });
    $('#task-new-modal').classList.add('hidden');
    await loadState();
    toast('任务已创建');
  } catch (err) { toast('创建失败：' + err.message); }
});
$('#new-task-title').addEventListener('keydown', e => { if (e.key === 'Enter') $('#btn-save-task').click(); });
$('#search').addEventListener('input', e => { searchTerm = e.target.value; if (view === 'board') renderBoard(); });

$('#view-board').addEventListener('click', async e => {
  const btn = e.target.closest('button[data-act]');
  if (!btn) return;
  const id = +btn.dataset.id;
  const act = btn.dataset.act;
  try {
    if (act === 'add-task') {
      // 列内"＋ 添加任务"：复用顶部弹窗并预选版块
      const sel = $('#new-task-board');
      sel.innerHTML = state.map(b => `<option value="${b.id}" ${b.id === id ? 'selected' : ''}>${esc(b.name)}</option>`).join('');
      $('#new-task-title').value = '';
      $('#task-new-modal').classList.remove('hidden');
      setTimeout(() => $('#new-task-title').focus(), 50);
    } else if (act === 'rename-board') {
      const b = state.find(x => x.id === id);
      const name = prompt('重命名版块：', b.name);
      if (name && name.trim()) { await api('PUT', `/api/boards/${id}`, { name: name.trim() }); await loadState(); }
    } else if (act === 'del-board') {
      if (confirm('删除版块及其下所有任务？')) { await api('DELETE', `/api/boards/${id}`); await loadState(); }
    }
  } catch (err) { toast('操作失败：' + err.message); }
});

// ---------- 弹窗通用关闭 ----------
$$('[data-close]').forEach(b => b.addEventListener('click', () => {
  $('#task-modal').classList.add('hidden');
  $('#log-modal').classList.add('hidden');
  $('#ima-modal').classList.add('hidden');
  $('#board-modal').classList.add('hidden');
  $('#task-new-modal').classList.add('hidden');
}));
document.addEventListener('click', e => {
  if (e.target.classList.contains('modal')) {
    e.target.classList.add('hidden');
  }
});

// ---------- 操作日志 ----------
$('#btn-log').addEventListener('click', async () => {
  const ops = await api('GET', '/api/operations');
  const list = $('#log-list');
  list.innerHTML = ops.length ? '' : '<div style="color:var(--muted)">暂无操作记录</div>';
  ops.forEach(o => {
    const div = document.createElement('div');
    div.className = 'log-item';
    div.innerHTML = `<div class="t">${esc(o.created_at)}</div>
      <div class="s">${esc(o.summary)}</div>
      ${o.lesson ? `<div class="l">经验：${esc(o.lesson)}</div>` : ''}`;
    list.appendChild(div);
  });
  $('#log-modal').classList.remove('hidden');
});

// ---------- ima 备份 ----------
$('#btn-ima').addEventListener('click', async () => {
  const { markdown } = await api('GET', '/api/ima/backup');
  $('#ima-md').value = markdown;
  $('#ima-modal').classList.remove('hidden');
});
$('#btn-copy-ima').addEventListener('click', () => {
  navigator.clipboard.writeText($('#ima-md').value).then(() => toast('已复制，去 WorkBuddy 让我推送到 ima'));
});
$('#btn-download-ima').addEventListener('click', () => {
  const blob = new Blob([$('#ima-md').value], { type: 'text/markdown' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `线性Todo备份_${new Date().toISOString().slice(0, 10)}.md`;
  a.click();
});

const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

async function boot() {
  const params = new URLSearchParams(location.search);
  const team = params.get('team');
  if (!team && params.get('local') !== '1') return;
  $('#cloud-mode').onclick = () => location.assign('./team.html?v=4');
  try {
    if (team) {
      for (const src of ['https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2','./team.js?v=4']) {
        await new Promise((resolve,reject)=>{
          const script=document.createElement('script');
          script.src=src;
          script.onload=resolve;
          script.onerror=()=>reject(Error('团队组件加载失败'));
          document.head.appendChild(script);
        });
      }
      if (!LTStore.canEdit) throw Error('团队服务暂时不可用');
    }
    await LTStore.start();
    if(team && !LTStore.canEdit()){
      $$('#task-modal input,#task-modal textarea,#task-modal select').forEach(field=>field.disabled=true);
    }
    await loadState();
    $('.layout').inert=false;
    if (team && params.has('add') && LTStore.canEdit()) {
      const add = $('#view-board [data-act="add-task"]');
      (add || $('#btn-add-board')).click();
      params.delete('add');
      history.replaceState(null,'','?'+params);
    }
    if (team && params.has('task')) {
      const id = Number(params.get('task'));
      const board = state.find(b => b.tasks.some(t => t.id === id));
      if (board) await openTask(board.id,id);
      else toast('这条任务已移除，请查看当前看板。');
      params.delete('task');
      history.replaceState(null,'','?'+params);
    }
  } catch(error) {
    if(team){
      alert(error.message+' 请返回团队页重新登录或检查项目权限。');
      location.replace('./team.html');
    } else alert('本机数据读取失败，请检查浏览器存储权限。');
  }
}
boot();
