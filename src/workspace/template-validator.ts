import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { OrchestratorError } from '../domain/errors.js';
import { matchesAny } from '../domain/glob.js';
import { assertRegularEntry } from './path-safety.js';
import type { TemplateManifest } from '../types.js';
import type { TemplatePackage } from './template-registry.js';

export function listTemplateFiles(repositoryPath: string): string[] {
  const files: string[] = [];
  const walk = (dir: string, prefix: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const abs = join(dir, name);
      assertRegularEntry(abs);
      const rel = prefix === '' ? name : `${prefix}/${name}`;
      if (statSync(abs).isDirectory()) walk(abs, rel);
      else files.push(rel);
    }
  };
  walk(repositoryPath, '');
  return files;
}

export function computeTemplateHash(repositoryPath: string, manifestVersion: string): string {
  const hash = createHash('sha256');
  hash.update(`manifest-version:${manifestVersion}\n`);
  for (const rel of listTemplateFiles(repositoryPath)) {
    const abs = join(repositoryPath, rel);
    const stat = statSync(abs);
    const execBit = (stat.mode & 0o100) !== 0 ? '1' : '0';
    const content = createHash('sha256').update(readFileSync(abs)).digest('hex');
    hash.update(`${rel}\0${stat.size}\0${content}\0${execBit}\n`);
  }
  return hash.digest('hex');
}

const REQUIRED_MANIFEST_FIELDS: Array<keyof TemplateManifest> = [
  'schema_version', 'template_id', 'template_version', 'repository_root',
  'default_branch', 'required_files', 'forbidden_patterns',
  'baseline_commands', 'rollback_smoke_commands', 'database_adapter', 'content_sha256'
];

export function validateTemplate(pkg: TemplatePackage): void {
  const m = pkg.manifest;
  for (const field of REQUIRED_MANIFEST_FIELDS) {
    if (m[field] === undefined || m[field] === null || m[field] === '') {
      throw new OrchestratorError('TEMPLATE_MANIFEST_INVALID', `Manifest field missing: ${String(field)}`);
    }
  }
  if (m.schema_version !== '0.1') throw new OrchestratorError('TEMPLATE_MANIFEST_INVALID', `Unsupported manifest schema_version: ${m.schema_version}`);
  if (m.template_id !== pkg.templateId) throw new OrchestratorError('TEMPLATE_MANIFEST_INVALID', `template_id mismatch: ${m.template_id} != ${pkg.templateId}`);
  if (!existsSync(pkg.repositoryPath)) throw new OrchestratorError('TEMPLATE_MANIFEST_INVALID', `repository_root not found: ${m.repository_root}`);
  if (!existsSync(pkg.commandPolicyPath)) throw new OrchestratorError('TEMPLATE_MANIFEST_INVALID', 'command-policy.json not found');
  if (!existsSync(join(pkg.rootPath, 'network-allowlist.json'))) throw new OrchestratorError('TEMPLATE_MANIFEST_INVALID', 'network-allowlist.json not found');
  if (!existsSync(join(pkg.rootPath, 'approved-install-scripts.json'))) throw new OrchestratorError('TEMPLATE_MANIFEST_INVALID', 'approved-install-scripts.json not found');

  const actualHash = computeTemplateHash(pkg.repositoryPath, m.template_version);
  if (actualHash !== m.content_sha256) {
    throw new OrchestratorError('TEMPLATE_HASH_MISMATCH', `Template content hash mismatch for ${pkg.templateId}`, { expected: m.content_sha256, actual: actualHash });
  }

  const files = listTemplateFiles(pkg.repositoryPath);
  for (const required of m.required_files) {
    if (!files.includes(required)) throw new OrchestratorError('TEMPLATE_MANIFEST_INVALID', `Required file missing: ${required}`);
  }
  for (const rel of files) {
    if (matchesAny(rel, m.forbidden_patterns)) {
      throw new OrchestratorError('TEMPLATE_FORBIDDEN_FILE', `Forbidden file in template: ${rel}`);
    }
  }
  if (files.some((rel) => rel === '.git' || rel.startsWith('.git/'))) {
    throw new OrchestratorError('TEMPLATE_FORBIDDEN_FILE', '.git must not be included in a template');
  }
}
