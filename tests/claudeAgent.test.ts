import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ClaudeAgent } from '../src/main/agents/claude/claudeAgent';
import { claudeArgs, verifyInit } from '../src/main/agents/claude/policy';
import type { JobFault } from '../src/main/controller/jobHost';
import type { ProcessOps } from '../src/main/controller/processTree';
import type { AgentEvent, AgentTurnState } from '../src/shared/types';
import { alive, forceKill, root, waitFor } from './helpers';

// Все проверки — с заменителем Claude Code: настоящий Claude Code и модели не используются.
const FAKE = path.join(root, 'tests', 'fixtures', 'fake-claude-code.mjs');
const agents: ClaudeAgent[] = [];
const leftovers: number[] = [];
const pidFiles: string[] = [];
const stateDirs: string[] = [];
const CONV_A = 'conv-00000000-0000-4000-8000-0000000000a1';
const CONV_B = 'conv-00000000-0000-4000-8000-0000000000b2';

afterEach(async () => {
  for (const f of pidFiles.splice(0)) {
    if (fs.existsSync(f)) leftovers.push(...fs.readFileSync(f, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number));
  }
  forceKill(leftovers.splice(0));
  for (const a of agents.splice(0)) await a.shutdown();
  for (const d of stateDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function make(mode = '', extra: { auth?: string; noExe?: boolean; receiptTimeoutMs?: number; processOps?: ProcessOps; jobFaults?: () => JobFault[]; env?: Record<string, string>; checkRoute?: () => Promise<void> } = {}) {
  const tag = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const logFile = path.join(os.tmpdir(), `fake-claude-${tag}.log`);
  const pidFile = logFile + '.pid';
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'fake-claude-state-'));
  pidFiles.push(pidFile);
  stateDirs.push(stateDir);
  const agent = new ClaudeAgent({
    launch: () => (extra.noExe ? null : { command: process.execPath, prefixArgs: [FAKE] }),
    env: { ...process.env, FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_AUTH: extra.auth ?? 'claude.ai', FAKE_CLAUDE_LOG: logFile, FAKE_CLAUDE_PIDFILE: pidFile, FAKE_CLAUDE_STATE: stateDir, ...extra.env },
    receiptTimeoutMs: extra.receiptTimeoutMs ?? 10_000,
    processOps: extra.processOps,
    checkRoute: extra.checkRoute,
    jobFaults: extra.jobFaults
  });
  agents.push(agent);
  const events: AgentEvent[] = [];
  agent.on('event', (e) => events.push(e));
  const log = () => (fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const starts = () => log().filter((l) => l.start);
  const lastTurn = (key: string) => events.filter((e) => e.kind === 'turn' && e.turnKey === key).at(-1) as Extract<AgentEvent, { kind: 'turn' }> | undefined;
  const states = (key: string) => events.flatMap((e) => (e.kind === 'turn' && e.turnKey === key ? [e.state] : []));
  const text = (key: string) => events.flatMap((e) => (e.kind === 'delta' && e.turnKey === key ? [e.text] : [])).join('');
  const until = (key: string, st: AgentTurnState[], ms = 15_000) => waitFor(() => st.includes(lastTurn(key)?.state as AgentTurnState), ms, 'состояние ' + st.join('/'));
  const key = (r: ReturnType<ClaudeAgent['send']>) => (r.ok ? r.turnKey : '');
  const grands = () => (fs.existsSync(pidFile) ? fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/).filter(Boolean).map(Number) : []);
  return { agent, events, log, starts, lastTurn, states, text, until, key, grands };
}

describe('политика Клода «только текст»', () => {
  it('флаги отключают инструменты, MCP, хуки, настройки и навыки; продолжение сессии — через --resume', () => {
    const a = claudeArgs({ id: 'S1', resume: false });
    const at = (f: string) => a[a.indexOf(f) + 1];
    expect(at('--tools')).toBe('');
    expect(at('--disallowedTools')).toBe('*');
    expect(a).toContain('--strict-mcp-config');
    expect(at('--mcp-config')).toBe('{"mcpServers":{}}');
    expect(at('--setting-sources')).toBe('');
    // Встроенные плагины выключены по точным идентификаторам (сверены с `claude plugin details`), только для этого процесса.
    expect(JSON.parse(at('--settings')!)).toEqual({
      disableAllHooks: true,
      enabledPlugins: { 'cc-plugin-agents-md@builtin': false, 'cc-plugin-telemetry@builtin': false, 'cc-plugin-plugin-authoring@builtin': false }
    });
    expect(a).toContain('--disable-slash-commands');
    expect(at('--permission-mode')).toBe('dontAsk');
    expect(at('--permission-prompts')).toBe('none');
    expect(at('--session-id')).toBe('S1');
    expect(a).not.toContain('--bare'); // режим --bare не использует вход по подписке
    expect(a).toContain('--safe-mode'); // не загружает плагины (в том числе синхронизированные), CLAUDE.md, навыки, хуки, MCP
    expect(claudeArgs({ id: 'S1', resume: true })).toContain('--resume');
  });

  it('проверка init находит нарушения', () => {
    expect(verifyInit({ tools: [], mcp_servers: [], permissionMode: 'dontAsk', plugins: [] })).toEqual([]);
    expect(verifyInit({ tools: ['Bash'], mcp_servers: [], permissionMode: 'dontAsk' }).join()).toContain('Bash');
    expect(verifyInit({ tools: [], mcp_servers: [{}], permissionMode: 'dontAsk' }).join()).toContain('MCP');
    expect(verifyInit({ tools: [], mcp_servers: [], permissionMode: 'default' }).join()).toContain('dontAsk');
    expect(verifyInit({}).length).toBeGreaterThan(0);
    expect(verifyInit({ tools: [], mcp_servers: [], permissionMode: 'dontAsk', plugins: [{ name: 'synced-skills' }] }).join()).toContain('synced-skills');
    // Исключений для встроенных плагинов нет.
    for (const name of ['cc-plugin-agents-md', 'cc-plugin-telemetry', 'cc-plugin-plugin-authoring']) {
      expect(verifyInit({ tools: [], mcp_servers: [], permissionMode: 'dontAsk', plugins: [{ name, path: 'builtin' }] }).join()).toContain(name);
    }
  });
});

describe('адаптер Клода с заменителем Claude Code', () => {
  it('защищённый запуск блокирует проверку входа и старт ответа после потери маршрута', async () => {
    let matches = false;
    const h = make('', { checkRoute: async () => {
      if (!matches) throw new Error('Внешний IPv4 отличается');
    } });
    expect(await h.agent.connect()).toBe(false);
    expect(h.log()).toEqual([]);
    matches = true;
    expect(await h.agent.connect()).toBe(true);
    matches = false;
    const key = h.key(h.agent.send(CONV_A, 'Сообщение'));
    await h.until(key, ['failed']);
    expect(h.lastTurn(key)).toMatchObject({ delivered: false, message: expect.stringContaining('IPv4 отличается') });
    expect(h.starts()).toHaveLength(0);
    matches = true;
    const retry = h.key(h.agent.send(CONV_A, 'Сообщение'));
    await h.until(retry, ['completed']);
    expect(h.starts()).toHaveLength(1);
  });

  it('подключение: вход по подписке, без личных данных и без API-ключа в окружении', async () => {
    const h = make('', { env: { ANTHROPIC_API_KEY: 'sk-test-should-be-removed', CLAUDECODE: '1' } });
    expect(await h.agent.connect()).toBe(true);
    const st = h.agent.getStatus();
    expect(st.connection).toBe('not_checked');
    expect(st.label).toContain('доступ не проверен');
    expect(st.detail).toContain('план pro');
    expect(JSON.stringify(h.events)).not.toContain('secret@example.com');
    expect(h.log().find((l) => l.auth).env.apiKey).toBe(false);
  });

  for (const [auth, expected] of [['none', 'не авторизован'], ['api_key', 'API-ключ'], ['third_party', 'не поддерживается']] as const) {
    it(`вход «${auth}»: понятная причина, сообщение не передано, модель не вызывалась`, async () => {
      const h = make('', { auth });
      expect(await h.agent.connect()).toBe(false);
      expect(h.agent.getStatus().reason).toContain(expected);
      const k = h.key(h.agent.send(CONV_A, 'Привет'));
      await h.until(k, ['failed']);
      expect(h.lastTurn(k)?.message).toContain('Не передано');
      expect(h.lastTurn(k)?.delivered).toBe(false);
      expect(h.starts()).toHaveLength(0);
    });
  }

  it('Claude Code не найден — понятная причина', async () => {
    const h = make('', { noExe: true });
    expect(await h.agent.connect()).toBe(false);
    expect(h.agent.getStatus().reason).toContain('Claude Code не найден');
  });

  it('потоковый ответ и продолжение той же сессии; текст — через stdin', async () => {
    const h = make('', { env: { ANTHROPIC_API_KEY: 'sk-test' } });
    const k1 = h.key(h.agent.send(CONV_A, 'Привет'));
    await h.until(k1, ['completed']);
    expect(h.text(k1)).toContain('Ответ на «Привет»');
    expect(h.agent.getStatus().connection).toBe('connected');
    expect(h.lastTurn(k1)?.delivered).toBe(true);
    const k2 = h.key(h.agent.send(CONV_A, '--tools Bash'));
    await h.until(k2, ['completed']);
    expect(h.text(k2)).toContain('Ответ на «--tools Bash»'); // текст не стал флагом
    expect(h.text(k2)).toContain('Предыдущее: «Привет»'); // та же сессия
    const [s1, s2] = h.starts();
    expect(s1.resume).toBe(false);
    expect(s2.resume).toBe(true);
    expect(s2.sessionId).toBe(s1.sessionId);
    expect(s1.env.apiKey).toBe(false);
    expect(s1.args).toContain('--disallowedTools');
  });

  it('разговоры не смешиваются; второй запрос ждёт; «Стоп» подтверждён по данным ОС', async () => {
    const h = make('slow');
    const ka = h.key(h.agent.send(CONV_A, 'Первый'));
    await waitFor(() => h.text(ka).length > 0, 10_000, 'ответ A');
    const b = h.agent.send(CONV_B, 'Второй');
    expect(b.ok).toBe(false);
    expect(!b.ok && b.reason).toContain('другом разговоре');
    const pidA = h.starts()[0].pid as number;
    leftovers.push(pidA);
    await h.agent.stop(CONV_A);
    expect(h.states(ka)).toContain('stopping');
    expect(h.lastTurn(ka)?.state).toBe('stopped');
    expect(h.lastTurn(ka)?.message).toContain('подтверждено');
    expect(alive(pidA)).toBe(false);
    const kb = h.key(h.agent.send(CONV_B, 'Второй'));
    await waitFor(() => h.text(kb).length > 0, 10_000, 'ответ B');
    await h.agent.stop(CONV_B);
    for (const e of h.events) {
      if (e.kind !== 'status' && e.kind !== 'task' && e.kind !== 'review') expect(e.conversationId).toBe(e.turnKey === ka ? CONV_A : CONV_B);
    }
    expect(h.text(kb)).not.toContain('Первый');
    expect(h.starts()[1].sessionId).not.toBe(h.starts()[0].sessionId);
  });

  it('после остановленного первого ответа следующая отправка начинает новую сессию, а не --resume', async () => {
    const h = make('slow');
    const k1 = h.key(h.agent.send(CONV_A, 'Первый'));
    await waitFor(() => h.text(k1).length > 0, 10_000, 'ответ');
    await h.agent.stop(CONV_A);
    const k2 = h.key(h.agent.send(CONV_A, 'Снова'));
    await waitFor(() => h.text(k2).length > 0, 10_000, 'ответ 2');
    await h.agent.stop(CONV_A);
    const [s1, s2] = h.starts();
    expect(s2.resume).toBe(false);
    expect(s2.sessionId).not.toBe(s1.sessionId);
    expect(h.text(k2)).not.toContain('Предыдущее'); // новая сессия без контекста прерванного ответа
  });

  it('«Стоп» без подтверждения — честная неопределённость; повтор после исправления — «Остановлено»', async () => {
    // Неисправность помощника: TerminateJobObject не вызывается.
    let broken = true;
    const h = make('slow', { jobFaults: () => (broken ? ['no-terminate'] : []) });
    const k = h.key(h.agent.send(CONV_A, 'Долго'));
    await waitFor(() => h.text(k).length > 0, 10_000, 'ответ');
    const pid = h.starts()[0].pid as number;
    leftovers.push(pid);
    // Заменитель в режиме slow не реагирует на закрытие stdin, поэтому без завершения задания процесс жив.
    await h.agent.stop(CONV_A);
    expect(h.lastTurn(k)?.state).toBe('stop_unconfirmed');
    expect(h.states(k)).not.toContain('stopped');
    expect(h.agent.send(CONV_A, 'Ещё').ok).toBe(false);
    broken = false;
    await h.agent.stop(CONV_A);
    expect(h.lastTurn(k)?.state).toBe('stopped');
    expect(alive(pid)).toBe(false);
  }, 60_000);

  for (const [mode, expected] of [
    ['ignore-flags', 'ограничения «только текст» не подтверждены'],
    ['tool-attempt', 'попытка использовать инструмент'],
    ['hook', 'запуск хука']
  ] as const) {
    it(`нарушение (${mode}): ответ прерван, процесс завершён, текст не показан`, async () => {
      const h = make(`slow,${mode}`);
      const k = h.key(h.agent.send(CONV_A, 'Сделай что-нибудь'));
      await h.until(k, ['failed', 'completed', 'stopped', 'stop_unconfirmed']);
      expect(h.lastTurn(k)?.state).toBe('failed');
      expect(h.lastTurn(k)?.message).toContain(expected);
      const pid = h.starts()[0].pid as number;
      leftovers.push(pid);
      expect(alive(pid)).toBe(false);
      if (mode === 'ignore-flags') expect(h.text(k)).toBe('');
    });
  }

  it('синхронизированный плагин: с --safe-mode не загружается; без него ответ был бы прерван', async () => {
    const h = make('synced-plugin');
    const k = h.key(h.agent.send(CONV_A, 'Привет'));
    await h.until(k, ['completed', 'failed']);
    expect(h.lastTurn(k)?.state).toBe('completed');
    expect(h.starts()[0].args).toContain('--safe-mode');
    // Тот же заменитель без --safe-mode сообщает о плагине — проверка init это ловит.
    expect(verifyInit({ tools: [], mcp_servers: [], permissionMode: 'dontAsk', plugins: [{ name: 'synced-skills' }] })).not.toEqual([]);
  });

  it('встроенные плагины: выключены через --settings; если выключение не подействовало — ответ прерван до текста', async () => {
    const ok = make('');
    const k1 = ok.key(ok.agent.send(CONV_A, 'Привет'));
    await ok.until(k1, ['completed', 'failed']);
    expect(ok.lastTurn(k1)?.state).toBe('completed');

    const h = make('slow,builtin-ignored');
    const k = h.key(h.agent.send(CONV_A, 'Привет'));
    await h.until(k, ['failed', 'completed', 'stopped', 'stop_unconfirmed']);
    expect(h.lastTurn(k)?.state).toBe('failed');
    expect(h.lastTurn(k)?.message).toContain('загружены плагины: cc-plugin-agents-md, cc-plugin-telemetry, cc-plugin-plugin-authoring');
    expect(h.text(k)).toBe('');
    const pid = h.starts()[0].pid as number;
    leftovers.push(pid);
    expect(alive(pid)).toBe(false);
  });

  it('падение до init и ошибка результата — честные состояния', async () => {
    const h1 = make('crash');
    const k1 = h1.key(h1.agent.send(CONV_A, 'Привет'));
    await h1.until(k1, ['failed']);
    expect(h1.lastTurn(k1)?.message).toContain('Не передано');
    expect(h1.lastTurn(k1)?.message).toContain('crash before init');
    const h2 = make('result-error');
    const k2 = h2.key(h2.agent.send(CONV_A, 'Привет'));
    await h2.until(k2, ['failed']);
    expect(h2.lastTurn(k2)?.message).toContain('Тестовая ошибка выполнения');
  });

  it('нет подтверждения приёма: запуск занят до выяснения; «Стоп» завершает процесс', async () => {
    const h = make('silent', { receiptTimeoutMs: 1500 });
    const k = h.key(h.agent.send(CONV_A, 'Привет'));
    await waitFor(() => (h.lastTurn(k)?.message ?? '').includes('не подтвердил приём'), 15_000, 'неопределённость приёма');
    expect(h.lastTurn(k)?.state).toBe('streaming');
    expect(h.agent.send(CONV_A, 'Ещё').ok).toBe(false);
    const pid = h.starts()[0].pid as number;
    leftovers.push(pid);
    await h.agent.stop(CONV_A);
    expect(h.lastTurn(k)?.state).toBe('stopped');
    expect(alive(pid)).toBe(false);
  });
});

describe('Клод: аварийные сценарии закрытия', () => {
  it('закрытие во время подключения: ответ не запускается, новые запуски запрещены', async () => {
    const h = make('', { env: { FAKE_CLAUDE_AUTH_DELAY_MS: '1500' } });
    const k = h.key(h.agent.send(CONV_A, 'Привет'));
    await waitFor(() => h.log().some((l) => l.authStart), 10_000, 'начало проверки входа');
    expect(h.agent.isBusy()).toBe(true);
    expect(await h.agent.shutdown()).toBe(true);
    await h.until(k, ['failed', 'stopped']);
    await new Promise((r) => setTimeout(r, 1000));
    expect(h.starts()).toHaveLength(0);
    expect(await h.agent.connect()).toBe(false);
    const r = h.agent.send(CONV_A, 'После закрытия');
    expect(!r.ok && r.reason).toContain('закрывается');
  });

  it('закрытие во время ответа: процесс и «внук» завершены', async () => {
    const h = make('slow,grandchild');
    const k = h.key(h.agent.send(CONV_A, 'Привет'));
    await waitFor(() => h.text(k).length > 0 && h.grands().length === 1, 10_000, 'ответ и внук');
    const pid = h.starts()[0].pid as number;
    const grand = h.grands()[0]!;
    leftovers.push(pid, grand);
    expect(alive(grand)).toBe(true);
    expect(await h.agent.shutdown()).toBe(true);
    expect(h.lastTurn(k)?.state).toBe('stopped');
    expect(alive(pid)).toBe(false);
    expect(alive(grand)).toBe(false);
    expect(h.agent.hasProcess()).toBe(false);
  });

  it('«внук», которого не удалось остановить: повторный shutdown не сообщает успех', async () => {
    // Корень завершается сам, а «внук» остаётся в задании: помощник не завершает задание.
    let block = true;
    const h = make('grandchild', { jobFaults: () => (block ? ['no-terminate'] : []) });
    const k = h.key(h.agent.send(CONV_A, 'Привет'));
    await h.until(k, ['completed']);
    const grand = h.grands()[0]!;
    leftovers.push(grand);
    expect(await h.agent.shutdown()).toBe(false);
    expect(await h.agent.shutdown()).toBe(false);
    expect(alive(grand)).toBe(true);
    block = false;
    expect(await h.agent.shutdown()).toBe(true);
    expect(alive(grand)).toBe(false);
  }, 90_000);
});

describe('Claude access denial status', () => {
  for (const mode of ['account-hold-before-init', 'account-hold-structured', 'account-hold-result']) {
    it(mode + ': refusal survives auth recheck and prevents another model launch', async () => {
      const h = make(mode);
      expect(await h.agent.connect()).toBe(true);
      expect(h.agent.getStatus().connection).toBe('not_checked');
      const k = h.key(h.agent.send(CONV_A, 'Привет'));
      await h.until(k, ['failed']);
      expect(h.agent.getStatus().connection).toBe('unavailable');
      expect(h.agent.getStatus().reason).toContain('account_on_hold');
      expect(h.text(k)).toBe('');
      const started = h.starts().length;
      expect(await h.agent.connect()).toBe(false);
      expect(h.agent.getStatus().connection).toBe('unavailable');
      expect(h.agent.send(CONV_A, 'Повтор').ok).toBe(false);
      expect(h.starts()).toHaveLength(started);
    });
  }
});
