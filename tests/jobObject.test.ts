import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { SupervisedProcess } from '../src/main/agents/processSupervisor';
import { JobProcess, quoteWindowsArg } from '../src/main/controller/jobHost';
import { systemProcessOps } from '../src/main/controller/processTree';
import { alive, forceKill, root, waitFor } from './helpers';
// @ts-expect-error — сценарий сборки на JavaScript без объявлений типов
import { compileCs } from '../scripts/build-jobhost.mjs';

// Настоящие процессы и настоящий объект задания Windows (помощник из dist/jobhost).
// Модели и сеть не используются. Аварийно завершаются только процессы этих тестов.
const TREE = path.join(root, 'tests', 'fixtures', 'job-tree.mjs');
const OWNER = path.join(root, 'tests', 'fixtures', 'job-owner.cjs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-jobtest-'));
let probe = '';
const leftovers: number[] = [];
const procs: SupervisedProcess[] = [];
let control: ChildProcess;

beforeAll(() => {
  probe = compileCs(path.join(root, 'tests', 'fixtures', 'BreakawayProbe.cs'), path.join(tmp, 'BreakawayProbe.exe'));
  // Посторонний контрольный процесс: тот же node.exe, вне задания. Должен пережить все проверки.
  control = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 600000)'], { stdio: 'ignore', windowsHide: true });
});

afterEach(async () => {
  for (const p of procs.splice(0)) await p.stop(0, 5000, false);
  forceKill(leftovers.splice(0));
});

afterAll(async () => {
  expect(alive(control.pid!)).toBe(true);
  control.kill();
  await waitFor(() => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
      return true;
    } catch {
      return false;
    }
  }, 10_000, 'удаление временной папки');
});

function pidFile(): string {
  const f = path.join(tmp, `pids-${Date.now()}-${Math.random().toString(16).slice(2)}.txt`);
  fs.writeFileSync(f, '');
  return f;
}

function readPids(file: string): Record<string, number> {
  const out: Record<string, number> = {};
  for (const line of fs.readFileSync(file, 'utf8').trim().split('\n')) {
    const [role, pid] = line.trim().split(' ');
    if (role && pid) out[role] = Number(pid);
  }
  return out;
}

/** Процессы ОС, в командной строке которых есть метка (уникальное имя файла теста). */
async function processesWith(tag: string): Promise<number[]> {
  const { execFileSync } = await import('node:child_process');
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
    `(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -like '*${tag}*' -and $_.Name -ne 'powershell.exe' }).ProcessId`],
  { encoding: 'utf8', windowsHide: true });
  return out.split(/\s+/).filter(Boolean).map(Number);
}

function supervised(args: string[], extra: Partial<ConstructorParameters<typeof SupervisedProcess>[0]> = {}): SupervisedProcess {
  const p = new SupervisedProcess({ command: process.execPath, args, cwd: tmp, env: process.env, ...extra });
  procs.push(p);
  return p;
}

async function startTree(mode: 'stay' | 'exit') {
  const file = pidFile();
  const p = supervised([TREE, 'root', file, mode]);
  expect(await p.track()).toBe(true);
  await waitFor(() => {
    const r = readPids(file);
    return r.root && r.child && r.relay && r.grandchild;
  }, 15_000, 'дерево процессов');
  const pids = readPids(file);
  leftovers.push(...Object.values(pids));
  return { p, pids };
}

