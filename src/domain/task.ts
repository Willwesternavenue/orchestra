// @ts-nocheck

export const TASK_STATUSES = [
  'PENDING', 'BLOCKED', 'READY', 'RUNNING', 'VERIFYING',
  'PASSED', 'FAILED', 'COMMITTED', 'ESCALATED'
] as const;

export type TaskStatus = (typeof TASK_STATUSES)[number];

const TASK_TRANSITIONS: Record<string, string[]> = {
  PENDING: ['READY', 'BLOCKED'],
  BLOCKED: ['READY'],
  READY: ['RUNNING'],
  RUNNING: ['VERIFYING', 'FAILED'],
  VERIFYING: ['PASSED', 'FAILED'],
  PASSED: ['COMMITTED', 'FAILED'],
  FAILED: ['READY', 'ESCALATED'],
  COMMITTED: [],
  ESCALATED: ['READY']
};

export function isTaskStatus(value: string): boolean {
  return TASK_STATUSES.includes(value);
}

export function canTaskTransition(from: string, to: string): boolean {
  return (TASK_TRANSITIONS[from] ?? []).includes(to);
}

export function assertTaskTransition(from: string, to: string): void {
  if (!canTaskTransition(from, to)) {
    throw new Error(`Invalid task transition: ${from} -> ${to}`);
  }
}
