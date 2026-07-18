// @ts-nocheck
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

export function readBuildRequest(path: string): any {
  const resolved = resolve(path);
  if (!existsSync(resolved)) throw new Error(`Build Request not found: ${resolved}`);
  try {
    return JSON.parse(readFileSync(resolved, 'utf8'));
  } catch (error) {
    throw new Error(`Build Request is not valid JSON: ${resolved}: ${error.message}`);
  }
}

export function validateBuildRequest(request: any, projectRoot: string): string[] {
  const errors: string[] = [];
  const requiredStrings = ['schema_version', 'project_id', 'project_name', 'template_id', 'delivery_mode'];
  for (const field of requiredStrings) {
    if (typeof request?.[field] !== 'string' || request[field].trim() === '') {
      errors.push(`${field} is required`);
    }
  }

  if (request?.schema_version !== '0.1') errors.push('schema_version must be 0.1');
  if (!(Number(request?.sale_price_jpy) > 0)) errors.push('sale_price_jpy must be greater than zero');

  const target = Number(request?.cost_policy?.target_jpy);
  const warning = Number(request?.cost_policy?.warning_jpy);
  const hard = Number(request?.cost_policy?.hard_limit_jpy);
  if (!(target >= 0 && warning > target && hard > warning)) {
    errors.push('cost_policy must satisfy target_jpy < warning_jpy < hard_limit_jpy');
  }

  if (request?.runtime_policy?.max_concurrent_writers !== 1) {
    errors.push('runtime_policy.max_concurrent_writers must be exactly 1');
  }

  if (!Array.isArray(request?.requested_gates) || request.requested_gates.length === 0) {
    errors.push('requested_gates must contain at least one gate');
  }

  if (request?.network_policy?.mode === 'TEMPLATE_ALLOWLIST') {
    const allowlistPath = request?.network_policy?.allowlist_path;
    if (!allowlistPath || !existsSync(resolve(projectRoot, allowlistPath))) {
      errors.push(`network allowlist not found: ${allowlistPath ?? '<missing>'}`);
    }
  }

  if (request?.source_spec_path && !existsSync(resolve(projectRoot, request.source_spec_path))) {
    errors.push(`source_spec_path not found: ${request.source_spec_path}`);
  }

  return errors;
}
