import fs from 'node:fs';
import path from 'node:path';
import { SupervisedProcess } from '../agents/processSupervisor.js';
import type { JobFault } from '../controller/jobHost.js';
import type { GitRunner, RunResult } from './git.js';

// Запуск Git для подготовки рабочих копий: через объект задания Windows
// (SupervisedProcess), без оболочки, с ограничением времени и размера вывода.
// Все свои процессы можно остановить разом (закрытие приложения).

/** Полный путь к git.exe из PATH (Job Object запускает только полный путь). */
export function locateGit(env: NodeJS.ProcessEnv = process.env): string | null {
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const dir of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      if (fs.statSync(p).isFile()) return p;
    } catch {
      // нет в этой папке
    }
  }
  return null;
}

/** Переменные, через которые окружение могло бы подменить репозиторий или настройки Git. */
const GIT_ENV_OVERRIDES = /^(GIT_DIR|GIT_WORK_TREE|GIT_INDEX_FILE|GIT_OBJECT_DIRECTORY|GIT_ALTERNATE_OBJECT_DIRECTORIES|GIT_COMMON_DIR|GIT_NAMESPACE|GIT_CEILING_DIRECTORIES_IGNORED|GIT_CONFIG_PARAMETERS|GIT_CONFIG_COUNT|GIT_CONFIG_KEY_\d+|GIT_CONFIG_VALUE_\d+|GIT_CONFIG|GIT_CONFIG_GLOBAL|GIT_CONFIG_SYSTEM|GIT_EXTERNAL_DIFF)$/;

export function gitEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!GIT_ENV_OVERRIDES.test(k.toUpperCase())) env[k] = v;
  return { ...env, GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C', LANG: 'C' };
}

export interface JobGitOptions {
  /** Полный путь к git.exe; null — Git не найден. */
  gitPath: string | null;
  /** Рабочая папка самих процессов Git (папка данных Dashboard, не проект). */
  cwd: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutput?: number;
  jobFaults?: () => JobFault[];
}

export class JobGitRunner {
  private readonly owned = new Set<SupervisedProcess>();
  private aborted = false;
  private readonly env: NodeJS.ProcessEnv;

  constructor(private readonly opt: JobGitOptions) {
    this.env = gitEnv(opt.env ?? process.env);
  }

  /** Есть ли процессы, остановка которых ещё не подтверждена. */
  get busy(): boolean {
    return this.owned.size > 0;
  }

  /** Как GitRunner, но с собственным сроком для долгих команд. */
  runner(timeoutMs?: number): GitRunner {
    return (args) => this.run(args, timeoutMs);
  }

  async run(args: string[], timeoutMs = this.opt.timeoutMs ?? 15_000): Promise<RunResult> {
    if (!this.opt.gitPath) return { code: null, stdout: '', stderr: '', error: Object.assign(new Error('git не найден'), { code: 'ENOENT' }) };
    if (this.aborted) return { code: null, stdout: '', stderr: '', error: Object.assign(new Error('остановлено'), { code: 'EABORTED' }) };
    const limit = this.opt.maxOutput ?? 4 * 1024 * 1024;
    const p = new SupervisedProcess({
      command: this.opt.gitPath, args: ['-c', 'core.fsmonitor=false', ...args], cwd: this.opt.cwd, env: this.env, jobFaults: this.opt.jobFaults
    });
    this.owned.add(p);
    let stdout = '';
    let stderr = '';
    let overflow = false;
    let killed = false;
    const cap = (which: 'out' | 'err') => (d: Buffer) => {
      if (which === 'out') stdout += d.toString('utf8');
      else stderr += d.toString('utf8');
      if (!overflow && stdout.length + stderr.length > limit) {
        overflow = true;
        void p.stop(0, 5000, false);
      }
    };
    p.child.stdout?.on('data', cap('out'));
    p.child.stderr?.on('data', cap('err'));
    p.child.stdin?.on('error', () => undefined);
    p.child.stdin?.end();
    const ended = Promise.all([p.child.stdout, p.child.stderr].map((s) => (s ? new Promise<void>((r) => { s.once('end', () => r()); s.once('close', () => r()); }) : Promise.resolve())));
    const timer = setTimeout(() => {
      killed = true;
      void p.stop(0, 5000, false);
    }, timeoutMs);
    const ready = await p.track();
    await p.exited;
    clearTimeout(timer);
    // Подтвердить, что в задании не осталось процессов (в том числе потомков git).
    // Конец stdout приходит только после этого: канал держит служебный conhost.exe,
    // который остаётся в задании до его остановки. Данные git к этому моменту уже в канале.
    const res = await p.stop(0, 5000, false);
    if (res.confirmed) this.owned.delete(p);
    await Promise.race([ended, new Promise((r) => setTimeout(r, 2000))]);
    if (!ready) return { code: null, stdout, stderr, error: Object.assign(new Error(p.failure ?? 'запуск не удался'), { code: 'EJOB' }) };
    if (this.aborted) return { code: null, stdout, stderr, error: Object.assign(new Error('остановлено'), { code: 'EABORTED' }) };
    if (killed) return { code: null, stdout, stderr, error: Object.assign(new Error('срок истёк'), { code: 'ETIMEDOUT', killed: true }) };
    if (overflow) return { code: null, stdout, stderr, error: Object.assign(new Error('слишком большой вывод'), { code: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' }) };
    return { code: p.child.exitCode, stdout, stderr };
  }

  /** После подтверждённой отмены (не закрытия) — снова разрешить запуски. */
  resume(): boolean {
    if (this.owned.size > 0) return false;
    this.aborted = false;
    return true;
  }

  /** Остановить все свои процессы Git и запретить новые. true — остановка подтверждена. */
  async abortAll(): Promise<boolean> {
    this.aborted = true;
    const results = await Promise.all([...this.owned].map(async (p) => {
      const r = await p.stop(0, 5000, false);
      if (r.confirmed) this.owned.delete(p);
      return r.confirmed;
    }));
    return results.every(Boolean);
  }
}
