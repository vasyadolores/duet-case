import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { RunEvent, RunState, StartResult } from '../../shared/types.js';
import { TERMINAL_STATES } from '../../shared/types.js';
import { WORK_DIR_PREFIX } from '../../executor/sandbox.js';
import { SupervisedProcess, type StopResult } from '../agents/processSupervisor.js';
import type { JobFault } from './jobHost.js';
import type { ProcessOps } from './processTree.js';

export interface ControllerOptions {
  /** Исполняемый файл Node.js (в Electron — сам Electron с ELECTRON_RUN_AS_NODE). */
  nodeExecPath: string;
  nodeEnv?: Record<string, string>;
  executorScript: string;
  childScript: string;
  steps?: number;
  stepMs?: number;
  tempRoot?: string;
  /** Сколько ждать подтверждения завершения, прежде чем сообщить «Остановка не подтверждена». */
  confirmTimeoutMs?: number;
  /** Снимки ОС: вне Windows — механизм остановки; на Windows — только проверка после аварии помощника. */
  processOps?: ProcessOps;
  /** Неисправности помощника объекта задания — только для тестов. */
  jobFaults?: () => JobFault[];
}

interface Run {
  id: string;
  state: RunState;
  workDir: string;
  proc: SupervisedProcess | null;
  executorExited: boolean;
  exitCode: number | null;
  /** Цепочка операций над запуском: остановка и разбор завершения не идут одновременно. */
  queue: Promise<void>;
}

const now = (): string => new Date().toISOString();

/**
 * Управляющий модуль. Запускает технический тестовый исполнитель, передаёт
 * его события и сам проверяет, что исполнитель и все его дочерние процессы
 * завершены. На Windows исполнитель работает в собственном объекте задания:
 * остановка завершает задание целиком и подтверждается отсутствием активных
 * процессов задания. Слова исполнителя подтверждением не считаются.
 */
export class RunController extends EventEmitter<{ event: [RunEvent] }> {
  private readonly runs = new Map<string, Run>();
  private readonly opt: Required<Omit<ControllerOptions, 'processOps' | 'nodeEnv' | 'jobFaults'>> &
    Pick<ControllerOptions, 'processOps' | 'jobFaults'> & { nodeEnv: Record<string, string> };
  /** Запуск, который начат, но ещё не записан в `runs`. Резервируется синхронно. */
  private pendingStart: Promise<StartResult> | null = null;
  private shuttingDown = false;

  constructor(options: ControllerOptions) {
    super();
    this.opt = {
      nodeExecPath: options.nodeExecPath,
      nodeEnv: options.nodeEnv ?? {},
      executorScript: options.executorScript,
      childScript: options.childScript,
      steps: options.steps ?? 20,
      stepMs: options.stepMs ?? 600,
      tempRoot: options.tempRoot ?? os.tmpdir(),
      confirmTimeoutMs: options.confirmTimeoutMs ?? 10_000,
      processOps: options.processOps,
      jobFaults: options.jobFaults
    };
  }

  /** Запуск, который ещё не завершён подтверждённо (включая «Остановка не подтверждена»). */
  activeRunId(): string | null {
    for (const r of this.runs.values()) if (!TERMINAL_STATES.includes(r.state)) return r.id;
    return null;
  }

  /** Есть ли что останавливать: активный запуск или запуск, который ещё готовится. */
  isBusy(): boolean {
    return this.pendingStart !== null || this.activeRunId() !== null;
  }

  hasRun(runId: string): boolean {
    return this.runs.has(runId);
  }

  stateOf(runId: string): RunState | undefined {
    return this.runs.get(runId)?.state;
  }

  /** Пояснение к запуску от главного процесса (например, почему окно не закрыто). */
  annotate(runId: string, message: string): void {
    if (this.runs.has(runId)) this.emitEvent({ kind: 'info', runId, at: now(), message });
  }

