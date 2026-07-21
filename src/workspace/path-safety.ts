import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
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
  const target = resolve(candidatePath);
  // Resolve the longest existing ancestor via realpath, then re-append the
  // not-yet-created trailing segments. This detects symlinked ancestors
  // (escape) and normalizes platform symlinks like macOS /var -> /private/var.
  let existing = target;
  const trailing: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break; // reached filesystem root
    trailing.unshift(basename(existing));
    existing = parent;
  }
  const resolvedExisting = realpathSync(existing);
  const resolvedCandidate = trailing.length > 0 ? join(resolvedExisting, ...trailing) : resolvedExisting;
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
