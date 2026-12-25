import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { RunController, type ControllerOptions } from '../src/main/controller/runController';
import { systemProcessOps, type ProcessOps } from '../src/main/controller/processTree';
import type { RunEvent, RunState } from '../src/shared/types';
import { alive, childScript, executorScript, forceKill, root, waitFor } from './helpers';

const leftovers: number[] = [];
afterEach(() => {
  forceKill(leftovers.splice(0));
});

function makeController(extra: Partial<ControllerOptions> = {}) {
  const c = new RunController({ nodeExecPath: process.execPath, executorScript, childScript, ...extra });
  const events: RunEvent[] = [];
  c.on('event', (e) => events.push(e));
  const pidOf = (role: 'executor' | 'child') => {
    const e = events.find((x) => x.kind === 'process' && x.role === role);
    return e && e.kind === 'process' ? e.pid : undefined;
  };
  const states = () => events.flatMap((e) => (e.kind === 'state' ? [e.state] : []));
  const lastState = (): RunState | undefined => states().at(-1);
  const workDir = () => {
    const e = events.find((x) => x.kind === 'info' && x.workDir);
    return e && e.kind === 'info' ? e.workDir : undefined;
  };
  return { c, events, pidOf, states, lastState, workDir };
}

async function startedWithChild(h: ReturnType<typeof makeController>) {
  const res = await h.c.startControlCheck();
  if (!res.ok) throw new Error(res.reason);
  const executor = await waitFor(() => h.pidOf('executor'), 15_000, 'PID исполнителя');
  const child = await waitFor(() => h.pidOf('child'), 15_000, 'PID дочернего процесса');
  leftovers.push(executor, child);
  return { runId: res.runId, executor, child };
}

