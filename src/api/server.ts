// @ts-nocheck
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// admin.html はソースツリーの src/api/admin.html に置かれる(dist にはコピーされない)。
// cwd/project_root に依存せず、常にこのモジュールからの相対で解決する。
function resolveAdminPath(projectRoot: string): string {
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolve(here, 'admin.html'),                 // dist/src/api/admin.html(将来コピーされた場合)
    resolve(here, '../../../src/api/admin.html'), // dist/src/api/server.js -> <repo>/src/api/admin.html
    resolve(projectRoot, 'src/api/admin.html')    // 後方互換: プロジェクトルート基準
  ];
  return candidates.find((candidate) => existsSync(candidate)) ?? candidates[candidates.length - 1];
}

function makeSendJson(homePath: string) {
  return function sendJson(res: any, status: number, body: unknown): void {
    const raw = JSON.stringify(body, null, 2);
    const payload = homePath ? raw.split(homePath).join('<orch-home>') : raw;
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
    res.end(payload);
  };
}

function readBody(req: any): Promise<any> {
  return new Promise((resolvePromise, rejectPromise) => {
    let data = '';
    req.on('data', (chunk) => { data += chunk; });
    req.on('end', () => {
      try {
        resolvePromise(data.trim() === '' ? {} : JSON.parse(data));
      } catch (error) {
        rejectPromise(new Error(`Invalid JSON body: ${error.message}`));
      }
    });
    req.on('error', rejectPromise);
  });
}

export function createOrchestratorServer(app: any, token: string): any {
  const sendJson = makeSendJson(app.config.storage.home_path);
  const server = createServer(async (req, res) => {
    try {
      // --- ホスト / オリジン / メソッド固有の検証(全リクエスト対象、CORS ヘッダは一切返さない) ---
      const port = (server.address() as any)?.port;
      const host = String(req.headers.host ?? '');
      const hostOk = /^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host);
      if (!hostOk) return sendJson(res, 403, { error: 'Forbidden host', code: 'FORBIDDEN' });
      const origin = req.headers.origin;
      if (origin !== undefined) {
        const originOk = new RegExp(`^http://(127\\.0\\.0\\.1|localhost):${port}$`).test(String(origin));
        if (!originOk) return sendJson(res, 403, { error: 'Forbidden origin', code: 'FORBIDDEN' });
      }
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;

      if (req.method === 'POST') {
        const contentType = String(req.headers['content-type'] ?? '');
        if (!contentType.startsWith('application/json')) {
          return sendJson(res, 415, { error: 'Content-Type must be application/json', code: 'UNSUPPORTED_MEDIA_TYPE' });
        }
      }

      // Token 境界: /internal/orchestrator/* は GET/POST とも Token 必須(/admin の HTML 配信のみ除外)。
      if (path.startsWith('/internal/orchestrator')) {
        if (req.headers['x-orch-token'] !== token) {
          return sendJson(res, 401, { error: 'Missing or invalid admin token', code: 'UNAUTHORIZED' });
        }
      }

      if (req.method === 'GET' && path === '/admin') {
        const adminPath = resolveAdminPath(app.config.project_root);
        if (!existsSync(adminPath)) return sendJson(res, 404, { error: 'admin.html not found' });
        const html = readFileSync(adminPath, 'utf8').replace('__ORCH_TOKEN__', token);
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(html);
      }

      const match = path.match(/^\/internal\/orchestrator\/jobs(?:\/([^/]+))?(?:\/([^/]+))?$/);
      if (!match) return sendJson(res, 404, { error: `Not found: ${path}` });
      const [, jobId, sub] = match;

      if (req.method === 'GET') {
        if (!jobId) return sendJson(res, 200, app.jobs.list());
        if (!sub) return sendJson(res, 200, app.jobs.get(jobId));
        if (sub === 'events') return sendJson(res, 200, app.jobs.events(jobId));
        if (sub === 'tasks') { app.jobs.get(jobId); return sendJson(res, 200, app.tasks.list(jobId)); }
        if (sub === 'checkpoints') { app.jobs.get(jobId); return sendJson(res, 200, app.store.listCheckpoints(jobId)); }
        if (sub === 'interventions') { app.jobs.get(jobId); return sendJson(res, 200, app.store.listInterventions(jobId)); }
        if (sub === 'agent_runs') { app.jobs.get(jobId); return sendJson(res, 200, app.store.listAgentRuns(jobId)); }
        if (sub === 'cost_events') { app.jobs.get(jobId); return sendJson(res, 200, app.store.listCostEvents(jobId)); }
        if (sub === 'failures') { app.jobs.get(jobId); return sendJson(res, 200, app.store.listTaskFailures(jobId)); }
        return sendJson(res, 404, { error: `Not found: ${path}` });
      }

      if (req.method === 'POST' && jobId && sub) {
        const body = await readBody(req);
        const actor = 'API';
        if (sub === 'pause') return sendJson(res, 200, app.jobs.pause(jobId, body.reason, actor));
        if (sub === 'resume') return sendJson(res, 200, app.jobs.resume(jobId, body.reason, actor));
        if (sub === 'cancel') return sendJson(res, 200, app.jobs.cancel(jobId, body.reason, actor));
        if (sub === 'resolutions') {
          return sendJson(res, 200, await app.runner.resolve(jobId, {
            resolution: body.resolution,
            checkpointId: body.checkpoint_id,
            reason: body.reason,
            additionalAttempts: body.additional_attempts,
            note: body.note,
            operator: actor
          }));
        }
        if (sub === 'plan') return sendJson(res, 200, await app.planning.plan(jobId, actor));
        return sendJson(res, 404, { error: `Not found: ${path}` });
      }

      return sendJson(res, 405, { error: `Method not allowed: ${req.method} ${path}` });
    } catch (error) {
      const message = error.message ?? 'Internal error';
      // 既知のクライアント/検証エラーだけを 4xx とし、想定外は 500 にフォールバックする
      let status = 500;
      if (/not found/i.test(message)) {
        status = 404;
      } else if (
        error.code === 'BUILD_REQUEST_INVALID' ||
        /invalid|must be|cannot be|already exists|not paused|not awaiting|no changes|outside allowed|unknown (resolution|target)|is required|not a valid/i.test(message)
      ) {
        status = 400;
      }
      sendJson(res, status, { error: message, code: error.code ?? 'ORCHESTRATOR_ERROR' });
    }
  });
  return server;
}

export function startServer(app: any, port: number): Promise<{ server: any; token: string }> {
  const token = randomBytes(24).toString('hex');
  const server = createOrchestratorServer(app, token);
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, '127.0.0.1', () => resolvePromise({ server, token }));
  });
}
