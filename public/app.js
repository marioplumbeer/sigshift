// sigshift UI. Plain JS, no build step. All state lives on the server.

import { renderMarkdown, renderInlineMarkdown } from './markdown.js';

// Stage ids are fixed. Names come from the server (defaults plus any the user renamed).
// Order is the workflow: approving a stage moves the task one column to the right.
const STAGES = [];
const columns = { labels: {}, defaults: {}, order: [], default_order: [] };
function setColumns(c) {
  Object.assign(columns, c);
  STAGES.length = 0;
  c.order.forEach((id) => STAGES.push([id, c.labels[id] || id]));
}
const GATED = ['design', 'build', 'evals', 'review', 'postdeploy'];
const WHO = { you: 'You', claude: 'Claude', auto: 'Auto-run', agent: 'Reviewer agent', system: 'System' };

const state = { tasks: [], boards: [], boardId: Number(localStorage.getItem('sigshift.board')) || 0, sessions: [], task: null, route: { name: 'board' }, needs: false, session: '' };
const $app = document.getElementById('app');
const $dialog = document.getElementById('dialog');
const $toast = document.getElementById('toast');

import { pendingIndex } from './pending.js';
import { fieldViewHtml } from './fields.js';

// ---------- helpers ----------

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const cut = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);

function ago(iso) {
  const s = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (s < 60) return 'Just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  const d = Math.floor(s / 86400);
  return d === 1 ? 'Yesterday' : `${d} d ago`;
}

