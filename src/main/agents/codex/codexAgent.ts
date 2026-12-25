import { randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AgentEvent, AgentStatus, AgentTurnState, SendResult } from '../../../shared/types.js';
import type { ProcessOps } from '../../controller/processTree.js';
import type { JobFault } from '../../controller/jobHost.js';
import { SupervisedProcess } from '../processSupervisor.js';
import { locateCodex } from './locate.js';
import type { ExecutionHooks } from '../claude/claudeAgent.js';
import { EXEC_RESULT_SCHEMA, execReportSummary, type ExecOutcomeRaw } from '../execResult.js';
import { checkPatch, codexExecInstructions, EXEC_APPROVAL, execArgsFrom, verifyExecConfig, verifyExecThread } from './execPolicy.js';
import { appServerArgs, DEVELOPER_INSTRUCTIONS, enabledMcpServers, TOOL_ITEM_TYPES, verifyTextOnly, type EffectiveConfig } from './policy.js';
import { JsonRpcConnection, RpcTimeoutError } from './rpc.js';

export const CODEX_WORKDIR_PREFIX = 'dashboard-codex-';

export interface CodexLaunch {
  command: string;
  /** Аргументы перед аргументами app-server (например, путь к тестовому серверу). */
  prefixArgs: string[];
}

/** Режим выполнения Коди (задача 13): проверка копии, данные файлов и сбор изменений. */
export interface CodexExecutionHooks extends ExecutionHooks {
  /** Содержимое рабочей копии — данными в тексте задания (у Коди нет чтения файлов). */
  files(conversationId: string): Promise<string>;
}

export interface CodexAgentOptions {
  checkRoute?: () => Promise<void> | undefined;
  /**
   * Режим проверки (задача 9): те же ограничения «только текст», свои инструкции
   * сессии и схема итогового сообщения (turn/start outputSchema) для каждого хода.
   */
  review?: { developerInstructions: string; outputSchema: unknown };
  /**
   * Отдельный экземпляр для выполнения (задача 13): свой процесс на каждое задание,
   * песочница «только чтение», каждое изменение файла одобряет Dashboard до записи.
   */
  execution?: CodexExecutionHooks;
  /** Как запускать app-server; по умолчанию — найденный codex.exe. */
  launch?: () => CodexLaunch | null;
  env?: NodeJS.ProcessEnv;
  tempRoot?: string;
  processOps?: ProcessOps;
  /** Неисправности помощника объекта задания — только для тестов. */
  jobFaults?: () => JobFault[];
  /** Сколько ждать подтверждения прерывания от Codex. */
  interruptConfirmMs?: number;
  requestTimeoutMs?: number;
}

interface Turn {
  key: string;
  conversationId: string;
  threadId: string | null;
  turnId: string | null;
  state: AgentTurnState;
  stopRequested: boolean;
  /** Codex принял сообщение (turn/start подтверждён). */
  delivered: boolean;
  /** turn/start не получил ответа: сервер мог принять сообщение. До выяснения запуск занят. */
  startUncertain: boolean;
  violation: string | null;
  text: string;
  /** Папка execution (режим выполнения), иначе null. */
  dir: string | null;
  /** Предлагаемые изменения файлов по элементам (режим выполнения). */
  patches: Map<string, unknown>;
  /** Изменения, одобренные Dashboard: их содержимое больше не может меняться. */
  approved: Set<string>;
  /**
   * Выполнение (доработка 13.1): итог задания уже определён, но объявляется только
   * после подтверждённой остановки всех процессов задания. До этого ответ активен.
   */
  closing: { state: AgentTurnState; message?: string } | null;
  /** Идёт попытка остановить процессы задания. */
  closingRun: Promise<void> | null;
  /** Выполнение: последний итоговый текст хода и ошибки инструментов (задача 14.2). */
  finalText: string | null;
  toolErrors: number;
  done: Promise<void>;
  resolveDone: () => void;
}

const nowHm = () => new Date().toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
const ACTIVE: AgentTurnState[] = ['connecting', 'streaming', 'stopping', 'stop_unconfirmed'];

/**
 * Адаптер Codex через `codex app-server` (JSON-RPC по stdio). Использует
 * существующую авторизацию установленного Codex (подписку ChatGPT), ничего
 * не читает из файлов авторизации и не меняет настройки пользователя.
 * Каждый разговор приложения — отдельная временная (ephemeral) сессия Codex.
 */
