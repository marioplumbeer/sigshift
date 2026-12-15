import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { openDb } from '../src/db.ts';
import { Kanban, KanbanError } from '../src/service.ts';
import { marksForMove, nextAction, sendBackTarget, turn } from '../src/machine.ts';

function fresh() {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-'));
  return new Kanban(openDb(join(dir, 'k.db')), dir);
}

const A = { name: 'Build task page', host_session_id: 'local_aaaaaaaa-1111', resume_session_id: 'a41c7e52-0d1b-4c8e-9f27-5b60e8d3c914' };
const B = { name: 'Docker and storage', host_session_id: 'local_bbbbbbbb-2222', resume_session_id: 'c93f1b08-7a46-4e2d-b1f5-28d7a09e6c43' };

function throwsCode(fn: () => unknown, code: string) {
  assert.throws(fn, (e) => e instanceof KanbanError && e.code === code);
}

test('machine: marks and send-back targets', () => {
  assert.deepEqual(marksForMove('build', 'review'), { mark: ['build', 'evals'], clear: [] });
  assert.deepEqual(marksForMove('evals', 'build'), { mark: [], clear: ['build', 'evals', 'review', 'postdeploy'] });
  assert.equal(sendBackTarget('design'), 'design');
  assert.equal(sendBackTarget('review'), 'build');
  assert.match(nextAction({ stage: 'backlog', gate: 'working', auto_run: false, feedback: '' }), /claim_task/);
});

test('machine: whose turn it is', () => {
  assert.equal(turn('backlog', 'working'), 'none');
  assert.equal(turn('design', 'working'), 'claude');
  assert.equal(turn('design', 'awaiting_approval'), 'you');
  assert.equal(turn('build', 'changes_requested'), 'claude');
  assert.equal(turn('deploy', 'working'), 'claude');
  assert.equal(turn('done', 'working'), 'none');
});

test('turn follows the task through the gate loop', () => {
  const k = fresh();
  const t = k.createTask({ title: 'T' }, 'claude');
  assert.equal(t.turn, 'none');
  assert.equal(k.claim(t.id, A, {}, 'claude').turn, 'claude');
  assert.equal(k.requestApproval(t.id, '', 'claude').turn, 'you');
  assert.equal(k.sendBack(t.id, 'fix it').turn, 'claude');
  assert.equal(k.requestApproval(t.id, '', 'claude').turn, 'you');
  assert.equal(k.approve(t.id, 'you').turn, 'claude');
});

test('full happy path: claim, ask, approve through to done', () => {
  const k = fresh();
  const t = k.createTask({ title: 'Task', checklist: ['one', 'two'] }, 'claude');
  assert.equal(t.stage, 'backlog');
  assert.equal(k.claim(t.id, A, {}, 'claude').stage, 'design');

  for (const stage of ['design', 'build', 'evals', 'review']) {
    const asked = k.requestApproval(t.id, 'ready', 'claude');
    assert.equal(asked.stage, stage);
    assert.equal(asked.gate, 'awaiting_approval');
    assert.equal(asked.waiting_for_you, true);
    const approved = k.approve(t.id, 'you');
    assert.equal(approved.marks[stage], 'you');
  }
  let v = k.view(t.id);
  assert.equal(v.stage, 'deploy');
  throwsCode(() => k.requestApproval(t.id, '', 'claude'), 'invalid');
  v = k.advanceStage(t.id, 'claude');
  assert.equal(v.stage, 'postdeploy');
  k.requestApproval(t.id, 'smoke ok', 'claude');
  v = k.approve(t.id, 'you');
  assert.equal(v.stage, 'done');
  assert.match(v.next_action, /Done/);
});

test('claude cannot approve or send back: only the human methods move a gate', () => {
  const k = fresh();
  const t = k.createTask({ title: 'Task' }, 'claude');
  k.claim(t.id, A, {}, 'claude');
  throwsCode(() => k.approve(t.id, 'you'), 'conflict');
  k.requestApproval(t.id, '', 'claude');
  // update_task has no way to change stage or gate
  const v = k.updateTask(t.id, { problem: 'p' } as any, 'claude');
  assert.equal(v.gate, 'awaiting_approval');
  assert.equal(v.stage, 'design');
});

test('send back needs a note, returns it in next_action, and clears later marks', () => {
  const k = fresh();
  const t = k.createTask({ title: 'Task' }, 'claude');
  k.claim(t.id, A, {}, 'claude');
  k.requestApproval(t.id, '', 'claude');
  k.approve(t.id, 'you'); // design -> build
  k.requestApproval(t.id, '', 'claude');
  k.approve(t.id, 'you'); // build -> evals
  k.requestApproval(t.id, 'evals ok', 'claude');
  throwsCode(() => k.sendBack(t.id, '   '), 'invalid');
  const v = k.sendBack(t.id, 'Cover the empty state');
  assert.equal(v.stage, 'build');
  assert.equal(v.gate, 'changes_requested');
  assert.deepEqual(v.marks, { design: 'you' });
  assert.match(v.next_action, /Cover the empty state/);
  assert.equal(k.requestApproval(t.id, 'fixed', 'claude').gate, 'awaiting_approval');
});

