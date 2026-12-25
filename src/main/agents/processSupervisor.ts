import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import { JobProcess, type JobFault } from '../controller/jobHost.js';
import { descendantsOf, identity, startedMs, systemProcessOps, type KnownProc, type ProcEntry, type ProcessOps } from '../controller/processTree.js';

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface StopResult {
  confirmed: boolean;
  remaining: number[];
  /** Как получено подтверждение или почему его нет (объект задания). */
  note?: string;
}

/** То, что адаптерам нужно от процесса: каналы, PID, код выхода и события exit/error. */
export interface ProcessHandle {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  readonly pid?: number | undefined;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
  once(event: 'exit', listener: (code: number | null) => void): this;
  once(event: 'error', listener: (err: Error) => void): this;
}

export interface SupervisedOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  processOps?: ProcessOps;
  /** Неисправности помощника объекта задания — только для тестов. */
  jobFaults?: () => JobFault[];
  /** Объект задания Windows; по умолчанию — на Windows. Вне Windows — снимки ОС. */
  useJob?: boolean;
}

/**
 * Процесс интеграции, принадлежащий приложению. На Windows он запускается
 * приостановленным в собственном объекте задания (Job Object), а остановка
 * завершает задание целиком и подтверждается отсутствием активных процессов
 * задания. Другие процессы (в том числе чужие сессии Codex) не затрагиваются.
 *
 * Вне Windows — прежний механизм: потомки по снимку ОС (PPID и время запуска).
 * Его ограничение: между снимком и завершением остаётся окно; потомок,
 * переживший промежуточного родителя, может быть не найден.
 */
export class SupervisedProcess {
  readonly child: ProcessHandle;
  /** Объект задания (Windows); null — механизм снимков. */
  readonly job: JobProcess | null;
  private readonly ops: ProcessOps;
  private readonly spawnedAt = Date.now();
  private root: KnownProc | null = null;
  private exitedAt: number | null = null;
  /** Найденные потомки — помнятся до подтверждённой очистки. */
  private readonly known: ProcEntry[] = [];
  private stopping: Promise<StopResult> | null = null;
  private cleaned = false;
  readonly exited: Promise<void>;

  constructor(opts: SupervisedOptions) {
    this.ops = opts.processOps ?? systemProcessOps;
    const useJob = opts.useJob ?? process.platform === 'win32';
    this.job = useJob
      ? new JobProcess({ command: opts.command, args: opts.args, cwd: opts.cwd, env: opts.env, faults: opts.jobFaults, processOps: this.ops })
      : null;
    this.child = this.job ?? spawn(opts.command, opts.args, { cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false });
    this.exited = new Promise((resolve) => {
      this.child.once('exit', () => {
        this.exitedAt = Date.now();
        if (this.root && this.root.deadBy === undefined) this.root.deadBy = this.exitedAt;
        resolve();
      });
      this.child.once('error', () => resolve());
    });
  }

  get alive(): boolean {
    return this.exitedAt === null && this.child.exitCode === null && this.child.signalCode === null;
  }

  /** Причина, по которой процесс не запущен в объекте задания. */
  get failure(): string | null {
    return this.job?.failure ?? null;
  }

  /**
   * Готовность к работе. В объекте задания — процесс включён в задание и
   * запущен. В режиме снимков — личность процесса записана по снимку ОС.
   */
  async track(): Promise<boolean> {
    if (this.job) return this.job.ready;
    const pid = this.child.pid;
    if (pid === undefined) return false;
    try {
      const snap = await this.ops.snapshot();
      const e = snap.find((p) => p.pid === pid);
      const ms = e ? startedMs(e.started) : null;
      if (e && this.alive && (ms === null || ms >= this.spawnedAt - 1500)) {
        this.root = { ...e };
        return true;
      }
    } catch {
      // без снимка остановка будет проверена только по коду выхода
    }
    return false;
  }