describe('управляющий модуль и тестовый исполнитель (настоящие процессы)', () => {
  it('передаёт события прогресса и подтверждает завершение после естественного окончания', async () => {
    const h = makeController({ steps: 4, stepMs: 100 });
    const { runId, executor, child } = await startedWithChild(h);
    await waitFor(() => h.lastState() === 'completed' || h.lastState() === 'failed' || h.lastState() === 'stop_unconfirmed', 30_000, 'окончание');
    expect(h.lastState()).toBe('completed');
    const steps = h.events.flatMap((e) => (e.kind === 'progress' ? [e.step] : []));
    expect(steps).toEqual([1, 2, 3, 4]);
    expect(alive(executor)).toBe(false);
    expect(alive(child)).toBe(false);
    expect(h.c.stateOf(runId)).toBe('completed');
    // Папка удаляется сразу после события «Завершено» (асинхронно) — ждём, но не дольше 5 с.
    await waitFor(() => !fs.existsSync(h.workDir()!), 5_000, 'удаление временной папки');
  });

  it('«Стоп» завершает исполнитель и дочерний процесс; «Остановлено» — только после проверки', async () => {
    const h = makeController({ steps: 1000, stepMs: 100 });
    const { runId, executor, child } = await startedWithChild(h);
    const heartbeat = path.join(h.workDir()!, 'child-heartbeat.txt');
    await waitFor(() => fs.existsSync(heartbeat), 10_000, 'сигнал дочернего процесса');
    expect(alive(executor)).toBe(true);
    expect(alive(child)).toBe(true);

    await h.c.stop(runId);

    expect(h.states()).toContain('stopping');
    expect(h.lastState()).toBe('stopped');
    expect(h.states().indexOf('stopping')).toBeLessThan(h.states().indexOf('stopped'));
    expect(alive(executor)).toBe(false);
    expect(alive(child)).toBe(false);
  });

  it('дочерний процесс сам не завершается после гибели исполнителя — его добивает управляющий модуль', async () => {
    const h = makeController({ steps: 1000, stepMs: 100 });
    const { executor, child } = await startedWithChild(h);
    // Завершаем исполнитель «снаружи», минуя управляющий модуль.
    process.kill(executor, 'SIGKILL');
    await waitFor(() => !alive(executor), 10_000, 'гибель исполнителя');
    // Дочерний процесс пережил исполнителя — дальше его может завершить только управляющий модуль.
    expect(alive(child)).toBe(true);
    await waitFor(() => h.lastState() === 'failed' || h.lastState() === 'stop_unconfirmed', 30_000, 'разбор завершения');
    expect(h.lastState()).toBe('failed');
    expect(alive(child)).toBe(false);
  });

  it('если завершить процессы не удалось — «Остановка не подтверждена», повтор после исправления — «Остановлено»', async () => {
    // Неисправность помощника: TerminateJobObject не вызывается, процессы задания живы.
    let broken = true;
    const h = makeController({ steps: 1000, stepMs: 100, jobFaults: () => (broken ? ['no-terminate'] : []), confirmTimeoutMs: 1500 });
    const { runId, executor, child } = await startedWithChild(h);

    await h.c.stop(runId);
    expect(h.lastState()).toBe('stop_unconfirmed');
    expect(h.states()).not.toContain('stopped');
    const ev = h.events.filter((e) => e.kind === 'state').at(-1);
    // Оставшиеся PID — из списка процессов объекта задания.
    expect(ev && ev.kind === 'state' ? ev.remainingPids : []).toEqual(expect.arrayContaining([executor, child]));
    expect(alive(executor)).toBe(true);
    expect(h.c.activeRunId()).toBe(runId);
    expect((await h.c.startControlCheck()).ok).toBe(false);

    broken = false;
    await h.c.stop(runId);
    expect(h.lastState()).toBe('stopped');
    expect(alive(executor)).toBe(false);
    expect(alive(child)).toBe(false);
  });

  it('аварийное завершение помощника: ОС завершает процессы задания; без списка процессов ОС — не подтверждено', async () => {
    let blind = false;
    const ops: ProcessOps = {
      snapshot: () => (blind ? Promise.reject(new Error('нет доступа')) : systemProcessOps.snapshot()),
      killOwnChild: (cp) => systemProcessOps.killOwnChild(cp),
      kill: (pid) => systemProcessOps.kill(pid)
    };
    const h = makeController({ steps: 1000, stepMs: 100, processOps: ops, confirmTimeoutMs: 1500 });
    const { runId, executor, child } = await startedWithChild(h);
    // Помощник — родитель исполнителя (он создал его через CreateProcessW).
    const helper = (await systemProcessOps.snapshot()).find((p) => p.pid === executor)!.ppid;
    leftovers.push(helper);
    blind = true;
    process.kill(helper, 'SIGKILL'); // только собственный помощник этого теста
    // KILL_ON_JOB_CLOSE: дескриптор задания закрыт — ОС завершает исполнитель и его дочерний процесс.
    await waitFor(() => !alive(executor) && !alive(child), 10_000, 'завершение процессов задания');
    await waitFor(() => h.lastState() === 'stop_unconfirmed', 15_000, 'честная неопределённость');
    blind = false;
    await h.c.stop(runId);
    expect(h.lastState()).toBe('stopped');
    const ev = h.events.filter((e) => e.kind === 'state').at(-1);
    expect(ev && ev.kind === 'state' ? ev.message : '').toContain('снимок ОС подтверждает');
  });

  it('shutdown() при закрытии завершает активный запуск', async () => {
    const h = makeController({ steps: 1000, stepMs: 100 });
    const { executor, child } = await startedWithChild(h);
    expect(await h.c.shutdown()).toBe(true);
    expect(alive(executor)).toBe(false);
    expect(alive(child)).toBe(false);
  });

  it('два одновременных запуска: успех только у одного, исполнитель один', async () => {
    const h = makeController({ steps: 1000, stepMs: 100 });
    const [a, b] = await Promise.all([h.c.startControlCheck(), h.c.startControlCheck()]);
    const ok = [a, b].filter((r) => r.ok);
    const refused = [a, b].filter((r) => !r.ok);
    expect(ok).toHaveLength(1);
    expect(refused).toHaveLength(1);
    expect(refused[0]!.ok === false && refused[0]!.reason).toMatch(/не завершён/);
    const executors = h.events.filter((e) => e.kind === 'process' && e.role === 'executor');
    expect(executors).toHaveLength(1);
    const pid = h.pidOf('executor')!;
    leftovers.push(pid);
    await h.c.stop(ok[0]!.ok ? ok[0]!.runId : '');
    expect(h.lastState()).toBe('stopped');
    expect(alive(pid)).toBe(false);
  });

  it('резерв запуска освобождается после ошибки', async () => {
    const missing = path.join(os.tmpdir(), `dashboard-no-such-dir-${process.pid}`, 'nested');
    const h = makeController({ tempRoot: missing });
    const first = await h.c.startControlCheck();
    expect(first.ok).toBe(false);
    expect(first.ok === false && first.reason).toMatch(/Не удалось начать/);
    expect(h.c.isBusy()).toBe(false);
    // Второй вызов не получает «занято» — он снова доходит до настоящей ошибки.
    const second = await h.c.startControlCheck();
    expect(second.ok === false && second.reason).toMatch(/Не удалось начать/);
    expect(h.events.filter((e) => e.kind === 'process')).toHaveLength(0);
  });

  it('shutdown() во время незавершённого запуска дожидается его и завершает', async () => {
    const h = makeController({ steps: 1000, stepMs: 100 });
    const starting = h.c.startControlCheck();
    expect(h.c.isBusy()).toBe(true);
    const confirmed = await h.c.shutdown();
    const res = await starting;
    expect(res.ok).toBe(true);
    expect(confirmed).toBe(true);
    const pid = h.pidOf('executor')!;
    leftovers.push(pid);
    expect(h.lastState()).toBe('stopped');
    expect(alive(pid)).toBe(false);
  });

  it('посторонний процесс с тем же исполняемым файлом не затрагивается', async () => {
    // Контрольный процесс вне задания — тот же node.exe, что и исполнитель.
    const control = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 120000)'], { stdio: 'ignore', windowsHide: true });
    leftovers.push(control.pid!);
    const h = makeController({ steps: 1000, stepMs: 100 });
    const { runId, executor, child } = await startedWithChild(h);
    await h.c.stop(runId);
    expect(h.lastState()).toBe('stopped');
    expect(alive(executor)).toBe(false);
    expect(alive(child)).toBe(false);
    expect(alive(control.pid!)).toBe(true);
    const h2 = makeController({ steps: 3, stepMs: 50 });
    await startedWithChild(h2);
    await waitFor(() => h2.lastState() === 'completed', 30_000, 'окончание');
    expect(await h2.c.shutdown()).toBe(true);
    expect(alive(control.pid!)).toBe(true);
    control.kill();
  });

  it('исполнитель отказывается работать вне временной папки проверки', () => {
    const r = spawnSync(process.execPath, [executorScript, '--work-dir', root, '--child-script', childScript], { cwd: root, encoding: 'utf8' });
    expect(r.status).toBe(2);
    expect(r.stderr).toMatch(/вне временной области/);
  });
});