test('auto-run approves at once, and turning it on releases a waiting gate', () => {
  const k = fresh();
  const t = k.createTask({ title: 'Auto', auto_run: true }, 'claude');
  k.claim(t.id, A, {}, 'claude');
  const v = k.requestApproval(t.id, '', 'claude');
  assert.equal(v.stage, 'build');
  assert.equal(v.marks.design, 'auto');

  const u = k.createTask({ title: 'Later' }, 'claude');
  k.claim(u.id, A, {}, 'claude');
  k.requestApproval(u.id, '', 'claude');
  const released = k.setAuto(u.id, true);
  assert.equal(released.stage, 'build');
  assert.equal(released.marks.design, 'auto');
});

test('sessions: claim refuses another owner unless swap, and swaps are logged', () => {
  const k = fresh();
  const t = k.createTask({ title: 'Task' }, 'claude');
  k.claim(t.id, A, {}, 'claude');
  assert.equal(k.claim(t.id, A, {}, 'claude').session?.name, A.name); // same session is fine
  throwsCode(() => k.claim(t.id, B, {}, 'claude'), 'conflict');
  try {
    k.claim(t.id, B, {}, 'claude');
  } catch (e) {
    assert.match((e as Error).message, /Build task page/);
    assert.match((e as Error).message, /swap: true/);
  }
  const v = k.claim(t.id, B, { swap: true }, 'claude');
  assert.equal(v.session?.name, B.name);
  assert.equal(v.session?.open_url, 'claude://claude.ai/epitaxy/local_bbbbbbbb-2222');
  assert.equal(v.session?.resume_command, `claude --resume ${B.resume_session_id}`);
  assert.ok(v.activity.some((a) => /changed from "Build task page" to "Docker and storage"/.test(a.text)));
  // Mario swaps from the UI without moving the stage
  const w = k.swapSession(t.id, A, 'you');
  assert.equal(w.session?.name, A.name);
  assert.equal(w.stage, 'design');
});

test('session ids are validated so a copied command cannot carry shell text', () => {
  const k = fresh();
  const t = k.createTask({ title: 'Task' }, 'claude');
  throwsCode(() => k.claim(t.id, { name: 'x', resume_session_id: 'a; rm -rf ~' }, {}, 'claude'), 'invalid');
  throwsCode(() => k.claim(t.id, { name: 'x', host_session_id: 'not-local' }, {}, 'claude'), 'invalid');
});

test('drag: forward marks skipped gates as you, backward clears them, order is kept', () => {
  const k = fresh();
  const a = k.createTask({ title: 'A' }, 'claude');
  const b = k.createTask({ title: 'B' }, 'claude');
  const moved = k.move(a.id, 'review');
  assert.deepEqual(moved.marks, { design: 'you', build: 'you', evals: 'you' });
  assert.equal(moved.gate, 'working');
  const back = k.move(a.id, 'build');
  assert.deepEqual(back.marks, { design: 'you' });
  k.move(a.id, 'design');
  k.move(b.id, 'design');
  k.move(b.id, 'design', a.id); // B before A
  assert.deepEqual(k.list({ stage: 'design' }).map((t) => t.title), ['B', 'A']);
  throwsCode(() => k.move(a.id, 'nowhere'), 'invalid');
});

test('subtasks: full tasks inside the parent, no gates, counted on the parent', () => {
  const k = fresh();
  const p = k.createTask({ title: 'Parent' }, 'claude');
  const s1 = k.createTask({ title: 'Sub 1', parent_id: p.id }, 'claude');
  k.createTask({ title: 'Sub 2', parent_id: p.id }, 'claude');
  throwsCode(() => k.createTask({ title: 'nested', parent_id: s1.id }, 'claude'), 'invalid');
  throwsCode(() => k.requestApproval(s1.id, '', 'claude'), 'invalid');
  k.updateTask(s1.id, { status: 'done' }, 'claude');
  assert.equal(k.list().length, 1); // subtasks get no board cards
  assert.deepEqual(k.summary(p.id).subtask_progress, { done: 1, total: 2 });
  assert.equal(k.view(p.id).subtasks.length, 2);
  throwsCode(() => k.updateTask(p.id, { status: 'done' }, 'claude'), 'invalid');
});

