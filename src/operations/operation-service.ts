import { randomUUID } from 'node:crypto';
import type { OperationType } from '../types.js';

export class OperationService {
  private readonly store: any;

  constructor(store: any) {
    this.store = store;
  }

  start(type: OperationType, meta: { jobId: string; workspaceId?: string | null; request?: unknown }): any {
    const now = new Date().toISOString();
    return this.store.insertOperation({
      id: `OP-${randomUUID()}`, job_id: meta.jobId, workspace_id: meta.workspaceId ?? null,
      type, status: 'STARTED', current_step: 'started',
      request_json: JSON.stringify(meta.request ?? {}), result_json: null,
      started_at: now, updated_at: now, completed_at: null, error_code: null
    });
  }

  private update(id: string, patch: { status: string; current_step?: string; result?: unknown; error_code?: string | null; completed?: boolean }): void {
    const existing = this.store.getOperation(id);
    const now = new Date().toISOString();
    this.store.updateOperation({
      id, status: patch.status,
      current_step: patch.current_step ?? existing.current_step,
      result_json: patch.result !== undefined ? JSON.stringify(patch.result) : (existing.result ? JSON.stringify(existing.result) : null),
      updated_at: now, completed_at: patch.completed ? now : null,
      error_code: patch.error_code ?? null
    });
  }

  step(id: string, currentStep: string): void {
    this.update(id, { status: 'APPLYING', current_step: currentStep });
  }

  verifying(id: string): void {
    this.update(id, { status: 'VERIFYING', current_step: 'verifying' });
  }

  complete(id: string, result?: unknown): void {
    this.update(id, { status: 'COMPLETED', current_step: 'completed', result, completed: true });
  }

  fail(id: string, errorCode: string, result?: unknown): void {
    this.update(id, { status: 'FAILED', current_step: 'failed', result, error_code: errorCode, completed: true });
  }

  async wrap<T>(type: OperationType, meta: { jobId: string; workspaceId?: string | null; request?: unknown }, fn: (op: any) => Promise<T>): Promise<T> {
    const op = this.start(type, meta);
    try {
      const result = await fn(op);
      this.complete(op.id);
      return result;
    } catch (error) {
      this.fail(op.id, (error as any).code ?? 'UNKNOWN');
      throw error;
    }
  }
}