async function api(method, path, body) {
  const res = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Request failed (${res.status})`);
  return data;
}

let toastTimer;
function toast(text, isError = false) {
  $toast.textContent = text;
  $toast.className = isError ? 'error' : '';
  $toast.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => ($toast.hidden = true), isError ? 6000 : 2500);
}

async function act(fn, done) {
  try {
    const out = await fn();
    if (done) toast(done);
    return out;
  } catch (e) {
    toast(e.message, true);
  }
}

function ask({ title, label, multiline, confirm }) {
  return new Promise((resolve) => {
    $dialog.innerHTML = `<form method="dialog">
      <h2>${esc(title)}</h2>
      <label>${esc(label)}${multiline ? '<textarea name="v" rows="4" required></textarea>' : '<input type="text" name="v" required maxlength="300">'}</label>
      <div class="btns"><button type="button" class="btn" value="cancel" data-close>Cancel</button><button class="btn primary" value="ok">${esc(confirm)}</button></div>
    </form>`;
    const form = $dialog.querySelector('form');
    let result = null;
    form.addEventListener('submit', () => (result = form.elements.v.value.trim() || null));
    form.querySelector('[data-close]').addEventListener('click', () => $dialog.close());
    $dialog.addEventListener('close', () => resolve(result), { once: true });
    $dialog.showModal();
    form.elements.v.focus();
  });
}

async function boardsDialog() {
  const paint = (boards) => {
    const rows = boards.map((b) => {
      const why = boards.length === 1 ? 'The only board cannot be deleted' : b.tasks ? `Has ${b.tasks} task(s). Move or delete them first` : 'Delete board';
      return `<div class="boardbox"><div class="boardrow"><input type="text" data-board="${b.id}" value="${esc(b.name)}" maxlength="60" aria-label="Board name"><span class="note">${b.tasks} task${b.tasks === 1 ? '' : 's'}</span><button type="button" class="btn small" data-del="${b.id}" title="${esc(why)}"${boards.length === 1 || b.tasks ? ' disabled' : ''}>Delete</button></div>
        <label class="hitl"><span>Human in the loop</span><select data-mode="${b.id}" aria-label="Human in the loop for ${esc(b.name)}"><option value="always"${b.review_mode === 'always' ? ' selected' : ''}>Always: you approve every gate</option><option value="when_escalated"${b.review_mode === 'when_escalated' ? ' selected' : ''}>Only when a reviewer agent escalates</option></select></label></div>`;
    }).join('');
    $dialog.innerHTML = `<form method="dialog">
      <h2>Boards</h2>
      <p class="hint">Each board holds its own tasks, so Claude agents can work one board each. The first board takes tasks created without a board name. Columns are shared by all boards. <b>Human in the loop</b> decides whether reviewer agents can approve or send back for you. It applies at once.</p>
      <div class="cols-list">${rows}</div>
      <div class="boardrow"><input type="text" data-new placeholder="New board name" maxlength="60" aria-label="New board name"><span></span><button type="button" class="btn outline small" data-add>Add</button></div>
      <div class="btns"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary" value="ok">Save names</button></div>
    </form>`;
    const form = $dialog.querySelector('form');
    form.querySelector('[data-close]').addEventListener('click', () => $dialog.close());
    const add = async () => {
      const input = form.querySelector('[data-new]');
      const name = input.value.trim();
      if (!name) return;
      const b = await act(() => api('POST', '/api/boards', { name }));
      if (b) paint(await api('GET', '/api/boards'));
    };
    form.querySelector('[data-add]').addEventListener('click', add);
    form.querySelector('[data-new]').addEventListener('keydown', (e) => e.key === 'Enter' && (e.preventDefault(), add()));
    form.querySelectorAll('[data-mode]').forEach((sel) =>
      sel.addEventListener('change', async () => {
        const b = boards.find((x) => x.id === Number(sel.dataset.mode));
        const done = await act(() => api('PATCH', `/api/boards/${b.id}`, { review_mode: sel.value }));
        if (done) toast(sel.value === 'always' ? `${b.name}: you approve every gate.` : `${b.name}: reviewer agents can approve and send back. They escalate to you.`);
        paint(await api('GET', '/api/boards'));
      }),
    );
    form.querySelectorAll('[data-del]').forEach((btn) =>
      btn.addEventListener('click', async () => {
        const b = boards.find((x) => x.id === Number(btn.dataset.del));
        if (!(await confirmDialog(`Delete the empty board "${b.name}"?`, 'Delete'))) return boardsDialog();
        await act(() => api('DELETE', `/api/boards/${b.id}`));
        paint(await api('GET', '/api/boards'));
        $dialog.showModal();
      }),
    );
    form.addEventListener('submit', async () => {
      for (const input of form.querySelectorAll('[data-board]')) {
        const b = boards.find((x) => x.id === Number(input.dataset.board));
        const name = input.value.trim();
        if (name && name !== b.name) await act(() => api('PATCH', `/api/boards/${b.id}`, { name }));
      }
      load();
    });
  };
  paint(await api('GET', '/api/boards'));
  $dialog.showModal();
}

function columnsDialog() {
  return new Promise((resolve) => {
    let order = [...columns.order];
    const typed = { ...columns.labels };
    const form$ = () => $dialog.querySelector('form');
    const keep = () => form$().querySelectorAll('input[name]').forEach((i) => (typed[i.name] = i.value));
    const rowsHtml = () => order.map((id, i) => {
      const pinned = i === 0 || i === order.length - 1;
      const move = pinned
        ? '<span class="pin" title="Always first or last">pinned</span>'
        : `<button type="button" class="icon-btn" data-move="${id}" data-dir="-1" aria-label="Move left"${i === 1 ? ' disabled' : ''}>↑</button><button type="button" class="icon-btn" data-move="${id}" data-dir="1" aria-label="Move right"${i === order.length - 2 ? ' disabled' : ''}>↓</button>`;
      return `<div class="colrow"><span class="num">${i + 1}</span><input type="text" name="${id}" value="${esc(typed[id])}" placeholder="${esc(columns.defaults[id])}" maxlength="40" aria-label="Name of ${esc(columns.defaults[id])}"><span class="move">${move}</span></div>`;
    }).join('');
    const paint = () => { form$().querySelector('.cols-list').innerHTML = rowsHtml(); };
    $dialog.innerHTML = `<form method="dialog">
      <h2>Columns</h2>
      <p class="hint">Rename them and set their order. Approving a column moves the task to the next one down this list. Leave a name empty to use its default. Claude sees the same names and order.</p>
      <div class="cols-list"></div>
      <div class="btns"><button type="button" class="btn" data-close>Cancel</button><button type="button" class="btn" data-reset>Reset all</button><button class="btn primary" value="ok">Save</button></div>
    </form>`;
    const form = form$();
    paint();
    let result = null;
    form.addEventListener('click', (e) => {
      const b = e.target.closest('[data-move]');
      if (!b) return;
      keep();
      const i = order.indexOf(b.dataset.move);
      const j = i + Number(b.dataset.dir);
      [order[i], order[j]] = [order[j], order[i]];
      paint();
      form.querySelector(`[data-move="${b.dataset.move}"][data-dir="${b.dataset.dir}"]:not([disabled])`)?.focus();
    });
    form.addEventListener('submit', () => {
      keep();
      result = { order, labels: Object.fromEntries(order.map((id) => [id, (typed[id] || '').trim()])) };
    });
    form.querySelector('[data-reset]').addEventListener('click', () => {
      order = [...columns.default_order];
      Object.keys(typed).forEach((id) => (typed[id] = ''));
      paint();
    });
    form.querySelector('[data-close]').addEventListener('click', () => $dialog.close());
    $dialog.addEventListener('close', () => resolve(result), { once: true });
    $dialog.showModal();
    form.querySelector('input[name]').focus();
  });
}

function confirmDialog(text, confirm) {
  return new Promise((resolve) => {
    $dialog.innerHTML = `<form method="dialog"><h2>${esc(text)}</h2><div class="btns"><button type="button" class="btn" data-close>Cancel</button><button class="btn warn" value="ok">${esc(confirm)}</button></div></form>`;
    let ok = false;
    $dialog.querySelector('form').addEventListener('submit', () => (ok = true));
    $dialog.querySelector('[data-close]').addEventListener('click', () => $dialog.close());
    $dialog.addEventListener('close', () => resolve(ok), { once: true });
    $dialog.showModal();
  });
}

const copyText = async (text) => {
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied');
  } catch {
    toast('Copy failed. Select the text and copy it by hand.', true);
  }
};

// ---------- icons ----------

const ICON = {
  you: '<svg class="mark" viewBox="0 0 16 16" role="img" aria-label="You approved"><circle cx="8" cy="8" r="8" fill="#00bb99"/><path d="M4.5 8.3l2.3 2.3 4.7-4.9" fill="none" stroke="#0c0c0e" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg>',
  auto: '<svg class="mark" viewBox="0 0 16 16" role="img" aria-label="Auto-approved"><circle cx="8" cy="8" r="7.25" fill="#17222f" stroke="#5999f1" stroke-width="1.5"/><path d="M8.8 3.5L5 8.6h2.7l-.5 3.9 3.8-5.1H8.3z" fill="#b2cef4"/></svg>',
  agent: '<svg class="mark" viewBox="0 0 16 16" role="img" aria-label="Approved by a reviewer agent"><circle cx="8" cy="8" r="7.25" fill="#10261f" stroke="#33c9ad" stroke-width="1.5"/><path d="M4.6 8.4l2.1 2.1 4.2-4.4" fill="none" stroke="#9be8d8" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/><circle cx="8" cy="2.4" r="1" fill="#33c9ad"/></svg>',
  wait: '<svg class="mark" viewBox="0 0 16 16" role="img" aria-label="Waiting for you"><circle cx="8" cy="8" r="7.25" fill="#301f0f" stroke="#f5ad6e" stroke-width="1.5"/><path d="M6.2 5.2v5.6M9.8 5.2v5.6" stroke="#f5ad6e" stroke-width="1.8" stroke-linecap="round"/></svg>',
  none: '<svg class="mark" viewBox="0 0 16 16" role="img" aria-label="Not reached"><circle cx="8" cy="8" r="7.25" fill="none" stroke="#7e7d86" stroke-width="1.5"/></svg>',
};

function markKind(t, g) {
  if (t.marks[g]) return t.marks[g];
  return t.stage === g && t.gate === 'awaiting_approval' ? 'wait' : 'none';
}

const TURN_ICON = {
  you: '<svg class="mark" viewBox="0 0 16 16" aria-hidden="true"><circle cx="8" cy="5.2" r="2.7" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M2.8 14c.4-3 2.5-4.6 5.2-4.6s4.8 1.6 5.2 4.6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>',
  claude: '<svg class="mark" viewBox="0 0 16 16" aria-hidden="true"><path d="M8 1.5l1.5 4.2 4.2 1.5-4.2 1.5L8 12.9 6.5 8.7 2.3 7.2l4.2-1.5z" fill="currentColor"/><path d="M12.6 10.6l.6 1.6 1.6.6-1.6.6-.6 1.6-.6-1.6-1.6-.6 1.6-.6z" fill="currentColor"/></svg>',
};
const TURN_TEXT = { you: 'Your turn', claude: "Claude's turn" };
// How long a task has waited for approval, and whether Claude is still inside wait_for_approval.
function fmtWait(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}h ${String(m).padStart(2, '0')}m` : m ? `${m}m ${String(r).padStart(2, '0')}s` : `${r}s`;
}
const waitChip = (t) =>
  t.waiting_ms == null
    ? ''
    : `<span class="waitchip ${t.listening ? 'live' : 'idle'}" data-wait-ms="${Math.round(t.waiting_ms)}" data-wait-t0="${Date.now()}">
        <span class="dot" aria-hidden="true"></span><b class="timer">${fmtWait(t.waiting_ms)}</b>
        <span>${t.listening ? 'Claude is waiting for you' : 'Claude stopped waiting. Open its session'}</span></span>`;
