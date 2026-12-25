import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { identity, systemProcessOps, type ProcessOps } from './processTree.js';

// Управление процессом через объект задания Windows (Job Object). Сам объект
// создаёт и держит помощник dashboard-jobhost.exe (src/native/jobhost): Node не
// умеет создавать процесс приостановленным и не имеет доступа к Win32 без
// нативного модуля. Протокол канала управления описан в JobHost.cs.

export const JOBHOST_NAME = 'dashboard-jobhost.exe';

/** Неисправности помощника — только для тестов. */
export type JobFault = 'no-terminate' | 'deny-assign' | 'pause-after-create';

export interface JobMember {
  pid: number;
  /** Время запуска (FILETIME, десятичная строка) — как `started` в снимках processTree. */
  started: string;
}

export interface JobStopResult {
  confirmed: boolean;
  remaining: number[];
  /** Как получено подтверждение или почему его нет. */
  note: string;
}

/** Путь к собранному помощнику: dist/jobhost рядом с dist/main (или из исходников в тестах). */
export function locateJobHost(): string | null {
  const candidates = [
    path.resolve(__dirname, '..', '..', 'jobhost', JOBHOST_NAME),
    path.resolve(__dirname, '..', '..', '..', 'dist', 'jobhost', JOBHOST_NAME)
  ];
  return candidates.find((p) => fs.existsSync(p)) ?? null;
}

/**
 * Аргумент командной строки Windows по правилам CommandLineToArgvW / CRT —
 * так же, как его кавычит libuv (то есть прежний spawn в Node).
 */
export function quoteWindowsArg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/.test(arg)) return arg;
  let out = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '"') {
      out += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      out += '\\'.repeat(backslashes) + ch;
      backslashes = 0;
    }
  }
  return out + '\\'.repeat(backslashes * 2) + '"';
}