export class CodexAgent extends EventEmitter<{ event: [AgentEvent] }> {
  private status: AgentStatus = {
    id: 'kodi', name: 'Коди', role: 'Ведущий: планирует и проверяет', checkable: true,
    connection: 'not_checked', label: 'Не проверялось',
    reason: 'Подключение проверяется при первой отправке или по кнопке «Проверить подключение».', checkedAt: null
  };
  private proc: SupervisedProcess | null = null;
  private rpc: JsonRpcConnection | null = null;
  /** Номер экземпляра процесса: события старых экземпляров отбрасываются. */
  private gen = 0;
  /** Все запущенные процессы, очистка которых ещё не подтверждена. */
  private readonly owned = new Set<SupervisedProcess>();
  /** Приложение закрывается: новые подключения и запуски запрещены. */
  private closing = false;
  /** Идентификаторы завершённых ответов Codex: их запоздалые события отбрасываются. */
  private readonly retired = new Set<string>();
  private workDir: string | null = null;
  private connecting: Promise<boolean> | null = null;
  private stderrTail = '';
  private readonly threads = new Map<string, string>();
  private readonly turns = new Map<string, Turn>();
  private activeKey: string | null = null;
  /** Итоги ходов выполнения (задача 14.2). */
  private readonly outcomes = new Map<string, ExecOutcomeRaw>();
  private readonly opt: Required<Omit<CodexAgentOptions, 'processOps' | 'jobFaults' | 'launch' | 'review' | 'execution' | 'checkRoute'>> & Pick<CodexAgentOptions, 'processOps' | 'jobFaults' | 'launch' | 'review' | 'execution' | 'checkRoute'>;

  constructor(options: CodexAgentOptions = {}) {
    super();
    this.opt = {
      env: options.env ?? process.env,
      tempRoot: options.tempRoot ?? os.tmpdir(),
      interruptConfirmMs: options.interruptConfirmMs ?? 10_000,
      requestTimeoutMs: options.requestTimeoutMs ?? 30_000,
      processOps: options.processOps,
      jobFaults: options.jobFaults,
      launch: options.launch,
      checkRoute: options.checkRoute,
      review: options.review,
      execution: options.execution
    };
  }

  getStatus(): AgentStatus {
    return { ...this.status };
  }

  /** Есть процессы интеграции, очистка которых не подтверждена. */
  hasProcess(): boolean {
    return this.owned.size > 0;
  }

  /** Есть что завершать при закрытии: подготовка подключения или неочищенные процессы. */
  isBusy(): boolean {
    return this.connecting !== null || this.owned.size > 0;
  }

  hasActiveTurn(): boolean {
    return this.activeKey !== null;
  }

  /** Нить Codex разговора, которую продолжит следующая отправка; null — будет новая. */
  sessionOf(conversationId: string): string | null {
    // Выполнение — новая сессия на каждое задание: контекст передаётся целиком.
    if (this.opt.execution) return null;
    return this.threads.get(conversationId) ?? null;
  }

  activeTurnFor(conversationId: string): string | null {
    const t = this.activeKey ? this.turns.get(this.activeKey) : undefined;
    return t && t.conversationId === conversationId ? t.key : null;
  }

  /** Итог хода выполнения; null — хода нет или он не завершён. */
  outcomeOf(turnKey: string): ExecOutcomeRaw | null {
    return this.outcomes.get(turnKey) ?? null;
  }

  /** Проверить подключение: запуск app-server, авторизация, подтверждение ограничений. */
  connect(): Promise<boolean> {
    if (this.closing) return Promise.resolve(false);
    if (this.rpc && !this.rpc.isClosed && this.status.connection === 'connected') return Promise.resolve(true);
    if (!this.connecting) {
      this.connecting = this.doConnect().finally(() => {
        this.connecting = null;
      });
    }
    return this.connecting;
  }

  /** Отправить сообщение в разговор. Ответ приходит событиями delta/final/turn. */
  send(conversationId: string, text: string): SendResult {
    if (this.closing) return { ok: false, reason: 'Приложение закрывается — сообщение не передано.' };
    if (this.activeKey) {
      const t = this.turns.get(this.activeKey)!;
      return {
        ok: false,
        reason: t.conversationId === conversationId
          ? 'Коди ещё отвечает в этом разговоре. Дождитесь ответа или нажмите «Стоп».'
          : 'Коди отвечает в другом разговоре. Дождитесь ответа или остановите его там.'
      };
    }
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    const turn: Turn = {
      key: `turn-${randomUUID()}`, conversationId, threadId: null, turnId: null, state: 'connecting',
      stopRequested: false, delivered: false, startUncertain: false, violation: null, text: '', dir: null, patches: new Map(), approved: new Set(), closing: null, closingRun: null, finalText: null, toolErrors: 0, done, resolveDone
    };
    this.turns.set(turn.key, turn);
    this.activeKey = turn.key;
    this.setTurn(turn, 'connecting');
    void this.runTurn(turn, text);
    return { ok: true, turnKey: turn.key };
  }

