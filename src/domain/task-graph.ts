export function validateTaskGraph(tasks: Array<{ id: string; dependencies: string[] }>): string[] {
  const errors: string[] = [];
  const ids = new Set(tasks.map((t) => t.id));
  for (const task of tasks) {
    for (const dep of task.dependencies) {
      if (dep === task.id) errors.push(`Task ${task.id} depends on itself (self dependency)`);
      else if (!ids.has(dep)) errors.push(`Task ${task.id} depends on unknown task ${dep}`);
    }
  }
  // Kahn 法で循環検出
  const indegree = new Map<string, number>(tasks.map((t) => [t.id, 0]));
  const dependents = new Map<string, string[]>();
  for (const task of tasks) {
    for (const dep of task.dependencies) {
      if (!ids.has(dep) || dep === task.id) continue;
      indegree.set(task.id, (indegree.get(task.id) ?? 0) + 1);
      dependents.set(dep, [...(dependents.get(dep) ?? []), task.id]);
    }
  }
  const queue = tasks.filter((t) => (indegree.get(t.id) ?? 0) === 0).map((t) => t.id);
  let visited = 0;
  while (queue.length > 0) {
    const id = queue.shift() as string;
    visited += 1;
    for (const next of dependents.get(id) ?? []) {
      indegree.set(next, (indegree.get(next) ?? 0) - 1);
      if (indegree.get(next) === 0) queue.push(next);
    }
  }
  if (visited < tasks.length) errors.push('Task graph contains a dependency cycle');
  return errors;
}