test('items, progress log and the parent log', () => {
  const k = fresh();
  const t = k.createTask({ title: 'T', criteria: ['c1'], checklist: ['x', 'y'] }, 'claude');
  const item = t.checklist[0]!;
  const v = k.updateTask(t.id, { set_items: [{ id: item.id, done: true }], add_criteria: ['c2'] }, 'claude', 'S');
  assert.equal(v.checklist[0]!.done, true);
  assert.equal(v.criteria.length, 2);
  assert.deepEqual(k.summary(t.id).checklist_progress, { done: 1, total: 2 });
  const w = k.logProgress(t.id, 'Halfway there', 'claude', 'S');
  assert.equal(w.activity[0]!.text, 'Halfway there');
  assert.equal(w.activity[0]!.session_name, 'S');
});

test('media is stored, listed with a kind, and removed with the task', () => {
  const k = fresh();
  const t = k.createTask({ title: 'T' }, 'claude');
  const { media_id, task } = k.addMedia(t.id, { filename: 'a/b.png', mime: 'image/png', data: Buffer.from('png') }, 'claude');
  assert.equal(task.media[0]!.kind, 'image');
  assert.equal(task.media[0]!.filename, 'a_b.png');
  assert.ok(k.mediaFile(media_id).path.endsWith(String(media_id)));
  k.deleteTask(t.id);
  throwsCode(() => k.mediaFile(media_id), 'not_found');
});

test('wait_for_approval: returns at once when not waiting, wakes on approve, times out otherwise', async () => {
  const k = fresh();
  const t = k.createTask({ title: 'T' }, 'claude');
  k.claim(t.id, A, {}, 'claude');
  assert.equal((await k.waitForApproval(t.id, 50)).timed_out, false); // not waiting

  k.requestApproval(t.id, '', 'claude');
  const timedOut = await k.waitForApproval(t.id, 30);
  assert.equal(timedOut.timed_out, true);

  const pending = k.waitForApproval(t.id, 5000);
  setTimeout(() => k.approve(t.id, 'you'), 20);
  const res = await pending;
  assert.equal(res.timed_out, false);
  assert.equal(res.task.stage, 'build');
  assert.equal(res.task.gate, 'working');
});

test('wait_for_approval wakes on send back too', async () => {
  const k = fresh();
  const t = k.createTask({ title: 'T' }, 'claude');
  k.claim(t.id, A, {}, 'claude');
  k.requestApproval(t.id, '', 'claude');
  const pending = k.waitForApproval(t.id, 5000);
  setTimeout(() => k.sendBack(t.id, 'nope'), 20);
  const res = await pending;
  assert.equal(res.task.gate, 'changes_requested');
});

test('data survives reopening the database', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-'));
  const k1 = new Kanban(openDb(join(dir, 'k.db')), dir);
  const t = k1.createTask({ title: 'Persist me', problem: 'p' }, 'claude');
  k1.claim(t.id, A, {}, 'claude');
  k1.requestApproval(t.id, '', 'claude');
  const k2 = new Kanban(openDb(join(dir, 'k.db')), dir);
  const v = k2.view(t.id);
  assert.equal(v.title, 'Persist me');
  assert.equal(v.gate, 'awaiting_approval');
  assert.equal(v.session?.name, A.name);
});

test('columns: rename, reset, validation, persistence, and Claude sees the names', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-'));
  const path = join(dir, 'k.db');
  const k = new Kanban(openDb(path), dir);
  assert.equal(k.columns().labels.design, 'Design');

  k.setColumns({ labels: { design: 'Plan', postdeploy: 'Smoke test' } });
  const t = k.createTask({ title: 'x' }, 'you');
  k.claim(t.id, A, {}, 'claude');
  const v = k.view(t.id);
  assert.equal(v.stage_label, 'Plan');
  assert.match(v.next_action, /Plan/);
  assert.equal(k.columns().labels.build, 'Build');

  throwsCode(() => k.setColumns({ labels: { build: 'plan' } }), 'invalid'); // duplicate, case-insensitive
  throwsCode(() => k.setColumns({ labels: { nope: 'X' } }), 'invalid');
  throwsCode(() => k.setColumns({ labels: { build: 5 } }), 'invalid');
  assert.equal(k.columns().labels.build, 'Build'); // a refused change changes nothing

  const again = new Kanban(openDb(path), dir); // survives restart
  assert.equal(again.columns().labels.design, 'Plan');
  assert.equal(again.columns().labels.postdeploy, 'Smoke test');

  again.setColumns({ labels: { design: '', postdeploy: '' } }); // empty = default
  assert.deepEqual(again.columns().labels, again.columns().defaults);
});

