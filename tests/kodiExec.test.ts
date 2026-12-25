import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexAgent } from '../src/main/agents/codex/codexAgent';
import { checkPatch, EXEC_APPROVAL, execArgsFrom, verifyExecConfig, verifyExecThread } from '../src/main/agents/codex/execPolicy';
import { appServerArgs, DISABLED_FEATURES } from '../src/main/agents/codex/policy';
import { EXEC_RESULT_SCHEMA } from '../src/main/agents/execResult';
import type { JobFault } from '../src/main/controller/jobHost';
import type { AgentEvent, AgentTurnState } from '../src/shared/types';
import { forceKill, root, waitFor } from './helpers';

// Выполнение заданий Коди (задача 13): границы режима и адаптер с тестовым сервером.
// Настоящий Codex и модели не используются.
const FAKE = path.join(root, 'tests', 'fixtures', 'fake-codex-app-server.mjs');
const agents: CodexAgent[] = [];
const pidFiles: string[] = [];
const CONV = 'conv-00000000-0000-4000-8000-0000000000c1';
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-kodi-exec-'));

afterEach(async () => {
  for (const a of agents.splice(0)) await a.shutdown();
  for (const f of pidFiles.splice(0)) if (fs.existsSync(f)) forceKill(fs.readFileSync(f, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number));
});

const okCfg = {
  features: Object.fromEntries(DISABLED_FEATURES.map((f) => [f, false])), web_search: 'disabled', sandbox_mode: 'read-only', approvals_reviewer: 'user',
  approval_policy: EXEC_APPROVAL, mcp_servers: {}
};

describe('выполнение Коди: настройки и проверка изменений', () => {
  it('процесс: песочница «только чтение», одобрения по пунктам и только приложению, инструменты выключены', () => {
    const a = execArgsFrom(appServerArgs([]));
    const c = a.flatMap((x, i) => (a[i - 1] === '-c' ? [x] : []));
    expect(c).toContain('sandbox_mode="read-only"');
    expect(c).toContain('approvals_reviewer="user"');
    expect(c).toContain('approval_policy={granular={sandbox_approval=true,rules=false,skill_approval=false,request_permissions=false,mcp_elicitations=false}}');
    expect(c.filter((x) => x.startsWith('approval_policy='))).toHaveLength(1);
    for (const f of ['shell_tool', 'unified_exec', 'multi_agent', 'apps', 'plugins', 'hooks']) expect(a[a.indexOf(f) - 1]).toBe('--disable');
    expect(verifyExecConfig(okCfg, [])).toEqual([]);
    expect(verifyExecConfig({ ...okCfg, approval_policy: 'on-request' }, []).join()).toContain('политика одобрений');
    expect(verifyExecConfig({ ...okCfg, approvals_reviewer: 'auto_review' }, []).join()).toContain('не приложению');
    expect(verifyExecConfig({ ...okCfg, sandbox_mode: 'workspace-write' }, []).join()).toContain('только чтение');
    expect(verifyExecConfig({ ...okCfg, features: { ...okCfg.features, shell_tool: true } }, []).join()).toContain('shell_tool');
    expect(verifyExecConfig({ ...okCfg, mcp_servers: { m: { enabled: true } } }, []).join()).toContain('MCP');
    const dir = tmp();
    const th = { sandbox: { type: 'readOnly' }, approvalPolicy: EXEC_APPROVAL, approvalsReviewer: 'user', cwd: dir };
    expect(verifyExecThread(th, dir)).toEqual([]);
    expect(verifyExecThread({ ...th, sandbox: { type: 'workspaceWrite' } }, dir).join()).toContain('только чтение');
    expect(verifyExecThread({ ...th, approvalPolicy: 'on-request' }, dir).join()).toContain('политика');
    expect(verifyExecThread({ ...th, approvalsReviewer: 'auto_review' }, dir).join()).toContain('не приложению');
    expect(verifyExecThread({ ...th, cwd: os.tmpdir() }, dir).join()).toContain('рабочая папка');
  });

  it('изменение проверяется до одобрения: только добавить и изменить обычные файлы внутри копии', () => {
    const dir = tmp();
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    fs.mkdirSync(path.join(dir, '.git'));
    const outside = path.join(tmp(), 'secret.txt');
    fs.writeFileSync(outside, 's');
    fs.linkSync(outside, path.join(dir, 'hard.txt'));
    const ch = (p: string, type = 'update', move: string | null = null) => [{ path: p, kind: { type, move_path: move }, diff: '' }];
    expect(checkPatch(dir, ch(path.join(dir, 'a.txt')))).toEqual({ ok: true, paths: ['a.txt'] });
    expect(checkPatch(dir, ch('new/b.txt', 'add'))).toEqual({ ok: true, paths: ['new/b.txt'] });
    const bad: [unknown, string][] = [
      [ch(outside), 'вне копии'], [ch('../x.txt', 'add'), 'вне копии'], [ch('.git/config'), 'служебн'], [ch('docs/AGENTS.md', 'add'), 'защищ'],
      [ch('.claude/settings.json', 'add'), 'служебн'], [ch('a.txt', 'delete'), 'удаление'], [ch('a.txt', 'update', 'b.txt'), 'переименование'],
      [ch('nope.txt'), 'изменяемого файла нет'], [ch('hard.txt'), 'жёсткая ссылка'], [ch('a.txt:stream', 'add'), 'недопустимые символы'],
      [ch('\\\\server\\share\\x.txt', 'add'), 'сетевой путь'], [[], 'без списка'], [null, 'без списка'], [[{ path: 5 }], 'неверное описание']
    ];
    for (const [c, why] of bad) {
      const r = checkPatch(dir, c);
      expect(r.ok, JSON.stringify(c)).toBe(false);
      if (!r.ok) expect(r.reason, JSON.stringify(c)).toContain(why);
    }
    expect(fs.readFileSync(outside, 'utf8')).toBe('s');
  });
});

