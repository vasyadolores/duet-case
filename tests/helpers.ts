import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(fileURLToPath(new URL('.', import.meta.url)), '..');
export const executorScript = path.join(root, 'dist', 'executor', 'testExecutor.js');
export const childScript = path.join(root, 'dist', 'executor', 'testChild.js');

/** Независимая от управляющего модуля проверка: существует ли процесс. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function waitFor<T>(fn: () => T | undefined | null | false, timeoutMs = 15_000, what = 'условие'): Promise<T> {
  const end = Date.now() + timeoutMs;
  for (;;) {
    const v = fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`Не дождались: ${what}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** Убрать процессы, если тест упал посреди проверки. */
export function forceKill(pids: number[]): void {
  for (const pid of pids) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // уже завершён
    }
  }
}