function tickWaitTimers() {
  const now = Date.now();
  document.querySelectorAll('[data-wait-ms]').forEach((el) => {
    el.querySelector('.timer').textContent = fmtWait(Number(el.dataset.waitMs) + now - Number(el.dataset.waitT0));
  });
}
setInterval(tickWaitTimers, 1000);

const turnPill = (t) => (t.turn === 'none' ? '' : `<span class="turn ${t.turn}">${TURN_ICON[t.turn]}${TURN_TEXT[t.turn]}</span>`);

// Token counts: 1.2k, 3.4M.
function fmtTokens(n) {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`;
  return String(n);
}
const usageChip = (t) =>
  t.usage ? `<span class="usagechip" title="Estimated tokens used: ${t.usage.total.toLocaleString()}. ${esc(t.usage.by_model.map((r) => r.model).join(', '))}">~${fmtTokens(t.usage.total)} tokens</span>` : '';

function usageHtml(t) {
  const u = t.usage;
  if (!u) return '<section><h2>Usage</h2><p class="note">No usage recorded</p></section>';
  const pct = (n) => (u.total ? `${Math.round((n / u.total) * 100)}%` : '');
  const rows = u.by_model
    .map(
      (r) => `<tr><td><b>${esc(r.model)}</b></td><td>${fmtTokens(r.input)}</td><td>${fmtTokens(r.output)}</td><td>${fmtTokens(r.cache_read)}</td><td>${fmtTokens(r.cache_write)}</td><td>${pct(r.total)}</td></tr>`,
    )
    .join('');
  return `<section><div class="head" style="display:flex;justify-content:space-between"><h2>Usage (estimate)</h2><span class="note">${u.total.toLocaleString()} tokens</span></div>
    <div class="usagewrap"><table class="usage"><thead><tr><th>Model</th><th>In</th><th>Out</th><th>Cache read</th><th>Cache write</th><th>Share</th></tr></thead><tbody>${rows}</tbody></table></div></section>`;
}

// What reviewer agents said about the request that is waiting, and whether one needs you.
const VERDICT_TEXT = { approve: 'recommends approving', deny: 'recommends sending back' };
function reviewHtml(t, full = false) {
  const r = t.review;
  if (!r) return '';
  const max = full ? 800 : 90;
  const parts = [];
  if (r.escalated_reason) parts.push(`<span class="reviewchip needs"><b>Needs you:</b> ${esc(cut(r.escalated_reason, max))}</span>`);
  const advice = r.reviews.filter((v) => v.effect === 'advisory');
  const last = advice[advice.length - 1];
  if (last) parts.push(`<span class="reviewchip"><b>${esc(last.reviewer)} ${VERDICT_TEXT[last.verdict] || last.verdict}:</b> ${esc(cut(last.reasons, max))}</span>`);
  if (!parts.length && r.reviewers_decide) parts.push('<span class="reviewchip quiet">A reviewer agent may decide first</span>');
  return `<span class="reviews">${parts.join('')}</span>`;
}

const MARK_TEXT = { you: 'You approved', auto: 'Auto-approved', agent: 'Agent approved', wait: 'Waiting for you', none: '' };

// ---------- data ----------

function selectBoard(id) {
  state.boardId = id;
  localStorage.setItem('sigshift.board', String(id));
}
const currentBoard = () => state.boards.find((b) => b.id === state.boardId);

async function load() {
  const [boards, sessions, cols] = await Promise.all([api('GET', '/api/boards'), api('GET', '/api/sessions'), api('GET', '/api/columns')]);
  setColumns(cols);
  state.boards = boards;
  state.sessions = sessions;
  if (state.route.name === 'task') {
    try {
      state.task = await api('GET', `/api/tasks/${state.route.id}`);
    } catch {
      state.task = null;
      location.hash = '#/';
      return;
    }
    if (state.task.board_id !== state.boardId) selectBoard(state.task.board_id); // Back to board returns to this task's board
  }
  if (!boards.some((b) => b.id === state.boardId)) selectBoard(boards[0].id);
  state.tasks = await api('GET', `/api/tasks?board=${state.boardId}`);
  render();
}

function parseRoute() {
  const m = /^#\/task\/(\d+)$/.exec(location.hash);
  state.route = m ? { name: 'task', id: Number(m[1]) } : { name: 'board' };
  state.task = null;
  load();
}

let loadTimer;
let pending = false;
function loadSoon() {
  clearTimeout(loadTimer);
  loadTimer = setTimeout(() => {
    if (isEditing()) pending = true;
    else load().catch(() => {});
  }, 120);
}

function isEditing() {
  const a = document.activeElement;
  return !!a && $app.contains(a) && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && a.type === 'text'));
}

// ---------- board ----------

const sessionKey = (s) => s.resume_session_id || s.host_session_id || s.name;
const sessionMatches = (t, key) => !!t.session && [t.session.name, t.session.host_session_id, t.session.resume_session_id].includes(key);

function cardHtml(t) {
  const waiting = t.waiting_for_you;
  const sub = t.subtask_progress.total ? `${t.subtask_progress.done} of ${t.subtask_progress.total} subtasks done` : '';
  const files = t.media_count ? `${t.media_count} file${t.media_count > 1 ? 's' : ''}` : '';
  let line = '';
  if (waiting) line = t.summary || `${t.stage_label} finished. Ready for your approval.`;
  else if (t.gate === 'changes_requested' && t.stage !== 'backlog') line = `Sent back: ${t.feedback}`;
  else if (t.last_activity) line = t.last_activity.text;
  const meta = [t.session ? t.session.name : 'No session', sub, files, ago(t.updated_at)].filter(Boolean).join(', ');
  const cl = t.checklist_progress;
  const bar = cl.total
    ? `<span class="bar"><i><b style="width:${Math.round((cl.done / cl.total) * 100)}%"></b></i><span>${cl.done}/${cl.total}</span></span>`
    : '';
  const marks = t.stage === 'backlog' ? '' : `<span class="marks">${GATED.map((g) => ICON[markKind(t, g)]).join('')}</span>`;
  const actions = waiting
    ? `<div class="actions"><button class="btn primary block" data-action="approve" data-id="${t.id}">Approve ${esc(t.stage_label.toLowerCase())}</button>${
        t.session?.open_url ? `<a class="btn outline block" href="${esc(t.session.open_url)}">Open session</a>` : ''
      }</div>`
    : '';
  return `<article class="card${waiting ? ' waiting' : ''}" draggable="true" data-card="${t.id}">
    <button class="body" data-action="open" data-id="${t.id}">
      <span class="title">${esc(t.title)}</span>
      <span class="chips">${turnPill(t)}${t.auto_run ? '<span class="chip">Auto-run</span>' : ''}</span>
      ${waitChip(t)}
      ${reviewHtml(t)}
      ${usageChip(t)}
      ${bar}
      ${line ? `<span class="sub">${renderInlineMarkdown(line)}</span>` : ''}
      <span class="sub">${esc(meta)}</span>
      ${marks}
    </button>${actions}</article>`;
}

function boardHtml() {
  const needs = state.tasks.filter((t) => t.waiting_for_you).length;
  let tasks = state.tasks;
  if (state.needs) tasks = tasks.filter((t) => t.waiting_for_you);
  if (state.session) tasks = tasks.filter((t) => sessionMatches(t, state.session));
  const current = state.sessions.find((s) => sessionKey(s) === state.session);
  const options = state.sessions
    .map((s) => `<option value="${esc(sessionKey(s))}"${sessionKey(s) === state.session ? ' selected' : ''}>${esc(s.name || sessionKey(s))}${s.waiting ? ` (${s.waiting} waiting)` : ''}</option>`)
    .join('');
  const banner = current
    ? `<div class="banner"><span>Showing tasks of <b>${esc(current.name)}</b>.</span>${
        current.host_session_id ? `<a class="btn outline small" href="claude://claude.ai/epitaxy/${esc(current.host_session_id)}">Open session</a>` : ''
      }${current.resume_session_id ? `<code>claude --resume ${esc(current.resume_session_id)}</code><button class="btn outline small" data-action="copy" data-text="claude --resume ${esc(current.resume_session_id)}">Copy command</button>` : ''}</div>`
    : '';
  const cols = STAGES.map(([id, label], i) => {
    const list = tasks.filter((t) => t.stage === id);
    const movable = i > 0 && i < STAGES.length - 1;
    return `<section class="col" data-stage="${id}" aria-label="${label}"><h3${movable ? ` class="movable" draggable="true" data-colhead="${id}" title="Drag to reorder"` : ''}><span>${label}</span><span class="count">${list.length}</span></h3><div class="stack">${list.map(cardHtml).join('')}</div></section>`;
  }).join('');
  const legend = `<div class="legend"><span>${ICON.you} You approved</span><span>${ICON.auto} Auto-approved</span><span>${ICON.agent} Agent approved</span><span>${ICON.wait} Waiting for you</span><span>${ICON.none} Not reached</span><span class="turn you">${TURN_ICON.you}Your turn</span><span class="turn claude">${TURN_ICON.claude}Claude's turn</span></div>`;
  return `<header class="topbar"><label class="boardpick"><span class="sr">Board</span><select data-change="filter-board" aria-label="Board">${state.boards.map((b) => `<option value="${b.id}"${b.id === state.boardId ? ' selected' : ''}>${esc(b.name)}${b.id !== state.boardId && b.waiting ? ` (${b.waiting} waiting)` : ''}</option>`).join('')}</select></label>
    <button class="btn outline" data-action="manage-boards">Boards</button>
    <button class="needs-btn" data-action="toggle-needs" aria-pressed="${state.needs}">Needs you: ${needs}</button>
    <label class="field">Session <select data-change="filter-session"><option value="">All sessions</option>${options}</select></label>
    <button class="btn outline" data-action="rename-columns">Columns</button>
    <button class="btn primary" data-action="new-task">New task</button></header>
    ${banner}${legend}
    <nav class="jump" aria-label="Jump to column">${STAGES.map(([id, label]) => `<button type="button" data-action="jump" data-stage="${id}">${esc(label)} <b>${tasks.filter((t) => t.stage === id).length}</b></button>`).join('')}</nav>
    ${state.tasks.length ? '' : `<p class="empty">No tasks on this board yet. Create one, or ask Claude to with create_task (board: "${esc(currentBoard()?.name ?? '')}").</p>`}
    <main class="board">${cols}</main>`;
}

