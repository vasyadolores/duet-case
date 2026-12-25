import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { CodexAgent } from '../src/main/agents/codex/codexAgent';
import { DISABLED_FEATURES, verifyTextOnly } from '../src/main/agents/codex/policy';
import type { JobFault } from '../src/main/controller/jobHost';
import type { ProcessOps } from '../src/main/controller/processTree';
import type { AgentEvent, AgentTurnState } from '../src/shared/types';
import { alive, forceKill, root, waitFor } from './helpers';

// Все проверки — с тестовым сервером: настоящий Codex и модели не используются.
const FAKE = path.join(root, 'tests', 'fixtures', 'fake-codex-app-server.mjs');
const agents: CodexAgent[] = [];
const leftovers: number[] = [];
// Файлы PID «внуков» тестового сервера: убираем их даже если тест упал раньше.
const pidFiles: string[] = [];
const CONV_A = 'conv-00000000-0000-4000-8000-00000000000a';
const CONV_B = 'conv-00000000-0000-4000-8000-00000000000b';

afterEach(async () => {
  for (const f of pidFiles.splice(0)) {
    if (fs.existsSync(f)) leftovers.push(...fs.readFileSync(f, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number));
  }
  forceKill(leftovers.splice(0));
  for (const a of agents.splice(0)) await a.shutdown();
});

function make(mode = '', extra: { interruptConfirmMs?: number; noExe?: boolean; requestTimeoutMs?: number; processOps?: ProcessOps; jobFaults?: () => JobFault[]; env?: Record<string, string>; checkRoute?: () => Promise<void> } = {}) {
  const logFile = path.join(os.tmpdir(), `fake-codex-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.log`);
  const pidFile = logFile + '.pid';
  pidFiles.push(pidFile);
  const agent = new CodexAgent({
    launch: () => (extra.noExe ? null : { command: process.execPath, prefixArgs: [FAKE] }),
    env: { ...process.env, FAKE_CODEX_MODE: mode, FAKE_CODEX_LOG: logFile, FAKE_CODEX_PIDFILE: pidFile, ...extra.env },
    interruptConfirmMs: extra.interruptConfirmMs ?? 3000,
    requestTimeoutMs: extra.requestTimeoutMs ?? 10_000,
    processOps: extra.processOps,
    checkRoute: extra.checkRoute,
    jobFaults: extra.jobFaults
  });
  agents.push(agent);
  const events: AgentEvent[] = [];
  agent.on('event', (e) => events.push(e));
  const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const turnStates = (key: string) => events.flatMap((e) => (e.kind === 'turn' && e.turnKey === key ? [e.state] : []));
  const lastTurn = (key: string) => events.filter((e) => e.kind === 'turn' && e.turnKey === key).at(-1) as Extract<AgentEvent, { kind: 'turn' }> | undefined;
  const text = (key: string) => events.flatMap((e) => (e.kind === 'delta' && e.turnKey === key ? [e.text] : [])).join('');
  const until = (key: string, states: AgentTurnState[], ms = 15_000) => waitFor(() => states.includes(lastTurn(key)?.state as AgentTurnState), ms, 'состояние ' + states.join('/'));
  return { agent, events, log, turnStates, lastTurn, text, until, pidFile, logFile };
}

describe('политика «только текст»', () => {
  it('нарушения находятся по действующим настройкам', () => {
    const ok = { features: Object.fromEntries(DISABLED_FEATURES.map((f) => [f, false])), web_search: 'disabled', sandbox_mode: 'read-only', approvals_reviewer: 'user', mcp_servers: { x: { enabled: false } } };
    expect(verifyTextOnly(ok, [{ name: 'x', tools: 0 }])).toEqual([]);
    expect(verifyTextOnly({ ...ok, features: { ...ok.features, shell_tool: true } }, [])).toContain('возможность shell_tool не выключена');
    expect(verifyTextOnly({ ...ok, web_search: 'live' }, [])).toContain('веб-поиск не выключен');
    expect(verifyTextOnly({ ...ok, mcp_servers: { x: { enabled: true } } }, [])).toContain('MCP-сервер x включён');
    expect(verifyTextOnly(ok, [{ name: 'x', tools: 2 }])).toContain('MCP-сервер x предоставляет инструменты');
    // Задача 13: одобрения — только приложению, не автоматическому проверяющему Codex.
    expect(verifyTextOnly({ ...ok, approvals_reviewer: 'auto_review' }, [])).toContain('одобрения направляются не приложению');
  });
});