  /**
   * «Стоп» для активного ответа разговора. Подтверждением считается только
   * turn/completed от Codex или завершение процесса Codex. Повторный «Стоп»
   * после неподтверждённой остановки завершает процесс интеграции.
   */
  async stop(conversationId: string): Promise<void> {
    const key = this.activeTurnFor(conversationId);
    if (!key) return;
    const turn = this.turns.get(key)!;
    if (turn.closing) {
      // Итог задания уже определён; «Стоп» повторяет неподтверждённую остановку процессов.
      if (turn.state === 'stop_unconfirmed') await this.closeExec(turn);
      return;
    }
    if (turn.state === 'stop_unconfirmed') {
      this.setTurn(turn, 'stopping', 'Codex не подтвердил остановку — завершаем процесс интеграции…');
      const res = await this.stopProcess();
      if (res) this.finish(turn, 'stopped', 'Процесс Codex завершён — ответ остановлен.');
      else this.setTurn(turn, 'stop_unconfirmed', 'Не удалось подтвердить завершение процесса Codex.');
      return;
    }
    if (turn.state !== 'connecting' && turn.state !== 'streaming') return;
    turn.stopRequested = true;
    if (turn.startUncertain && !turn.turnId) {
      // Не известно, принял ли Codex сообщение, и прервать по идентификатору нельзя:
      // остановка — только завершением процесса интеграции.
      this.setTurn(turn, 'stopping', 'Codex не подтвердил приём сообщения — завершаем процесс интеграции…');
      const ok = await this.stopProcess();
      if (ok) this.finish(turn, 'stopped', 'Процесс Codex завершён — ответ остановлен.');
      else this.setTurn(turn, 'stop_unconfirmed', 'Не удалось подтвердить завершение процесса Codex.');
      return;
    }
    this.setTurn(turn, 'stopping', 'Останавливается… ждём подтверждения от Codex');
    if (turn.threadId && turn.turnId && this.rpc) {
      this.rpc.request('turn/interrupt', { threadId: turn.threadId, turnId: turn.turnId }, this.opt.interruptConfirmMs).catch(() => undefined);
    }
    const confirmed = await Promise.race([turn.done.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), this.opt.interruptConfirmMs))]);
    if (!confirmed && (turn.state as AgentTurnState) === 'stopping') {
      this.setTurn(turn, 'stop_unconfirmed',
        `Codex не подтвердил остановку за ${Math.round(this.opt.interruptConfirmMs / 1000)} с. Ответ может ещё формироваться. Повторный «Стоп» завершит процесс интеграции.`);
    }
  }

  /** Закрытие приложения: завершить собственный процесс app-server и его потомков. */
  async shutdown(): Promise<boolean> {
    // Новые подключения и запуски запрещены; идущее подключение доводится до
    // конца (оно само остановит свой процесс), затем очищаются все свои процессы.
    this.closing = true;
    if (this.connecting) await this.connecting.catch(() => false);
    const ok = await this.stopAllOwned();
    const active = this.activeKey ? this.turns.get(this.activeKey) : undefined;
    if (active && ok) {
      if (active.closing) await this.closeExec(active);
      else this.finish(active, 'stopped', 'Приложение закрывается — процесс Codex завершён.');
    }
    if (ok && this.workDir) await this.cleanupWorkDir();
    if (!ok) this.unavailable('Не удалось подтвердить завершение процесса Codex, поэтому приложение не закрыто. Повторите закрытие.');
    return ok;
  }

  /* ---------------- внутреннее ---------------- */

  private async runTurn(turn: Turn, text: string): Promise<void> {
    try {
      // Выполнение: процесс прошлого задания не используется повторно.
      if (this.opt.execution && this.owned.size > 0 && !this.rpc) {
        this.finish(turn, 'failed', 'Не передано: завершение процесса прошлого задания Коди не подтверждено.');
        return;
      }
      if (!(await this.connect())) {
        this.finish(turn, 'failed', `Не передано: ${this.status.reason}`);
        return;
      }
      if (turn.stopRequested) {
        this.finish(turn, 'stopped', 'Остановлено до отправки — Codex ничего не получил.');
        return;
      }
      if (this.opt.execution) {
        await this.runExecTurn(turn, text);
        return;
      }
      const rpc = this.rpc!;
      let threadId = this.threads.get(turn.conversationId);
      if (!threadId) {
        if (!(await this.canStartRequest(turn))) return;
        const res = await rpc.request<{ thread: { id: string }; sandbox: { type: string }; approvalPolicy: unknown; model: string }>('thread/start', {
          cwd: this.workDir, sandbox: 'read-only', approvalPolicy: 'on-request', approvalsReviewer: 'user', ephemeral: true,
          developerInstructions: this.opt.review?.developerInstructions ?? DEVELOPER_INSTRUCTIONS, serviceName: 'Dashboard'
        }, this.opt.requestTimeoutMs);
        if (res.sandbox?.type !== 'readOnly' || res.approvalPolicy !== 'on-request' || ((res as { approvalsReviewer?: unknown }).approvalsReviewer ?? 'user') !== 'user') {
          this.finish(turn, 'failed', 'Сессия Codex создана не в режиме «только чтение» — отправка отменена.');
          return;
        }
        threadId = res.thread.id;
        this.threads.set(turn.conversationId, threadId);
        if (res.model) this.updateStatus({ model: res.model });
      }
      turn.threadId = threadId;
      if (turn.stopRequested) {
        this.finish(turn, 'stopped', 'Остановлено до отправки — Codex ничего не получил.');
        return;
      }
      await this.startTurn(turn, rpc, threadId, text);
    } catch (err) {
      if (this.isActive(turn)) this.finish(turn, 'failed', `Ошибка Codex: ${(err as Error).message}`);
    }
  }

  /**
   * Задание Коди в execution (задача 13): проверка копии, действующие настройки для
   * этой папки, новая сессия с песочницей «только чтение» и одобрением изменений
   * приложением, затем одна отправка — текст задания и данные файлов.
   */
  private async runExecTurn(turn: Turn, text: string): Promise<void> {
    const hooks = this.opt.execution!;
    const pre = await hooks.preflight(turn.conversationId, turn.key, text);
    if (!pre.ok) {
      this.finish(turn, 'failed', pre.reason);
      return;
    }
    turn.dir = pre.dir;
    if (turn.stopRequested || this.closing) {
      this.finish(turn, 'stopped', 'Остановлено до отправки — Codex ничего не получил.');
      return;
    }
    const rpc = this.rpc!;
    if (!(await this.canStartRequest(turn))) return;
    // Настройки, действующие для папки execution (в том числе её собственные файлы настроек Codex).
    const cfg = await rpc.request<{ config: EffectiveConfig }>('config/read', { cwd: pre.dir }, this.opt.requestTimeoutMs);
    const mcpStatus = await rpc.request<{ data: { name: string; tools?: Record<string, unknown> | null }[] }>('mcpServerStatus/list', { detail: 'toolsAndAuthOnly' }, this.opt.requestTimeoutMs);
    const problems = verifyExecConfig(cfg.config, mcpStatus.data.map((x) => ({ name: x.name, tools: Object.keys(x.tools ?? {}).length })));
    if (problems.length) {
      this.finish(turn, 'failed', `Задание не запущено: границы выполнения Коди не подтверждены настройками Codex (${problems.join('; ')}).`);
      return;
    }
    const files = await hooks.files(turn.conversationId);
    if (turn.stopRequested || this.closing) {
      this.finish(turn, 'stopped', 'Остановлено до отправки — Codex ничего не получил.');
      return;
    }
    const res = await rpc.request<{ thread: { id: string }; sandbox: { type: string }; approvalPolicy: unknown; approvalsReviewer: unknown; cwd: unknown; model: string }>('thread/start', {
      cwd: pre.dir, sandbox: 'read-only', approvalPolicy: EXEC_APPROVAL, approvalsReviewer: 'user', ephemeral: true,
      developerInstructions: codexExecInstructions(), serviceName: 'Dashboard'
    }, this.opt.requestTimeoutMs);
    const bad = verifyExecThread(res, pre.dir);
    if (bad.length) {
      this.finish(turn, 'failed', `Задание не запущено: сессия Codex создана не с границами выполнения (${bad.join('; ')}).`);
      return;
    }
    turn.threadId = res.thread.id;
    if (turn.stopRequested) {
      this.finish(turn, 'stopped', 'Остановлено до отправки — Codex ничего не получил.');
      return;
    }
    await this.startTurn(turn, rpc, res.thread.id, `${text}\n\n${files}`);
  }

  private async canStartRequest(turn: Turn): Promise<boolean> {
    await this.opt.checkRoute?.();
    if (!this.isActive(turn)) return false;
    if (turn.stopRequested || this.closing) {
      this.finish(turn, 'stopped', 'Остановлено до отправки — Codex ничего не получил.');
      return false;
    }
    return true;
  }

  private async startTurn(turn: Turn, rpc: JsonRpcConnection, threadId: string, text: string): Promise<void> {
    if (!(await this.canStartRequest(turn))) return;
    {
      this.setTurn(turn, 'streaming');
      let started: { turn: { id: string } };
      try {
        started = await rpc.request<{ turn: { id: string } }>('turn/start', {
          threadId, input: [{ type: 'text', text, text_elements: [] }],
          ...(this.opt.review ? { outputSchema: this.opt.review.outputSchema } : this.opt.execution ? { outputSchema: EXEC_RESULT_SCHEMA } : {})
        }, this.opt.requestTimeoutMs);
      } catch (err) {
        if (!(err instanceof RpcTimeoutError) || !this.isActive(turn)) throw err;
        if (turn.turnId) return; // события ответа уже пришли — ответ идёт своим ходом
        // Подтверждение потерялось, но сервер мог начать ответ: запуск остаётся
        // занятым, пока не придут события ответа или пользователь не остановит его.
        turn.startUncertain = true;
        this.setTurn(turn, turn.state, `Codex не подтвердил приём сообщения за ${Math.round(this.opt.requestTimeoutMs / 1000)} с. Состояние уточняется: если ответ начнётся, он появится здесь. «Стоп» завершит процесс интеграции.`);
        return;
      }
      if (!turn.turnId && !this.retired.has(started.turn.id)) turn.turnId = started.turn.id;
      if (!turn.delivered) {
        turn.delivered = true;
        if (this.isActive(turn)) this.setTurn(turn, turn.state);
      }
      if (turn.stopRequested && this.isActive(turn)) {
        rpc.request('turn/interrupt', { threadId, turnId: turn.turnId }, this.opt.interruptConfirmMs).catch(() => undefined);
      }
    }
  }

  private isActive(turn: Turn): boolean {
    return ACTIVE.includes(turn.state);
  }

  private turnForThread(threadId: unknown): Turn | undefined {
    const t = this.activeKey ? this.turns.get(this.activeKey) : undefined;
    return t && t.threadId === threadId ? t : undefined;
  }

  private onNotification(method: string, params: unknown): void {
    const p = (params ?? {}) as Record<string, any>;
    // Идентификатор ответа: у элементов — params.turnId, у turn/started и turn/completed — params.turn.id.
    const evTurnId: string | null = typeof p.turnId === 'string' ? p.turnId : typeof p.turn?.id === 'string' ? p.turn.id : null;
    if (evTurnId && this.retired.has(evTurnId)) return; // запоздалое событие уже завершённого ответа
    const turn = this.turnForThread(p.threadId);
    if (turn && !turn.turnId && evTurnId) {
      turn.turnId = evTurnId;
      if (turn.startUncertain) {
        turn.startUncertain = false;
        this.setTurn(turn, turn.state);
      }
    }
    // Событие другого ответа (или turn/completed без идентификатора) к текущему не относится.
    if (turn && turn.turnId && evTurnId !== turn.turnId && (evTurnId !== null || method === 'turn/completed')) return;
    if (turn && turn.turnId && !turn.delivered && (method === 'turn/started' || method === 'item/agentMessage/delta')) {
      turn.delivered = true;
      this.setTurn(turn, turn.state);
    }
    switch (method) {
      case 'item/agentMessage/delta':
        if (turn && typeof p.delta === 'string') {
          turn.text += p.delta;
          this.emitEvent({ kind: 'delta', conversationId: turn.conversationId, turnKey: turn.key, text: p.delta });
        }
        break;
      case 'item/started':
        if (turn && turn.dir && p.item?.type === 'fileChange' && typeof p.item.id === 'string') {
          // Предложенное изменение; запись — только после одобрения Dashboard.
          turn.patches.set(p.item.id, p.item.changes);
          const names = Array.isArray(p.item.changes) ? p.item.changes.map((c: { path?: unknown }) => String(c?.path ?? '')).slice(0, 5).join(', ') : '';
          this.setTurn(turn, turn.state, `Коди предлагает изменить: ${names}`);
        } else if (turn && TOOL_ITEM_TYPES.has(p.item?.type)) this.violation(turn, `попытка использовать инструмент (${p.item.type})`);
        break;
      case 'item/fileChange/patchUpdated':
        if (turn && turn.dir && typeof p.itemId === 'string') {
          if (turn.approved.has(p.itemId)) this.violation(turn, 'изменение файла поменялось после одобрения');
          else turn.patches.set(p.itemId, p.changes);
        } else if (turn) this.violation(turn, 'попытка изменить файлы');
        break;
      case 'item/autoApprovalReview/started':
        // Одобрения должен давать только Dashboard.
        if (turn) this.violation(turn, 'одобрение действий в обход приложения');
        break;
      case 'item/completed':
        if (turn && turn.dir && p.item?.type === 'fileChange' && (p.item.status === 'failed' || p.item.status === 'declined')) turn.toolErrors++;
        if (turn && p.item?.type === 'agentMessage' && typeof p.item.text === 'string') {
          turn.finalText = p.item.text;
          // Выполнение: ответ — итог по схеме; в чат идёт его пояснение, а не JSON.
          // Не по схеме — показывается как есть (итога нет, статус «не подтверждено»).
          const shown = turn.dir ? execReportSummary(p.item.text) ?? p.item.text : p.item.text;
          this.emitEvent({ kind: 'final', conversationId: turn.conversationId, turnKey: turn.key, text: shown });
        }
        break;
      case 'turn/completed': {
        if (!turn) break;
        const status = p.turn?.status;
        const errMsg = p.turn?.error?.message;
        if (turn.violation) this.finish(turn, 'failed', turn.dir ? `Задание прервано: ${turn.violation}.` : `Ответ прерван: ${turn.violation}. Инструменты в этом разговоре запрещены.`);
        else if (status === 'completed') this.finish(turn, 'completed');
        else if (status === 'interrupted') this.finish(turn, turn.stopRequested ? 'stopped' : 'failed', turn.stopRequested ? 'Остановлено. Codex подтвердил прерывание.' : `Ответ прерван${errMsg ? ': ' + errMsg : ''}.`);
        else this.finish(turn, 'failed', `Ошибка Codex${errMsg ? ': ' + errMsg : ''}.`);
        break;
      }
      case 'error':
        if (turn && p.willRetry === false && p.error?.message) this.setTurn(turn, turn.state, `Ошибка Codex: ${p.error.message}`);
        break;
      case 'account/updated':
        break;
    }
  }

  /** Любой запрос сервера к клиенту означает попытку действия: отклоняем и прерываем ответ. */
  private onServerRequest(id: number | string, method: string, params: unknown): void {
    const rpc = this.rpc!;
    const p = (params ?? {}) as Record<string, any>;
    const turn = this.turnForThread(p.threadId) ?? (this.activeKey ? this.turns.get(this.activeKey) : undefined);
    if (method === 'item/fileChange/requestApproval' && turn && turn.dir) {
      this.approvePatch(id, turn, p);
      return;
    }
    switch (method) {
      case 'item/commandExecution/requestApproval':
      case 'item/fileChange/requestApproval':
        rpc.respond(id, { decision: 'decline' });
        break;
      case 'mcpServer/elicitation/request':
        rpc.respond(id, { action: 'decline', content: null, _meta: null });
        break;
      case 'item/tool/call':
        rpc.respond(id, { contentItems: [], success: false });
        break;
      default:
        rpc.respondError(id, -32601, 'Не поддерживается клиентом Dashboard: разрешён только текстовый разговор');
    }
    if (turn) this.violation(turn, `запрос разрешения (${method})`);
  }

  /**
   * Одобрение изменения файла в режиме выполнения — до записи. Одобряется одно
   * изменение (accept), только если каждый путь прошёл проверку; иначе отклонение
   * и прерывание задания.
   */
  private approvePatch(id: number | string, turn: Turn, p: Record<string, any>): void {
    const rpc = this.rpc!;
    const itemId = typeof p.itemId === 'string' ? p.itemId : null;
    let why: string | null = null;
    if (turn.stopRequested || turn.violation || !this.isActive(turn) || turn.state !== 'streaming') why = 'задание останавливается';
    else if (p.turnId !== undefined && turn.turnId && p.turnId !== turn.turnId) why = 'запрос относится к другому ответу';
    else if (!itemId || !turn.patches.has(itemId)) why = 'изменение без описания файлов';
    else if (p.grantRoot) why = 'запрос права записи в папку на всю сессию';
    let paths: string[] = [];
    if (!why) {
      const c = checkPatch(turn.dir!, turn.patches.get(itemId!));
      if (c.ok) paths = c.paths;
      else why = c.reason;
    }
    if (why) {
      rpc.respond(id, { decision: 'decline' });
      if (!turn.stopRequested) this.violation(turn, `изменение отклонено: ${why}`);
      return;
    }
    turn.approved.add(itemId!);
    rpc.respond(id, { decision: 'accept' });
    this.setTurn(turn, turn.state, `Коди изменяет ${paths.slice(0, 5).join(', ')}`);
  }

  private violation(turn: Turn, what: string): void {
    if (turn.violation) return;
    turn.violation = what;
    this.setTurn(turn, turn.state, `Обнаружена ${what} — ${turn.dir ? 'задание прерывается' : 'ответ прерывается'}.`);
    if (turn.dir) {
      // Выполнение: процесс Codex завершается сразу, не дожидаясь прерывания хода;
      // итог объявляется только после подтверждённой остановки (finish → closeExec).
      this.finish(turn, 'failed', `Задание прервано: ${what}.`);
      return;
    }
    if (turn.threadId && turn.turnId && this.rpc) {
      this.rpc.request('turn/interrupt', { threadId: turn.threadId, turnId: turn.turnId }, this.opt.interruptConfirmMs).catch(() => undefined);
    }
  }

  private async doConnect(): Promise<boolean> {
    this.updateStatus({ connection: 'checking', label: 'Проверяется', reason: 'Запуск Codex и проверка авторизации и ограничений.' });
    const launch = this.opt.launch ? this.opt.launch() : this.defaultLaunch();
    if (!launch) return this.unavailable('Codex не найден на этом компьютере. Нужен установленный Codex (приложение или CLI).');
    const guard = () => {
      if (this.closing) throw new Error('приложение закрывается — подключение отменено');
    };
    try {
      if (!this.workDir) this.workDir = await fs.mkdtemp(path.join(this.opt.tempRoot, CODEX_WORKDIR_PREFIX));
      guard();
      await this.startProcess(launch, []);
      guard();
      let cfg = await this.readConfig();
      guard();
      const mcp = enabledMcpServers(cfg);
      if (mcp.length > 0) {
        // Перезапуск с отключением найденных MCP-серверов (только для этого процесса).
        // Второй процесс запускается только после подтверждённой остановки первого.
        if (!(await this.stopProcess())) {
          return this.unavailable('Не удалось подтвердить завершение первого процесса Codex перед перезапуском — подключение не продолжено.');
        }
        guard();
        await this.startProcess(launch, mcp);
        guard();
        cfg = await this.readConfig();
        guard();
      }
      const account = await this.rpc!.request<{ account: { type: string; planType?: string } | null }>('account/read', {}, this.opt.requestTimeoutMs);
      if (!account.account) {
        await this.stopProcess();
        return this.unavailable('Codex не авторизован. Войдите в приложении Codex своей учётной записью ChatGPT; Дашборд вход не выполняет.');
      }
      if (account.account.type !== 'chatgpt') {
        await this.stopProcess();
        return this.unavailable(account.account.type === 'apiKey'
          ? 'Codex настроен на API-ключ. Оплата через API в этой версии не используется — нужна авторизация подпиской ChatGPT.'
          : `Вид авторизации Codex «${account.account.type}» не поддерживается этой версией.`);
      }
      guard();
      const mcpStatus = await this.rpc!.request<{ data: { name: string; tools?: Record<string, unknown> | null }[] }>(
        'mcpServerStatus/list', { detail: 'toolsAndAuthOnly' }, this.opt.requestTimeoutMs);
      const tools = mcpStatus.data.map((s) => ({ name: s.name, tools: Object.keys(s.tools ?? {}).length }));
      const problems = this.opt.execution ? verifyExecConfig(cfg, tools) : verifyTextOnly(cfg, tools);
      guard();
      if (problems.length > 0) {
        await this.stopProcess();
        return this.unavailable(this.opt.execution
          ? `Границы выполнения Коди не подтверждены настройками Codex: ${problems.join('; ')}. Задание не начато.`
          : `Ограничения «только текст» не подтверждены настройками Codex: ${problems.join('; ')}. Разговор не начат.`);
      }
      this.updateStatus({
        connection: 'connected', label: 'Подключён', checkedAt: nowHm(),
        reason: this.opt.execution
          ? 'Подписка ChatGPT. Выполнение: только изменение файлов execution с одобрением Dashboard; команды, MCP и веб-поиск выключены настройками.'
          : 'Подписка ChatGPT. Только текстовый разговор: инструменты, файлы, команды, MCP и веб-поиск выключены настройками.',
        detail: `Подписка ChatGPT${account.account.planType ? ' · план ' + account.account.planType : ''}`
      });
      return true;
    } catch (err) {
      await this.stopProcess();
      const tail = this.stderrTail.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 300);
      return this.unavailable(`Не удалось подключиться к Codex: ${(err as Error).message}${tail ? ` (${tail})` : ''}`);
    }
  }

  private defaultLaunch(): CodexLaunch | null {
    const exe = locateCodex(this.opt.env);
    return exe ? { command: exe, prefixArgs: [] } : null;
  }

  private async startProcess(launch: CodexLaunch, mcpToDisable: string[]): Promise<void> {
    await this.opt.checkRoute?.();
    if (this.closing) throw new Error('приложение закрывается — запуск запрещён');
    const env = { ...this.opt.env };
    delete env.ELECTRON_RUN_AS_NODE;
    if (launch.command === process.execPath) env.ELECTRON_RUN_AS_NODE = '1';
    const proc = new SupervisedProcess({
      command: launch.command, args: [...launch.prefixArgs, ...(this.opt.execution ? execArgsFrom(appServerArgs(mcpToDisable)) : appServerArgs(mcpToDisable))],
      cwd: this.workDir!, env, processOps: this.opt.processOps, jobFaults: this.opt.jobFaults
    });
    this.proc = proc;
    this.owned.add(proc);
    const gen = ++this.gen;
    this.stderrTail = '';
    proc.child.stderr?.on('data', (d: Buffer) => {
      this.stderrTail = (this.stderrTail + d.toString()).slice(-4000);
    });
    const rpc = new JsonRpcConnection(proc.child.stdout!, proc.child.stdin!);
    this.rpc = rpc;
    // События и запросы принимаются только от текущего экземпляра процесса.
    rpc.on('notification', (m, p) => {
      if (gen === this.gen) this.onNotification(m, p);
    });
    rpc.on('request', (id, m, p) => {
      if (gen === this.gen) this.onServerRequest(id, m, p);
      else rpc.respondError(id, -32601, 'Устаревший экземпляр процесса');
    });
    void proc.exited.then(() => this.onProcessExit(proc));
    if (!(await proc.track()) && proc.failure) throw new Error(proc.failure);
    await rpc.request('initialize', { clientInfo: { name: 'dashboard', title: 'Дашборд', version: '0.1.0' }, capabilities: this.opt.execution ? { experimentalApi: true } : null }, this.opt.requestTimeoutMs);
    rpc.notify('initialized');
  }

  private async readConfig(): Promise<EffectiveConfig> {
    const res = await this.rpc!.request<{ config: EffectiveConfig }>('config/read', { cwd: this.workDir }, this.opt.requestTimeoutMs);
    return res.config;
  }

  private onProcessExit(proc: SupervisedProcess): void {
    // Корень завершился, но потомки могли остаться: процесс остаётся в списке
    // своих, пока очистка не подтверждена.
    void this.reap(proc);
    if (this.proc !== proc) return;
    this.gen++;
    this.rpc?.close();
    this.rpc = null;
    this.proc = null;
    this.threads.clear();
    const active = this.activeKey ? this.turns.get(this.activeKey) : undefined;
    // Процесс завершён — ответ точно больше не формируется. Сообщение, ещё не
    // переданное в сессию (идёт подключение, в том числе перезапуск), не затрагивается.
    if (active && active.threadId) {
      this.finish(active, active.stopRequested ? 'stopped' : 'failed', active.stopRequested ? 'Процесс Codex завершён — ответ остановлен.'
        : active.violation ? (active.dir ? `Задание прервано: ${active.violation}.` : `Ответ прерван: ${active.violation}.`) : 'Процесс Codex неожиданно завершился — ответ прерван.');
    }
    if (this.status.connection === 'connected') {
      this.updateStatus({ connection: 'not_checked', label: 'Не проверялось', reason: 'Процесс Codex завершился. Он будет запущен снова при следующей отправке.' });
    }
  }

  /** Остановить текущий процесс. true — только при подтверждённой очистке. */
  private async stopProcess(): Promise<boolean> {
    const proc = this.proc;
    if (!proc) return true;
    const res = await proc.stop();
    if (!proc.alive && this.proc === proc) this.onProcessExit(proc);
    if (res.confirmed) this.owned.delete(proc);
    return res.confirmed;
  }

  /** Очистить все свои процессы, включая те, чей корень уже завершился. */
  private async stopAllOwned(): Promise<boolean> {
    if (this.proc) await this.stopProcess();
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

  private async cleanupWorkDir(): Promise<void> {
    const dir = this.workDir;
    if (!dir || path.dirname(path.resolve(dir)) !== path.resolve(this.opt.tempRoot) || !path.basename(dir).startsWith(CODEX_WORKDIR_PREFIX)) return;
    // Ссылка сбрасывается сразу: повторное подключение создаст новую папку,
    // а не начнёт пользоваться удаляемой.
    this.workDir = null;
    await fs.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }

  /** Синхронная уборка рабочей папки при выходе из приложения (процесс уже завершён или не запускался). */
  disposeSync(): void {
    const dir = this.workDir;
    if (!dir || this.hasProcess()) return;
    if (path.dirname(path.resolve(dir)) !== path.resolve(this.opt.tempRoot) || !path.basename(dir).startsWith(CODEX_WORKDIR_PREFIX)) return;
    try {
      fsSync.rmSync(dir, { recursive: true, force: true });
      this.workDir = null;
    } catch {
      // папку уберёт следующая очистка временных файлов системы
    }
  }

  private unavailable(reason: string): false {
    if (!this.hasProcess()) void this.cleanupWorkDir();
    this.updateStatus({ connection: 'unavailable', label: 'Недоступен', reason, checkedAt: nowHm() });
    return false;
  }

  private updateStatus(patch: Partial<AgentStatus>): void {
    this.status = { ...this.status, ...patch };
    // Экземпляр выполнения не меняет индикатор Коди в окне: его показывает текстовый адаптер.
    if (!this.opt.execution) this.emitEvent({ kind: 'status', agent: this.getStatus() });
  }

  private setTurn(turn: Turn, state: AgentTurnState, message?: string): void {
    turn.state = state;
    const ev: AgentEvent = { kind: 'turn', conversationId: turn.conversationId, turnKey: turn.key, agent: 'kodi', state, delivered: turn.delivered };
    if (message) ev.message = message;
    this.emitEvent(ev);
  }

  private finish(turn: Turn, state: AgentTurnState, message?: string): void {
    if (!this.isActive(turn) || turn.closing) return;
    if (turn.turnId) this.retired.add(turn.turnId);
    if (this.opt.execution && turn.dir) {
      // Выполнение (доработка 13.1): итог запоминается, задание остаётся активным, пока
      // остановка всех его процессов не подтверждена; изменения собираются после неё.
      turn.closing = { state, message };
      void this.closeExec(turn);
      return;
    }
    this.complete(turn, state, message);
  }

  private complete(turn: Turn, state: AgentTurnState, message?: string): void {
    this.setTurn(turn, state, message);
    if (this.activeKey === turn.key) this.activeKey = null;
    turn.resolveDone();
  }

  /**
   * Остановка всех процессов задания выполнения. Подтверждена — итог объявляется и
   * изменения собираются ровно один раз; нет (отказ или ошибка) — «Остановка не
   * подтверждена»: задание остаётся активным (новое выполнение, смена проекта и
   * закрытие заблокированы), «Стоп» повторяет попытку.
   */
  private closeExec(turn: Turn): Promise<void> {
    if (turn.closingRun) return turn.closingRun;
    const run = (async () => {
      this.setTurn(turn, 'stopping', 'Завершаю процесс Codex этого задания…');
      let ok = false;
      try {
        ok = await this.stopAllOwned();
      } catch {
        ok = false;
      }
      if (!this.isActive(turn) || !turn.closing) return;
      if (!ok) {
        this.setTurn(turn, 'stop_unconfirmed', 'Остановка не подтверждена: процесс Codex этого задания ещё работает. Нажмите «Стоп», чтобы повторить; до подтверждения новое выполнение, смена проекта и закрытие недоступны.');
        return;
      }
      const { state, message } = turn.closing;
      // Итог по схеме — из последнего ответа хода; не JSON — итога нет (не разбор свободного текста).
      let structured: unknown;
      try {
        structured = state === 'completed' && turn.finalText !== null ? JSON.parse(turn.finalText) : undefined;
      } catch {
        structured = undefined;
      }
      this.outcomes.set(turn.key, { structured, toolErrors: turn.toolErrors });
      this.complete(turn, state, message);
      void this.opt.execution!.finished(turn.conversationId, turn.key, state).catch(() => undefined);
    })().finally(() => {
      turn.closingRun = null;
    });
    turn.closingRun = run;
    return run;
  }

  private emitEvent(ev: AgentEvent): void {
    this.emit('event', ev);
  }
}