test('column order: validation, persistence, and the flow follows it', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-'));
  const path = join(dir, 'k.db');
  const k = new Kanban(openDb(path), dir);
  const order = ['backlog', 'build', 'design', 'evals', 'review', 'deploy', 'postdeploy', 'done'];

  throwsCode(() => k.setColumns({ order: ['design', 'backlog', 'build', 'evals', 'review', 'deploy', 'postdeploy', 'done'] }), 'invalid'); // backlog not first
  throwsCode(() => k.setColumns({ order: ['backlog', 'design', 'build', 'evals', 'review', 'deploy', 'done', 'postdeploy'] }), 'invalid'); // done not last
  throwsCode(() => k.setColumns({ order: ['backlog', 'design', 'design', 'evals', 'review', 'deploy', 'postdeploy', 'done'] }), 'invalid');
  throwsCode(() => k.setColumns({ order: ['backlog', 'design', 'done'] }), 'invalid');
  assert.deepEqual(k.columns().order, k.columns().default_order);

  k.setColumns({ order });
  const t = k.createTask({ title: 'x' }, 'you');
  k.claim(t.id, A, {}, 'claude');
  assert.equal(k.view(t.id).stage, 'build'); // first column after Backlog
  k.requestApproval(t.id, 'done', 'claude');
  k.approve(t.id, 'you');
  assert.equal(k.view(t.id).stage, 'design'); // next column to the right
  k.requestApproval(t.id, 'done', 'claude');
  k.sendBack(t.id, 'redo it');
  assert.equal(k.view(t.id).stage, 'design'); // Design is sent back to itself

  assert.equal(new Kanban(openDb(path), dir).columns().order.join(), order.join()); // survives restart
  k.setColumns({ order: [...k.columns().default_order] });
  assert.equal(k.columns().order.join(), k.columns().default_order.join());
});

test('machine: send back and marks follow a custom order', () => {
  const buildFirst = ['backlog', 'build', 'evals', 'design', 'review', 'deploy', 'postdeploy', 'done'] as const;
  assert.equal(sendBackTarget('review', buildFirst), 'build'); // Build comes earlier
  assert.equal(sendBackTarget('design', buildFirst), 'design');
  const buildLater = ['backlog', 'design', 'review', 'build', 'evals', 'deploy', 'postdeploy', 'done'] as const;
  assert.equal(sendBackTarget('review', buildLater), 'review'); // Build is later, so the stage repeats itself
  assert.deepEqual(marksForMove('design', 'build', buildLater), { mark: ['design', 'review'], clear: [] });
  assert.deepEqual(marksForMove('evals', 'review', buildLater), { mark: [], clear: ['build', 'evals', 'review', 'postdeploy'] });
  assert.match(nextAction({ stage: 'deploy', gate: 'working', auto_run: false, feedback: '' }, undefined, buildLater), /move to Post-deploy/);
});

test('boards: default board, create, name rules, task placement, filtering, subtasks follow', () => {
  const k = fresh();
  assert.deepEqual(k.boards().map((b) => b.name), ['Default']);
  const bugs = k.createBoard('Bugfix');
  const feat = k.createBoard('Features');
  throwsCode(() => k.createBoard('bugfix'), 'conflict'); // names are unique, ignoring case
  throwsCode(() => k.createBoard('  '), 'invalid');

  const a = k.createTask({ title: 'no board named' }, 'claude');
  assert.equal(a.board, 'Default');
  const b = k.createTask({ title: 'crash on save', board: 'bugfix' }, 'claude'); // by name, any case
  assert.equal(b.board, 'Bugfix');
  assert.match(b.activity[0]!.text, /Bugfix/);
  const c = k.createTask({ title: 'dark mode', board: feat.id }, 'you'); // by id
  assert.equal(c.board, 'Features');
  throwsCode(() => k.createTask({ title: 'x', board: 'Nope' }, 'claude'), 'not_found');
  try {
    k.createTask({ title: 'x', board: 'Nope' }, 'claude');
  } catch (e) {
    assert.match((e as Error).message, /Default, Bugfix, Features/); // the error lists the boards
  }

  assert.deepEqual(k.list({ board: 'Bugfix' }).map((t) => t.title), ['crash on save']);
  assert.deepEqual(k.list({ board: String(feat.id) }).map((t) => t.title), ['dark mode']);
  assert.equal(k.list().length, 3);

  const sub = k.createTask({ title: 'repro', parent_id: b.id }, 'claude');
  assert.equal(sub.board, 'Bugfix'); // a subtask is on its parent's board
  throwsCode(() => k.createTask({ title: 'y', parent_id: b.id, board: 'Features' }, 'claude'), 'invalid');
  throwsCode(() => k.updateTask(sub.id, { board: 'Features' }, 'claude'), 'invalid');

  k.updateTask(b.id, { board: 'Features' }, 'claude'); // moving a task moves its subtasks
  assert.equal(k.view(b.id).board, 'Features');
  assert.equal(k.view(sub.id).board, 'Features');
  assert.match(k.view(b.id).activity[0]!.text, /Moved from Bugfix to Features/);
  assert.deepEqual(k.boards().map((x) => [x.name, x.tasks]), [['Default', 1], ['Bugfix', 0], ['Features', 2]]);
  assert.equal(bugs.tasks, 0);
});

