import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { request } from 'node:http';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { buildServer } from '../src/server.ts';

let base = '';
let port = 0;
let close: () => Promise<void>;

before(async () => {
  const dir = mkdtempSync(join(tmpdir(), 'kanban-http-'));
  const { server } = buildServer(dir, 'http://localhost:0');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
  base = `http://127.0.0.1:${port}`;
  close = () => new Promise((r) => server.close(() => r()));
});
after(() => close());

const json = (path: string, method = 'GET', body?: unknown) =>
  fetch(base + path, { method, headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });

async function mcpClient() {
  const client = new Client({ name: 'test', version: '1' });
  await client.connect(new StreamableHTTPClientTransport(new URL(base + '/mcp')));
  return client;
}

async function call(client: Client, name: string, args: Record<string, unknown>) {
  const r: any = await client.callTool({ name, arguments: args });
  const text = r.content[0].text as string;
  return { isError: !!r.isError, text, data: r.isError ? null : JSON.parse(text) };
}

const SESSION = { session_name: 'Build task page', host_session_id: 'local_aaaa1111', resume_session_id: 'a41c7e52-0d1b-4c8e-9f27-5b60e8d3c914' };

test('guard: foreign Host and foreign Origin are refused', async () => {
  const host = await new Promise<number>((resolve) => {
    const r = request({ host: '127.0.0.1', port, path: '/api/tasks', headers: { host: 'evil.example.com' } }, (res) => resolve(res.statusCode!));
    r.end();
  });
  assert.equal(host, 403);
  const origin = await fetch(base + '/api/tasks/1/approve', { method: 'POST', headers: { 'content-type': 'application/json', origin: 'https://evil.example.com' }, body: '{}' });
  assert.equal(origin.status, 403);
  const text = await fetch(base + '/api/tasks', { method: 'POST', headers: { 'content-type': 'text/plain' }, body: '{"title":"x"}' });
  assert.equal(text.status, 400);
});