function pidExists(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Время запуска от помощника (GetProcessTimes, точность 100 нс) приводится к
 * точности снимка ОС (Win32_Process.CreationDate — микросекунды). Иначе живой
 * процесс не совпал бы со своей записью в снимке, и проверка после аварии
 * помощника ложно сочла бы его завершённым.
 */
function toSnapshotPrecision(filetime: string): string {
  return /^\d+$/.test(filetime) ? ((BigInt(filetime) / 10n) * 10n).toString() : filetime;
}

const b64 = (s: string) =>Buffer.from(s, 'utf8').toString('base64');
const unb64 = (s: string) => Buffer.from(s, 'base64').toString('utf8');
const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export interface JobProcessOptions {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  hostPath?: string;
  /** Неисправности для тестов; читаются при запуске и при каждой остановке. */
  faults?: () => JobFault[];
  /** Снимки ОС — только для проверки после аварии помощника. */
  processOps?: ProcessOps;
  setupTimeoutMs?: number;
}

/**
 * Процесс внутри собственного объекта задания. По интерфейсу похож на
 * ChildProcess: stdin/stdout/stderr — каналы целевого процесса (помощник
 * передаёт ему свои), `pid` и `exitCode` — целевого процесса, событие
 * 'exit' — выход целевого процесса (или потеря управления до него).
 */
export class JobProcess extends EventEmitter {
  readonly stdin: Writable | null;
  readonly stdout: Readable | null;
  readonly stderr: Readable | null;
  pid: number | undefined;
  exitCode: number | null = null;
  readonly signalCode: NodeJS.Signals | null = null;
  /** true — процесс в задании и запущен; false — запуск не состоялся. */
  readonly ready: Promise<boolean>;
  /** Причина, по которой процесс не был запущен в задании. */
  failure: string | null = null;
  /** Известные процессы задания: личность подтверждена помощником через IsProcessInJob. */
  readonly members = new Map<string, JobMember>();
  /** Подтверждено, что процесс, созданный при неудачном запуске, завершён (или не создавался). */
  private failedClean = false;
  /** PID процесса, созданного при неудачном запуске, если его завершение не подтверждено. */
  private failedPid: number | null = null;
  /** PID созданного, ещё не запущенного процесса — сообщается только при неисправности pause-after-create. */
  createdPid: number | null = null;
  private readonly host: ChildProcess;
  private readonly server: net.Server;
  private control: net.Socket | null = null;
  private readonly ops: ProcessOps;
  private readonly faults: () => JobFault[];
  private hostExited = false;
  private readonly hostExit: Promise<void>;
  private rootExited = false;
  private pending: ((line: string | null) => void) | null = null;
  private closed = false;

  constructor(opts: JobProcessOptions) {
    super();
    this.ops = opts.processOps ?? systemProcessOps;
    this.faults = opts.faults ?? (() => []);
    const hostPath = opts.hostPath ?? locateJobHost();
    const pipeName = `dashboard-job-${randomBytes(16).toString('hex')}`;
    const secret = randomBytes(24).toString('hex');
    this.server = net.createServer();
    this.host = spawn(hostPath ?? 'dashboard-jobhost-not-built', [pipeName], {
      cwd: opts.cwd, env: opts.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, shell: false
    });
    this.stdin = this.host.stdin;
    this.stdout = this.host.stdout;
    this.stderr = this.host.stderr;
    // Секрет — первая строка stdin помощника; дальше stdin принадлежит целевому процессу.
    this.host.stdin?.write(secret + '\n');
    this.host.stdin?.on('error', () => undefined);
    this.hostExit = new Promise<void>((resolve) => {
      this.host.once('exit', () => {
        this.hostExited = true;
        resolve();
      });
      this.host.once('error', () => {
        this.hostExited = true;
        resolve();
      });
    });
    this.ready = hostPath
      ? this.setup(pipeName, secret, opts, opts.setupTimeoutMs ?? 20_000)
      : Promise.resolve(this.fail('Помощник управления процессами не собран (dist/jobhost). Выполните npm run build.', true));
    void this.ready.then((ok) => {
      if (!ok) this.finishRoot(null);
    });
    void this.hostExit.then(() => this.finishRoot(null));
  }

  get helperPid(): number | undefined {
    return this.host.pid;
  }

  get helperAlive(): boolean {
    return !this.hostExited;
  }

  private fail(message: string, clean: boolean): false {
    this.failure = message;
    this.failedClean = clean;
    return false;
  }

  private finishRoot(code: number | null): void {
    if (this.rootExited) return;
    this.rootExited = true;
    if (code !== null) this.exitCode = code;
    this.emit('exit', code);
  }

  private async setup(pipeName: string, secret: string, opts: JobProcessOptions, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    const accepted = new Promise<net.Socket | null>((resolve) => {
      this.server.on('connection', (sock) => {
        // Принимается одно подключение — с верным секретом в первой строке.
        const rl = createInterface({ input: sock });
        rl.once('line', (line) => {
          const got = Buffer.from(line.startsWith('HELLO ') ? line.slice(6) : '');
          const want = Buffer.from(secret);
          if (this.control || got.length !== want.length || !timingSafeEqual(got, want)) {
            sock.destroy();
            return;
          }
          this.control = sock;
          this.server.close();
          rl.on('line', (l) => this.onLine(l));
          sock.on('close', () => this.resolvePending(null));
          sock.on('error', () => undefined);
          resolve(sock);
        });
        sock.on('error', () => undefined);
      });
      this.server.on('error', () => resolve(null));
      void this.hostExit.then(() => resolve(null));
      setTimeout(() => resolve(null), Math.max(0, deadline - Date.now()));
    });
    this.server.listen(`\\\\.\\pipe\\${pipeName}`);
    const sock = await accepted;
    if (!sock) {
      this.server.close();
      await this.killHost();
      return this.fail('Помощник управления процессами не подключился.', true);
    }
    const app = path.resolve(opts.command);
    const cmdline = [app, ...opts.args].map(quoteWindowsArg).join(' ');
    const faults = this.faults();
    const reply = this.waitLine((l) => l.startsWith('STARTED ') || l.startsWith('FAILED '), Math.max(1000, deadline - Date.now()));
    sock.write(`SPAWN ${b64(app)} ${b64(cmdline)} ${b64(opts.cwd)} ${faults.length ? faults.join(',') : '-'}\n`);
    const line = await reply;
    if (line?.startsWith('STARTED ')) {
      const [, pid, started] = line.split(' ');
      this.pid = Number(pid);
      const m = { pid: this.pid, started: toSnapshotPrecision(started!) };
      this.members.set(identity(m), m);
      return true;
    }
    if (line?.startsWith('FAILED ')) {
      const [, stage, code, pid, terminated, what] = line.split(' ');
      if (Number(pid) > 0) this.pid = Number(pid);
      if (!(await this.waitHostExit(5000))) await this.killHost();
      const clean = Number(pid) === 0 || terminated === '1';
      if (!clean) this.failedPid = Number(pid);
      return this.fail(`Процесс не запущен в объекте задания: ${unb64(what ?? '')} (этап ${stage}, код ошибки Windows ${code}).` +
        (clean ? ' Процесс не начинал работу.' : ' Завершение процесса не подтверждено.'), clean);
    }
    await this.killHost();
    // Процесс мог быть уже создан (в задании, приостановленным): его и проверяем.
    if (this.createdPid !== null) this.failedPid = this.createdPid;
    return this.fail('Помощник управления процессами не ответил на запуск.', false);
  }

  private onLine(line: string): void {
    if (line.startsWith('CREATED ')) {
      this.createdPid = Number(line.split(' ')[1]);
    } else if (line.startsWith('PROC ')) {
      const [, pid, started] = line.split(' ');
      const m = { pid: Number(pid), started: toSnapshotPrecision(started!) };
      this.members.set(identity(m), m);
    } else if (line.startsWith('ROOTEXIT ')) {
      this.finishRoot(Number(line.split(' ')[1]));
    }
    this.resolvePending(line);
  }

  private matcher: ((line: string) => boolean) | null = null;

  private resolvePending(line: string | null): void {
    if (!this.pending) return;
    if (line !== null && this.matcher && !this.matcher(line)) return;
    const p = this.pending;
    this.pending = null;
    this.matcher = null;
    p(line);
  }

  /** Ждать строку от помощника; null — канал закрыт или срок истёк. */
  private waitLine(match: (line: string) => boolean, timeoutMs: number): Promise<string | null> {
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        if (this.pending === done) {
          this.pending = null;
          this.matcher = null;
        }
        resolve(null);
      }, timeoutMs);
      const done = (line: string | null) => {
        clearTimeout(t);
        resolve(line);
      };
      this.pending = done;
      this.matcher = match;
    });
  }

  private async waitHostExit(ms: number): Promise<boolean> {
    await Promise.race([this.hostExit, delay(ms)]);
    return this.hostExited;
  }

  /** Завершить сам помощник через его дескриптор в Node (это собственный дочерний процесс). */
  private async killHost(): Promise<void> {
    if (!this.hostExited) this.host.kill('SIGKILL');
    await this.waitHostExit(5000);
  }

  /**
   * Завершить все процессы задания (TerminateJobObject) и дождаться, пока в
   * задании не останется активных процессов. Подтверждение — только по
   * QueryInformationJobObject; после аварии помощника — проверка известных
   * процессов задания снимком ОС.
   */
  async terminate(waitMs: number): Promise<JobStopResult> {
    const ready = await this.ready;
    if (!ready) {
      if (this.failedClean) return { confirmed: true, remaining: [], note: this.failure ?? 'Процесс не запускался.' };
      if (this.failedPid !== null) {
        // Процесс вне задания и без известного времени запуска: проверка по PID
        // осторожная — повторно выданный PID даст «не подтверждено», а не ложный успех.
        if (!pidExists(this.failedPid)) return { confirmed: true, remaining: [], note: this.failure ?? '' };
        return { confirmed: false, remaining: [this.failedPid], note: this.failure ?? '' };
      }
      return { confirmed: false, remaining: [], note: this.failure ?? 'Запуск не подтверждён.' };
    }
    if (this.hostExited || !this.control) return this.verifyAfterHostLoss('Помощник управления процессами завершился аварийно');
    const faults = this.faults();
    const reply = this.waitLine((l) => l.startsWith('TERMINATED '), waitMs + 5000);
    this.control.write(`TERMINATE ${Math.max(0, Math.round(waitMs))} ${faults.length ? faults.join(',') : '-'}\n`);
    const line = await reply;
    if (!line) return this.verifyAfterHostLoss('Помощник управления процессами не ответил на остановку');
    const [, ok, active, pids, err] = line.split(' ');
    const remaining = pids && pids !== '-' ? pids.split(',').map(Number) : [];
    if (Number(active) === 0) return { confirmed: true, remaining: [], note: 'В объекте задания нет активных процессов.' };
    return {
      confirmed: false,
      remaining,
      note: Number(active) < 0
        ? 'Не удалось запросить объект задания.'
        : `В объекте задания ещё ${active} активных процессов${ok === '1' ? '' : ` (TerminateJobObject: код ошибки ${err})`}.`
    };
  }

  /**
   * Помощник пропал: его дескриптор задания закрыт, и ОС завершает процессы
   * задания по KILL_ON_JOB_CLOSE. Запросить задание уже нельзя — проверяем
   * снимком ОС известные процессы задания. Снимок только проверяет, ничего не завершает.
   */
  private async verifyAfterHostLoss(why: string): Promise<JobStopResult> {
    await this.killHost();
    if (!this.hostExited) return { confirmed: false, remaining: this.host.pid ? [this.host.pid] : [], note: `${why}; помощник не завершился.` };
    const known = [...this.members.values()];
    if (known.length === 0 && this.pid === undefined) return { confirmed: true, remaining: [], note: `${why}; процессов задания не было.` };
    const deadline = Date.now() + 5000;
    for (;;) {
      let alive: Set<string>;
      try {
        alive = new Set((await this.ops.snapshot()).map(identity));
      } catch {
        return { confirmed: false, remaining: known.map((k) => k.pid), note: `${why}; список процессов ОС получить не удалось.` };
      }
      const left = known.filter((k) => alive.has(identity(k)));
      if (left.length === 0) {
        return {
          confirmed: true,
          remaining: [],
          note: `${why}. Объект задания закрыт ОС (KILL_ON_JOB_CLOSE); снимок ОС подтверждает, что известные процессы задания завершены.`
        };
      }
      if (Date.now() >= deadline) return { confirmed: false, remaining: left.map((k) => k.pid), note: `${why}; процессы задания ещё работают.` };
      await delay(250);
    }
  }

  /** После подтверждённой остановки: помощник выходит, дескриптор задания закрывается. */
  async close(): Promise<boolean> {
    if (!this.closed && this.control && !this.hostExited) {
      this.closed = true;
      this.control.write('CLOSE\n');
    }
    if (await this.waitHostExit(3000)) return true;
    await this.killHost();
    return this.hostExited;
  }

  /** Синхронно при выходе приложения: помощник завершается, ОС завершает задание (KILL_ON_JOB_CLOSE). */
  disposeSync(): void {
    if (!this.hostExited) this.host.kill('SIGKILL');
  }
}
