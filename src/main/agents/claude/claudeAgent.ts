import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import type { AgentEvent, AgentStatus, AgentTurnState, SendResult } from '../../../shared/types.js';
import type { ProcessOps } from '../../controller/processTree.js';
import type { JobFault } from '../../controller/jobHost.js';
import { SupervisedProcess } from '../processSupervisor.js';
import { execReportSummary, validateExecResult, type ExecOutcomeRaw } from '../execResult.js';
import { checkExecTool, EXEC_RESULT_TOOL, EXEC_TOOLS, executionArgs, verifyExecInit } from './execPolicy.js';
import { analysisArgs, STRUCTURED_TOOL, verifyAnalysisInit } from './intentPolicy.js';
import { claudeArgs, claudeEnv, locateClaude, SUBSCRIPTION_AUTH, verifyInit, type ClaudeInit } from './policy.js';

export const CLAUDE_WORKDIR_PREFIX = 'dashboard-claude-';

export interface ClaudeLaunch {
  command: string;
  /** Аргументы перед аргументами Claude Code (например, путь к заменителю в тестах). */
  prefixArgs: string[];
}

/** Режим выполнения в копии execution: проверка перед каждым ответом и сбор изменений после. */
export interface ExecutionHooks {
  preflight(conversationId: string, turnKey: string, task: string): Promise<{ ok: true; dir: string } | { ok: false; reason: string }>;
  finished(conversationId: string, turnKey: string, state: AgentTurnState): Promise<void>;
}

/** Режим анализа намерения: один структурированный ответ без инструментов (только StructuredOutput). */
export interface AnalysisHooks {
  /** Итог анализа: structured — проверенное Claude Code значение (если есть), error — причина отказа. */
  result(turnKey: string, structured: unknown, error: string | null): void;
}

export interface ClaudeAgentOptions {
  checkRoute?: () => Promise<void> | undefined;
  launch?: () => ClaudeLaunch | null;
  env?: NodeJS.ProcessEnv;
  tempRoot?: string;
  processOps?: ProcessOps;
  /** Неисправности помощника объекта задания — только для тестов. */
  jobFaults?: () => JobFault[];
  /** Сколько ждать первых событий ответа, прежде чем сообщить о неопределённости приёма. */
  receiptTimeoutMs?: number;
  authTimeoutMs?: number;
  /** Отдельный экземпляр для режима выполнения; без него — только текст. */
  execution?: ExecutionHooks;
  /** Отдельный экземпляр для анализа намерения (--json-schema). */
  analysis?: AnalysisHooks;
  /**
   * Структурированный режим не для анализа, а для проверки изменений (задача 13):
   * те же ограничения (без инструментов, кроме StructuredOutput), свои инструкции и схема.
   */
  structured?: { systemPrompt: string; schema: string; label: string };
}

interface Turn {
  key: string;
  conversationId: string;
  state: AgentTurnState;
  stopRequested: boolean;
  /** Claude Code принял сообщение (пришло system/init с подтверждёнными ограничениями). */
  delivered: boolean;
  initOk: boolean;
  violation: string | null;
  proc: SupervisedProcess | null;
  session: { id: string; resume: boolean } | null;
  /** Папка execution (режим выполнения), иначе null. */
  dir: string | null;
  /** Ошибки инструментов за ход (результаты с is_error) — для итога задания. */
  toolErrors: number;
  stderrTail: string;
  done: Promise<void>;
  resolveDone: () => void;
}

const nowHm = () => new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
const ACTIVE: AgentTurnState[] = ['connecting', 'streaming', 'stopping', 'stop_unconfirmed'];

/**
 * Адаптер Клода через установленный Claude Code (`claude -p`, stream-json).
 * Каждое сообщение — отдельный процесс Claude Code: первое в разговоре
 * начинает сессию (--session-id), следующие продолжают её (--resume).
 * «Стоп» завершает процесс ответа и подтверждает это по данным ОС.
 */