// ---------- task page ----------

function itemsHtml(list, kind) {
  return list
    .map(
      (i) => `<div class="item"><label><input type="checkbox" data-change="item" data-item="${i.id}"${i.done ? ' checked' : ''}><span class="${i.done ? 'done' : ''}">${esc(i.text)}</span></label><button class="icon-btn" aria-label="Remove" data-action="remove-item" data-item="${i.id}">×</button></div>`,
    )
    .join('');
}

const addRow = (kind, placeholder) =>
  `<div class="addrow"><input type="text" data-add="${kind}" placeholder="${placeholder}" aria-label="${placeholder}"><button class="btn outline" data-action="add-${kind}">Add</button></div>`;

function mediaHtml(t) {
  const figs = t.media
    .map((m) => {
      let body;
      if (m.kind === 'image') body = `<a href="${m.url}" target="_blank" rel="noopener"><img src="${m.url}" alt="${esc(m.caption || m.filename)}"></a>`;
      else if (m.kind === 'video') body = `<video controls preload="metadata" src="${m.url}"></video>`;
      else if (m.kind === 'audio') body = `<audio controls preload="metadata" src="${m.url}"></audio>`;
      else body = `<p style="margin:16px 12px"><a href="${m.url}" target="_blank" rel="noopener">Open ${esc(m.filename)}</a></p>`;
      return `<figure>${body}<figcaption><span title="${esc(m.filename)}">${esc(m.caption || m.filename)}</span><button class="icon-btn" aria-label="Remove ${esc(m.filename)}" data-action="remove-media" data-media="${m.id}">×</button></figcaption></figure>`;
    })
    .join('');
  return `<div class="media">${figs}</div>
    <div class="drop" data-drop tabindex="0" role="button" data-action="pick-file">Drop images, video or audio here, or click to choose.</div>
    <input type="file" id="file" multiple hidden>`;
}