test('boards: rename and delete rules, waiting counts', () => {
  const k = fresh();
  const one = k.createBoard('One');
  const t = k.createTask({ title: 't', board: 'One' }, 'claude');
  k.claim(t.id, A, {}, 'claude');
  k.requestApproval(t.id, 'ready', 'claude');
  assert.equal(k.boards().find((b) => b.name === 'One')!.waiting, 1);
  assert.equal(k.boards().find((b) => b.name === 'Default')!.waiting, 0);

  assert.equal(k.renameBoard(one.id, 'Uno').name, 'Uno');
  throwsCode(() => k.renameBoard(one.id, 'default'), 'conflict');
  throwsCode(() => k.deleteBoard(one.id), 'conflict'); // still has a task
  k.deleteTask(t.id);
  k.deleteBoard(one.id);
  assert.deepEqual(k.boards().map((b) => b.name), ['Default']);
  throwsCode(() => k.deleteBoard(1), 'conflict'); // the only board stays
});

test('boards: a database with tasks and no boards gets a Default board holding them', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-'));
  const path = join(dir, 'k.db');
  const raw = new DatabaseSync(path);
  raw.exec(`CREATE TABLE tasks (id INTEGER PRIMARY KEY AUTOINCREMENT, parent_id INTEGER, title TEXT NOT NULL, problem TEXT NOT NULL DEFAULT '', solution TEXT NOT NULL DEFAULT '', testing TEXT NOT NULL DEFAULT '', stage TEXT NOT NULL DEFAULT 'backlog', gate TEXT NOT NULL DEFAULT 'working', status TEXT NOT NULL DEFAULT 'todo', auto_run INTEGER NOT NULL DEFAULT 0, feedback TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', session_name TEXT, host_session_id TEXT, resume_session_id TEXT, position REAL NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)`);
  raw.prepare(`INSERT INTO tasks (title, created_at, updated_at) VALUES ('old task', 'x', 'x')`).run();
  raw.close();
  const k = new Kanban(openDb(path), dir);
  assert.deepEqual(k.boards().map((b) => [b.name, b.tasks]), [['Default', 1]]);
  assert.equal(k.list()[0]!.board, 'Default');
});

test('wait timer: waiting_since and listening follow the approval wait', async () => {
  const k = fresh();
  k.listenGraceMs = 60;
  const t = k.createTask({ title: 'Timer' }, 'claude');
  k.claim(t.id, A, {}, 'claude');

  // Not waiting for approval: no timer, nobody listening.
  assert.equal(k.view(t.id).waiting_since, null);
  assert.equal(k.view(t.id).waiting_ms, null);
  assert.equal(k.view(t.id).listening, false);

  // Approval requested: the timer starts, but nobody is waiting on it yet.
  const before = Date.now();
  k.requestApproval(t.id, 'done', 'claude');
  const asked = k.view(t.id);
  assert.ok(asked.waiting_since && Date.parse(asked.waiting_since) >= before - 1000);
  assert.ok(asked.waiting_ms! >= 0 && asked.waiting_ms! < 5000);
  assert.equal(asked.listening, false);

  // A held wait_for_approval makes the agent listening.
  const pending = k.waitForApproval(t.id, 5000);
  assert.equal(k.view(t.id).listening, true);

  // The timer keeps its start across polls: a later request does not reset it.
  await new Promise((r) => setTimeout(r, 30));
  assert.ok(k.view(t.id).waiting_ms! >= 25);
  const since = k.view(t.id).waiting_since;

  // Approval ends the wait and the timer.
  k.approve(t.id, 'you');
  assert.equal((await pending).timed_out, false);
  const after = k.view(t.id);
  assert.equal(after.waiting_since, null);
  assert.equal(after.listening, false);
  assert.ok(since);

  // A wait that times out still counts as listening for the grace between polls, then stops.
  const t2 = k.createTask({ title: 'Timer 2' }, 'claude');
  k.claim(t2.id, B, {}, 'claude');
  k.requestApproval(t2.id, 'done', 'claude');
  assert.equal((await k.waitForApproval(t2.id, 20)).timed_out, true);
  assert.equal(k.view(t2.id).listening, true);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(k.view(t2.id).listening, false);
  assert.ok(k.view(t2.id).waiting_ms! >= 100);

  // A new request after a send-back starts a fresh timer.
  k.sendBack(t2.id, 'again');
  k.requestApproval(t2.id, 'redone', 'claude');
  assert.ok(k.view(t2.id).waiting_ms! < 100);
});

