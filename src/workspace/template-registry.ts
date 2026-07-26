import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { OrchestratorError } from '../domain/errors.js';
import { assertInsideRoot, assertSafeRelativePath } from './path-safety.js';
import type { TemplateManifest } from '../types.js';

export type TemplatePackage = {
  templateId: string;
  rootPath: string;
  repositoryPath: string;
  manifestPath: string;
  commandPolicyPath: string;
  manifest: TemplateManifest;
};

export class TemplateRegistry {
  private readonly projectRoot: string;

  constructor(config: { project_root: string }) {
    this.projectRoot = config.project_root;
  }

  load(templateId: string): TemplatePackage {
    // templateId is only validated as a non-empty string upstream, so guard it
    // here before it reaches the filesystem to keep the resolved path inside
    // templates/ (path-traversal defense).
    assertSafeRelativePath(templateId);
    const templatesRoot = resolve(this.projectRoot, 'templates');
    const rootPath = resolve(templatesRoot, templateId);
    const manifestPath = join(rootPath, 'template-manifest.json');
    if (!existsSync(manifestPath)) {
      throw new OrchestratorError('TEMPLATE_NOT_FOUND', `Template not found: ${templateId}`);
    }
    assertInsideRoot(rootPath, templatesRoot);
    let manifest: TemplateManifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as TemplateManifest;
    } catch (error) {
      throw new OrchestratorError('TEMPLATE_MANIFEST_INVALID', `Manifest is not valid JSON: ${(error as Error).message}`);
    }
    // repository_root comes from the manifest; guard it the same way so a
    // crafted manifest cannot point repositoryPath outside the template root.
    const repositoryRoot = manifest.repository_root ?? 'repository';
    assertSafeRelativePath(repositoryRoot);
    const repositoryPath = join(rootPath, repositoryRoot);
    assertInsideRoot(repositoryPath, rootPath);
    return {
      templateId,
      rootPath,
      repositoryPath,
      manifestPath,
      commandPolicyPath: join(rootPath, 'command-policy.json'),
      manifest
    };
  }
}