function sessionCardHtml(t) {
  const s = t.session;
  const others = state.sessions.filter((x) => !s || sessionKey(x) !== (s.resume_session_id || s.host_session_id || s.name));
  const opts = others.map((x, i) => `<option value="${state.sessions.indexOf(x)}">${esc(x.name || sessionKey(x))}</option>`).join('');
  return `<section class="panel"><h2>Claude session</h2>
    ${
      s
        ? `<div>${esc(s.name)}</div>
           ${s.resume_command ? `<div class="cmd"><code>${esc(s.resume_command)}</code></div>` : ''}
           <div class="row2">${s.open_url ? `<a class="btn primary" href="${esc(s.open_url)}">Open session</a>` : ''}${
             s.resume_command ? `<button class="btn outline" data-action="copy" data-text="${esc(s.resume_command)}">Copy command</button>` : ''
           }</div>
           <button class="link" data-action="session-tasks" style="text-align:left">See its tasks</button>`
        : '<p class="note">No session linked yet. Claude links it with claim_task.</p>'
    }
    <hr style="border:0;border-top:1px solid var(--line);width:100%">
    <label class="row2" style="justify-content:space-between"><span class="note">${s ? 'Other session' : 'Known sessions'}</span>
      <select data-field-select="swap"><option value="">Choose a session</option>${opts}</select></label>
    <button class="btn outline" data-action="swap">${s ? 'Swap session' : 'Link session'}</button>
    <details><summary>Enter a session by hand</summary><div class="stack">
      <input type="text" data-manual="name" placeholder="Session name" aria-label="Session name">
      <input type="text" data-manual="host_session_id" placeholder="local_… (optional, for Open session)" aria-label="Host session id">
      <input type="text" data-manual="resume_session_id" placeholder="Resume id (optional)" aria-label="Resume session id">
      <button class="btn outline" data-action="manual-session">Save session</button></div></details>
    <p class="note">The change is logged in Activity.</p></section>`;
}

const WAITING_BUTTONS = (t) => `<div class="btns">${t.session?.open_url ? `<a class="btn warn" href="${esc(t.session.open_url)}">Open session</a>` : ''}
  <button class="btn warn" data-action="send-back">Send back</button>
  <button class="btn primary" data-action="approve" data-id="${t.id}">Approve ${esc(t.stage_label.toLowerCase())}</button></div>`;

// The request that is waiting for the user carries the decision, so the buttons sit next to what is being approved.
function pendingEntryHtml(t, body) {
  return `<li class="claude pending" id="pending-approval"><div class="pending-label">Waiting for your approval</div>
    <div class="md">${body}</div>${reviewHtml(t, true)}${WAITING_BUTTONS(t)}</li>`;
}

function activityHtml(t) {
  const waiting = !t.parent_id && t.waiting_for_you;
  const pending = pendingIndex(t.activity, waiting);
  const fallback = waiting && pending < 0 ? pendingEntryHtml(t, `<p>${esc(t.stage_label)} finished. Waiting for approval.</p>`) : '';
  const entries = t.activity
    .map((a, i) =>
      i === pending
        ? pendingEntryHtml(t, renderMarkdown(a.text))
        : `<li class="${esc(a.actor)}"><div class="who"><b>${esc(WHO[a.actor] || a.actor)}</b>${a.session_name && a.actor === 'claude' ? ` (${esc(a.session_name)})` : ''}, ${esc(ago(a.at))}</div><div class="md">${renderMarkdown(a.text)}</div></li>`,
    )
    .join('');
  return `<section><h2>Activity</h2>
    <div class="addrow"><input type="text" data-add="note" placeholder="Add a note" aria-label="Add a note"><button class="btn outline" data-action="add-note">Add</button></div>
    <ul class="log">${fallback}${entries}</ul></section>`;
}