describe.skipIf(process.platform !== 'win32')('объект задания Windows (настоящие процессы)', () => {
  it('аргументы командной строки, stdin/stdout и поток вывода сохраняются', async () => {
    const args = ['a b', '', 'q"x', 'c:\\dir\\', '{"k":"v w"}', 'tab\there'];
    const p = supervised(['-e', 'console.log(JSON.stringify(process.argv.slice(1)));process.stdin.on("data",d=>process.stdout.write("echo:"+d));process.stdin.on("end",()=>console.log("eof"))', ...args]);
    const lines: string[] = [];
    createInterface({ input: p.child.stdout! }).on('line', (l) => lines.push(l));
    expect(await p.track()).toBe(true);
    await waitFor(() => lines.length >= 1, 10_000, 'первая строка');
    expect(JSON.parse(lines[0]!)).toEqual(args);
    p.child.stdin!.write('one\n');
    await waitFor(() => lines.includes('echo:one'), 10_000, 'эхо до закрытия stdin'); // поток, а не итог при выходе
    p.child.stdin!.end('two\n');
    await waitFor(() => lines.includes('eof'), 10_000, 'конец stdin');
    expect(lines).toContain('echo:two');
    await p.exited;
    expect(p.child.exitCode).toBe(0);
    expect((await p.stop(0, 5000, false)).confirmed).toBe(true);
    expect(quoteWindowsArg('')).toBe('""');
  });

  it('остановка завершает корень, ребёнка и отдельно работающего внука; подтверждение — по заданию', async () => {
    const { p, pids } = await startTree('stay');
    await waitFor(() => !alive(pids.relay!), 10_000, 'выход связного');
    for (const r of ['root', 'child', 'grandchild']) expect(alive(pids[r]!)).toBe(true);
    const res = await p.stop(0, 5000, false);
    expect(res.confirmed).toBe(true);
    expect(res.note).toContain('нет активных процессов');
    for (const r of ['root', 'child', 'grandchild']) expect(alive(pids[r]!)).toBe(false);
    expect(p.job!.helperAlive).toBe(false);
    expect(alive(control.pid!)).toBe(true);
  });

  it('естественное завершение корня при живом потомке: потомки завершаются вместе с заданием', async () => {
    const { p, pids } = await startTree('exit');
    await p.exited;
    expect(p.child.exitCode).toBe(0);
    // Корня нет, но потомки ещё работают — задание держит их под контролем.
    expect(alive(pids.child!)).toBe(true);
    expect(alive(pids.grandchild!)).toBe(true);
    const res = await p.stop(0, 5000, false);
    expect(res.confirmed).toBe(true);
    expect(alive(pids.child!)).toBe(false);
    expect(alive(pids.grandchild!)).toBe(false);
  });

  it('потомок не может выйти из задания (CREATE_BREAKAWAY_FROM_JOB отклонён)', async () => {
    const p = new SupervisedProcess({ command: probe, args: [], cwd: tmp, env: process.env });
    procs.push(p);
    const lines: string[] = [];
    createInterface({ input: p.child.stdout! }).on('line', (l) => lines.push(l));
    expect(await p.track()).toBe(true);
    await waitFor(() => lines.some((l) => l.startsWith('child ')), 15_000, 'ответ пробника');
    const away = lines.find((l) => l.startsWith('breakaway-'))!;
    if (away.startsWith('breakaway-ok')) leftovers.push(Number(away.split(' ')[1])); // не должно случиться
    expect(away).toBe('breakaway-denied 5'); // ERROR_ACCESS_DENIED
    const child = Number(lines.find((l) => l.startsWith('child '))!.split(' ')[1]);
    leftovers.push(child);
    expect(alive(child)).toBe(true);
    expect((await p.stop(0, 5000, false)).confirmed).toBe(true);
    expect(alive(child)).toBe(false);
  });

  it('отказ назначения при создании (JOB_LIST): процесс не выполняет код и не остаётся в ОС', async () => {
    const tag = `marker-deny-${Date.now()}`;
    const marker = path.join(tmp, `${tag}.txt`);
    const p = supervised([TREE, 'marker', marker], { jobFaults: () => ['deny-assign'] });
    expect(await p.track()).toBe(false);
    expect(p.failure).toContain('CreateProcessW (PROC_THREAD_ATTRIBUTE_JOB_LIST)');
    expect(p.failure).toContain('код ошибки Windows 5'); // ERROR_ACCESS_DENIED: дескриптор без JOB_OBJECT_ASSIGN_PROCESS
    expect(p.failure).toContain('не начинал работу');
    await p.exited;
    expect(p.child.pid).toBeUndefined(); // CreateProcessW отказал — процесса нет
    await new Promise((r) => setTimeout(r, 500));
    expect(fs.existsSync(marker)).toBe(false); // ни строчки кода
    expect(await processesWith(tag)).toEqual([]); // и ничего в ОС с этой командной строкой
    expect((await p.stop(0, 5000, false)).confirmed).toBe(true);
  });

  it('гибель помощника сразу после создания процесса, до ResumeThread: процесс не остаётся в ОС', async () => {
    const tag = `marker-pause-${Date.now()}`;
    const marker = path.join(tmp, `${tag}.txt`);
    const j = new JobProcess({ command: process.execPath, args: [TREE, 'marker', marker], cwd: tmp, env: process.env, faults: () => ['pause-after-create'] });
    const created = await waitFor(() => j.createdPid, 15_000, 'процесс создан');
    leftovers.push(created);
    // Процесс создан приостановленным; помощник стоит до проверки принадлежности и ResumeThread.
    expect(alive(created)).toBe(true);
    expect(await processesWith(tag)).toEqual([created]);
    process.kill(j.helperPid!, 'SIGKILL'); // только собственный помощник этого теста
    // Задание назначено при создании, поэтому закрытие дескриптора задания (KILL_ON_JOB_CLOSE) убирает процесс.
    await waitFor(() => !alive(created), 10_000, 'завершение созданного процесса');
    expect(await j.ready).toBe(false);
    expect(await processesWith(tag)).toEqual([]);
    expect(fs.existsSync(marker)).toBe(false); // ни строчки кода
    const res = await j.terminate(1000);
    expect(res.confirmed).toBe(true);
  });

  it('повторная остановка и остановка во время запуска', async () => {
    const file = pidFile();
    const p = supervised([TREE, 'root', file, 'stay']);
    // Остановка до готовности: дожидается запуска в задании и завершает его.
    const [a, b] = await Promise.all([p.stop(0, 5000, false), p.stop(0, 5000, false)]);
    expect(a.confirmed).toBe(true);
    expect(b).toEqual(a);
    expect((await p.stop(0, 5000, false)).confirmed).toBe(true);
    const pids = readPids(file);
    leftovers.push(...Object.values(pids));
    for (const pid of Object.values(pids)) expect(alive(pid)).toBe(false);
  });

  it('если задание не завершено — «не подтверждено» с PID из задания; повтор после исправления подтверждает', async () => {
    let broken = true;
    const file = pidFile();
    const p = supervised([TREE, 'root', file, 'stay'], { jobFaults: () => (broken ? ['no-terminate'] : []) });
    expect(await p.track()).toBe(true);
    await waitFor(() => readPids(file).grandchild, 15_000, 'внук');
    const pids = readPids(file);
    leftovers.push(...Object.values(pids));
    const r1 = await p.stop(0, 1000, false);
    expect(r1.confirmed).toBe(false);
    expect(r1.remaining).toEqual(expect.arrayContaining([pids.root, pids.child, pids.grandchild]));
    expect(p.job!.helperAlive).toBe(true); // задание остаётся под контролем
    broken = false;
    const r2 = await p.stop(0, 5000, false);
    expect(r2.confirmed).toBe(true);
    for (const r of ['root', 'child', 'grandchild']) expect(alive(pids[r]!)).toBe(false);
  });

  it('аварийное завершение помощника: ОС завершает процессы задания (дескриптор задания не унаследован)', async () => {
    const { p, pids } = await startTree('stay');
    const helper = p.job!.helperPid!;
    leftovers.push(helper);
    process.kill(helper, 'SIGKILL');
    // Если бы кто-то из процессов задания унаследовал дескриптор задания, оно бы не закрылось.
    await waitFor(() => !alive(pids.root!) && !alive(pids.child!) && !alive(pids.grandchild!), 10_000, 'завершение по KILL_ON_JOB_CLOSE');
    const res = await p.stop(0, 5000, false);
    expect(res.confirmed).toBe(true);
    expect(res.note).toContain('снимок ОС подтверждает');
  });

  it('аварийное завершение владельца (как Dashboard): процессы задания и помощник завершаются', async () => {
    const file = pidFile();
    const owner = spawn(process.execPath, [OWNER, file], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    leftovers.push(owner.pid!);
    let info: { helper: number; root: number } | null = null;
    createInterface({ input: owner.stdout! }).on('line', (l) => {
      info = JSON.parse(l);
    });
    const got = await waitFor(() => info, 20_000, 'дерево у владельца');
    const pids = readPids(file);
    leftovers.push(got.helper, ...Object.values(pids));
    for (const r of ['root', 'child', 'grandchild']) expect(alive(pids[r]!)).toBe(true);
    owner.kill('SIGKILL'); // только собственный тестовый «владелец»
    await waitFor(() => !alive(pids.root!) && !alive(pids.child!) && !alive(pids.grandchild!) && !alive(got.helper), 15_000, 'завершение после гибели владельца');
    expect(alive(control.pid!)).toBe(true);
  });

  it('процессы задания опознаются по PID и времени запуска', async () => {
    const { p, pids } = await startTree('stay');
    await waitFor(() => p.job!.members.size >= 4, 5_000, 'список процессов задания');
    const snap = new Map((await systemProcessOps.snapshot()).map((e) => [e.pid, e.started]));
    for (const m of p.job!.members.values()) {
      if (m.pid === pids.relay) continue; // уже вышел
      if (snap.has(m.pid)) expect(snap.get(m.pid)).toBe(m.started);
    }
    expect([...p.job!.members.values()].map((m) => m.pid)).toEqual(expect.arrayContaining([pids.root, pids.child, pids.grandchild]));
  });
});
