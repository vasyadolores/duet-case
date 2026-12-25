import { describe, expect, it } from 'vitest';
import { descendantsOf, startedMs, type KnownProc, type ProcEntry } from '../src/main/controller/processTree';

// Только искусственные данные: реальные процессы здесь не затрагиваются.
// started задаётся в секундах и переводится в FILETIME (как на Windows).
const ft = (sec: number) => (BigInt(sec) * 10_000_000n).toString();
const p = (pid: number, ppid: number, started: number): ProcEntry => ({ pid, ppid, started: ft(started) });
const pids = (list: ProcEntry[]) => list.map((x) => x.pid).sort((a, b) => a - b);

describe('descendantsOf: распознавание потомков по снимку', () => {
  it('случай Коди: PID старого корня занят чужим процессом — его ребёнок не наш', () => {
    const roots: KnownProc[] = [p(100, 1, 1000)];
    const snap = [p(100, 1, 2000), p(101, 100, 2100)];
    expect(descendantsOf(roots, snap)).toEqual([]);
  });

  it('и внуки чужого процесса тоже не наши', () => {
    const roots: KnownProc[] = [p(100, 1, 1000)];
    const snap = [p(100, 1, 2000), p(101, 100, 2100), p(102, 101, 2200)];
    expect(descendantsOf(roots, snap)).toEqual([]);
  });

  it('обычное дерево живого корня находится целиком', () => {
    const roots: KnownProc[] = [p(100, 1, 1000)];
    const snap = [p(100, 1, 1000), p(101, 100, 1100), p(102, 101, 1200), p(200, 1, 1300)];
    expect(pids(descendantsOf(roots, snap))).toEqual([101, 102]);
  });

  it('сирота нашего корня находится, если PID корня никому не достался', () => {
    const roots: KnownProc[] = [p(100, 1, 1000)];
    const snap = [p(101, 100, 1100)];
    expect(pids(descendantsOf(roots, snap))).toEqual([101]);
  });

  it('процесс, запущенный раньше корня, не считается его ребёнком (старый PPID)', () => {
    const roots: KnownProc[] = [p(100, 1, 1000)];
    const snap = [p(100, 1, 1000), p(99, 100, 500)];
    expect(descendantsOf(roots, snap)).toEqual([]);
  });

  it('ребёнок, запущенный после известной гибели корня, не наш, даже если чужого родителя уже нет в снимке', () => {
    const deadBy = startedMs(ft(3000))!;
    const roots: KnownProc[] = [{ ...p(100, 1, 1000), deadBy }];
    const snap = [p(101, 100, 2000), p(102, 100, 4000)];
    expect(pids(descendantsOf(roots, snap))).toEqual([101]);
  });

  it('при двух живых процессах с одним PID в разное время родитель — последний запущенный до ребёнка', () => {
    const roots: KnownProc[] = [p(100, 1, 1000)];
    // Наш ребёнок 101 запущен до появления чужого 100@2000, ребёнок 103 — после.
    const snap = [p(100, 1, 2000), p(101, 100, 1500), p(103, 100, 2500)];
    expect(pids(descendantsOf(roots, snap))).toEqual([101]);
  });

  it('startedMs переводит FILETIME Windows в миллисекунды Unix', () => {
    // 2026-01-01T00:00:00Z в FILETIME.
    const ft = (BigInt(Date.UTC(2026, 0, 1)) + 11_644_473_600_000n) * 10_000n;
    expect(startedMs(ft.toString())).toBe(Date.UTC(2026, 0, 1));
    expect(startedMs('0')).toBeNull();
  });
});
