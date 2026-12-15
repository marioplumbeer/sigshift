import type { IncomingMessage, ServerResponse } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, sep } from 'node:path';
import { KanbanError, MAX_MEDIA_BYTES } from './service.ts';
import type { Kanban } from './service.ts';

const PUBLIC_DIR = join(import.meta.dirname, '..', 'public');
const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};
const STATUS: Record<string, number> = { not_found: 404, invalid: 400, conflict: 409, forbidden: 403 };

export function sendJson(res: ServerResponse, status: number, body: unknown) {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
  res.end(text);
}

export function sendError(res: ServerResponse, error: unknown) {
  if (error instanceof KanbanError) return sendJson(res, STATUS[error.code] ?? 400, { error: error.message, code: error.code });
  console.error(error);
  sendJson(res, 500, { error: 'Something went wrong on the server.', code: 'internal' });
}

export async function readBody(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new KanbanError('invalid', 'The request body is too large.');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

export async function readJson(req: IncomingMessage): Promise<any> {
  const raw = await readBody(req, 5 * 1024 * 1024);
  if (raw.length === 0) return {};
  try {
    return JSON.parse(raw.toString('utf8'));
  } catch {
    throw new KanbanError('invalid', 'The body is not valid JSON.');
  }
}

function allowedHosts(): RegExp[] {
  const extra = (process.env.ALLOWED_HOSTS ?? '').split(',').map((h) => h.trim()).filter(Boolean);
  return [/^localhost(:\d+)?$/i, /^127\.0\.0\.1(:\d+)?$/, /^\[::1\](:\d+)?$/, ...extra.map((h) => new RegExp(`^${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(:\\d+)?$`, 'i'))];
}
const HOSTS = allowedHosts();

/**
 * There is no login, so the server only answers requests that come from itself.
 * A wrong Host stops DNS rebinding; a foreign Origin stops other websites from
 * clicking Approve through the browser.
 */
export function guard(req: IncomingMessage, res: ServerResponse): boolean {
  const host = req.headers.host ?? '';
  if (!HOSTS.some((r) => r.test(host))) {
    sendJson(res, 403, { error: `Host "${host}" is not allowed. Use localhost.`, code: 'forbidden' });
    return false;
  }
  const origin = req.headers.origin;
  if (origin) {
    let originHost = '';
    try {
      originHost = new URL(origin).host;
    } catch {}
    if (originHost !== host) {
      sendJson(res, 403, { error: 'Cross-site requests are not allowed.', code: 'forbidden' });
      return false;
    }
  }
  return true;
}

function serveFile(res: ServerResponse, path: string, type: string, req: IncomingMessage, download?: string) {
  const size = statSync(path).size;
  const headers: Record<string, string | number> = { 'content-type': type, 'accept-ranges': 'bytes', 'x-content-type-options': 'nosniff' };
  if (download) headers['content-disposition'] = `inline; filename*=UTF-8''${encodeURIComponent(download)}`;
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
  if (range && size > 0) {
    let start = range[1] === '' ? size - Number(range[2]) : Number(range[1]);
    let end = range[1] === '' || range[2] === '' ? size - 1 : Math.min(Number(range[2]), size - 1);
    start = Math.max(0, start);
    if (start > end || start >= size) {
      res.writeHead(416, { 'content-range': `bytes */${size}` });
      return res.end();
    }
    res.writeHead(206, { ...headers, 'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1 });
    return createReadStream(path, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...headers, 'content-length': size });
  createReadStream(path).pipe(res);
}

/** Types that may run script when opened inline are served as a download instead. */
function safeInlineType(mime: string): string {
  return /^(image\/(png|jpe?g|gif|webp|avif)|video\/|audio\/|application\/pdf$|text\/plain$)/i.test(mime) ? mime : 'application/octet-stream';
}

export function createRouter(kanban: Kanban) {
  const clients = new Set<ServerResponse>();
  kanban.events.on('change', (e: { taskId: number }) => {
    for (const c of clients) c.write(`data: ${JSON.stringify(e)}\n\n`);
  });
  setInterval(() => {
    for (const c of clients) c.write(': keep-alive\n\n');
  }, 25000).unref();

  return async function route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (path === '/health') return sendJson(res, 200, { ok: true }), true;

    if (path === '/api/events' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' });
      res.write('retry: 2000\n\n');
      clients.add(res);
      req.on('close', () => clients.delete(res));
      return true;
    }

    const media = /^\/media\/(\d+)$/.exec(path);
    if (media && method === 'GET') {
      try {
        const f = kanban.mediaFile(Number(media[1]));
        if (!existsSync(f.path)) throw new KanbanError('not_found', 'File is missing on disk.');
        serveFile(res, f.path, safeInlineType(f.mime), req, f.filename);
      } catch (e) {
        sendError(res, e);
      }
      return true;
    }

    if (path.startsWith('/api/')) {
      try {
        await api(req, res, url, kanban, method, path);
      } catch (e) {
        sendError(res, e);
      }
      return true;
    }

    if (method === 'GET') {
      const rel = path === '/' ? 'index.html' : path.slice(1);
      const file = normalize(join(PUBLIC_DIR, rel));
      if ((file === PUBLIC_DIR || file.startsWith(PUBLIC_DIR + sep)) && existsSync(file) && statSync(file).isFile()) {
        const headers = { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream', 'cache-control': 'no-cache' };
        res.writeHead(200, headers);
        createReadStream(file).pipe(res);
        return true;
      }
    }
    return false;
  };
}

function jsonOnly(req: IncomingMessage) {
  if (!(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
    throw new KanbanError('invalid', 'Send Content-Type: application/json.');
  }
}

async function api(req: IncomingMessage, res: ServerResponse, url: URL, k: Kanban, method: string, path: string) {
  const q = url.searchParams;
  if (path === '/api/tasks' && method === 'GET') {
    return sendJson(res, 200, k.list({ board: q.get('board') ?? undefined, stage: q.get('stage') ?? undefined, needs_approval: q.get('needs_approval') === '1', session: q.get('session') ?? undefined }));
  }
  if (path === '/api/sessions' && method === 'GET') return sendJson(res, 200, k.sessions());
  if (path === '/api/boards' && method === 'GET') return sendJson(res, 200, k.boards());
  if (path === '/api/boards' && method === 'POST') {
    jsonOnly(req);
    return sendJson(res, 201, k.createBoard((await readJson(req)).name));
  }
  const bm = /^\/api\/boards\/(\d+)$/.exec(path);
  if (bm) {
    if (method === 'PATCH') {
      jsonOnly(req);
      const body = await readJson(req);
      let board;
      if (body.name !== undefined) board = k.renameBoard(Number(bm[1]), body.name);
      if (body.review_mode !== undefined) board = k.setBoardReviewMode(Number(bm[1]), body.review_mode);
      if (!board) throw new KanbanError('invalid', 'Send a name or a review_mode.');
      return sendJson(res, 200, board);
    }
    if (method === 'DELETE') return k.deleteBoard(Number(bm[1])), sendJson(res, 200, { ok: true });
  }
  if (path === '/api/columns' && method === 'GET') return sendJson(res, 200, k.columns());
  if (path === '/api/columns' && method === 'PUT') {
    jsonOnly(req);
    return sendJson(res, 200, k.setColumns(await readJson(req)));
  }
  if (path === '/api/tasks' && method === 'POST') {
    jsonOnly(req);
    return sendJson(res, 201, k.createTask(await readJson(req), 'you'));
  }

  const m = /^\/api\/tasks\/(\d+)(?:\/([a-z-]+))?$/.exec(path);
  if (m) {
    const id = Number(m[1]);
    const action = m[2];
    if (!action && method === 'GET') return sendJson(res, 200, k.view(id));
    if (!action && method === 'DELETE') return k.deleteTask(id), sendJson(res, 200, { ok: true });
    if (!action && method === 'PATCH') {
      jsonOnly(req);
      return sendJson(res, 200, k.updateTask(id, await readJson(req), 'you'));
    }
    if (method === 'POST') {
      if (action === 'media') {
        const mime = (req.headers['content-type'] ?? 'application/octet-stream').split(';')[0]!.trim();
        const data = await readBody(req, MAX_MEDIA_BYTES);
        const out = k.addMedia(id, { filename: q.get('filename') ?? 'file', mime, data, caption: q.get('caption') ?? '' }, 'you');
        return sendJson(res, 201, out);
      }
      jsonOnly(req);
      const body = await readJson(req);
      switch (action) {
        case 'approve':
          return sendJson(res, 200, k.approve(id, 'you'));
        case 'send-back':
          return sendJson(res, 200, k.sendBack(id, body.note));
        case 'move':
          return sendJson(res, 200, k.move(id, body.stage, body.before_id ?? null));
        case 'auto':
          return sendJson(res, 200, k.setAuto(id, !!body.on));
        case 'session':
          return sendJson(res, 200, k.swapSession(id, body, 'you'));
        case 'note':
          return sendJson(res, 200, k.logProgress(id, body.text, 'you'));
      }
    }
  }

  const med = /^\/api\/media\/(\d+)$/.exec(path);
  if (med && method === 'DELETE') return k.deleteMedia(Number(med[1])), sendJson(res, 200, { ok: true });

  throw new KanbanError('not_found', `No route for ${method} ${path}`);
}
