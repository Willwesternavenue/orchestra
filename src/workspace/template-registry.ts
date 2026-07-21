import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { OrchestratorError } from '../domain/errors.js';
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
    const rootPath = resolve(this.projectRoot, 'templates', templateId);
    const manifestPath = join(rootPath, 'template-manifest.json');
    if (!existsSync(manifestPath)) {
      throw new OrchestratorError('TEMPLATE_NOT_FOUND', `Template not found: ${templateId}`);
    }
    let manifest: TemplateManifest;
    try {
      manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as TemplateManifest;
    } catch (error) {
      throw new OrchestratorError('TEMPLATE_MANIFEST_INVALID', `Manifest is not valid JSON: ${(error as Error).message}`);
    }
    return {
      templateId,
      rootPath,
      repositoryPath: join(rootPath, manifest.repository_root ?? 'repository'),
      manifestPath,
      commandPolicyPath: join(rootPath, 'command-policy.json'),
      manifest
    };
  }
}