test('advance_stage follows the column order, not a fixed next stage', () => {
  const k = fresh();
  k.setColumns({ order: ['backlog', 'design', 'build', 'deploy', 'evals', 'review', 'postdeploy', 'done'] });
  const t = k.createTask({ title: 'Order' }, 'claude');
  k.claim(t.id, A, {}, 'claude');
  for (const stage of ['design', 'build']) {
    k.requestApproval(t.id, '', 'claude');
    k.approve(t.id, 'you');
    assert.ok(stage);
  }
  assert.equal(k.view(t.id).stage, 'deploy');
  const moved = k.advanceStage(t.id, 'claude');
  assert.equal(moved.stage, 'evals');
  assert.equal(moved.gate, 'working');
  assert.match(k.view(t.id).next_action, /request_approval/);

  // Default order: Deploy is followed by Post-deploy.
  const k2 = fresh();
  const t2 = k2.createTask({ title: 'Default order' }, 'claude');
  k2.claim(t2.id, A, {}, 'claude');
  for (let i = 0; i < 4; i++) {
    k2.requestApproval(t2.id, '', 'claude');
    k2.approve(t2.id, 'you');
  }
  assert.equal(k2.view(t2.id).stage, 'deploy');
  assert.equal(k2.advanceStage(t2.id, 'claude').stage, 'postdeploy');
});

// ---------- agent review ----------

const REQ = { name: 'Requester', host_session_id: 'local_aaaaaaaa-1111', resume_session_id: 'a41c7e52-0d1b-4c8e-9f27-5b60e8d3c914' };
const REV = { name: 'Reviewer 1', host_session_id: 'local_bbbbbbbb-2222', resume_session_id: 'c93f1b08-7a46-4e2d-b1f5-28d7a09e6c43' };

function waitingTask(k: Kanban, board?: string) {
  const t = k.createTask({ title: 'Reviewed work', ...(board ? { board } : {}) }, 'claude');
  k.claim(t.id, REQ, {}, 'claude');
  k.requestApproval(t.id, 'done, tests pass', 'claude');
  return t.id;
}

test('review: the board setting defaults to always and can be changed without a restart', () => {
  const k = fresh();
  const board = k.boards()[0]!;
  assert.equal(board.review_mode, 'always');
  assert.equal(k.setBoardReviewMode(board.id, 'when_escalated').review_mode, 'when_escalated');
  throwsCode(() => k.setBoardReviewMode(board.id, 'sometimes'), 'invalid');
  assert.equal(k.boards()[0]!.review_mode, 'when_escalated');
});

test('review: a reviewer must give a real session id and a known token', () => {
  const k = fresh();
  throwsCode(() => k.registerReviewer({ name: 'R' }), 'invalid');
  throwsCode(() => k.registerReviewer({ name: '', host_session_id: REV.host_session_id }), 'invalid');
  throwsCode(() => k.registerReviewer({ name: 'R', host_session_id: 'nope' }), 'invalid');
  throwsCode(() => k.listPendingReviews('not-a-token'), 'forbidden');
  const { reviewer_token } = k.registerReviewer(REV);
  assert.match(reviewer_token, /^[0-9a-f]{48}$/);
  assert.deepEqual(k.listPendingReviews(reviewer_token), []);
});

test('review: the agent that asked can never review, by resume id, host id or name', () => {
  const k = fresh();
  const id = waitingTask(k);
  const cases = [
    { name: 'Someone else', resume_session_id: REQ.resume_session_id },
    { name: 'Someone else', host_session_id: REQ.host_session_id },
    { name: 'requester', resume_session_id: REV.resume_session_id },
  ];
  for (const c of cases) {
    const { reviewer_token } = k.registerReviewer(c);
    assert.deepEqual(k.listPendingReviews(reviewer_token), []);
    throwsCode(() => k.getReviewContext(reviewer_token, id), 'forbidden');
    const request_id = k.view(id).review!.request_id!;
    throwsCode(() => k.submitReview(reviewer_token, { task_id: id, request_id, verdict: 'approve', reasons: 'ok' }), 'forbidden');
  }
  assert.equal(k.view(id).gate, 'awaiting_approval');
});

test('review: on an always board a verdict is only shown, and Mario still decides', () => {
  const k = fresh();
  const id = waitingTask(k);
  const { reviewer_token } = k.registerReviewer(REV);
  const [pending] = k.listPendingReviews(reviewer_token);
  assert.equal(pending!.task_id, id);
  assert.equal(pending!.reviewers_decide, false);
  const ctx = k.getReviewContext(reviewer_token, id);
  assert.equal(ctx.your_verdict_decides, false);
  assert.match(ctx.how_to_review, /Judge the work, not the summary/);

  const res = k.submitReview(reviewer_token, { task_id: id, request_id: pending!.request_id, verdict: 'approve', reasons: 'ran the tests' });
  assert.equal(res.effect, 'advisory');
  const t = k.view(id);
  assert.equal(t.stage, 'design');
  assert.equal(t.gate, 'awaiting_approval');
  assert.deepEqual(t.review!.reviews.map((r) => [r.reviewer, r.verdict, r.effect]), [['Reviewer 1', 'approve', 'advisory']]);
  throwsCode(() => k.submitReview(reviewer_token, { task_id: id, request_id: pending!.request_id, verdict: 'deny', reasons: 'again' }), 'conflict');

  k.approve(id, 'you');
  assert.equal(k.view(id).stage, 'build');
  assert.equal(k.view(id).review, null);
});