/** Экземпляр выполнения с тестовым сервером: копия — временная папка, сбор изменений записывает тест. */
function makeExec(steps: unknown[], mode = '', report?: string, jobFaults?: () => JobFault[]) {
  const dir = tmp();
  fs.writeFileSync(path.join(dir, 'a.txt'), 'старое\n');
  const logFile = path.join(os.tmpdir(), `fake-codex-exec-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.log`);
  pidFiles.push(logFile + '.pid');
  const finished: { turnKey: string; state: AgentTurnState; alive: boolean }[] = [];
  const agent: CodexAgent = new CodexAgent({
    launch: () => ({ command: process.execPath, prefixArgs: [FAKE] }),
    env: { ...process.env, FAKE_CODEX_MODE: mode, FAKE_CODEX_LOG: logFile, FAKE_CODEX_PIDFILE: logFile + '.pid', FAKE_CODEX_EXEC: JSON.stringify(steps), ...(report ? { FAKE_CODEX_EXEC_REPORT: report } : {}) },
    interruptConfirmMs: 3000, requestTimeoutMs: 10_000, jobFaults,
    execution: {
      preflight: async () => ({ ok: true, dir }),
      finished: async (_c, turnKey, state) => { finished.push({ turnKey, state, alive: agent.hasProcess() }); },
      files: async () => '=== ДАННЫЕ: файлы ===\na.txt: старое\n=== КОНЕЦ ДАННЫХ ==='
    }
  });
  agents.push(agent);
  const events: AgentEvent[] = [];
  agent.on('event', (e) => events.push(e));
  const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const lastTurn = (key: string) => events.filter((e) => e.kind === 'turn' && e.turnKey === key).at(-1) as Extract<AgentEvent, { kind: 'turn' }> | undefined;
  const until = (key: string, states: AgentTurnState[], ms = 15_000) => waitFor(() => states.includes(lastTurn(key)?.state as AgentTurnState), ms, 'состояние ' + states.join('/'));
  return { agent, dir, finished, events, lastTurn, until, log };
}