test('MCP: tools are listed and the full gate loop works end to end', async () => {
  const client = await mcpClient();
  const instructions = client.getInstructions() ?? '';
  for (const tool of ['list_boards', 'list_tasks', 'create_task', 'claim_task', 'request_approval', 'wait_for_approval', 'advance_stage']) {
    assert.ok(instructions.includes(tool), `instructions mention ${tool}`);
  }
  assert.match(instructions, /no task\. Create the task first/);
  assert.match(instructions, /call it again straight away/);
  assert.match(instructions, /do not end your turn/i);
  const names = (await client.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(names, ['advance_stage', 'attach_media', 'claim_task', 'create_task', 'get_task', 'list_boards', 'list_tasks', 'log_progress', 'request_approval', 'update_task', 'wait_for_approval']);
  assert.ok(!names.some((n) => /approve$/.test(n) || n === 'send_back'), 'Claude must have no approve tool');

  const created = await call(client, 'create_task', { title: 'Gate loop', problem: 'p', checklist: ['a'] });
  const id = created.data.id;
  assert.equal(created.data.stage, 'backlog');
  assert.match(created.data.next_action, /claim_task/);

  const claimed = await call(client, 'claim_task', { task_id: id, ...SESSION });
  assert.equal(claimed.data.stage, 'design');
  assert.equal(claimed.data.session.open_url, 'claude://claude.ai/epitaxy/local_aaaa1111');

  const other = await call(client, 'claim_task', { task_id: id, session_name: 'Other', resume_session_id: 'c93f1b08-7a46-4e2d-b1f5-28d7a09e6c43' });
  assert.equal(other.isError, true);
  assert.match(other.text, /Build task page/);

  await call(client, 'log_progress', { task_id: id, text: 'Plan drafted' });
  const asked = await call(client, 'request_approval', { task_id: id, summary: 'Plan is ready' });
  assert.equal(asked.data.gate, 'awaiting_approval');

  // Mario clicks Approve 300 ms after Claude starts waiting
  setTimeout(() => void json(`/api/tasks/${id}/approve`, 'POST', {}), 300);
  const t0 = Date.now();
  const waited = await call(client, 'wait_for_approval', { task_id: id, timeout_seconds: 20 });
  assert.equal(waited.data.timed_out, false);
  assert.ok(Date.now() - t0 < 5000, 'woke up promptly');
  assert.equal(waited.data.task.stage, 'build');
  assert.match(waited.data.task.next_action, /Build work/);
  assert.equal(waited.data.task.marks.design, 'you');

  // send back carries the note to Claude
  await call(client, 'request_approval', { task_id: id, summary: 'Built' });
  setTimeout(() => void json(`/api/tasks/${id}/send-back`, 'POST', { note: 'Add the empty state' }), 200);
  const back = await call(client, 'wait_for_approval', { task_id: id, timeout_seconds: 20 });
  assert.equal(back.data.task.gate, 'changes_requested');
  assert.match(back.data.task.next_action, /Add the empty state/);

  // timeout path
  await call(client, 'request_approval', { task_id: id });
  const slow = await call(client, 'wait_for_approval', { task_id: id, timeout_seconds: 1 });
  assert.equal(slow.data.timed_out, true);

  const bad = await call(client, 'advance_stage', { task_id: id });
  assert.equal(bad.isError, true);
  await client.close();
});

test('REST: Mario creates, edits, moves and toggles auto-run; the board lists it', async () => {
  const c = await (await json('/api/tasks', 'POST', { title: 'From the UI', criteria: ['c'] })).json();
  assert.equal(c.stage, 'backlog');
  await json(`/api/tasks/${c.id}`, 'PATCH', { solution: 'S' });
  const moved = await (await json(`/api/tasks/${c.id}/move`, 'POST', { stage: 'evals' })).json();
  assert.deepEqual(moved.marks, { design: 'you', build: 'you' });
  const auto = await (await json(`/api/tasks/${c.id}/auto`, 'POST', { on: true })).json();
  assert.equal(auto.auto_run, true);
  const list = await (await json('/api/tasks')).json();
  assert.ok(list.some((t: any) => t.id === c.id && t.stage === 'evals'));
  assert.equal((await json(`/api/tasks/${c.id}/send-back`, 'POST', { note: '' })).status, 400); // note required
  assert.equal((await json(`/api/tasks/${c.id}/send-back`, 'POST', { note: 'x' })).status, 409); // not waiting
  const missing = await json('/api/tasks/99999');
  assert.equal(missing.status, 404);
});

test('media: raw upload, served back with range support', async () => {
  const c = await (await json('/api/tasks', 'POST', { title: 'Media' })).json();
  const bytes = Buffer.from('0123456789');
  const up = await fetch(`${base}/api/tasks/${c.id}/media?filename=clip.mp4&caption=demo`, { method: 'POST', headers: { 'content-type': 'video/mp4' }, body: bytes });
  assert.equal(up.status, 201);
  const { media_id, task } = await up.json();
  assert.equal(task.media[0].kind, 'video');
  const full = await fetch(`${base}/media/${media_id}`);
  assert.equal(Buffer.from(await full.arrayBuffer()).toString(), '0123456789');
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  const part = await fetch(`${base}/media/${media_id}`, { headers: { range: 'bytes=2-4' } });
  assert.equal(part.status, 206);
  assert.equal(Buffer.from(await part.arrayBuffer()).toString(), '234');
  // scripts never run inline
  const html = await (await fetch(`${base}/api/tasks/${c.id}/media?filename=x.html`, { method: 'POST', headers: { 'content-type': 'text/html' }, body: '<script>1</script>' })).json();
  const served = await fetch(`${base}/media/${html.media_id}`);
  assert.equal(served.headers.get('content-type'), 'application/octet-stream');
});

test('MCP attach_media by base64', async () => {
  const client = await mcpClient();
  const t = await call(client, 'create_task', { title: 'Shot' });
  const r = await call(client, 'attach_media', { task_id: t.data.id, filename: 'a.png', mime: 'image/png', base64: Buffer.from('png').toString('base64'), caption: 'proof' });
  assert.equal(r.data.media.kind, 'image');
  await client.close();
});

test('boards: REST manages them and MCP places tasks by board name', async () => {
  const json = { 'content-type': 'application/json' };
  const made = await fetch(base + '/api/boards', { method: 'POST', headers: json, body: JSON.stringify({ name: 'Bugfix' }) });
  assert.equal(made.status, 201);
  const board = await made.json();
  assert.equal((await fetch(base + '/api/boards', { method: 'POST', headers: json, body: JSON.stringify({ name: 'bugfix' }) })).status, 409);

  const client = await mcpClient();
  const boards = await call(client, 'list_boards', {});
  assert.deepEqual(boards.data.map((b: any) => b.name), ['Default', 'Bugfix']);

  const t = await call(client, 'create_task', { title: 'Fix redirect', board: 'bugfix' });
  assert.equal(t.data.board, 'Bugfix');
  const bad = await call(client, 'create_task', { title: 'x', board: 'Nope' });
  assert.equal(bad.isError, true);
  assert.match(bad.text, /Default, Bugfix/);

  const onBoard = await call(client, 'list_tasks', { board: 'Bugfix' });
  assert.deepEqual(onBoard.data.map((x: any) => x.title), ['Fix redirect']);
  const viaRest = await (await fetch(`${base}/api/tasks?board=${board.id}`)).json();
  assert.equal(viaRest.length, 1);

  assert.equal((await fetch(`${base}/api/boards/${board.id}`, { method: 'DELETE' })).status, 409); // not empty
  await fetch(`${base}/api/tasks/${t.data.id}`, { method: 'DELETE' });
  assert.equal((await fetch(`${base}/api/boards/${board.id}`, { method: 'DELETE' })).status, 200);
  assert.equal((await fetch(`${base}/api/boards/${board.id}`, { method: 'PATCH', headers: json, body: '{"name":"x"}' })).status, 404);
});
