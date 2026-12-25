import type { RunEvent, RunState } from '../shared/types';
import { TERMINAL_STATES } from '../shared/types';

// Состояние запуска в интерфейсе собирается только из событий управляющего модуля.
export interface RunView {
  runId: string;
  state: RunState;
  message: string;
  step: number;
  total: number;
  progressText: string;
  executorPid: number | null;
  childPid: number | null;
  workDir: string | null;
  remainingPids: number[];
  /** Пояснение главного процесса; сбрасывается при смене состояния. */
  note: string | null;
}

export function applyRunEvent(runs: Record<string, RunView>, ev: RunEvent): Record<string, RunView> {
  const prev: RunView = runs[ev.runId] ?? {
    runId: ev.runId, state: 'starting', message: '', step: 0, total: 0, progressText: '',
    executorPid: null, childPid: null, workDir: null, remainingPids: [], note: null
  };
  const next: RunView = { ...prev };
  switch (ev.kind) {
    case 'state':
      next.state = ev.state;
      next.message = ev.message;
      next.remainingPids = ev.remainingPids ?? [];
      next.note = null;
      break;
    case 'progress':
      next.step = ev.step;
      next.total = ev.total;
      next.progressText = ev.message;
      break;
    case 'process':
      if (ev.role === 'executor') next.executorPid = ev.pid;
      else if (ev.role === 'child') next.childPid = ev.pid;
      break;
    case 'info':
      if (ev.workDir) next.workDir = ev.workDir;
      else next.note = ev.message;
      break;
  }
  return { ...runs, [ev.runId]: next };
}

export const isActive = (r: RunView): boolean => !TERMINAL_STATES.includes(r.state);
