import { createServer } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { openDb } from './db.ts';
import { Kanban } from './service.ts';
import { createRouter, guard, readJson, sendError, sendJson } from './http.ts';
import { createMcpServer } from './mcp.ts';
import { UsageReader } from './usage.ts';
import { UsageReport } from './usage-report.ts';
import { ApprovalRequests } from './approvals.ts';
import { ReviewDesk } from './review.ts';

export function buildServer(dataDir: string, publicUrl: string) {
  const db = openDb(`${dataDir}/kanban.db`);
  const requests = new ApprovalRequests(db);
  const transcripts = process.env.CLAUDE_TRANSCRIPTS_DIR;
  const usage = transcripts ? new UsageReport(db, new UsageReader(transcripts)) : null;
  const kanban = new Kanban(db, dataDir, { requests, usage });
  const reviews = new ReviewDesk(db, requests, kanban);
  const route = createRouter(kanban);

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (!guard(req, res)) return;

    if (url.pathname === '/mcp') {
      // Stateless: a fresh MCP server and transport per request. All state lives in SQLite.
      if (req.method !== 'POST') {
        res.writeHead(405, { allow: 'POST' });
        return void res.end();
      }
      try {
        const body = await readJson(req);
        const mcp = createMcpServer(kanban, reviews, publicUrl);
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
        res.on('close', () => {
          void transport.close();
          void mcp.close();
        });
        await mcp.connect(transport);
        await transport.handleRequest(req, res, body);
      } catch (error) {
        if (!res.headersSent) sendError(res, error);
      }
      return;
    }

    if (!(await route(req, res, url))) sendJson(res, 404, { error: 'Not found', code: 'not_found' });
  });

  return { server, kanban };
}

if (import.meta.main) {
  const port = Number(process.env.PORT ?? 7410);
  const host = process.env.HOST ?? '127.0.0.1';
  const dataDir = process.env.DATA_DIR ?? './data';
  const publicUrl = process.env.PUBLIC_URL ?? `http://localhost:${port}`;
  const { server } = buildServer(dataDir, publicUrl);
  server.listen(port, host, () => console.log(`sigshift on http://${host}:${port}  (data: ${dataDir})`));
  const stop = () => server.close(() => process.exit(0));
  process.on('SIGTERM', stop);
  process.on('SIGINT', stop);
}
