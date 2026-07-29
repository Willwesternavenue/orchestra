// @ts-nocheck
import { globSubsumes, isForbiddenPath, DEFAULT_FORBIDDEN_GLOBS } from '../domain/glob.js';

const ID_RE = /^TASK-\d{3}$/;

export function validatePlan(plan: any, context: any): any {
  const errors: any[] = [];
  const add = (rule: string, message: string) => errors.push({ rule, message });

  // shape guard
  if (!plan || typeof plan !== 'object' || !Array.isArray(plan.tasks)) {
    add('SHAPE', 'plan.tasks must be an array');
    return { valid: false, errors };
  }
  const tasks = plan.tasks;
  const ids = tasks.map((t: any) => t.task_id);
  const idSet = new Set(ids);

  // V1: id format + uniqueness
  const seen = new Set();
  for (const t of tasks) {
    if (!ID_RE.test(t.task_id ?? '')) add('V1', `invalid task_id format: ${t.task_id}`);
    if (seen.has(t.task_id)) add('V1', `duplicate task_id: ${t.task_id}`);
    seen.add(t.task_id);
  }

  // V2: dependency references exist, no self-reference
  for (const t of tasks) {
    for (const dep of t.dependencies ?? []) {
      if (dep === t.task_id) add('V2', `self-dependency: ${t.task_id}`);
      else if (!idSet.has(dep)) add('V2', `unknown dependency ${dep} in ${t.task_id}`);
    }
  }

  // V3: acyclic (Kahn)
  const order = topoOrder(tasks);
  if (order === null) add('V3', 'dependency cycle detected');

  // V4: critical/high features covered
  const reqCovered = new Set(tasks.flatMap((t: any) => t.requirement_ids ?? []));
  for (const f of context.projectSpec?.features ?? []) {
    if ((f.priority === 'CRITICAL' || f.priority === 'HIGH') && !reqCovered.has(f.id)) {
      add('V4', `feature not covered by any task: ${f.id}`);
    }
  }

  // V5: critical acceptance tests covered
  const atCovered = new Set(tasks.flatMap((t: any) => t.acceptance_test_ids ?? []));
  for (const at of context.projectSpec?.acceptance_tests ?? []) {
    if (at.criticality === 'CRITICAL' && !atCovered.has(at.id)) {
      add('V5', `critical acceptance test not covered: ${at.id}`);
    }
  }

  // V6: write globs non-empty and do not touch forbidden globs
  for (const t of tasks) {
    const globs = t.allowed_write_globs ?? [];
    if (globs.length === 0) add('V6', `${t.task_id} has empty allowed_write_globs`);
    for (const g of globs) {
      if (
        isForbiddenPath(g, DEFAULT_FORBIDDEN_GLOBS) ||
        DEFAULT_FORBIDDEN_GLOBS.some((f) => globSubsumes(f, g)) ||
        DEFAULT_FORBIDDEN_GLOBS.some((f) => globSubsumes(g, f))
      ) {
        add('V6', `${t.task_id} write glob touches forbidden path: ${g}`);
      }
    }
  }

  // V7: command_ids exist in policy, network:false AND mutates_files:false, non-empty
  const commands = context.commandPolicy?.commands ?? {};
  for (const t of tasks) {
    const cids = t.command_ids ?? [];
    if (cids.length === 0) { add('V7', `${t.task_id} has empty command_ids`); continue; }
    for (const cid of cids) {
      const def = commands[cid];
      if (!def) { add('V7', `${t.task_id} command_id not in policy: ${cid}`); continue; }
      if (def.network !== false) add('V7', `${t.task_id} command_id is network-enabled: ${cid}`);
      if (def.mutates_files !== false) add('V7', `${t.task_id} command_id mutates files: ${cid}`);
    }
  }

  // V8: total budget within target
  const total = tasks.reduce((s: number, t: any) => s + (Number(t.cost_budget_jpy) || 0), 0);
  if (context.targetCost != null && total > context.targetCost) {
    add('V8', `total cost_budget_jpy ${total} exceeds target ${context.targetCost}`);
  }

  // V9: per-task attempts within limit
  for (const t of tasks) {
    if (Number(t.max_attempts) > context.maxTaskAttempts) {
      add('V9', `${t.task_id} max_attempts ${t.max_attempts} exceeds limit ${context.maxTaskAttempts}`);
    }
  }

  // V10: vertical slice exists and is FEATURE
  const slice = tasks.find((t: any) => t.task_id === plan.vertical_slice_task_id);
  if (!slice) add('V10', `vertical_slice_task_id not found: ${plan.vertical_slice_task_id}`);
  else if (slice.type !== 'FEATURE') add('V10', `vertical slice ${slice.task_id} is not type FEATURE`);

  // V11: writer conflicts between tasks not ordered by dependency
  const reachable = buildReachability(tasks);
  for (let i = 0; i < tasks.length; i++) {
    for (let j = i + 1; j < tasks.length; j++) {
      const a = tasks[i], b = tasks[j];
      const ordered = reachable.get(a.task_id)?.has(b.task_id) || reachable.get(b.task_id)?.has(a.task_id);
      if (ordered) continue;
      if (globsOverlap(a.allowed_write_globs ?? [], b.allowed_write_globs ?? [])) {
        add('V11', `writer conflict between unordered tasks ${a.task_id} and ${b.task_id}`);
      }
    }
  }

  return { valid: errors.length === 0, errors };
}

function topoOrder(tasks: any[]): string[] | null {
  const indeg = new Map<string, number>();
  const adj = new Map<string, string[]>();
  for (const t of tasks) { indeg.set(t.task_id, 0); adj.set(t.task_id, []); }
  for (const t of tasks) {
    for (const dep of t.dependencies ?? []) {
      if (!indeg.has(dep)) continue;
      adj.get(dep).push(t.task_id);
      indeg.set(t.task_id, indeg.get(t.task_id) + 1);
    }
  }
  const queue = [...indeg.entries()].filter(([, d]) => d === 0).map(([id]) => id);
  const out: string[] = [];
  while (queue.length) {
    const n = queue.shift();
    out.push(n);
    for (const m of adj.get(n)) { indeg.set(m, indeg.get(m) - 1); if (indeg.get(m) === 0) queue.push(m); }
  }
  return out.length === tasks.length ? out : null;
}

function buildReachability(tasks: any[]): Map<string, Set<string>> {
  // reachable.get(X) = set of tasks reachable by following "X depends-on" edges transitively
  const deps = new Map<string, string[]>();
  for (const t of tasks) deps.set(t.task_id, t.dependencies ?? []);
  const memo = new Map<string, Set<string>>();
  const walk = (id: string, stack: Set<string>): Set<string> => {
    if (memo.has(id)) return memo.get(id);
    const acc = new Set<string>();
    for (const d of deps.get(id) ?? []) {
      if (stack.has(d)) continue;
      acc.add(d);
      for (const x of walk(d, new Set([...stack, d]))) acc.add(x);
    }
    memo.set(id, acc);
    return acc;
  };
  const result = new Map<string, Set<string>>();
  for (const t of tasks) result.set(t.task_id, walk(t.task_id, new Set([t.task_id])));
  return result;
}

function globsOverlap(a: string[], b: string[]): boolean {
  for (const x of a) for (const y of b) {
    if (x === y || globSubsumes(x, y) || globSubsumes(y, x)) return true;
  }
  return false;
}
