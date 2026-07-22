// @ts-nocheck
import { createServer } from 'node:http';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

function sendJson(res: any, status: number, body: any): void {
  const payload = JSON.stringify(body, null, 2);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(payload);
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

export function createOrchestratorServer(app: any): any {
  return createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;

      if (req.method === 'GET' && path === '/admin') {
        const adminPath = resolve(app.config.project_root, 'src/api/admin.html');
        if (!existsSync(adminPath)) return sendJson(res, 404, { error: 'admin.html not found' });
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(readFileSync(adminPath, 'utf8'));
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
}

export function startServer(app: any, port: number): Promise<any> {
  const server = createOrchestratorServer(app);
  return new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(port, '127.0.0.1', () => resolvePromise(server));
  });
}