  /**
   * Завершить процесс и его потомков. Сначала мягко (закрыть stdin), затем
   * через дескриптор. Возвращает true, если код выхода получен и снимок ОС
   * не показывает связанных живых потомков.
   */
  stop(graceMs = 3000, confirmMs = 8000, soft = true): Promise<StopResult> {
    // Успех запоминается только после подтверждённой очистки; до этого каждый
    // вызов проверяет заново. Параллельные вызовы ждут одну и ту же остановку.
    if (this.cleaned) return Promise.resolve({ confirmed: true, remaining: [] });
    if (!this.stopping) {
      this.stopping = (this.job ? this.doStopJob(this.job, graceMs, confirmMs, soft) : this.doStop(graceMs, confirmMs, soft))
        .then((r) => {
          if (r.confirmed) this.cleaned = true;
          return r;
        })
        .finally(() => {
          this.stopping = null;
        });
    }
    return this.stopping;
  }

  /** Подтверждена ли очистка процесса и всех найденных потомков. */
  get isCleaned(): boolean {
    return this.cleaned;
  }

  /** Корень для поиска потомков: по снимку, а если его нет — по PID и времени запуска. */
  private rootForSearch(): KnownProc | null {
    if (this.root) return this.root;
    const pid = this.child.pid;
    if (pid === undefined) return null;
    const started = process.platform === 'win32'
      ? ((BigInt(this.spawnedAt - 1500) + 11_644_473_600_000n) * 10_000n).toString()
      : new Date(this.spawnedAt - 1500).toString();
    const r: KnownProc = { pid, ppid: 0, started };
    if (this.exitedAt !== null) r.deadBy = this.exitedAt;
    return r;
  }

  private remember(found: ProcEntry[]): void {
    for (const d of found) if (!this.known.some((k) => identity(k) === identity(d))) this.known.push(d);
  }

  /**
   * Объект задания: мягкая остановка (закрыть stdin), затем TerminateJobObject
   * для всего задания. Подтверждение — нет активных процессов задания.
   * Только после него помощник выходит; до этого задание остаётся под контролем.
   */
  private async doStopJob(job: JobProcess, graceMs: number, confirmMs: number, soft: boolean): Promise<StopResult> {
    if (soft && this.alive && (await job.ready)) {
      this.child.stdin?.end();
      await Promise.race([this.exited, delay(graceMs)]);
    }
    const r = await job.terminate(confirmMs);
    if (!r.confirmed) return r;
    if (!(await job.close())) return { confirmed: false, remaining: job.helperPid ? [job.helperPid] : [], note: 'Помощник управления процессами не завершился.' };
    return r;
  }

  private async doStop(graceMs: number, confirmMs: number, soft: boolean): Promise<StopResult> {
    if (!this.root && this.alive) await this.track();
    const root = this.rootForSearch();
    // Потомков ищем, пока корень жив: так связь по PPID надёжнее. Найденные
    // запоминаются и проверяются при каждой следующей попытке.
    if (root) {
      try {
        this.remember(descendantsOf([root, ...this.known], await this.ops.snapshot()));
      } catch {
        // проверим ниже
      }
    }
    if (this.alive && soft) {
      this.child.stdin?.end();
      await Promise.race([this.exited, delay(graceMs)]);
    }
    if (this.alive) {
      this.ops.killOwnChild(this.child as ChildProcess);
      await Promise.race([this.exited, delay(graceMs)]);
    }
    if (this.alive) return { confirmed: false, remaining: this.child.pid ? [this.child.pid] : [] };
    const searchRoot = this.rootForSearch();
    if (!searchRoot) return { confirmed: false, remaining: [] };
    if (searchRoot.deadBy === undefined && this.exitedAt !== null) searchRoot.deadBy = this.exitedAt;

    const deadline = Date.now() + confirmMs;
    let finalCheck = false;
    for (;;) {
      let snap: ProcEntry[];
      try {
        snap = await this.ops.snapshot();
      } catch {
        return { confirmed: false, remaining: [] };
      }
      const alive = new Set(snap.map(identity));
      this.remember(descendantsOf([searchRoot, ...this.known], snap));
      const left = this.known.filter((k) => alive.has(identity(k)));
      if (left.length === 0) return { confirmed: true, remaining: [] };
      // Завершаем только сразу после снимка, подтвердившего личность.
      for (const k of left) await this.ops.kill(k.pid).catch(() => undefined);
      if (Date.now() >= deadline) {
        // Ещё один снимок проверит результат только что отправленного завершения.
        if (finalCheck) return { confirmed: false, remaining: left.map((k) => k.pid) };
        finalCheck = true;
      }
      await delay(250);
    }
  }
}
