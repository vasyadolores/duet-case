import { execFile, type ChildProcess } from 'node:child_process';
import path from 'node:path';

// Сведения о процессе из операционной системы. `started` вместе с `pid`
// задаёт личность процесса: так повторно выданный системой PID не будет
// принят за прежний процесс.
export interface ProcEntry {
  pid: number;
  ppid: number;
  started: string;
}

/** Известный запуску процесс; `deadBy` — момент (мс), к которому он уже точно завершился. */
export interface KnownProc extends ProcEntry {
  deadBy?: number;
}

// Действия с процессами, которые нужны управляющему модулю. Отделены, чтобы
// в тестах можно было проверить поведение при сбое завершения.
export interface ProcessOps {
  snapshot(): Promise<ProcEntry[]>;
  /**
   * Завершить собственный дочерний процесс через его дескриптор. Пока Node.js
   * не получил код выхода, дескриптор открыт и PID не может достаться другому процессу.
   */
  killOwnChild(child: ChildProcess): void;
  /**
   * Завершить процесс по PID. Вызывать только сразу после свежего снимка,
   * подтвердившего личность процесса. Между снимком и завершением остаётся
   * короткое окно: снимок и завершение не атомарны.
   */
  kill(pid: number): Promise<void>;
}

export const identity = (p: Pick<ProcEntry, 'pid' | 'started'>): string => `${p.pid}@${p.started}`;

function run(file: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(file, args, { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 }, (err, stdout) => {
      if (err) reject(err);
      else resolve(stdout);
    });
  });
}

function parseLines(out: string): ProcEntry[] {
  const list: ProcEntry[] = [];
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    if (!m) continue;
    list.push({ pid: Number(m[1]), ppid: Number(m[2]), started: m[3]! });
  }
  return list;
}

const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
const POWERSHELL = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const WIN_SNAPSHOT =
  "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,CreationDate | ForEach-Object { '{0} {1} {2}' -f $_.ProcessId,$_.ParentProcessId,$(if ($_.CreationDate) { $_.CreationDate.ToFileTimeUtc() } else { 0 }) }";

function isGone(err: unknown): boolean {
  return typeof err === 'object' && err !== null && (err as NodeJS.ErrnoException).code === 'ESRCH';
}

export const systemProcessOps: ProcessOps = {
  async snapshot() {
    if (process.platform === 'win32') {
      const out = await run(POWERSHELL, ['-NoProfile', '-NonInteractive', '-Command', WIN_SNAPSHOT], 20_000);
      return parseLines(out);
    }
    const out = await run('ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'lstart='], 10_000);
    return parseLines(out);
  },
  killOwnChild(child) {
    child.kill('SIGKILL');
  },
  async kill(pid) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch (err) {
      if (!isGone(err)) throw err;
    }
  }
};

/**
 * Время запуска в миллисекундах. На Windows `started` — FILETIME (сотни
 * наносекунд с 1601 года), на других системах — строка даты из `ps`
 * (точность — секунда). null, если время неизвестно.
 */
export function startedMs(started: string): number | null {
  if (/^\d+$/.test(started)) {
    const ft = BigInt(started);
    if (ft === 0n) return null;
    return Number(ft / 10_000n) - 11_644_473_600_000;
  }
  const t = Date.parse(started);
  return Number.isNaN(t) ? null : t;
}

function compareStarted(a: string, b: string): number {
  if (/^\d+$/.test(a) && /^\d+$/.test(b)) {
    const x = BigInt(a), y = BigInt(b);
    return x === y ? 0 : x > y ? 1 : -1;
  }
  const x = startedMs(a), y = startedMs(b);
  if (x === null || y === null) return 0;
  return x === y ? 0 : x > y ? 1 : -1;
}

/**
 * Родитель процесса — тот, кто владел PID = ppid в момент запуска ребёнка:
 * среди известных и видимых в снимке процессов с этим PID выбирается самый
 * поздний, запущенный не позже ребёнка и не завершившийся до его запуска.
 */
function parentOf(child: ProcEntry, known: Map<string, KnownProc>, byPid: Map<number, ProcEntry[]>): string | null {
  const childMs = startedMs(child.started);
  const candidates = new Map<string, KnownProc>();
  for (const k of known.values()) if (k.pid === child.ppid) candidates.set(identity(k), k);
  for (const p of byPid.get(child.ppid) ?? []) if (!candidates.has(identity(p))) candidates.set(identity(p), p);
  candidates.delete(identity(child));

  let best: KnownProc | null = null;
  for (const c of candidates.values()) {
    if (compareStarted(c.started, child.started) > 0) continue;
    if (c.deadBy !== undefined && childMs !== null && childMs > c.deadBy) continue;
    if (!best || compareStarted(c.started, best.started) > 0) best = c;
  }
  return best ? identity(best) : null;
}

/**
 * Потомки известных процессов по снимку ОС.
 *
 * Ограничение: снимок показывает только живые процессы. Если PID старого
 * корня уже достался чужому процессу, который тоже успел завершиться до
 * снимка, его дети неотличимы от наших, кроме случая, когда они запущены
 * позже известного момента гибели корня (`deadBy`).
 */
export function descendantsOf(roots: KnownProc[], snap: ProcEntry[]): ProcEntry[] {
  const known = new Map<string, KnownProc>(roots.map((r) => [identity(r), r]));
  const rootIds = new Set(known.keys());
  const byPid = new Map<number, ProcEntry[]>();
  for (const p of snap) byPid.set(p.pid, [...(byPid.get(p.pid) ?? []), p]);

  let added = true;
  while (added) {
    added = false;
    for (const p of snap) {
      const id = identity(p);
      if (known.has(id)) continue;
      const parent = parentOf(p, known, byPid);
      if (parent !== null && known.has(parent)) {
        known.set(id, p);
        added = true;
      }
    }
  }
  return [...known.entries()].filter(([id]) => !rootIds.has(id)).map(([, p]) => p);
}
