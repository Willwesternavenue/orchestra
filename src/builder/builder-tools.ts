// @ts-nocheck
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { matchesAny, DEFAULT_FORBIDDEN_GLOBS } from '../domain/glob.js';
import { assertSafeRelativePath, assertInsideRoot } from '../workspace/path-safety.js';

export const TOOL_DEFINITIONS = [
  {
    name: 'read_file',
    description: 'Read a UTF-8 file from the repository. Path is relative to the repository root.',
    input_schema: { type: 'object', required: ['path'], properties: { path: { type: 'string' } } }
  },
  {
    name: 'write_file',
    description: 'Create or overwrite a file. The path MUST match the task allowed_write_globs; anything else is rejected.',
    input_schema: { type: 'object', required: ['path', 'content'], properties: { path: { type: 'string' }, content: { type: 'string' } } }
  },
  {
    name: 'run_command',
    description: 'Run one command_id from the workspace command policy. Free-form shell commands are not available.',
    input_schema: { type: 'object', required: ['command_id'], properties: { command_id: { type: 'string' } } }
  },
  {
    name: 'finish',
    description: 'Declare the task implementation complete. The orchestrator, not you, decides whether it passes.',
    input_schema: { type: 'object', required: ['summary'], properties: { summary: { type: 'string' } } }
  }
];

function ok(content: string): any { return { content, isError: false, finished: false }; }
function fail(content: string): any { return { content, isError: true, finished: false }; }

// Resolve a model-supplied relative path inside the repository. Returns null (caller
// reports the error to the model) instead of throwing on any unsafe input.
function resolveInside(repositoryPath: string, relPath: string): string | null {
  try {
    assertSafeRelativePath(relPath);
    const target = join(repositoryPath, relPath);
    assertInsideRoot(target, repositoryPath);
    return target;
  } catch {
    return null;
  }
}

export async function executeTool(toolUse: any, ctx: any): Promise<any> {
  const input = toolUse?.input ?? {};
  switch (toolUse?.name) {
    case 'read_file': {
      if (typeof input.path !== 'string') return fail('read_file requires a string "path"');
      const target = resolveInside(ctx.repositoryPath, input.path);
      if (!target) return fail(`Path is outside the repository or unsafe: ${input.path}`);
      try {
        const raw = readFileSync(target, 'utf8');
        const limit = ctx.maxReadBytes ?? 65536;
        return ok(raw.length > limit ? `${raw.slice(0, limit)}\n...[truncated at ${limit} bytes]` : raw);
      } catch (error) {
        return fail(`Cannot read ${input.path}: ${(error as Error).message}`);
      }
    }
    case 'write_file': {
      if (typeof input.path !== 'string' || typeof input.content !== 'string') {
        return fail('write_file requires string "path" and "content"');
      }
      const target = resolveInside(ctx.repositoryPath, input.path);
      if (!target) return fail(`Path is outside the repository or unsafe: ${input.path}`);
      const forbidden = [...(ctx.task.forbidden_globs ?? []), ...DEFAULT_FORBIDDEN_GLOBS];
      if (!matchesAny(input.path, ctx.task.allowed_write_globs ?? []) || matchesAny(input.path, forbidden)) {
        return fail(`Path is outside the allowed write scope for ${ctx.task.id}: ${input.path}. Allowed: ${(ctx.task.allowed_write_globs ?? []).join(', ')}`);
      }
      try {
        mkdirSync(dirname(target), { recursive: true });
        writeFileSync(target, input.content);
        return ok(`Wrote ${input.path} (${input.content.length} bytes)`);
      } catch (error) {
        return fail(`Cannot write ${input.path}: ${(error as Error).message}`);
      }
    }
    case 'run_command': {
      if (typeof input.command_id !== 'string') return fail('run_command requires a string "command_id"');
      const run = await ctx.commands.run({
        jobId: ctx.jobId, workspace: ctx.workspace, commandId: input.command_id,
        actor: ctx.actor, reason: `builder ${ctx.task.id}`
      });
      const excerpt = (path: string | null) => {
        if (!path) return '';
        try { return readFileSync(path, 'utf8').slice(0, 2000); } catch { return ''; }
      };
      const body = `status=${run.status} exit_code=${run.exit_code ?? 'null'} error_code=${run.error_code ?? 'null'}\n--- stdout ---\n${excerpt(run.stdout_path)}\n--- stderr ---\n${excerpt(run.stderr_path)}`;
      return run.status === 'SUCCEEDED' ? ok(body) : fail(body);
    }
    case 'finish': {
      const summary = typeof input.summary === 'string' ? input.summary : '';
      return { content: 'Acknowledged. The orchestrator will now verify the task.', isError: false, finished: true, summary };
    }
    default:
      return fail(`Unknown tool: ${toolUse?.name}`);
  }
}
