// @ts-nocheck
import { randomBytes, randomUUID } from 'node:crypto';
import { readBuildRequest, validateBuildRequest } from './build-request.js';
import {
  assertTransition,
  canPause,
  isJobStatus,
  isTerminalStatus,
  type JobStatus
} from '../domain/job.js';
import { STATUS_EVENT_TYPES } from '../events/event-types.js';

function compactDate(date = new Date()): string {
  const yyyy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  const hh = String(date.getUTCHours()).padStart(2, '0');
  const mi = String(date.getUTCMinutes()).padStart(2, '0');
  const ss = String(date.getUTCSeconds()).padStart(2, '0');
  return `${yyyy}${mm}${dd}-${hh}${mi}${ss}`;
}

export function generateJobId(): string {
  return `JOB-${compactDate()}-${randomBytes(2).toString('hex').toUpperCase()}`;
}

export class JobService {
  store: any;
  config: any;

  constructor(store: any, config: any) {
    this.store = store;
    this.config = config;
  }

  createFromFile(requestPath: string, actor = 'CLI'): any {
    return this.create(readBuildRequest(requestPath), actor);
  }

  create(request: any, actor = 'CLI'): any {
    const errors = validateBuildRequest(request, this.config.project_root);
    if (errors.length > 0) {
      const error = new Error(`Build Request validation failed:\n- ${errors.join('\n- ')}`);
      error.code = 'BUILD_REQUEST_INVALID';
      error.details = errors;
      throw error;
    }

    const id = request.job_id ?? generateJobId();
    if (this.store.getJob(id)) throw new Error(`Job already exists: ${id}`);
    const now = new Date().toISOString();
    const currency = request.currency_policy ?? this.config.currency;

    const job = {
      id,
      project_id: request.project_id,
      project_name: request.project_name,
      status: 'JOB_CREATED',
      previous_status: null,
      input_version: request.schema_version,
      template_id: request.template_id,
      branch_name: null,
      current_commit: null,
      target_cost: Number(request.cost_policy.target_jpy),
      warning_cost: Number(request.cost_policy.warning_jpy),
      hard_limit: Number(request.cost_policy.hard_limit_jpy),
      actual_cost: 0,
      cost_mode: 'NORMAL',
      billing_currency: currency.billing_currency,
      provider_currency: currency.provider_currency,
      fx_rate_to_jpy: Number(currency.usd_jpy_rate),
      fx_rate_source: currency.rate_source,
      request,
      started_at: null,
      stopped_at: null,
      completed_at: null,
      failure_code: null,
      created_at: now,
      updated_at: now
    };

    return this.store.createJob(job, {
      id: `EVT-${randomUUID()}`,
      job_id: id,
      type: 'JOB_CREATED',
      actor,
      timestamp: now,
      metadata: {
        project_id: request.project_id,
        template_id: request.template_id,
        input_version: request.schema_version
      }
    });
  }

  get(jobId: string): any {
    const job = this.store.getJob(jobId);
    if (!job) throw new Error(`Job not found: ${jobId}`);
    return job;
  }

  list(status?: string): any[] {
    if (status && !isJobStatus(status)) throw new Error(`Unknown status: ${status}`);
    return this.store.listJobs(status);
  }

  transition(jobId: string, to: string, options: any = {}): any {
    if (!isJobStatus(to)) throw new Error(`Unknown target status: ${to}`);
    const job = this.get(jobId);
    const from = job.status as JobStatus;
    assertTransition(from, to);
    return this.persistTransition(job, to, {
      actor: options.actor ?? 'CLI',
      reason: options.reason,
      failureCode: options.failureCode,
      metadata: options.metadata,
      previousStatus: to === 'PAUSED' || to === 'CLOCK_STOPPED' ? from : null
    });
  }

  pause(jobId: string, reason?: string, actor = 'CLI'): any {
    const job = this.get(jobId);
    if (!canPause(job.status)) throw new Error(`Job cannot be paused from ${job.status}`);
    return this.persistTransition(job, 'PAUSED', {
      actor,
      reason,
      previousStatus: job.status
    });
  }

  clockStop(jobId: string, reason?: string, actor = 'CLI'): any {
    const job = this.get(jobId);
    if (!canPause(job.status)) throw new Error(`Job cannot be clock-stopped from ${job.status}`);
    return this.persistTransition(job, 'CLOCK_STOPPED', {
      actor,
      reason,
      previousStatus: job.status
    });
  }

  resume(jobId: string, reason?: string, actor = 'CLI'): any {
    const job = this.get(jobId);
    if (job.status !== 'PAUSED' && job.status !== 'CLOCK_STOPPED') {
      throw new Error(`Job is not paused or clock-stopped: ${job.status}`);
    }
    if (!job.previous_status || !isJobStatus(job.previous_status)) {
      throw new Error(`Job has no valid previous status: ${jobId}`);
    }
    const target = job.previous_status;
    return this.persistTransition(job, target, {
      actor,
      reason,
      previousStatus: null,
      eventType: 'JOB_RESUMED',
      metadata: { resumed_to: target }
    });
  }

  cancel(jobId: string, reason?: string, actor = 'CLI'): any {
    const job = this.get(jobId);
    if (isTerminalStatus(job.status)) throw new Error(`Terminal job cannot be cancelled: ${job.status}`);
    return this.persistTransition(job, 'CANCELLED', { actor, reason, previousStatus: null });
  }

  events(jobId: string): any[] {
    this.get(jobId);
    return this.store.listEvents(jobId);
  }

  persistTransition(job: any, to: JobStatus, options: any): any {
    const now = new Date().toISOString();
    const startedAt = job.started_at ?? (job.status === 'JOB_CREATED' ? now : null);
    const stoppedAt = ['PAUSED', 'CLOCK_STOPPED', 'CANCELLED', 'FAILED_SAFE', 'COST_LIMIT_REACHED'].includes(to)
      ? now
      : null;
    const completedAt = to === 'COMPLETED' ? now : job.completed_at;
    const eventType = options.eventType ?? STATUS_EVENT_TYPES[to] ?? 'JOB_STATUS_CHANGED';

    return this.store.updateJobStatus({
      id: job.id,
      status: to,
      previous_status: options.previousStatus,
      started_at: startedAt,
      stopped_at: stoppedAt,
      completed_at: completedAt,
      failure_code: options.failureCode ?? job.failure_code,
      updated_at: now
    }, {
      id: `EVT-${randomUUID()}`,
      job_id: job.id,
      type: eventType,
      actor: options.actor,
      timestamp: now,
      metadata: {
        from_status: job.status,
        to_status: to,
        reason: options.reason ?? null,
        ...(options.metadata ?? {})
      }
    });
  }
}