describe('выполнение Коди: адаптер с тестовым сервером', () => {
  it('разрешённое изменение: одобрение до записи, отдельная сессия с проверенными границами, процесс завершён до сбора изменений', async () => {
    const x = makeExec([{ patch: [{ path: 'a.txt', kind: 'update', content: 'новое\n' }, { path: 'src/b.txt', kind: 'add', content: 'b\n' }] }], '', 'Изменил a.txt и добавил src/b.txt.');
    const s = x.agent.send(CONV, 'Измени a.txt');
    expect(s.ok).toBe(true);
    const k = s.ok ? s.turnKey : '';
    await x.until(k, ['completed', 'failed']);
    expect(x.lastTurn(k)?.state).toBe('completed');
    expect(x.lastTurn(k)?.agent).toBe('kodi');
    expect(fs.readFileSync(path.join(x.dir, 'a.txt'), 'utf8')).toBe('новое\n');
    expect(fs.readFileSync(path.join(x.dir, 'src', 'b.txt'), 'utf8')).toBe('b\n');
    expect(x.events.some((e) => e.kind === 'final' && e.text.includes('src/b.txt'))).toBe(true);
    // Индикатор Коди в окне меняет только текстовый адаптер.
    expect(x.events.some((e) => e.kind === 'status')).toBe(false);
    const log = x.log();
    expect(log.find((l) => l.start)?.args).toContain('approvals_reviewer="user"');
    expect(log.find((l) => l.method === 'initialize')?.params?.capabilities).toEqual({ experimentalApi: true });
    // Настройки — для папки execution; сессия — «только чтение», одобрения по пунктам, одобряет приложение.
    expect(log.some((l) => l.method === 'config/read' && l.params?.cwd === x.dir)).toBe(true);
    const th = log.find((l) => l.method === 'thread/start');
    expect(th.params).toMatchObject({ cwd: x.dir, sandbox: 'read-only', approvalPolicy: EXEC_APPROVAL, approvalsReviewer: 'user', ephemeral: true });
    expect(th.params.developerInstructions).toContain('apply_patch');
    const turn = log.find((l) => l.method === 'turn/start');
    expect(turn.params.input[0].text).toContain('Измени a.txt');
    expect(turn.params.input[0].text).toContain('=== ДАННЫЕ: файлы ===');
    expect(turn.params.outputSchema).toEqual(EXEC_RESULT_SCHEMA); // итог задания по схеме (задача 14.2)
    expect(log.filter((l) => 'patchDecision' in l).map((l) => l.patchDecision)).toEqual(['accept']);
    // Сбор изменений — только после подтверждённого завершения процесса задания.
    await waitFor(() => x.finished.length === 1, 10_000, 'сбор изменений');
    expect(x.finished[0]).toMatchObject({ turnKey: k, state: 'completed', alive: false });
    expect(x.agent.sessionOf(CONV)).toBeNull(); // каждое задание — новая сессия
    // Второе задание — новый процесс и новая проверка настроек.
    const before = x.log().filter((l) => l.start).length;
    const s2 = x.agent.send(CONV, 'Ещё раз');
    const k2 = s2.ok ? s2.turnKey : '';
    await x.until(k2, ['completed', 'failed']);
    expect(x.log().filter((l) => l.start).length).toBeGreaterThan(before);
    expect(x.log().filter((l) => l.method === 'thread/start')).toHaveLength(2);
  });

  it('запрещённые действия отклоняются до записи и прерывают задание', async () => {
    const cases: [unknown[], string][] = [
      [[{ patch: [{ path: '../escape.txt', kind: 'add', content: 'x' }] }], 'вне копии'],
      [[{ patch: [{ path: 'AGENTS.md', kind: 'add', content: 'x' }] }], 'защищ'],
      [[{ patch: [{ path: 'a.txt', kind: 'delete' }] }], 'удаление'],
      [[{ patch: [{ path: 'c.txt', kind: 'add', content: 'x' }], grantRoot: 'C:\\' }], 'на всю сессию'],
      [[{ command: 'dir' }], 'commandExecution'],
      [[{ autoReview: true }], 'в обход приложения'],
      [[{ patch: [{ path: 'c.txt', kind: 'add', content: 'x' }], updateAfter: true }], 'после одобрения']
    ];
    for (const [steps, why] of cases) {
      const x = makeExec(steps);
      const s = x.agent.send(CONV, 'Сделай');
      const k = s.ok ? s.turnKey : '';
      await x.until(k, ['completed', 'failed', 'stopped']);
      const last = x.lastTurn(k)!;
      expect(last.state, why).toBe('failed');
      expect(last.message, why).toContain('Задание прервано');
      expect(x.events.some((e) => e.kind === 'turn' && e.turnKey === k && (e.message ?? '').includes(why)), why).toBe(true);
      expect(fs.existsSync(path.join(path.dirname(x.dir), 'escape.txt'))).toBe(false);
      expect(fs.existsSync(path.join(x.dir, 'AGENTS.md'))).toBe(false);
      expect(fs.readFileSync(path.join(x.dir, 'a.txt'), 'utf8')).toBe('старое\n');
      const decisions = x.log().filter((l) => 'patchDecision' in l).map((l) => l.patchDecision);
      // Запрещённое изменение не одобрено (последнее — одобренное, но изменённое после одобрения — прерывает задание).
      if (why !== 'после одобрения') {
        expect(decisions.every((d) => d === 'decline'), why).toBe(true);
        expect(fs.existsSync(path.join(x.dir, 'c.txt'))).toBe(false);
      }
      if (why === 'commandExecution') expect(x.log().some((l) => l.commandDecision === 'accept')).toBe(false);
      await waitFor(() => !x.agent.hasProcess(), 10_000, 'процесс завершён');
    }
  });

  it('настройки, не подтвердившие границы, — задание не начинается; «Стоп» — изменение не одобряется', async () => {
    const x = makeExec([{ patch: [{ path: 'a.txt', kind: 'update', content: 'новое\n' }] }], 'exec-ignore-config');
    const s = x.agent.send(CONV, 'Измени');
    const k = s.ok ? s.turnKey : '';
    await x.until(k, ['completed', 'failed']);
    expect(x.lastTurn(k)?.state).toBe('failed');
    expect(x.lastTurn(k)?.message).toContain('политика одобрений');
    expect(x.log().some((l) => l.method === 'thread/start' || l.method === 'turn/start')).toBe(false);
    expect(fs.readFileSync(path.join(x.dir, 'a.txt'), 'utf8')).toBe('старое\n');

    const y = makeExec([{ sleep: 2500 }, { patch: [{ path: 'a.txt', kind: 'update', content: 'поздно\n' }] }]);
    const s2 = y.agent.send(CONV, 'Измени медленно');
    const k2 = s2.ok ? s2.turnKey : '';
    // Двойной запуск: второе задание, пока идёт первое, не принимается.
    expect(y.agent.send(CONV, 'Ещё').ok).toBe(false);
    await waitFor(() => y.log().some((l) => l.method === 'turn/start'), 10_000, 'ход начат');
    await y.agent.stop(CONV);
    await y.until(k2, ['stopped', 'failed']);
    expect(y.lastTurn(k2)?.state).toBe('stopped');
    await pause(3500);
    expect(fs.readFileSync(path.join(y.dir, 'a.txt'), 'utf8')).toBe('старое\n');
    expect(y.log().some((l) => l.patchDecision === 'accept')).toBe(false);
    await waitFor(() => y.finished.length === 1 && !y.agent.hasProcess(), 10_000, 'процесс завершён');
    expect(y.finished[0]?.state).toBe('stopped');
  });
});