function taskHtml(t) {
  const isSub = !!t.parent_id;
  const idx = STAGES.findIndex(([id]) => id === t.stage);
  const header = `<header class="topbar">
    <button class="link" data-action="back">${isSub ? 'Back to task' : 'Back to board'}</button>
    <span class="note">Task ${t.id} · ${esc(t.board)}</span>${turnPill(t)}${waitChip(t)}${!isSub && t.waiting_for_you ? '<button class="link" data-action="jump-pending">Go to approval</button>' : ''}<span style="margin-right:auto"></span>
    ${
      isSub
        ? ''
        : `<label class="field">Board <select data-change="board">${state.boards.map((b) => `<option value="${b.id}"${b.id === t.board_id ? ' selected' : ''}>${esc(b.name)}</option>`).join('')}</select></label>
           <label class="row"><input type="checkbox" data-change="auto"${t.auto_run ? ' checked' : ''}> Auto-run, skip my approvals</label>
           <label class="field">Stage <select data-change="stage">${STAGES.map(([id, l]) => `<option value="${id}"${id === t.stage ? ' selected' : ''}>${l}</option>`).join('')}</select></label>`
    }</header>`;

  const track = isSub
    ? ''
    : `<div class="stagebar">${STAGES.map(([id, label]) => {
        const gated = GATED.includes(id);
        const k = gated ? markKind(t, id) : 'none';
        const cls = id === t.stage ? (t.waiting_for_you ? 'wait' : 'now') : STAGES.findIndex(([x]) => x === id) < idx ? 'past' : '';
        return `<div class="${cls}"><b>${label}</b><small>${gated && k !== 'none' ? ICON[k] + MARK_TEXT[k] : gated ? ICON.none : ''}</small></div>`;
      }).join('')}</div>`;

  const crumb = t.parent ? `<a class="crumb" href="#/task/${t.parent.id}">← ${esc(t.parent.title)}</a>` : '';
  const side = `<aside class="side">
    ${isSub ? '' : sessionCardHtml(t)}
    ${isSub ? '' : usageHtml(t)}
    <section><div class="head" style="display:flex;justify-content:space-between"><h2>Checklist</h2><span class="note">${t.checklist_progress.done}/${t.checklist_progress.total}</span></div>${itemsHtml(t.checklist, 'checklist')}${addRow('checklist', 'Add a step')}</section>
    ${
      isSub
        ? ''
        : `<section><h2>Subtasks</h2>${t.subtasks
            .map(
              (s) => `<div class="sub-row"><select data-change="sub-status" data-sub="${s.id}" aria-label="Status of ${esc(s.title)}">${['todo', 'doing', 'done'].map((x) => `<option value="${x}"${x === s.status ? ' selected' : ''}>${{ todo: 'To do', doing: 'Doing', done: 'Done' }[x]}</option>`).join('')}</select><a href="#/task/${s.id}">${esc(s.title)}</a><button class="icon-btn" aria-label="Remove ${esc(s.title)}" data-action="remove-sub" data-sub="${s.id}">×</button></div>`,
            )
            .join('')}${addRow('subtask', 'Add a subtask')}</section>`
    }</aside>`;

  return `${header}${track}<div class="wrap"><div class="main">
    <div>${crumb}${fieldHtml('title', 'Title', 'Title', t.title, false)}</div>
    <section class="sec"><h2>Problem</h2>${fieldHtml('problem', 'Problem', 'What is wrong, and why it matters', t.problem, true)}</section>
    <section class="sec"><h2>Solution</h2>${fieldHtml('solution', 'Solution', 'What will change', t.solution, true)}</section>
    <section class="sec"><h2>Acceptance criteria</h2>${itemsHtml(t.criteria, 'criteria')}${addRow('criteria', 'Add a criterion')}</section>
    <section class="sec"><h2>Testing</h2>${fieldHtml('testing', 'Testing', 'How we will know it works', t.testing, true)}</section>
    <section class="sec"><h2>Media</h2>${mediaHtml(t)}</section>
    <div class="sec">${activityHtml(t)}</div>
    <div class="footer-actions"><button class="btn warn small" data-action="delete-task">Delete ${isSub ? 'subtask' : 'task'}</button></div>
  </div>${side}</div>`;
}

// ---------- render ----------

function render() {
  if (isEditing()) return void (pending = true);
  pending = false;
  const scroll = window.scrollY;
  const boardScroll = document.querySelector('.board')?.scrollLeft ?? 0;
  $app.innerHTML = state.route.name === 'board' ? boardHtml() : state.task ? taskHtml(state.task) : '';
  document.title = state.route.name === 'task' && state.task ? `${state.task.title} · sigshift` : 'sigshift';
  document.querySelectorAll('textarea').forEach(fit);
  const board = document.querySelector('.board');
  if (board) board.scrollLeft = boardScroll;
  markCurrentColumn();
  window.scrollTo(0, scroll);
}

// On a phone one column fills the screen; keep the jump strip's highlight on the column in view.
function markCurrentColumn() {
  const board = document.querySelector('.board');
  if (!board) return;
  const cols = [...board.querySelectorAll('.col')];
  const left = board.scrollLeft + parseFloat(getComputedStyle(board).paddingLeft) + 8; // a snapped column sits at the padding edge
  let current = cols[0];
  for (const c of cols) if (c.offsetLeft - board.offsetLeft <= left) current = c;
  document.querySelectorAll('.jump button').forEach((b) => {
    const on = b.dataset.stage === current?.dataset.stage;
    b.toggleAttribute('aria-current', on);
    if (on) b.scrollIntoView({ inline: 'nearest', block: 'nearest' });
  });
}
document.addEventListener('scroll', (e) => e.target.classList?.contains('board') && markCurrentColumn(), true);

// Shows the formatted text; the editor opens on focus and saving happens on focusout.
function fieldHtml(field, label, placeholder, value, multiline) {
  const attrs = `data-field="${field}" data-orig="${esc(value)}" aria-label="${label}" hidden`;
  const editor = multiline
    ? `<textarea class="plain" ${attrs} placeholder="${esc(placeholder)}">${esc(value)}</textarea>`
    : `<input type="text" class="title-input plain" ${attrs} value="${esc(value)}">`;
  return `<div class="fld"><div class="view ${multiline ? 'md' : 'title-view'}" tabindex="0" role="button" aria-label="Edit ${label}" data-placeholder="${esc(placeholder)}">${fieldViewHtml(field, value)}</div>${editor}</div>`;
}

