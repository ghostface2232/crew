// The board imports this at runtime, so it must import nothing from Node.
import type { Job } from './jobs.ts';

type ListFields = 'id' | 'kind' | 'role' | 'agent' | 'title' | 'state' | 'phase' | 'project' | 'root' | 'cwd'
  | 'lead' | 'mission' | 'missionStep' | 'taskId' | 'exclusive' | 'runsApp' | 'ask' | 'debate'
  | 'createdAt' | 'activeAt' | 'endedAt' | 'turns' | 'stalled' | 'waiting' | 'error' | 'tokens' | 'seq'
  | 'delivered' | 'cleanupPending';

export type JobSummary = Pick<Job, ListFields> & {
  worktree: Pick<NonNullable<Job['worktree']>, 'path'> | null;
  result: { stat: string } | null;
  receipts?: { check?: { exit: number | null; skipped?: string } }[];
  news?: { acked: boolean }[];
};

/** List readers need the latest check status and whether unread news exists, regardless of the number of turns. */
export function jobSummary(job: Omit<Job, 'prompt' | 'instructions'>): JobSummary {
  const { id, kind, role, agent, title, state, phase, project, root, cwd, lead, mission, missionStep, taskId,
    exclusive, runsApp, ask, debate, createdAt, activeAt, endedAt, turns, stalled, waiting, error, tokens,
    seq, delivered, cleanupPending } = job;
  const check = job.receipts?.at(-1)?.check;
  return {
    id, kind, role, agent, title, state, phase, project, root, cwd, lead, mission, missionStep, taskId,
    exclusive, runsApp, ask, debate, createdAt, activeAt, endedAt, turns, stalled, waiting, error, tokens,
    seq, delivered, cleanupPending,
    worktree: job.worktree ? { path: job.worktree.path } : null,
    result: job.result ? { stat: job.result.stat } : null,
    receipts: check ? [{ check: { exit: check.exit, skipped: check.skipped } }] : undefined,
    news: job.news?.some((item) => !item.acked) ? [{ acked: false }] : undefined,
  };
}
