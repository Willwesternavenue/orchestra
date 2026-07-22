import { randomUUID } from 'node:crypto';
import { OrchestratorError } from '../domain/errors.js';
import type { LockRecord } from '../types.js';

function isProcessAlive(pid: number | string): boolean {
  try {
    const pidNum = typeof pid === 'string' ? parseInt(pid, 10) : pid;
    if (!Number.isInteger(pidNum)) return false;
    process.kill(pidNum, 0);
    return true;
  } catch {
    return false;
  }
}

export class WorkspaceLockService {
  private readonly store: any;
  private readonly config: any;
  readonly instanceId: string;

  constructor(store: any, config: any, options: { instanceId?: string } = {}) {
    this.store = store;
    this.config = config;
    this.instanceId = options.instanceId ?? `INSTANCE-${randomUUID()}`;
  }

  private ttlSeconds(): number {
    return this.config?.locks?.ttl_seconds ?? 60;
  }

  private heartbeatSeconds(): number {
    return this.config?.locks?.heartbeat_seconds ?? 10;
  }

  acquire(jobId: string, operation: string, workspaceId: string | null = null): LockRecord {
    let shouldThrow = false;
    const lock = this.store.database.transaction(() => {
      const existing = this.store.getLockByJob(jobId);
      const now = Date.now();
      if (existing) {
        const expired = now > Date.parse(existing.expires_at);
        const heartbeatStale = now > Date.parse(existing.heartbeat_at) + 2 * this.heartbeatSeconds() * 1000;
        const ownerDead = !isProcessAlive(existing.owner_process_id);
        const noRunningCommand = this.store.countRunningCommands(jobId) === 0;
        if (expired && heartbeatStale && ownerDead && noRunningCommand) {
          this.store.insertEvent({
            id: `EVT-${randomUUID()}`, job_id: jobId, type: 'ORPHAN_LOCK_DETECTED',
            actor: this.instanceId, timestamp: new Date().toISOString(),
            metadata: { lock_id: existing.id, owner_process_id: existing.owner_process_id, operation: existing.operation }
          });
          this.store.deleteLock(existing.id);
        } else {
          this.store.insertEvent({
            id: `EVT-${randomUUID()}`, job_id: jobId, type: 'WORKSPACE_LOCK_DENIED',
            actor: this.instanceId, timestamp: new Date().toISOString(),
            metadata: { holder_lock_id: existing.id, holder_instance: existing.owner_instance_id, requested_operation: operation }
          });
          shouldThrow = true;
          return null;
        }
      }
      const nowIso = new Date().toISOString();
      const newLock = this.store.insertLockRow({
        id: `LOCK-${randomUUID()}`, job_id: jobId, workspace_id: workspaceId,
        owner_process_id: process.pid, owner_instance_id: this.instanceId,
        operation, acquired_at: nowIso, heartbeat_at: nowIso,
        expires_at: new Date(Date.now() + this.ttlSeconds() * 1000).toISOString()
      });
      this.store.insertEvent({
        id: `EVT-${randomUUID()}`, job_id: jobId, type: 'WORKSPACE_LOCK_ACQUIRED',
        actor: this.instanceId, timestamp: nowIso, metadata: { lock_id: newLock.id, operation }
      });
      return newLock as LockRecord;
    });
    if (shouldThrow) {
      throw new OrchestratorError('WORKSPACE_LOCKED', `Workspace lock is held for job ${jobId}`);
    }
    return lock;
  }

  heartbeat(lockId: string): void {
    const now = new Date().toISOString();
    const expires = new Date(Date.now() + this.ttlSeconds() * 1000).toISOString();
    this.store.updateLockHeartbeat(lockId, now, expires);
  }

  release(lockId: string): void {
    const row = this.store.db.prepare('SELECT * FROM workspace_locks WHERE id = ?').get(lockId);
    this.store.deleteLock(lockId);
    if (row) {
      this.store.insertEvent({
        id: `EVT-${randomUUID()}`, job_id: row.job_id, type: 'WORKSPACE_LOCK_RELEASED',
        actor: this.instanceId, timestamp: new Date().toISOString(),
        metadata: { lock_id: lockId, operation: row.operation }
      });
    }
  }

  async withLock<T>(jobId: string, operation: string, workspaceId: string | null, fn: (lock: LockRecord) => Promise<T>): Promise<T> {
    const lock = this.acquire(jobId, operation, workspaceId);
    const interval = setInterval(() => {
      try { this.heartbeat(lock.id); } catch { /* released elsewhere */ }
    }, this.heartbeatSeconds() * 1000);
    interval.unref();
    try {
      return await fn(lock);
    } finally {
      clearInterval(interval);
      this.release(lock.id);
    }
  }
}