function fit(el) {
  el.style.height = 'auto';
  el.style.height = Math.max(el.scrollHeight + 2, 44) + 'px';
}

// ---------- events ----------

const taskId = () => state.route.id;
const post = (path, body = {}) => act(() => api('POST', `/api/tasks/${taskId()}/${path}`, body));

async function approve(id) {
  await act(() => api('POST', `/api/tasks/${id}/approve`, {}), 'Approved');
}

const actions = {
  open: (el) => (location.hash = `#/task/${el.dataset.id}`),
  back: () => (location.hash = state.task?.parent ? `#/task/${state.task.parent.id}` : '#/'),
  approve: (el) => approve(Number(el.dataset.id)),
  'jump-pending': () => document.getElementById('pending-approval')?.scrollIntoView({ behavior: 'smooth', block: 'center' }),
  'toggle-needs': () => ((state.needs = !state.needs), render()),
  copy: (el) => copyText(el.dataset.text),
  'session-tasks': () => {
    const s = state.task.session;
    state.session = s.resume_session_id || s.host_session_id || s.name;
    location.hash = '#/';
  },
  'new-task': async () => {
    const title = await ask({ title: 'New task', label: 'Title', confirm: 'Create' });
    if (!title) return;
    const t = await act(() => api('POST', '/api/tasks', { title, board: state.boardId }));
    if (t) location.hash = `#/task/${t.id}`;
  },
  jump: (el) => document.querySelector(`.col[data-stage="${el.dataset.stage}"]`)?.scrollIntoView({ behavior: 'smooth', inline: 'start', block: 'nearest' }),
  'manage-boards': () => boardsDialog(),
  'rename-columns': async () => {
    const names = await columnsDialog();
    if (names) await act(() => api('PUT', '/api/columns', names));
  },
  'send-back': async () => {
    const note = await ask({ title: `Send ${state.task.stage_label} back`, label: 'What should Claude fix?', multiline: true, confirm: 'Send back' });
    if (note) await post('send-back', { note });
  },
  swap: async () => {
    const i = document.querySelector('[data-field-select=swap]').value;
    if (i === '') return toast('Choose a session first.', true);
    const s = state.sessions[Number(i)];
    await post('session', { name: s.name, host_session_id: s.host_session_id, resume_session_id: s.resume_session_id });
  },
  'manual-session': async () => {
    const v = (k) => document.querySelector(`[data-manual=${k}]`).value.trim() || null;
    await post('session', { name: v('name'), host_session_id: v('host_session_id'), resume_session_id: v('resume_session_id') });
  },
  'add-criteria': () => addItem('criteria'),
  'add-checklist': () => addItem('checklist'),
  'add-subtask': () => addSubtask(),
  'add-note': () => addNote(),
  'remove-item': (el) => act(() => api('PATCH', `/api/tasks/${taskId()}`, { remove_items: [Number(el.dataset.item)] })),
  'remove-sub': async (el) => {
    if (await confirmDialog('Remove this subtask?', 'Remove')) await act(() => api('DELETE', `/api/tasks/${el.dataset.sub}`));
  },
  'remove-media': async (el) => {
    if (await confirmDialog('Remove this file?', 'Remove')) await act(() => api('DELETE', `/api/media/${el.dataset.media}`));
  },
  'delete-task': async () => {
    const t = state.task;
    if (!(await confirmDialog(`Delete "${t.title}"? This cannot be undone.`, 'Delete'))) return;
    const ok = await act(() => api('DELETE', `/api/tasks/${t.id}`));
    if (ok) location.hash = t.parent ? `#/task/${t.parent.id}` : '#/';
  },
  'pick-file': () => document.getElementById('file').click(),
};

async function addItem(kind) {
  const input = document.querySelector(`[data-add=${kind}]`);
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  await act(() => api('PATCH', `/api/tasks/${taskId()}`, { [kind === 'criteria' ? 'add_criteria' : 'add_checklist']: [text] }));
}

async function addSubtask() {
  const input = document.querySelector('[data-add=subtask]');
  const title = input.value.trim();
  if (!title) return;
  input.value = '';
  await act(() => api('POST', '/api/tasks', { title, parent_id: taskId() }));
}

async function addNote() {
  const input = document.querySelector('[data-add=note]');
  const text = input.value.trim();
  if (!text) return;
  input.value = '';
  await post('note', { text });
}

async function upload(files) {
  for (const f of files) {
    await act(
      async () => {
        const res = await fetch(`/api/tasks/${taskId()}/media?filename=${encodeURIComponent(f.name)}`, {
          method: 'POST',
          headers: { 'content-type': f.type || 'application/octet-stream' },
          body: f,
        });
        if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error || 'Upload failed');
      },
      `Attached ${f.name}`,
    );
  }
}

document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-action]');
  if (!el || !$app.contains(el)) return;
  e.preventDefault();
  actions[el.dataset.action]?.(el);
});

document.addEventListener('change', async (e) => {
  const el = e.target;
  const kind = el.dataset?.change;
  if (!kind) {
    if (el.id === 'file') upload([...el.files]);
    return;
  }
  if (kind === 'filter-session') return ((state.session = el.value), render());
  if (kind === 'item') return void act(() => api('PATCH', `/api/tasks/${taskId()}`, { set_items: [{ id: Number(el.dataset.item), done: el.checked }] }));
  if (kind === 'auto') return void post('auto', { on: el.checked });
  if (kind === 'stage') return void post('move', { stage: el.value });
  if (kind === 'board') {
    const to = Number(el.value);
    const moved = await act(() => api('PATCH', `/api/tasks/${taskId()}`, { board: to }), `Moved to ${el.selectedOptions[0].textContent}`);
    if (moved) selectBoard(to); // Back to board shows the board the task is on now
    return;
  }
  if (kind === 'filter-board') return (selectBoard(Number(el.value)), load());
  if (kind === 'sub-status') return void act(() => api('PATCH', `/api/tasks/${el.dataset.sub}`, { status: el.value }));
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  const kind = e.target.dataset?.add;
  if (kind) {
    e.preventDefault();
    ({ criteria: () => addItem('criteria'), checklist: () => addItem('checklist'), subtask: addSubtask, note: addNote })[kind]?.();
  } else if (e.target.dataset?.field === 'title') {
    e.target.blur();
  } else if (e.target.dataset?.action === 'pick-file') {
    document.getElementById('file').click();
  }
});

