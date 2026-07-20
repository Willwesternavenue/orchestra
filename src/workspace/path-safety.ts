import { lstatSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve, sep } from 'node:path';
import { OrchestratorError } from '../domain/errors.js';

export function safeJobId(jobId: string): string {
  const safe = jobId.replace(/[^A-Za-z0-9\-_]/g, '');
  if (safe.length === 0) {
    throw new OrchestratorError('WORKSPACE_PATH_ESCAPE', `Job id cannot be normalized to a safe directory name: ${jobId}`);
  }
  return safe;
}

export function assertSafeRelativePath(relPath: string): void {
  if (isAbsolute(relPath) || relPath.includes('\\') || relPath.split('/').includes('..') || relPath.trim() === '') {
    throw new OrchestratorError('WORKSPACE_PATH_ESCAPE', `Unsafe relative path: ${relPath}`);
  }
}

export function assertInsideRoot(candidatePath: string, rootPath: string): string {
  const resolvedRoot = realpathSync(resolve(rootPath));
  let resolvedCandidate: string;
  try {
    resolvedCandidate = realpathSync(resolve(candidatePath));
  } catch {
    // 実体が未作成のパスは、親を解決して文字列検査する
    resolvedCandidate = resolve(candidatePath);
  }
  if (resolvedCandidate !== resolvedRoot && !resolvedCandidate.startsWith(resolvedRoot + sep)) {
    throw new OrchestratorError('WORKSPACE_PATH_ESCAPE', `Path escapes workspace root: ${candidatePath}`);
  }
  return resolvedCandidate;
}

export function assertRegularEntry(absPath: string): void {
  const stat = lstatSync(absPath);
  if (stat.isSymbolicLink()) {
    throw new OrchestratorError('TEMPLATE_SYMLINK_FORBIDDEN', `Symlink is forbidden: ${absPath}`);
  }
  if (!stat.isFile() && !stat.isDirectory()) {
    throw new OrchestratorError('WORKSPACE_PATH_ESCAPE', `Special file is forbidden: ${absPath}`);
  }
}