describe('адаптер Codex с тестовым сервером', () => {
  it('защищённый запуск блокирует старт процесса и отправку в уже открытую сессию', async () => {
    let matches = false;
    const h = make('', { checkRoute: async () => {
      if (!matches) throw new Error('Внешний IPv4 отличается');
    } });
    expect(await h.agent.connect()).toBe(false);
    expect(h.log()).toEqual([]);
    matches = true;
    const first = h.agent.send(CONV_A, 'Первое сообщение');
    await h.until(first.ok ? first.turnKey : '', ['completed']);
    matches = false;
    const denied = h.agent.send(CONV_A, 'Не отправлять');
    await h.until(denied.ok ? denied.turnKey : '', ['failed']);
    expect(h.lastTurn(denied.ok ? denied.turnKey : '')).toMatchObject({
      delivered: false, message: expect.stringContaining('IPv4 отличается')
    });
    expect(h.log().filter((l) => l.method === 'turn/start')).toHaveLength(1);
    matches = true;
    const retry = h.agent.send(CONV_A, 'Второе сообщение');
    await h.until(retry.ok ? retry.turnKey : '', ['completed']);
    expect(h.log().filter((l) => l.method === 'turn/start')).toHaveLength(2);
  });

  it('подключение: подписка, отключение инструментов и MCP настройками процесса, без личных данных', async () => {
    const h = make();
    expect(await h.agent.connect()).toBe(true);
    const st = h.agent.getStatus();
    expect(st.connection).toBe('connected');
    expect(st.detail).toContain('план plus');
    expect(JSON.stringify(h.events)).not.toContain('secret@example.com');
    const starts = h.log().filter((l) => l.start);
    expect(starts).toHaveLength(2); // перезапуск, чтобы отключить найденный MCP-сервер
    const args: string[] = starts[1].args;
    for (const f of DISABLED_FEATURES) expect(args.join(' ')).toContain(`--disable ${f}`);
    expect(args).toContain('mcp_servers.fake_mcp.enabled=false');
    expect(args).toContain('web_search="disabled"');
  });

  it('потоковый ответ и следующее сообщение в той же сессии', async () => {
    const h = make();
    const r1 = h.agent.send(CONV_A, 'Привет');
    expect(r1.ok).toBe(true);
    const k1 = r1.ok ? r1.turnKey : '';
    await h.until(k1, ['completed']);
    expect(h.text(k1)).toContain('Ответ на «Привет»');
    expect(h.events.some((e) => e.kind === 'final' && e.turnKey === k1)).toBe(true);
    const r2 = h.agent.send(CONV_A, 'Ещё');
    const k2 = r2.ok ? r2.turnKey : '';
    await h.until(k2, ['completed']);
    expect(h.text(k2)).toContain('Ответ на «Ещё»');
    const log = h.log();
    expect(log.filter((l) => l.method === 'thread/start')).toHaveLength(1);
    expect(log.filter((l) => l.method === 'turn/start')).toHaveLength(2);
    const ts = log.find((l) => l.method === 'thread/start').params;
    expect(ts).toMatchObject({ sandbox: 'read-only', approvalPolicy: 'on-request', ephemeral: true });
  });

  it('разговоры не смешиваются: второй запрос ждёт, события привязаны к своему разговору', async () => {
    const h = make('slow');
    const a = h.agent.send(CONV_A, 'Первый');
    const ka = a.ok ? a.turnKey : '';
    await waitFor(() => h.text(ka).length > 0, 10_000, 'начало ответа A');
    const b = h.agent.send(CONV_B, 'Второй');
    expect(b.ok).toBe(false);
    expect(!b.ok && b.reason).toContain('другом разговоре');
    await h.agent.stop(CONV_A);
    await h.until(ka, ['stopped']);
    const b2 = h.agent.send(CONV_B, 'Второй');
    const kb = b2.ok ? b2.turnKey : '';
    await waitFor(() => h.text(kb).length > 0, 10_000, 'начало ответа B');
    await h.agent.stop(CONV_B);
    await h.until(kb, ['stopped']);
    for (const e of h.events) {
      if (e.kind === 'delta' || e.kind === 'turn' || e.kind === 'final') {
        expect(e.conversationId).toBe(e.turnKey === ka ? CONV_A : CONV_B);
      }
    }
    expect(h.text(kb)).not.toContain('Первый');
    expect(h.log().filter((l) => l.method === 'thread/start')).toHaveLength(2);
  });

  it('«Стоп»: прерывание подтверждено Codex', async () => {
    const h = make('slow');
    const r = h.agent.send(CONV_A, 'Длинно');
    const k = r.ok ? r.turnKey : '';
    await waitFor(() => h.text(k).length > 0, 10_000, 'начало ответа');
    await h.agent.stop(CONV_A);
    expect(h.turnStates(k)).toContain('stopping');
    expect(h.lastTurn(k)?.state).toBe('stopped');
    expect(h.lastTurn(k)?.message).toContain('Codex подтвердил');
    expect(h.log().some((l) => l.method === 'turn/interrupt')).toBe(true);
  });

  it('«Стоп» без подтверждения — честная неопределённость; повтор завершает процесс', async () => {
    const h = make('slow,ignore-interrupt', { interruptConfirmMs: 1200 });
    const r = h.agent.send(CONV_A, 'Длинно');
    const k = r.ok ? r.turnKey : '';
    await waitFor(() => h.text(k).length > 0, 10_000, 'начало ответа');
    await h.agent.stop(CONV_A);
    expect(h.lastTurn(k)?.state).toBe('stop_unconfirmed');
    expect(h.turnStates(k)).not.toContain('stopped');
    expect(h.agent.send(CONV_A, 'Ещё').ok).toBe(false);
    const pid = h.log().filter((l) => l.start).at(-1).pid as number;
    leftovers.push(pid);
    expect(alive(pid)).toBe(true);
    await h.agent.stop(CONV_A);
    expect(h.lastTurn(k)?.state).toBe('stopped');
    expect(h.lastTurn(k)?.message).toContain('Процесс Codex завершён');
    expect(alive(pid)).toBe(false);
    expect(h.agent.hasProcess()).toBe(false);
  });

  it('попытка инструмента: запрос разрешения отклонён, ответ прерван', async () => {
    const h = make('slow,tool-attempt');
    const r = h.agent.send(CONV_A, 'Сделай что-нибудь');
    const k = r.ok ? r.turnKey : '';
    await h.until(k, ['failed', 'completed', 'stopped']);
    expect(h.lastTurn(k)?.state).toBe('failed');
    expect(h.lastTurn(k)?.message).toContain('Инструменты в этом разговоре запрещены');
    expect(h.log().some((l) => l.response?.result?.decision === 'decline')).toBe(true);
  });

  for (const [mode, expected] of [
    ['unauth', 'не авторизован'],
    ['apikey', 'API-ключ'],
    ['ignore-flags', 'shell_tool не выключена'],
    ['crash-on-start', 'Не удалось подключиться']
  ] as const) {
    it(`ошибка подключения (${mode}): понятная причина, сообщение не передано`, async () => {
      const h = make(mode);
      expect(await h.agent.connect()).toBe(false);
      expect(h.agent.getStatus().connection).toBe('unavailable');
      expect(h.agent.getStatus().reason).toContain(expected);
      const r = h.agent.send(CONV_A, 'Привет');
      const k = r.ok ? r.turnKey : '';
      await h.until(k, ['failed']);
      expect(h.lastTurn(k)?.message).toContain('Не передано');
      expect(h.log().some((l) => l.method === 'thread/start' || l.method === 'turn/start')).toBe(false);
      // Процесс остаётся под контролем, пока очистка его потомков не подтверждена.
      await waitFor(() => !h.agent.hasProcess(), 15_000, 'подтверждённая очистка процесса');
    });
  }

  it('Codex не найден — понятная причина', async () => {
    const h = make('', { noExe: true });
    expect(await h.agent.connect()).toBe(false);
    expect(h.agent.getStatus().reason).toContain('Codex не найден');
  });

  it('закрытие: процесс интеграции и его «внук» завершены, папка удалена', async () => {
    const h = make('grandchild');
    expect(await h.agent.connect()).toBe(true);
    const pids = h.log().filter((l) => l.start).map((l) => l.pid as number);
    // «Внук» есть у каждого запуска тестового сервера, в том числе у первого,
    // который адаптер перезапустил для отключения MCP.
    const grands = () => fs.readFileSync(h.pidFile, 'utf8').trim().split(/\s+/).map(Number);
    await waitFor(() => fs.existsSync(h.pidFile) && grands().length === pids.length, 5000, 'PID внуков');
    leftovers.push(...pids, ...grands());
    expect(pids).toHaveLength(2);
    expect(alive(pids[0]!)).toBe(false);
    expect(alive(grands()[0]!)).toBe(false); // первый «внук» завершён при перезапуске
    expect(alive(pids[1]!)).toBe(true);
    expect(alive(grands()[1]!)).toBe(true);
    expect(await h.agent.shutdown()).toBe(true);
    expect(alive(pids[1]!)).toBe(false);
    expect(alive(grands()[1]!)).toBe(false);
    expect(h.agent.hasProcess()).toBe(false);
  });
});