test('review: when reviewers decide, approve moves the task and is marked as an agent decision', () => {
  const k = fresh();
  k.setBoardReviewMode(k.boards()[0]!.id, 'when_escalated');
  const id = waitingTask(k);
  const { reviewer_token } = k.registerReviewer(REV);
  const request_id = k.listPendingReviews(reviewer_token)[0]!.request_id;
  const res = k.submitReview(reviewer_token, { task_id: id, request_id, verdict: 'approve', reasons: 'criteria met, verified' });
  assert.equal(res.effect, 'applied');
  const t = k.view(id);
  assert.equal(t.stage, 'build');
  assert.equal(t.marks.design, 'agent');
  assert.equal(t.activity[0]!.actor, 'agent');
  assert.match(t.activity[0]!.text, /Reviewer "Reviewer 1" approved Design/);
  assert.equal(t.waiting_since, null);
});

test('review: deny sends the stage back with the reasons, and a fresh request gets a fresh id', () => {
  const k = fresh();
  k.setBoardReviewMode(k.boards()[0]!.id, 'when_escalated');
  const id = waitingTask(k);
  const { reviewer_token } = k.registerReviewer(REV);
  const first = k.listPendingReviews(reviewer_token)[0]!.request_id;
  const res = k.submitReview(reviewer_token, { task_id: id, request_id: first, verdict: 'deny', reasons: 'criterion 2 has no test' });
  assert.equal(res.effect, 'applied');
  let t = k.view(id);
  assert.equal(t.gate, 'changes_requested');
  assert.equal(t.feedback, 'criterion 2 has no test');

  k.requestApproval(id, 'fixed', 'claude');
  const second = k.view(id).review!.request_id!;
  assert.notEqual(second, first);
  // A verdict written for the old request is refused.
  const other = k.registerReviewer({ name: 'Reviewer 2', host_session_id: 'local_cccccccc-3333' });
  throwsCode(() => k.submitReview(other.reviewer_token, { task_id: id, request_id: first, verdict: 'approve', reasons: 'late' }), 'conflict');
  t = k.view(id);
  assert.equal(t.gate, 'awaiting_approval');
});

test('review: escalate leaves the task waiting, shows the reason and tells the requester', () => {
  const k = fresh();
  k.setBoardReviewMode(k.boards()[0]!.id, 'when_escalated');
  const id = waitingTask(k);
  const { reviewer_token } = k.registerReviewer(REV);
  const request_id = k.listPendingReviews(reviewer_token)[0]!.request_id;
  const res = k.submitReview(reviewer_token, { task_id: id, request_id, verdict: 'escalate', reasons: 'touches access control' });
  assert.equal(res.effect, 'escalated');
  const t = k.view(id);
  assert.equal(t.gate, 'awaiting_approval');
  assert.equal(t.review!.escalated_reason, 'touches access control');
  assert.match(t.next_action, /escalated this to him: touches access control/);
  assert.equal(k.listPendingReviews(reviewer_token)[0]!.escalated, true);
  k.approve(id, 'you');
  assert.equal(k.view(id).stage, 'build');
});

test('review: the fourth deny of one stage goes to Mario instead of sending it back again', () => {
  const k = fresh();
  k.setBoardReviewMode(k.boards()[0]!.id, 'when_escalated');
  const id = waitingTask(k);
  for (let i = 1; i <= 3; i++) {
    const rev = k.registerReviewer({ name: `Reviewer ${i}`, host_session_id: `local_dddddddd-${i}` });
    const request_id = k.view(id).review!.request_id!;
    assert.equal(k.submitReview(rev.reviewer_token, { task_id: id, request_id, verdict: 'deny', reasons: `problem ${i}` }).effect, 'applied');
    k.requestApproval(id, 'redone', 'claude');
  }
  const rev = k.registerReviewer({ name: 'Reviewer 4', host_session_id: 'local_dddddddd-4' });
  const ctx = k.getReviewContext(rev.reviewer_token, id);
  assert.equal(ctx.agent_denials_so_far, 3);
  assert.equal(ctx.denials_before_escalation, 0);
  const res = k.submitReview(rev.reviewer_token, { task_id: id, request_id: ctx.request.request_id, verdict: 'deny', reasons: 'still wrong' });
  assert.equal(res.effect, 'escalated');
  assert.equal(res.verdict, 'escalate');
  const t = k.view(id);
  assert.equal(t.gate, 'awaiting_approval');
  assert.match(t.review!.escalated_reason!, /sent Design back 3 times/);
});

test('review: the setting is read on every verdict, so a change applies at once', () => {
  const k = fresh();
  const board = k.boards()[0]!;
  const id = waitingTask(k);
  const { reviewer_token } = k.registerReviewer(REV);
  const request_id = k.listPendingReviews(reviewer_token)[0]!.request_id;
  k.setBoardReviewMode(board.id, 'when_escalated');
  assert.equal(k.submitReview(reviewer_token, { task_id: id, request_id, verdict: 'approve', reasons: 'ok' }).effect, 'applied');
  assert.equal(k.view(id).stage, 'build');
});

