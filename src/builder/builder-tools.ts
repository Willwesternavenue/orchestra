// @ts-nocheck
import {
  closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync,
  statSync, writeSync
} from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { matchesAny, DEFAULT_FORBIDDEN_GLOBS } from '../domain/glob.js';
import { assertSafeRelativePath, assertInsideRoot } from '../workspace/path-safety.js';

// セキュリティ境界: forbidden glob の既定パターンは小文字で書かれているが、対象ファイル
// システム(APFS 既定/`core.ignorecase=true`)は大文字小文字を区別しない。`src/.ENV` のような
// 大文字化パスは元の rel と一致しなくても、小文字化した rel には一致させる必要がある。
// 許可 glob 側(allowed_write_globs)は意図的に大文字小文字を区別したままにする。
function isForbiddenPath(rel: string, forbidden: string[]): boolean {
  return matchesAny(rel, forbidden) || matchesAny(rel.toLowerCase(), forbidden);
}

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
//
// `abs` is the filesystem target to actually read/write. `rel` is that target
// normalized (realpath-based) and re-expressed relative to the repository root with
// forward slashes — this is what glob matching MUST run against, never the raw
// model-supplied string, which can contain `//` or `.` segments that survive
// `assertSafeRelativePath` but change which glob a naive string match sees.
function resolveInside(repositoryPath: string, relPath: string): { abs: string; rel: string } | null {
  try {
    assertSafeRelativePath(relPath);
    const target = join(repositoryPath, relPath);
    const abs = assertInsideRoot(target, repositoryPath);
    const realRoot = realpathSync(resolve(repositoryPath));
    const rel = relative(realRoot, abs).split(sep).join('/');
    return { abs, rel };
  } catch {
    return null;
  }
}

// True if `absPath` currently names a symlink. False (not an error) if nothing exists
// there yet — that's the normal "about to create a new file" case. Any other stat
// failure (e.g. permissions) is rethrown for the caller's try/catch to turn into fail().
function isSymlink(absPath: string): boolean {
  try {
    return lstatSync(absPath).isSymbolicLink();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export async function executeTool(toolUse: any, ctx: any): Promise<any> {
  const input = toolUse?.input ?? {};
  const task = ctx?.task ?? {};
  switch (toolUse?.name) {
    case 'read_file': {
      if (typeof input.path !== 'string') return fail('read_file requires a string "path"');
      const resolved = resolveInside(ctx?.repositoryPath, input.path);
      if (!resolved) return fail(`Path is outside the repository or unsafe: ${input.path}`);
      const { abs, rel } = resolved;
      const forbidden = [...(task.forbidden_globs ?? []), ...DEFAULT_FORBIDDEN_GLOBS];
      if (isForbiddenPath(rel, forbidden)) {
        return fail(`Path is forbidden: ${rel}`);
      }
      try {
        if (isSymlink(abs)) return fail(`Refusing to read through a symlink: ${rel}`);
        const limit = ctx?.maxReadBytes ?? 65536;
        const size = statSync(abs).size;
        if (size > limit) {
          const buf = Buffer.alloc(limit);
          const fd = openSync(abs, 'r');
          try {
            readSync(fd, buf, 0, limit, 0);
          } finally {
            closeSync(fd);
          }
          // Decode with StringDecoder (not buf.toString('utf8')) and do NOT call
          // decoder.end(): write() withholds an incomplete trailing multibyte
          // sequence instead of replacing it with U+FFFD, so a byte-boundary cut
          // through a multibyte character never reaches the model as corrupt text.
          const decoder = new StringDecoder('utf8');
          const decoded = decoder.write(buf);
          return ok(`${decoded}\n...[truncated at ${limit} bytes]`);
        }
        return ok(readFileSync(abs, 'utf8'));
      } catch (error) {
        return fail(`Cannot read ${rel}: ${(error as Error).message}`);
      }
    }
    case 'write_file': {
      if (typeof input.path !== 'string' || typeof input.content !== 'string') {
        return fail('write_file requires string "path" and "content"');
      }
      const resolved = resolveInside(ctx?.repositoryPath, input.path);
      if (!resolved) return fail(`Path is outside the repository or unsafe: ${input.path}`);
      const { abs, rel } = resolved;
      const forbidden = [...(task.forbidden_globs ?? []), ...DEFAULT_FORBIDDEN_GLOBS];
      if (!matchesAny(rel, task.allowed_write_globs ?? []) || isForbiddenPath(rel, forbidden)) {
        return fail(`Path is outside the allowed write scope for ${task.id}: ${rel}. Allowed: ${(task.allowed_write_globs ?? []).join(', ')}`);
      }
      // The lstat-then-write pattern used previously is TOCTOU-vulnerable: a symlink
      // planted between the check and the write reopens the escape. Instead, perform
      // the write itself with O_NOFOLLOW so the "is this a symlink" check and the
      // write happen as one atomic syscall (open() refuses with ELOOP if the final
      // path component is a symlink, dangling or not).
      let fd;
      try {
        mkdirSync(dirname(abs), { recursive: true });
        fd = openSync(abs, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW, 0o644);
        writeSync(fd, input.content, 'utf8');
        return ok(`Wrote ${rel} (${Buffer.byteLength(input.content)} bytes)`);
      } catch (error) {
        const err = error as NodeJS.ErrnoException;
        if (err.code === 'ELOOP') {
          return fail(`Refusing to write through a symlink: ${rel}`);
        }
        return fail(`Cannot write ${rel}: ${err.message}`);
      } finally {
        if (fd !== undefined) closeSync(fd);
      }
    }
    case 'run_command': {
      if (typeof input.command_id !== 'string') return fail('run_command requires a string "command_id"');
      let run;
      try {
        run = await ctx.commands.run({
          jobId: ctx.jobId, workspace: ctx.workspace, commandId: input.command_id,
          actor: ctx.actor, reason: `builder ${task.id}`
        });
      } catch (error) {
        return fail(`run_command failed: ${(error as Error).message}`);
      }
      const excerpt = (path: string | null) => {
        if (!path) return '';
        try { return readFileSync(path, 'utf8').slice(0, 2000); } catch { return ''; }
      };
      const body = `status=${run.status} exit_code=${run.exit_code ?? 'null'} error_code=${run.error_code ?? 'null'}\n--- stdout ---\n${excerpt(run.stdout_path)}\n--- stderr ---\n${excerpt(run.stderr_path)}`;
      return run.status === 'SUCCEEDED' ? ok(body) : fail(body);
    }
    case 'finish': {
      if (typeof input.summary !== 'string') return fail('finish requires a string "summary"');
      return { content: 'Acknowledged. The orchestrator will now verify the task.', isError: false, finished: true, summary: input.summary };
    }
    default:
      return fail(`Unknown tool: ${toolUse?.name}`);
  }
}
