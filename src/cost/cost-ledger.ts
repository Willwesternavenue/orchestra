// @ts-nocheck
import { randomUUID } from 'node:crypto';
import { OrchestratorError } from '../domain/errors.js';
import { computeCostJpy } from '../providers/cost.js';

export class CostLedger {
  store; config; jobs;

  constructor(deps: any) {
    this.store = deps.store;
    this.config = deps.config;
    this.jobs = deps.jobs;
  }

  totalJpy(jobId: string): number {
    return this.store.sumCostJpy(jobId);
  }

  // §17.5: Hard Limit を超えたら「新規 AI 呼出し」を止める。記録・rollback・状態保存は止めない。
  assertCanSpend(jobId: string): void {
    const job = this.jobs.get(jobId);
    const spent = this.totalJpy(jobId);
    if (spent >= job.hard_limit) {
      throw new OrchestratorError('COST_LIMIT',
        `Cost hard limit reached for ${jobId}: spent ${spent} of ${job.hard_limit}`);
    }
  }

  record(input: any): any {
    const { jobId, agentRole, provider, model, usage } = input;
    const job = this.jobs.get(jobId);
    const now = new Date().toISOString();
    // fx レートは Job 固定(§17.1)。実行中に config を読み直さない。
    const cost = computeCostJpy(model, usage, this.config.providers?.pricing ?? {}, job.fx_rate_to_jpy);

    if (!cost.priced) {
      this.store.insertEvent({
        id: `EVT-${randomUUID()}`, job_id: jobId, task_id: input.taskId ?? null,
        type: 'COST_MODEL_UNPRICED', actor: 'COST', timestamp: now,
        metadata: { model, agent_role: agentRole }
      });
    }

    this.store.insertCostEvent({
      id: `COST-${randomUUID()}`, job_id: jobId, task_id: input.taskId ?? null,
      agent_role: agentRole, provider, model,
      input_tokens: usage?.input_tokens ?? 0,
      output_tokens: usage?.output_tokens ?? 0,
      cache_read_tokens: usage?.cache_read_tokens ?? 0,
      tool_runtime_seconds: input.toolRuntimeSeconds ?? 0,
      provider_cost_usd: cost.cost_usd,
      fx_rate_to_jpy: job.fx_rate_to_jpy, fx_rate_source: job.fx_rate_source,
      infra_cost_jpy: 0, model_cost_jpy: cost.cost_jpy, total_cost_jpy: cost.cost_jpy,
      attempt: input.attempt ?? null, recorded_at: now
    });

    const total = this.totalJpy(jobId);
    let costMode = job.cost_mode;
    if (total >= job.warning_cost && costMode === 'NORMAL') {
      costMode = 'WARNING';
      this.store.insertEvent({
        id: `EVT-${randomUUID()}`, job_id: jobId, task_id: input.taskId ?? null,
        type: 'COST_WARNING', actor: 'COST', timestamp: now,
        metadata: { total_jpy: total, warning_jpy: job.warning_cost }
      });
    }
    this.store.updateJobCost(jobId, total, costMode);

    if (total >= job.hard_limit) {
      this.store.insertEvent({
        id: `EVT-${randomUUID()}`, job_id: jobId, task_id: input.taskId ?? null,
        type: 'COST_HARD_LIMIT_REACHED', actor: 'COST', timestamp: now,
        metadata: { total_jpy: total, hard_limit_jpy: job.hard_limit }
      });
    }

    return { total_cost_jpy: cost.cost_jpy, cost_mode: costMode, total_jpy: total };
  }
}