export class ClaudeAgent extends EventEmitter<{ event: [AgentEvent] }> {
  private status: AgentStatus = {
    id: 'klod', name: 'Клод', role: 'Исполнитель', checkable: true,
    connection: 'not_checked', label: 'Не проверялось',
    reason: 'Подключение проверяется при первой отправке или по кнопке «Проверить подключение».', checkedAt: null
  };
  private workDir: string | null = null;
  private connecting: Promise<boolean> | null = null;
  private closing = false;
  private launchSpec: ClaudeLaunch | null = null;
  private accessDeniedReason: string | null = null;
  /** Все процессы Claude Code, очистка которых ещё не подтверждена. */
  private readonly owned = new Set<SupervisedProcess>();
  /** Сессия Claude Code для каждого разговора; confirmed — Claude Code сообщил результат в этой сессии. */
  private readonly sessions = new Map<string, { id: string; confirmed: boolean }>();
  private readonly turns = new Map<string, Turn>();
  private activeKey: string | null = null;
  /** Итоги ходов выполнения (задача 14.2): структурированный итог и ошибки инструментов. */
  private readonly outcomes = new Map<string, ExecOutcomeRaw>();
  private readonly opt: Required<Omit<ClaudeAgentOptions, 'processOps' | 'jobFaults' | 'launch' | 'execution' | 'analysis' | 'structured' | 'checkRoute'>> & Pick<ClaudeAgentOptions, 'processOps' | 'jobFaults' | 'launch' | 'execution' | 'analysis' | 'structured' | 'checkRoute'>;

  constructor(options: ClaudeAgentOptions = {}) {
    super();
    this.opt = {
      env: options.env ?? process.env,
      tempRoot: options.tempRoot ?? os.tmpdir(),
      receiptTimeoutMs: options.receiptTimeoutMs ?? 60_000,
      authTimeoutMs: options.authTimeoutMs ?? 20_000,
      processOps: options.processOps,
      jobFaults: options.jobFaults,
      launch: options.launch,
      checkRoute: options.checkRoute,
      execution: options.execution,
      analysis: options.analysis,
      structured: options.structured
    };
  }

  getStatus(): AgentStatus {
    return { ...this.status };
  }

  hasProcess(): boolean {
    return this.owned.size > 0;
  }

  isBusy(): boolean {
    return this.connecting !== null || this.owned.size > 0;
  }

  hasActiveTurn(): boolean {
    return this.activeKey !== null;
  }

  /** Подтверждённая сессия разговора, которую продолжит следующая отправка; null — будет новая. */
  /** Итог хода выполнения; null — хода нет или итог не получен. */
  outcomeOf(turnKey: string): ExecOutcomeRaw | null {
    return this.outcomes.get(turnKey) ?? null;
  }

  sessionOf(conversationId: string): string | null {
    const s = this.sessions.get(conversationId);
    return s?.confirmed ? s.id : null;
  }

  activeTurnFor(conversationId: string): string | null {
    const t = this.activeKey ? this.turns.get(this.activeKey) : undefined;
    return t && t.conversationId === conversationId ? t.key : null;
  }