  startControlCheck(): Promise<StartResult> {
    // Проверка и резерв выполняются синхронно, до первого await: второй
    // одновременный вызов увидит резерв и получит отказ.
    if (this.shuttingDown) return Promise.resolve({ ok: false, reason: 'Приложение закрывается.' });
    if (this.isBusy()) return Promise.resolve({ ok: false, reason: 'Предыдущий запуск ещё не завершён подтверждённо.' });
    const p = this.startReserved()
      .catch((err: unknown): StartResult => ({ ok: false, reason: `Не удалось начать проверку: ${String(err)}` }))
      .finally(() => {
        this.pendingStart = null;
      });
    this.pendingStart = p;
    return p;
  }

  private async startReserved(): Promise<StartResult> {
    const id = `run-${randomUUID()}`;
    const workDir = await fs.mkdtemp(path.join(this.opt.tempRoot, WORK_DIR_PREFIX));
    const run: Run = { id, state: 'starting', workDir, proc: null, executorExited: false, exitCode: null, queue: Promise.resolve() };
    this.runs.set(id, run);
    this.setState(run, 'starting', 'Запуск технического исполнителя');
    this.emitEvent({ kind: 'info', runId: id, at: now(), message: 'Временная папка проверки', workDir });

    const env: Record<string, string> = { ...this.opt.nodeEnv };
    for (const k of ['SystemRoot', 'SYSTEMROOT', 'TEMP', 'TMP', 'TMPDIR', 'PATH', 'Path']) {
      const v = process.env[k];
      if (v !== undefined) env[k] = v;
    }

    let proc: SupervisedProcess;
    try {
      proc = new SupervisedProcess({
        command: this.opt.nodeExecPath,
        args: [
          this.opt.executorScript,
          '--work-dir', workDir,
          '--child-script', this.opt.childScript,
          '--steps', String(this.opt.steps),
          '--step-ms', String(this.opt.stepMs)
        ],
        cwd: workDir, env, processOps: this.opt.processOps, jobFaults: this.opt.jobFaults
      });
    } catch (err) {
      this.setState(run, 'failed', `Исполнитель не запустился: ${String(err)}`);
      return { ok: true, runId: id };
    }
    run.proc = proc;
    proc.child.once('exit', (code) => {
      run.executorExited = true;
      run.exitCode = code;
      if (run.state === 'running') void this.enqueue(run, () => this.finishNaturally(run));
    });
    proc.child.stderr?.resume();
    proc.child.stdin?.on('error', () => undefined);
    if (proc.child.stdout) createInterface({ input: proc.child.stdout }).on('line', (line) => this.onExecutorLine(run, line));

    // Работа начинается только после того, как процесс под контролем: на
    // Windows — включён в объект задания и запущен, иначе — опознан в снимке ОС.
    const ready = await proc.track();
    if (run.state !== 'starting') return { ok: true, runId: id };
    if (!ready) {
      // Команда «go» не отправлена: дочерних процессов у исполнителя нет.
      const why = proc.failure ?? 'процесс исполнителя не удалось опознать в ОС.';
      this.setState(run, 'stopping', `Проверка не начата: ${why}`);
      const r = await proc.stop(0, this.opt.confirmTimeoutMs, false);
      if (r.confirmed) {
        this.setState(run, 'failed', `Проверка не начата: ${why} Исполнитель не работает.`);
        await this.cleanup(run);
      } else {
        this.setState(run, 'stop_unconfirmed', `Проверка не начата: ${why} Завершение не подтверждено. ${r.note ?? ''}`.trim(), r.remaining);
      }
      return { ok: true, runId: id };
    }
    if (proc.child.pid !== undefined) this.emitEvent({ kind: 'process', runId: id, at: now(), pid: proc.child.pid, role: 'executor' });
    this.setState(run, 'running', 'Проверка управления выполняется');
    if (run.executorExited) void this.enqueue(run, () => this.finishNaturally(run));
    else proc.child.stdin?.write('go\n');
    return { ok: true, runId: id };
  }

  /** «Стоп»: завершить исполнитель и всё его дерево, затем подтвердить завершение. */
  stop(runId: string): Promise<void> {
    const run = this.runs.get(runId);
    if (!run) return Promise.reject(new Error('Неизвестный запуск'));
    // «Останавливается…» показывается сразу, даже если очередь занята проверкой.
    if (!TERMINAL_STATES.includes(run.state) && run.state !== 'stopping') this.setState(run, 'stopping', 'Останавливается…');
    return this.enqueue(run, () => this.stopNow(run));
  }