document.addEventListener('focusin', (e) => {
  const view = e.target;
  if (!view.classList?.contains('view')) return;
  const editor = view.nextElementSibling;
  view.hidden = true;
  editor.hidden = false;
  editor.focus();
  if (editor.tagName === 'TEXTAREA') fit(editor);
});

document.addEventListener('focusout', async (e) => {
  const el = e.target;
  if (el.dataset?.field) {
    const view = el.previousElementSibling;
    const shown = el.dataset.field === 'title' && !el.value.trim() ? el.dataset.orig : el.value;
    view.innerHTML = fieldViewHtml(el.dataset.field, shown);
    el.hidden = true;
    view.hidden = false;
  }
  if (el.dataset?.field && el.value !== el.dataset.orig) {
    const value = el.dataset.field === 'title' ? el.value.trim() : el.value;
    if (el.dataset.field === 'title' && !value) {
      el.value = el.dataset.orig;
    } else {
      el.dataset.orig = value;
      await act(() => api('PATCH', `/api/tasks/${taskId()}`, { [el.dataset.field]: value }));
    }
  }
  setTimeout(() => pending && !isEditing() && load().catch(() => {}), 80);
});

document.addEventListener('input', (e) => e.target.tagName === 'TEXTAREA' && fit(e.target));

// drag and drop: cards between columns, and files onto the media area
let dragId = null;
let dragCol = null;

// Where a dragged column would land: before or after the column under the pointer, never outside the pinned ends.
function columnDrop(e) {
  const col = e.target.closest?.('.col');
  if (!dragCol || !col || col.dataset.stage === dragCol) return null;
  const r = col.getBoundingClientRect();
  const after = e.clientX >= r.left + r.width / 2;
  const order = columns.order.filter((id) => id !== dragCol);
  let at = order.indexOf(col.dataset.stage) + (after ? 1 : 0);
  at = Math.min(Math.max(at, 1), order.length - 1);
  order.splice(at, 0, dragCol);
  return { col, after, order };
}

document.addEventListener('dragstart', (e) => {
  const head = e.target.closest?.('[data-colhead]');
  if (head) {
    dragCol = head.dataset.colhead;
    head.closest('.col').classList.add('col-dragging');
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', dragCol);
    return;
  }
  const card = e.target.closest?.('[data-card]');
  if (!card) return;
  dragId = Number(card.dataset.card);
  card.classList.add('dragging');
  e.dataTransfer.effectAllowed = 'move';
  e.dataTransfer.setData('text/plain', String(dragId));
});
document.addEventListener('dragend', () => {
  dragId = null;
  dragCol = null;
  document.querySelectorAll('.dragging, .over, .col-dragging, .drop-before, .drop-after').forEach((n) => n.classList.remove('dragging', 'over', 'col-dragging', 'drop-before', 'drop-after'));
});
document.addEventListener('dragover', (e) => {
  if (dragCol) {
    const d = columnDrop(e);
    document.querySelectorAll('.drop-before, .drop-after').forEach((n) => n.classList.remove('drop-before', 'drop-after'));
    if (d) {
      e.preventDefault();
      if (d.order.join() !== columns.order.join()) d.col.classList.add(d.after ? 'drop-after' : 'drop-before');
    }
    return;
  }
  const col = e.target.closest?.('.col');
  const drop = e.target.closest?.('[data-drop]');
  if (dragId && col) {
    e.preventDefault();
    document.querySelectorAll('.col.over').forEach((n) => n !== col && n.classList.remove('over'));
    col.classList.add('over');
  } else if (drop && e.dataTransfer?.types?.includes('Files')) {
    e.preventDefault();
    drop.classList.add('over');
  }
});
document.addEventListener('dragleave', (e) => {
  e.target.closest?.('[data-drop]')?.classList.remove('over');
});
document.addEventListener('drop', async (e) => {
  if (dragCol) {
    const d = columnDrop(e);
    dragCol = null;
    if (d && d.order.join() !== columns.order.join()) {
      e.preventDefault();
      await act(() => api('PUT', '/api/columns', { order: d.order }));
    }
    return;
  }
  const col = e.target.closest?.('.col');
  const drop = e.target.closest?.('[data-drop]');
  if (dragId && col) {
    e.preventDefault();
    const id = dragId;
    const cards = [...col.querySelectorAll('[data-card]')].filter((c) => Number(c.dataset.card) !== id);
    const before = cards.find((c) => {
      const r = c.getBoundingClientRect();
      return e.clientY < r.top + r.height / 2;
    });
    col.classList.remove('over');
    await act(() => api('POST', `/api/tasks/${id}/move`, { stage: col.dataset.stage, before_id: before ? Number(before.dataset.card) : null }));
  } else if (drop) {
    e.preventDefault();
    drop.classList.remove('over');
    await upload([...e.dataTransfer.files]);
  }
});
window.addEventListener('dragover', (e) => e.dataTransfer?.types?.includes('Files') && e.preventDefault());
window.addEventListener('drop', (e) => e.dataTransfer?.types?.includes('Files') && e.preventDefault());

window.addEventListener('hashchange', parseRoute);

const events = new EventSource('/api/events');
events.onmessage = loadSoon;
events.onerror = () => {};
events.onopen = loadSoon;

setInterval(() => !isEditing() && state.route.name === 'board' && render(), 60000); // refresh "x min ago"

parseRoute();