  /** Проверить подключение: найти Claude Code и вид входа (без обращения к модели). */
  connect(): Promise<boolean> {
    if (this.closing) return Promise.resolve(false);
    if (this.accessDeniedReason) return Promise.resolve(false);
    if (this.launchSpec) return Promise.resolve(true);
    if (!this.connecting) {
      this.connecting = this.doConnect().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  send(conversationId: string, text: string): SendResult {
    if (this.closing) return { ok: false, reason: 'Приложение закрывается — сообщение не передано.' };
    if (this.accessDeniedReason) return { ok: false, reason: this.accessDeniedReason };
    if (this.activeKey) {
      const t = this.turns.get(this.activeKey)!;
      return {
        ok: false,
        reason: t.conversationId === conversationId
          ? 'Клод ещё отвечает в этом разговоре. Дождитесь ответа или нажмите «Стоп».'
          : 'Клод отвечает в другом разговоре. Дождитесь ответа или остановите его там.'
      };
    }
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    const turn: Turn = {
      key: `turn-${randomUUID()}`, conversationId, state: 'connecting', stopRequested: false, delivered: false,
      initOk: false, violation: null, proc: null, session: null, dir: null, toolErrors: 0, stderrTail: '', done, resolveDone
    };
    this.turns.set(turn.key, turn);
    this.activeKey = turn.key;
    this.setTurn(turn, 'connecting');
    void this.runTurn(turn, text);
    return { ok: true, turnKey: turn.key };
  }

  /** «Стоп»: завершить процесс ответа; «Остановлено» — только после подтверждения по данным ОС. */
  async stop(conversationId: string): Promise<void> {
    const key = this.activeTurnFor(conversationId);
    if (!key) return;
    const turn = this.turns.get(key)!;
    if (turn.state === 'stopping') return;
    turn.stopRequested = true;
    this.setTurn(turn, 'stopping', 'Останавливается… завершаем процесс Claude Code');
    if (!turn.proc) return; // процесс ещё не запущен — runTurn увидит запрос и не запустит его
    const ok = await this.stopTurnProcess(turn);
    if (ok) this.finish(turn, 'stopped', 'Остановлено: процесс Claude Code завершён — подтверждено по данным ОС.');
    else this.setTurn(turn, 'stop_unconfirmed', 'Не удалось подтвердить завершение процесса Claude Code. «Стоп» ещё раз повторит попытку.');
  }

  /** Закрытие приложения: запретить новые запуски, дождаться подключения, очистить свои процессы. */
  async shutdown(): Promise<boolean> {
    this.closing = true;
    if (this.connecting) await this.connecting.catch(() => false);
    const active = this.activeKey ? this.turns.get(this.activeKey) : undefined;
    if (active) active.stopRequested = true;
    const ok = await this.stopAllOwned();
    if (active && ok) this.finish(active, 'stopped', 'Приложение закрывается — процесс Claude Code завершён.');
    if (ok) await this.cleanupWorkDir();
    else this.unavailable('Не удалось подтвердить завершение процесса Claude Code, поэтому приложение не закрыто. Повторите закрытие.');
    return ok;
  }

  disposeSync(): void {
    const dir = this.workDir;
    if (!dir || this.hasProcess() || !this.isOwnDir(dir)) return;
    try {
      fsSync.rmSync(dir, { recursive: true, force: true });
      this.workDir = null;
    } catch {
      // уберёт очистка временных файлов системы
    }
  }

  /* ---------------- внутреннее ---------------- */

  private async doConnect(): Promise<boolean> {
    this.updateStatus({ connection: 'checking', label: 'Проверяется', reason: 'Поиск Claude Code и проверка вида входа.' });
    const launch = this.opt.launch ? this.opt.launch() : this.defaultLaunch();
    if (!launch) return this.unavailable('Claude Code не найден на этом компьютере. Нужен установленный Claude Code с входом по подписке.');
    try {
      if (!this.workDir) this.workDir = await fs.mkdtemp(path.join(this.opt.tempRoot, CLAUDE_WORKDIR_PREFIX));
      if (this.closing) throw new Error('приложение закрывается — подключение отменено');
      await this.opt.checkRoute?.();
      if (this.closing) throw new Error('приложение закрывается — подключение отменено');
      const res = await this.runAuthStatus(launch);
      if (this.closing) throw new Error('приложение закрывается — подключение отменено');
      if (!res.ok) return this.unavailable(res.reason);
      let info: { authMethod?: unknown; loggedIn?: unknown; subscriptionType?: unknown };
      try {
        info = JSON.parse(res.stdout) as typeof info;
      } catch {
        return this.unavailable('Claude Code вернул непонятный ответ о входе — подключение не продолжено.');
      }
      const method = String(info.authMethod ?? 'none');
      if (res.code !== 0 || info.loggedIn === false || method === 'none') {
        return this.unavailable('Claude Code не авторизован. Войдите в Claude Code сами (команда claude, затем /login); Дашборд вход не выполняет.');
      }
      if (method === 'api_key' || method === 'api_key_helper') {
        return this.unavailable('Claude Code настроен на API-ключ. Оплата через API в этой версии не используется — нужен вход по подписке Claude.');
      }
      if (!SUBSCRIPTION_AUTH.has(method)) {
        return this.unavailable(`Вид входа Claude Code «${method}» не поддерживается этой версией — нужен вход по подписке Claude.`);
      }
      this.launchSpec = launch;
      const plan = typeof info.subscriptionType === 'string' ? info.subscriptionType : '';
      this.updateStatus({
        connection: 'not_checked', label: 'Вход найден · доступ не проверен', checkedAt: nowHm(),
        reason: 'Сохранён вход по подписке Claude. Доступ к ответам и ограничения ещё не подтверждены реальным ответом. Проверка входа не обращается к модели.',
        detail: `Подписка Claude${plan ? ' · план ' + plan : ''}`
      });
      return true;
    } catch (err) {
      return this.unavailable(`Не удалось подключиться к Claude Code: ${(err as Error).message}`);
    }
  }

  private defaultLaunch(): ClaudeLaunch | null {
    const exe = locateClaude(this.opt.env);
    return exe ? { command: exe, prefixArgs: [] } : null;
  }

  /** `claude auth status` — только сведения о входе, без обращения к модели. */
  private async runAuthStatus(launch: ClaudeLaunch): Promise<{ ok: true; code: number | null; stdout: string } | { ok: false; reason: string }> {
    const proc = this.spawn(launch, ['auth', 'status']);
    let stdout = '';
    proc.child.stdout?.on('data', (d: Buffer) => {
      stdout = (stdout + d.toString()).slice(-20_000);
    });
    proc.child.stdin?.end();
    const finished = await Promise.race([proc.exited.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), this.opt.authTimeoutMs))]);
    await this.reap(proc);
    if (!finished) return { ok: false, reason: `Claude Code не ответил о входе за ${Math.round(this.opt.authTimeoutMs / 1000)} с.` };
    return { ok: true, code: proc.child.exitCode, stdout: stdout.trim() };
  }

  private spawn(launch: ClaudeLaunch, args: string[], cwd?: string): SupervisedProcess {
    if (this.closing) throw new Error('приложение закрывается — запуск запрещён');
    const env = claudeEnv(this.opt.env);
    if (launch.command === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
    const proc = new SupervisedProcess({
      command: launch.command, args: [...launch.prefixArgs, ...args], cwd: cwd ?? this.workDir!, env, processOps: this.opt.processOps, jobFaults: this.opt.jobFaults
    });
    this.owned.add(proc);
    proc.child.stdin?.on('error', () => undefined);
    void proc.track();
    return proc;
  }

  private async runTurn(turn: Turn, text: string): Promise<void> {
    try {
      if (!(await this.connect())) {
        this.finish(turn, 'failed', `Не передано: ${this.status.reason}`);
        return;
      }
      if (turn.stopRequested) {
        this.finish(turn, 'stopped', 'Остановлено до отправки — Claude Code ничего не получил.');
        return;
      }
      if (this.opt.execution) {
        // Перед каждым ответом — проверка копии execution (репозиторий, ветка, ссылки, операции Git).
        const pre = await this.opt.execution.preflight(turn.conversationId, turn.key, text);
        if (!pre.ok) {
          this.finish(turn, 'failed', pre.reason);
          return;
        }
        turn.dir = pre.dir;
        if (turn.stopRequested || this.closing) {
          this.finish(turn, 'stopped', 'Остановлено до отправки — Claude Code ничего не получил.');
          return;
        }
      }
      await this.opt.checkRoute?.();
      if (turn.stopRequested || this.closing) {
        this.finish(turn, 'stopped', 'Остановлено до отправки — Claude Code ничего не получил.');
        return;
      }
      // Продолжаем сессию, только если Claude Code уже подтвердил её результатом;
      // иначе начинаем новую (прерванный первый ответ мог не записать сессию).
      // Анализ — всегда новая сессия: контекст разговора приходит в тексте, прежние анализы не продолжаются.
      const prev = this.opt.analysis ? undefined : this.sessions.get(turn.conversationId);
      const session = prev?.confirmed ? { id: prev.id, resume: true } : { id: randomUUID(), resume: false };
      if (!this.opt.analysis) this.sessions.set(turn.conversationId, { id: session.id, confirmed: prev?.confirmed ?? false });
      turn.session = session;
      const st = this.opt.structured;
      const proc = this.opt.analysis ? this.spawn(this.launchSpec!, st ? analysisArgs(session.id, st.systemPrompt, st.schema) : analysisArgs(session.id)) : turn.dir ? this.spawn(this.launchSpec!, executionArgs(session, turn.dir), turn.dir) : this.spawn(this.launchSpec!, claudeArgs(session));
      turn.proc = proc;
      this.setTurn(turn, 'streaming');
      proc.child.stderr?.on('data', (d: Buffer) => {
        turn.stderrTail = (turn.stderrTail + d.toString()).slice(-2000);
      });
      createInterface({ input: proc.child.stdout! }).on('line', (line) => this.onLine(turn, line));
      void proc.exited.then(() => this.onExit(turn, proc));
      // Текст сообщения — через stdin, а не аргументом: так он не может стать флагом.
      proc.child.stdin?.end(text);
      setTimeout(() => {
        if (this.isActive(turn) && !turn.delivered && turn.state === 'streaming') {
          this.setTurn(turn, 'streaming', `Claude Code не подтвердил приём сообщения за ${Math.round(this.opt.receiptTimeoutMs / 1000)} с. Состояние уточняется; «Стоп» завершит процесс.`);
        }
      }, this.opt.receiptTimeoutMs).unref();
    } catch (err) {
      if (this.isActive(turn)) this.finish(turn, 'failed', `Не передано: ${(err as Error).message}`);
    }
  }

  private onLine(turn: Turn, line: string): void {
    if (!this.isActive(turn) || turn.violation) return; // события завершённого ответа отбрасываются
    let m: Record<string, any>;
    try {
      m = JSON.parse(line) as Record<string, any>;
    } catch {
      return;
    }
    // Structured access errors may arrive before init. Never confuse cached login
    // with a successful model request, and do not scan ordinary answer text.
    const errorCodes = [m.error, m.error_code, m.code, m.error?.code, m.error?.type];
    const holdCode = errorCodes.some((v) => v === 'account_on_hold');
    const resultError = m.type === 'result' && m.is_error === true;
    const errorText = resultError
      ? [m.result, ...(Array.isArray(m.errors) ? m.errors : [])].filter((v) => typeof v === 'string').join(' ')
      : '';
    if (holdCode || /account_on_hold|your account is on hold/i.test(errorText)) {
      this.accessDeniedReason = 'Claude Code отклонил запрос: account_on_hold. Доступ через этот CLI не подтверждён; это не проверка состояния аккаунта в браузере. Повторные отправки отключены до перезапуска Дашборда.';
      this.unavailable(this.accessDeniedReason);
      turn.violation = 'account_on_hold';
      this.setTurn(turn, 'stopping', 'Доступ отклонён — завершаем процесс Claude Code.');
      void this.stopTurnProcess(turn).then((ok) => {
        if (ok) this.finish(turn, 'failed', this.accessDeniedReason!);
        else this.setTurn(turn, 'stop_unconfirmed', 'Доступ отклонён; завершение процесса Claude Code не подтверждено. Повторите остановку.');
      });
      return;
    }
    if (m.type === 'system' && m.subtype === 'init') {
      const problems = this.opt.analysis ? verifyAnalysisInit(m as ClaudeInit) : turn.dir ? verifyExecInit(m as ClaudeInit, turn.dir) : verifyInit(m as ClaudeInit);
      if (problems.length > 0) {
        this.violation(turn, `ограничения ${this.opt.analysis ? this.opt.structured?.label ?? 'анализа' : turn.dir ? 'режима выполнения' : '«только текст»'} не подтверждены: ${problems.join('; ')}`);
        return;
      }
      turn.initOk = true;
      turn.delivered = true;
      if (typeof m.model === 'string') this.updateStatus({ model: m.model });
      this.setTurn(turn, turn.state);
      return;
    }
    if (m.type === 'system' && typeof m.subtype === 'string' && m.subtype.startsWith('hook')) {
      this.violation(turn, 'запуск хука');
      return;
    }
    if (m.type === 'system' && m.subtype === 'api_retry') {
      this.setTurn(turn, turn.state, `Повтор запроса к Claude (${String(m.error ?? 'ошибка')}), попытка ${String(m.attempt ?? '?')}`);
      return;
    }
    if (!turn.initOk) return; // без подтверждённых ограничений ответ не показывается
    if (m.type === 'stream_event') {
      const ev = m.event ?? {};
      if (ev.type === 'content_block_start' && ['tool_use', 'server_tool_use', 'mcp_tool_use'].includes(ev.content_block?.type)) {
        // В режиме выполнения разрешены только встроенные файловые инструменты; путь проверяется по полному вызову ниже.
        const allowed = ev.content_block?.type === 'tool_use' && (this.opt.analysis
          ? ev.content_block?.name === STRUCTURED_TOOL
          : turn.dir && ((EXEC_TOOLS as readonly string[]).includes(ev.content_block?.name) || ev.content_block?.name === EXEC_RESULT_TOOL));
        if (!allowed) {
          this.violation(turn, `попытка использовать инструмент (${ev.content_block?.name ?? ev.content_block?.type})`);
          return;
        }
      }
      if (ev.type === 'content_block_delta' && ev.delta?.type === 'text_delta' && typeof ev.delta.text === 'string') {
        this.emitEvent({ kind: 'delta', conversationId: turn.conversationId, turnKey: turn.key, text: ev.delta.text });
      }
      return;
    }
    if (m.type === 'assistant') {
      const content = Array.isArray(m.message?.content) ? m.message.content : [];
      const tools = content.filter((b: any) => ['tool_use', 'server_tool_use', 'mcp_tool_use'].includes(b?.type));
      if (this.opt.analysis) {
        // Единственный инструмент анализа — StructuredOutput; его данные берутся из result, а не отсюда.
        const bad = tools.find((t: any) => !(t.type === 'tool_use' && t.name === STRUCTURED_TOOL));
        if (bad) this.violation(turn, `попытка использовать инструмент (${bad.name ?? bad.type})`);
        return;
      }
      if (!turn.dir) {
        if (tools[0]) this.violation(turn, `попытка использовать инструмент (${tools[0].name ?? tools[0].type})`);
        return;
      }
      for (const t of tools) {
        if (t.type === 'tool_use' && t.name === EXEC_RESULT_TOOL) continue; // итог задания — данные, не действие
        const check = t.type === 'tool_use'
          ? checkExecTool(turn.dir, String(t.name), (t.input ?? {}) as Record<string, unknown>)
          : { ok: false as const, reason: `неразрешённый инструмент ${t.name ?? t.type}` };
        if (!check.ok) {
          this.violation(turn, check.reason);
          return;
        }
        this.setTurn(turn, turn.state, `Клод ${check.note}`);
      }
      return;
    }
    if (m.type === 'user' && turn.dir) {
      // Ошибки инструментов (в том числе отказ в разрешении) — для итога задания.
      const content = Array.isArray(m.message?.content) ? m.message.content : [];
      turn.toolErrors += content.filter((b: any) => b?.type === 'tool_result' && b.is_error === true).length;
      return;
    }
    if (m.type === 'result') {
      if (turn.dir) {
        const denials = Array.isArray(m.permission_denials) ? m.permission_denials.length : 0;
        this.outcomes.set(turn.key, { structured: m.subtype === 'success' && m.is_error !== true ? m.structured_output : undefined, toolErrors: Math.max(turn.toolErrors, denials) });
      }
      const s = turn.session ? this.sessions.get(turn.conversationId) : undefined;
      if (s && turn.session && s.id === turn.session.id && m.session_id === turn.session.id) s.confirmed = true;
      if (this.opt.analysis) {
        const ok = m.subtype === 'success' && m.is_error !== true;
        const why = ok ? null : (typeof m.result === 'string' && m.result ? m.result : Array.isArray(m.errors) ? m.errors.join('; ') : String(m.subtype ?? 'ошибка'));
        this.opt.analysis.result(turn.key, ok ? m.structured_output : undefined, why);
      }
      if (m.subtype === 'success' && m.is_error !== true) {
        this.updateStatus({ connection: 'connected', label: 'Подключён', checkedAt: nowHm(),
          reason: 'Последний текстовый ответ Claude Code получен успешно. Ограничения проверены по system/init; сетевая изоляция не проверена.' });
        // Выполнение (задача 14.3): итог по схеме — служебные данные. Если ответ пуст или сам
        // является этим итогом, в отчёт идёт пояснение из проверенного итога, а не JSON.
        const checked = turn.dir ? validateExecResult(m.structured_output) : null;
        const summary = checked?.ok ? checked.summary : '';
        const text = typeof m.result === 'string' ? m.result : '';
        const report = turn.dir && summary && (!text.trim() || execReportSummary(text) !== null) ? summary : text || summary;
        if (report || typeof m.result === 'string') this.emitEvent({ kind: 'final', conversationId: turn.conversationId, turnKey: turn.key, text: report });
        this.finish(turn, 'completed');
      } else {
        const why = typeof m.result === 'string' && m.result ? m.result : Array.isArray(m.errors) ? m.errors.join('; ') : String(m.subtype ?? 'ошибка');
        if (/auth|login|401|403/i.test(why)) this.unavailable(`Claude Code сообщил об ошибке входа: ${why.slice(0, 200)}`);
        this.finish(turn, 'failed', `Ошибка Claude Code: ${why.slice(0, 300)}`);
      }
    }
  }

  /** Нарушение ограничений: процесс ответа завершается, ответ помечается ошибкой. */
  private violation(turn: Turn, what: string): void {
    if (turn.violation) return;
    turn.violation = what;
    this.setTurn(turn, turn.state, `Обнаружена ${what} — процесс Claude Code завершается.`);
    void this.stopTurnProcess(turn).then((ok) => {
      if (ok) this.finish(turn, 'failed', turn.dir ? `Задание прервано: ${what}.` : `Ответ прерван: ${what}. Инструменты в этом разговоре запрещены.`);
      else this.setTurn(turn, 'stop_unconfirmed', `Ответ прерван (${what}), но завершение процесса Claude Code не подтверждено.`);
    });
  }

  private onExit(turn: Turn, proc: SupervisedProcess): void {
    void this.reap(proc);
    // Остановка и нарушение подтверждают завершение сами; здесь — неожиданный выход.
    if (!this.isActive(turn) || turn.stopRequested || turn.violation) return;
    setTimeout(() => {
      if (!this.isActive(turn) || turn.stopRequested || turn.violation) return;
      const tail = turn.stderrTail.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 300);
      const code = proc.child.exitCode;
      if (proc.failure) {
        this.finish(turn, 'failed', `Не передано: ${proc.failure}`);
        return;
      }
      this.finish(turn, 'failed', turn.delivered
        ? `Процесс Claude Code завершился без результата (код ${code ?? 'нет'})${tail ? ': ' + tail : ''}.`
        : `Не передано: процесс Claude Code завершился до начала ответа (код ${code ?? 'нет'})${tail ? ': ' + tail : ''}.`);
    }, 200); // дочитать последние строки вывода
  }

  private async stopTurnProcess(turn: Turn): Promise<boolean> {
    const proc = turn.proc;
    if (!proc) return true;
    // При нарушении и в режиме выполнения — сразу, без ожидания мягкого выхода:
    // процесс не должен успеть сделать ещё что-то.
    const res = turn.violation || turn.dir ? await proc.stop(0, 8000, false) : await proc.stop();
    if (res.confirmed) this.owned.delete(proc);
    return res.confirmed;
  }

  private async stopAllOwned(): Promise<boolean> {
    for (const proc of [...this.owned]) {
      const res = await proc.stop();
      if (res.confirmed) this.owned.delete(proc);
    }
    return this.owned.size === 0;
  }

  private async reap(proc: SupervisedProcess): Promise<void> {
    const res = await proc.stop();
    if (res.confirmed) this.owned.delete(proc);
  }

  private isOwnDir(dir: string): boolean {
    return path.dirname(path.resolve(dir)) === path.resolve(this.opt.tempRoot) && path.basename(dir).startsWith(CLAUDE_WORKDIR_PREFIX);
  }

  private async cleanupWorkDir(): Promise<void> {
    const dir = this.workDir;
    if (!dir || !this.isOwnDir(dir)) return;
    this.workDir = null;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  private isActive(turn: Turn): boolean {
    return ACTIVE.includes(turn.state);
  }

  private unavailable(reason: string): false {
    this.launchSpec = null;
    this.updateStatus({ connection: 'unavailable', label: 'Недоступен', reason, checkedAt: nowHm() });
    return false;
  }

  private updateStatus(patch: Partial<AgentStatus>): void {
    this.status = { ...this.status, ...patch };
    // Экземпляр режима выполнения не меняет индикатор Клода в окне: его показывает текстовый адаптер.
    if (!this.opt.execution && !this.opt.analysis) this.emitEvent({ kind: 'status', agent: this.getStatus() });
  }

  private setTurn(turn: Turn, state: AgentTurnState, message?: string): void {
    turn.state = state;
    const ev: AgentEvent = { kind: 'turn', conversationId: turn.conversationId, turnKey: turn.key, agent: 'klod', state, delivered: turn.delivered };
    if (message) ev.message = message;
    this.emitEvent(ev);
  }

  private finish(turn: Turn, state: AgentTurnState, message?: string): void {
    if (!this.isActive(turn)) return;
    this.setTurn(turn, state, message);
    if (this.activeKey === turn.key) this.activeKey = null;
    turn.resolveDone();
    // Режим выполнения: после любого итога — изменения в копии и проверка основной папки и review.
    if (this.opt.execution && turn.dir) void this.opt.execution.finished(turn.conversationId, turn.key, state).catch(() => undefined);
  }

  private emitEvent(ev: AgentEvent): void {
    this.emit('event', ev);
  }
}