describe('выполнение Коди: итог — только после подтверждённой остановки процессов (доработка 13.1)', () => {
  const STEPS = [{ patch: [{ path: 'a.txt', kind: 'update', content: 'новое\n' }] }];

  it('обычное завершение: изменения собираются один раз, после остановки процесса', async () => {
    const x = makeExec(STEPS);
    const s = x.agent.send(CONV, 'Измени');
    const k = s.ok ? s.turnKey : '';
    await x.until(k, ['completed', 'failed']);
    // До итога было «завершаю процесс»: задание оставалось активным.
    expect(x.events.some((e) => e.kind === 'turn' && e.turnKey === k && e.state === 'stopping')).toBe(true);
    await waitFor(() => x.finished.length === 1, 10_000, 'сбор изменений');
    expect(x.finished[0]).toMatchObject({ state: 'completed', alive: false });
    await pause(400);
    expect(x.finished).toHaveLength(1);
  });

  it('отказ остановки: «Остановка не подтверждена», блокировка, повтор «Стопа»; после подтверждения — один сбор и новый процесс', async () => {
    let block = false;
    // Пауза в ходе: неисправность включается, пока процесс задания работает.
    const x = makeExec([{ sleep: 1500 }, ...STEPS], 'grandchild', undefined, () => (block ? ['no-terminate'] : []));
    const s = x.agent.send(CONV, 'Измени');
    const k = s.ok ? s.turnKey : '';
    await waitFor(() => x.log().some((l) => l.method === 'turn/start'), 15_000, 'ход начат');
    block = true; // процессы задания больше не завершаются: «внук» остаётся
    await x.until(k, ['stop_unconfirmed', 'completed', 'failed'], 40_000);
    expect(x.lastTurn(k)?.state).toBe('stop_unconfirmed');
    expect(x.lastTurn(k)?.message).toContain('Остановка не подтверждена');
    expect(x.finished).toHaveLength(0); // изменения не собираются, итог не объявлен
    expect(x.agent.hasActiveTurn()).toBe(true); // новое выполнение, смена проекта и закрытие заблокированы
    expect(x.agent.hasProcess()).toBe(true);
    expect(x.agent.send(CONV, 'Ещё').ok).toBe(false);
    expect(await x.agent.shutdown()).toBe(false); // закрытие не обходит неподтверждённую остановку
    // Повтор, пока остановка невозможна, — снова не подтверждено.
    await x.agent.stop(CONV);
    expect(x.lastTurn(k)?.state).toBe('stop_unconfirmed');
    expect(x.finished).toHaveLength(0);
    block = false;
    await x.agent.stop(CONV);
    expect(x.lastTurn(k)?.state).toBe('completed'); // итог — прежний, определённый до остановки
    await waitFor(() => x.finished.length === 1, 10_000, 'сбор изменений');
    expect(x.finished[0]).toMatchObject({ turnKey: k, state: 'completed', alive: false });
    await x.agent.stop(CONV); // лишний «Стоп» ничего не повторяет
    await pause(400);
    expect(x.finished).toHaveLength(1);
    expect(fs.readFileSync(path.join(x.dir, 'a.txt'), 'utf8')).toBe('новое\n');
  }, 120_000);

  it('ошибка остановки — тоже не итог; повтор после неё доводит задание до конца', async () => {
    const x = makeExec(STEPS);
    const priv = x.agent as unknown as { stopAllOwned: () => Promise<boolean> };
    const real = priv.stopAllOwned.bind(x.agent);
    let fail = true;
    priv.stopAllOwned = async () => {
      if (fail) throw new Error('тестовая ошибка остановки');
      return real();
    };
    const s = x.agent.send(CONV, 'Измени');
    const k = s.ok ? s.turnKey : '';
    await x.until(k, ['stop_unconfirmed', 'completed', 'failed']);
    expect(x.lastTurn(k)?.state).toBe('stop_unconfirmed');
    expect(x.finished).toHaveLength(0);
    expect(x.agent.send(CONV, 'Ещё').ok).toBe(false);
    fail = false;
    await x.agent.stop(CONV);
    expect(x.lastTurn(k)?.state).toBe('completed');
    await waitFor(() => x.finished.length === 1, 10_000, 'сбор изменений');
    // Следующее задание — новый процесс, не процесс прошлого задания.
    const starts = x.log().filter((l) => l.start).length;
    const s2 = x.agent.send(CONV, 'Ещё раз');
    const k2 = s2.ok ? s2.turnKey : '';
    await x.until(k2, ['completed', 'failed']);
    expect(x.log().filter((l) => l.start).length).toBeGreaterThan(starts);
    await waitFor(() => x.finished.length === 2, 10_000, 'второй сбор');
  });
});