test('review: reasons and a valid verdict are required, and a task that is not waiting has nothing to review', () => {
  const k = fresh();
  const id = waitingTask(k);
  const { reviewer_token } = k.registerReviewer(REV);
  const request_id = k.listPendingReviews(reviewer_token)[0]!.request_id;
  throwsCode(() => k.submitReview(reviewer_token, { task_id: id, request_id, verdict: 'approve', reasons: '  ' }), 'invalid');
  throwsCode(() => k.submitReview(reviewer_token, { task_id: id, request_id, verdict: 'maybe', reasons: 'x' }), 'invalid');
  k.approve(id, 'you');
  throwsCode(() => k.getReviewContext(reviewer_token, id), 'conflict');
  throwsCode(() => k.submitReview(reviewer_token, { task_id: id, request_id, verdict: 'approve', reasons: 'x' }), 'conflict');
});

test('review: a task that was already waiting before requests were recorded can still be reviewed', () => {
  const k = fresh();
  const id = waitingTask(k);
  k.db.prepare('DELETE FROM approval_requests').run();
  const { reviewer_token } = k.registerReviewer(REV);
  const [p] = k.listPendingReviews(reviewer_token);
  assert.equal(p!.task_id, id);
});

// ---------- token usage ----------


function transcript(root: string, id: string, lines: Array<{ at: string; model: string; msg: string; out: number }>) {
  mkdirSync(join(root, '-proj'), { recursive: true });
  const text = lines
    .map((l) => JSON.stringify({ type: 'assistant', timestamp: l.at, uuid: `u-${l.msg}-${l.at}`, message: { id: l.msg, model: l.model, usage: { input_tokens: 2, output_tokens: l.out, cache_read_input_tokens: 100, cache_creation_input_tokens: 10 } } }))
    .join('\n');
  writeFileSync(join(root, '-proj', `${id}.jsonl`), text + '\n');
}

function withTranscripts() {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-'));
  const root = join(dir, 'transcripts');
  mkdirSync(root);
  return { k: new Kanban(openDb(join(dir, 'k.db')), dir, { transcriptsDir: root }), root };
}

test('usage: none recorded gives null, not zero', () => {
  const k = fresh();
  const t = k.createTask({ title: 'No usage' }, 'claude');
  assert.equal(k.view(t.id).usage, null);
});

test('usage: read from the transcript by model, each model call counted once', () => {
  const { k, root } = withTranscripts();
  const t = k.createTask({ title: 'Costs' }, 'claude');
  k.claim(t.id, A, {}, 'claude');
  const now = Date.now();
  const at = (ms: number) => new Date(now + ms).toISOString();
  transcript(root, A.resume_session_id, [
    { at: at(10), model: 'claude-sonnet-5-5', msg: 'm1', out: 50 },
    { at: at(10), model: 'claude-sonnet-5-5', msg: 'm1', out: 50 }, // same call, second content block
    { at: at(20), model: 'claude-opus-5-5', msg: 'm2', out: 70 },
  ]);
  k.logProgress(t.id, 'did it', 'claude', A.name);
  const u = k.view(t.id).usage!;
  assert.deepEqual(u.by_model.map((r) => [r.model, r.output]), [['claude-opus-5-5', 70], ['claude-sonnet-5-5', 50]]);
  assert.equal(u.output, 120);
  assert.equal(u.total, 120 + 4 + 200 + 20);
});

test('usage: the whole transcript of every linked session counts, and a shared session counts on each task', () => {
  const { k, root } = withTranscripts();
  const t1 = k.createTask({ title: 'First' }, 'claude');
  const t2 = k.createTask({ title: 'Second' }, 'claude');
  k.claim(t1.id, A, {}, 'claude');
  k.claim(t2.id, A, {}, 'claude');
  const t3 = k.createTask({ title: 'Other session' }, 'claude');
  k.claim(t3.id, B, {}, 'claude');
  transcript(root, A.resume_session_id, [
    { at: new Date(Date.now() - 3600_000).toISOString(), model: 'claude-sonnet-5-5', msg: 'before', out: 5 },
    { at: new Date().toISOString(), model: 'claude-sonnet-5-5', msg: 'a', out: 11 },
  ]);
  assert.equal(k.view(t1.id).usage?.output, 16);
  assert.equal(k.view(t2.id).usage?.output, 16);
  assert.equal(k.view(t3.id).usage, null);
});

test('usage: a session without a readable transcript adds nothing', () => {
  const k = fresh();
  const t = k.createTask({ title: 'No transcript' }, 'claude');
  k.claim(t.id, A, {}, 'claude');
  assert.equal(k.view(t.id).usage, null);
});