  /**
   * Завершить все активные запуски (закрытие приложения). Сначала дожидается
   * запуска, который ещё готовится, чтобы он не остался незамеченным.
   * Возвращает true, только если завершение каждого запуска подтверждено.
   */
  async shutdown(): Promise<boolean> {
    this.shuttingDown = true;
    try {
      if (this.pendingStart) await this.pendingStart;
      const active = [...this.runs.values()].filter((r) => !TERMINAL_STATES.includes(r.state));
      await Promise.all(active.map((r) => this.stop(r.id).catch(() => undefined)));
      return active.every((r) => TERMINAL_STATES.includes(r.state));
    } finally {
      this.shuttingDown = false;
    }
  }

  private enqueue(run: Run, op: () => Promise<void>): Promise<void> {
    const next = run.queue.then(op, op);
    run.queue = next.catch(() => undefined);
    return next;
  }

  private onExecutorLine(run: Run, line: string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (typeof msg !== 'object' || msg === null) return;
    const m = msg as Record<string, unknown>;
    if (m.type === 'progress' && Number.isInteger(m.step) && Number.isInteger(m.total)) {
      this.emitEvent({
        kind: 'progress', runId: run.id, at: now(),
        step: m.step as number, total: m.total as number,
        message: typeof m.message === 'string' ? m.message.slice(0, 200) : ''
      });
    } else if (m.type === 'child' && Number.isInteger(m.pid)) {
      // Только для показа: что завершать, решает объект задания (или снимок ОС), а не исполнитель.
      this.emitEvent({ kind: 'process', runId: run.id, at: now(), pid: m.pid as number, role: 'child' });
    }
  }

  /** Завершить процессы запуска и подтвердить это. Без мягкой остановки: «Стоп» — сразу. */
  private terminate(run: Run): Promise<StopResult> {
    if (!run.proc) return Promise.resolve({ confirmed: true, remaining: [] });
    return run.proc.stop(0, this.opt.confirmTimeoutMs, false);
  }

  private async stopNow(run: Run): Promise<void> {
    if (TERMINAL_STATES.includes(run.state)) return;
    if (run.state !== 'stopping') this.setState(run, 'stopping', 'Останавливается…');
    const r = await this.terminate(run);
    if (r.confirmed) {
      this.setState(run, 'stopped', `Исполнитель и его дочерние процессы завершены. ${r.note ?? 'ОС подтверждает завершение.'}`.trim());
      await this.cleanup(run);
    } else {
      this.setState(run, 'stop_unconfirmed', `Остановка не подтверждена. ${r.note ?? ''}`.trim(), r.remaining.filter((p) => p > 0));
    }
  }

  /** Исполнитель завершился сам: убедиться, что после него ничего не осталось. */
  private async finishNaturally(run: Run): Promise<void> {
    if (run.state !== 'running') return;
    const r = await this.terminate(run);
    if (!r.confirmed) {
      this.setState(run, 'stop_unconfirmed',
        `Исполнитель завершился, но завершение его процессов не подтверждено. ${r.note ?? ''}`.trim(), r.remaining.filter((p) => p > 0));
      return;
    }
    if (run.exitCode === 0) this.setState(run, 'completed', 'Все шаги выполнены. Процессы завершены.');
    else this.setState(run, 'failed', `Исполнитель завершился с ошибкой (код ${run.exitCode ?? 'нет'}). Процессы завершены. ${r.note ?? ''}`.trim());
    await this.cleanup(run);
  }

  private async cleanup(run: Run): Promise<void> {
    const dir = path.resolve(run.workDir);
    const root = path.resolve(this.opt.tempRoot);
    if (path.dirname(dir) !== root || !path.basename(dir).startsWith(WORK_DIR_PREFIX)) return;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  private setState(run: Run, state: RunState, message: string, remainingPids?: number[]): void {
    run.state = state;
    const ev: RunEvent = { kind: 'state', runId: run.id, at: now(), state, message };
    if (remainingPids) ev.remainingPids = remainingPids;
    this.emitEvent(ev);
  }

  private emitEvent(ev: RunEvent): void {
    this.emit('event', ev);
  }
}