describe('аварийные сценарии (задача 5.1, тестовый сервер)', () => {
  const allPids = (h: ReturnType<typeof make>) => h.log().filter((l) => l.start).map((l) => l.pid as number);
  const grandPids = (h: ReturnType<typeof make>) => (fs.existsSync(h.pidFile) ? fs.readFileSync(h.pidFile, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number) : []);

  it('закрытие сразу после начала подключения: процесс не запускается, новые запуски запрещены', async () => {
    const h = make('', { env: { FAKE_CODEX_INIT_DELAY_MS: '1500' } });
    const connecting = h.agent.connect();
    expect(h.agent.isBusy()).toBe(true); // подготовка считается занятостью
    const ok = await h.agent.shutdown();
    expect(ok).toBe(true);
    expect(await connecting).toBe(false);
    await new Promise((r) => setTimeout(r, 2000));
    for (const pid of allPids(h)) expect(alive(pid)).toBe(false);
    expect(h.agent.hasProcess()).toBe(false);
    expect(await h.agent.connect()).toBe(false);
    const r = h.agent.send(CONV_A, 'После закрытия');
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toContain('закрывается');
    await new Promise((r2) => setTimeout(r2, 500));
    for (const pid of allPids(h)) expect(alive(pid)).toBe(false);
  });

  it('закрытие во время initialize: запущенный процесс завершён, подключение отменено', async () => {
    const h = make('', { env: { FAKE_CODEX_INIT_DELAY_MS: '3000' } });
    const connecting = h.agent.connect();
    await waitFor(() => allPids(h).length === 1, 10_000, 'запуск процесса');
    const pid = allPids(h)[0]!;
    leftovers.push(pid);
    expect(alive(pid)).toBe(true);
    expect(await h.agent.shutdown()).toBe(true);
    expect(await connecting).toBe(false);
    expect(alive(pid)).toBe(false);
    await new Promise((r) => setTimeout(r, 1500));
    expect(allPids(h)).toHaveLength(1); // после закрытия новых запусков не было
  });

  it('потомок, которого не удалось остановить: перезапуск не продолжается, повторный shutdown не сообщает успех', async () => {
    // «Не удалось остановить»: помощник не завершает задание, «внук» остаётся в нём.
    let blockGrandchildren = true;
    const h = make('grandchild', { jobFaults: () => (blockGrandchildren ? ['no-terminate'] : []) });
    // Первый процесс останавливается перед перезапуском для отключения MCP:
    // корень выходит, а его «внук» остаётся.
    expect(await h.agent.connect()).toBe(false);
    expect(h.agent.getStatus().reason).toContain('первого процесса');
    expect(allPids(h)).toHaveLength(1); // второй процесс не запускался
    const root = allPids(h)[0]!;
    const grand = grandPids(h)[0]!;
    leftovers.push(root, grand);
    expect(alive(root)).toBe(false);
    expect(alive(grand)).toBe(true);
    expect(h.agent.hasProcess()).toBe(true);
    expect(h.agent.isBusy()).toBe(true);
    expect(await h.agent.shutdown()).toBe(false);
    expect(await h.agent.shutdown()).toBe(false); // раньше второй вызов ошибочно возвращал true
    expect(alive(grand)).toBe(true);
    blockGrandchildren = false;
    expect(await h.agent.shutdown()).toBe(true);
    expect(alive(grand)).toBe(false);
    expect(h.agent.hasProcess()).toBe(false);
  });

  it('запоздалые события старого ответа не завершают и не дополняют новый', async () => {
    const h = make('slow,late-duplicate', { env: { FAKE_LATE_MS: '1500' } });
    const r1 = h.agent.send(CONV_A, 'Первый');
    const k1 = r1.ok ? r1.turnKey : '';
    await waitFor(() => h.text(k1).length > 0, 10_000, 'ответ 1');
    await h.agent.stop(CONV_A);
    expect(h.lastTurn(k1)?.state).toBe('stopped');
    const r2 = h.agent.send(CONV_A, 'Второй');
    expect(r2.ok).toBe(true);
    const k2 = r2.ok ? r2.turnKey : '';
    await waitFor(() => h.text(k2).length > 0, 10_000, 'ответ 2');
    // Ждём, пока сервер пришлёт запоздалые turn/completed и дельту для ответа 1.
    await new Promise((r) => setTimeout(r, 2500));
    expect(h.lastTurn(k2)?.state).toBe('streaming');
    expect(h.text(k2)).not.toContain('ПОЗДНО');
    expect(h.text(k1)).not.toContain('ПОЗДНО');
    expect(h.lastTurn(k1)?.state).toBe('stopped');
    await h.agent.stop(CONV_A);
    expect(h.lastTurn(k2)?.state).toBe('stopped');
  });

  it('тайм-аут turn/start: запуск не освобождается, пока не придут события ответа', async () => {
    const h = make('no-turn-start-reply', { requestTimeoutMs: 1500, env: { FAKE_START_EVENTS_DELAY_MS: '3500' } });
    const r = h.agent.send(CONV_A, 'Привет');
    const k = r.ok ? r.turnKey : '';
    await waitFor(() => (h.lastTurn(k)?.message ?? '').includes('не подтвердил приём'), 15_000, 'неопределённость приёма');
    expect(h.lastTurn(k)?.state).toBe('streaming');
    const again = h.agent.send(CONV_A, 'Ещё раз');
    expect(again.ok).toBe(false);
    // События ответа всё же приходят — ответ привязывается и завершается обычным образом.
    await h.until(k, ['completed']);
    expect(h.text(k)).toContain('Ответ на «Привет»');
    expect(h.agent.send(CONV_A, 'Теперь можно').ok).toBe(true);
  });

  it('тайм-аут turn/start без событий: «Стоп» завершает процесс интеграции', async () => {
    const h = make('no-turn-start-reply,never-start-events', { requestTimeoutMs: 1500 });
    const r = h.agent.send(CONV_A, 'Привет');
    const k = r.ok ? r.turnKey : '';
    await waitFor(() => (h.lastTurn(k)?.message ?? '').includes('не подтвердил приём'), 15_000, 'неопределённость приёма');
    const pid = allPids(h).at(-1)!;
    leftovers.push(pid);
    expect(h.agent.send(CONV_A, 'Ещё').ok).toBe(false);
    await h.agent.stop(CONV_A);
    expect(h.lastTurn(k)?.state).toBe('stopped');
    expect(h.lastTurn(k)?.message).toContain('Процесс Codex завершён');
    expect(alive(pid)).toBe(false);
  });
});
