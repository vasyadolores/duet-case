import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { rolesOf, SCHEMES, type AgentEvent, type AgentId, type AgentStatus, type ChangeSet, type MessageIntent, type Roles, type RolesSource, type SendResult, type SubmitMessageOptions, type SubmitTaskResult, type TaskState, type TaskView } from '../../shared/types.js';
import type { ClaudeAgent } from '../agents/claude/claudeAgent.js';
import { EXEC_TOOLS, PROTECTED_DIRS, PROTECTED_FILES } from '../agents/claude/execPolicy.js';
import { CODEX_EXEC_ACTIONS } from '../agents/codex/execPolicy.js';
import { validateExecResult, type ExecOutcomeRaw } from '../agents/execResult.js';
import type { ExecSupportMap } from '../../shared/types.js';
import { validateIntent, type Intent, type Team } from '../agents/claude/intentPolicy.js';
import type { ExecutionService } from './execution.js';
import type { ReviewOutcome, ReviewService } from './review.js';
import type { AcceptOutcome, AcceptService, ProjectIdentityRecord } from './accept.js';
import { sameIdentity, type AutopilotStore } from './autopilot.js';
import type { GitRunner } from './git.js';
import { inspectPair, pathKey, type PairStore, type WorktreeService } from './worktrees.js';

// Сообщение в едином поле — одно зарезервированное задание (задачи 8.4–8.5):
// анализ намерения → уточнение / обсуждение / подготовка и выполнение. Анализ —
// отдельный запрос к Клоду со структурированным ответом, без инструментов; он не
// заменяет первое разрешение для проекта и не расширяет права. Одно задание на
// всё приложение; резерв ставится синхронно, до первого await. Текст хранится
// только в памяти и передаётся Claude Code через stdin — не в аргументах и не в Git.

/** Права режима выполнения: если они изменятся, понадобится новое подтверждение. */
export const EXEC_SCOPE = `execution-v1:${EXEC_TOOLS.join(',')}:${PROTECTED_DIRS.join(',')}:${PROTECTED_FILES.join(',')}`;
/** Права выполнения Коди (задача 13) — отдельное подтверждение: другой агент и другие действия. */
export const KODI_EXEC_SCOPE = `execution-kodi-v1:${CODEX_EXEC_ACTIONS.join(',')}:${PROTECTED_DIRS.join(',')}:${PROTECTED_FILES.join(',')}`;
const scopeOf = (executor: AgentId) => (executor === 'kodi' ? KODI_EXEC_SCOPE : EXEC_SCOPE);
/** Ключ разрешения: прежние разрешения Клода — по пути, разрешения Коди — отдельно. */
const grantKey = (dir: string, executor: AgentId) => (executor === 'kodi' ? `kodi|${pathKey(dir)}` : pathKey(dir));

export interface ProjectIdentity {
  /** Настоящий путь корня проекта (через ссылки и junction). */
  top: string;
  /** Настоящий путь общей папки Git. */
  common: string;
  /** Корневые коммиты истории — меняются, если на месте папки другой репозиторий. */
  roots: string;
}

const lines = (s: string) => s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
const same = (a: string | null, b: string) => a !== null && pathKey(a) === pathKey(b);

/** Проверенная идентичность проекта (только чтение Git). */
export async function projectIdentity(dir: string, run: GitRunner): Promise<{ ok: true; identity: ProjectIdentity } | { ok: false; reason: string }> {
  let top: string;
  try {
    top = fs.realpathSync.native(dir);
  } catch {
    return { ok: false, reason: 'папка проекта недоступна.' };
  }
  const c = await run(['-C', dir, 'rev-parse', '--path-format=absolute', '--git-common-dir']);
  if (c.code !== 0) return { ok: false, reason: /not a git repository/i.test(c.stderr) ? 'папка проекта не является Git-репозиторием.' : 'не удалось прочитать Git проекта.' };
  let common: string;
  try {
    common = fs.realpathSync.native(lines(c.stdout)[0]!.replace(/\//g, '\\'));
  } catch {
    return { ok: false, reason: 'служебная папка Git недоступна.' };
  }
  const r = await run(['-C', dir, 'rev-list', '--max-parents=0', 'HEAD']);
  if (r.code !== 0) return { ok: false, reason: 'в репозитории ещё нет коммитов.' };
  return { ok: true, identity: { top: top.toLowerCase(), common: common.toLowerCase(), roots: lines(r.stdout).sort().join(',') } };
}

interface Grant {
  identity: ProjectIdentity;
  scope: string;
  grantedAt: string;
}

/** Разрешение режима выполнения для проекта — локально, в папке данных приложения. */
export class ConsentStore {
  readonly file: string;
  constructor(dir: string) {
    this.file = path.join(dir, 'project-consent.json');
  }

  private load(): Record<string, Grant> {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version: number; grants: Record<string, Grant> };
      if (v && v.version === 1 && v.grants && typeof v.grants === 'object') return v.grants;
    } catch {
      // нет файла или он повреждён — разрешений нет
    }
    return {};
  }

  /** Разрешение есть, если совпадают и идентичность проекта, и права исполнителя. */
  matches(dir: string, identity: ProjectIdentity, executor: AgentId = 'klod'): boolean {
    const g = this.load()[grantKey(dir, executor)];
    return !!g && g.scope === scopeOf(executor) && g.identity.top === identity.top && g.identity.common === identity.common && g.identity.roots === identity.roots;
  }

  grant(dir: string, identity: ProjectIdentity, executor: AgentId = 'klod'): void {
    const grants = this.load();
    grants[grantKey(dir, executor)] = { identity, scope: scopeOf(executor), grantedAt: new Date().toISOString() };
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp-${randomBytes(6).toString('hex')}`;
    const fd = fs.openSync(tmp, 'wx');
    try {
      fs.writeSync(fd, JSON.stringify({ version: 1, grants }, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.file);
  }
}


/** Текстовый агент обсуждения (Клод или Коди): то, что нужно сценарию. */
export interface TextAgent {
  send(conversationId: string, text: string): SendResult;
  stop(conversationId: string): Promise<void>;
  hasActiveTurn(): boolean;
  /** Сессия агента для разговора, которую продолжит следующая отправка; null — начнётся новая. */
  sessionOf(conversationId: string): string | null;
  on(event: 'event', listener: (ev: AgentEvent) => void): unknown;
}

/** Исполнитель файловых заданий (Клод или Коди в режиме выполнения, задача 13). */
export interface ExecAgent extends TextAgent {
  /** Есть процессы исполнителя, завершение которых не подтверждено. */
  hasProcess(): boolean;
  /** Проверка доступности до выполнения (без обращения к модели). */
  connect(): Promise<boolean>;
  getStatus(): AgentStatus;
  /** Итог хода выполнения по схеме и ошибки инструментов (задача 14.2); нет — итога нет. */
  outcomeOf?(turnKey: string): ExecOutcomeRaw | null;
}

/**
 * Анализ намерения через отдельный экземпляр Клода в режиме анализа
 * (--json-schema). Один запрос на вызов; результат проверяется приложением.
 */
export class IntentAnalyzer {
  private readonly results = new Map<string, { structured: unknown; error: string | null }>();
  private readonly waiting = new Map<string, (ev: Extract<AgentEvent, { kind: 'turn' }>) => void>();
  readonly agent: ClaudeAgent;

  constructor(make: (hooks: { result(turnKey: string, structured: unknown, error: string | null): void }) => ClaudeAgent) {
    this.agent = make({ result: (k, structured, error) => this.results.set(k, { structured, error }) });
    this.agent.on('event', (ev) => {
      if (ev.kind !== 'turn' || !['completed', 'failed', 'stopped'].includes(ev.state)) return;
      const w = this.waiting.get(ev.turnKey);
      if (w) {
        this.waiting.delete(ev.turnKey);
        w(ev);
      }
    });
  }

  async analyze(conversationId: string, prompt: string): Promise<{ ok: true; intent: Intent; question: string | null; team?: Team } | { ok: false; reason: string }> {
    const s = this.agent.send(conversationId, prompt);
    if (!s.ok) return { ok: false, reason: s.reason };
    const ev = await new Promise<Extract<AgentEvent, { kind: 'turn' }>>((resolve) => this.waiting.set(s.turnKey, resolve));
    const r = this.results.get(s.turnKey);
    this.results.delete(s.turnKey);
    if (ev.state !== 'completed') return { ok: false, reason: ev.state === 'stopped' ? 'анализ остановлен' : (ev.message ?? 'ошибка анализа').replace(/^Не передано:\s*/, '') };
    if (!r || r.error) return { ok: false, reason: `Claude Code не вернул результат анализа${r?.error ? ` (${r.error.slice(0, 200)})` : ''}` };
    if (r.structured === undefined || r.structured === null) return { ok: false, reason: 'Claude Code не вернул структурированный результат анализа' };
    const v = validateIntent(r.structured);
    return v.ok ? v : { ok: false, reason: v.reason };
  }

  /** «Стоп» анализа. true — процесс анализа завершён (подтверждено). */
  async stop(conversationId: string): Promise<boolean> {
    await this.agent.stop(conversationId);
    return !this.agent.hasActiveTurn();
  }
}

interface Task {
  id: string;
  conversationId: string;
  /** Исходное сообщение. */
  text: string;
  /** Что отправляется агенту (исходное сообщение и ответ на уточнение). */
  actionText: string;
  repo: string | null;
  state: TaskState;
  turnKey: string | null;
  turnAgent: Recipient | null;
  identity: ProjectIdentity | null;
  stopRequested: boolean;
  intent: MessageIntent | null;
  question: string | null;
  choices: boolean;
  requests: number;
  noChanges: boolean;
  discussWith: AgentId;
  /** Идёт этап проверки (подготовка review или проверка Коди): «Стоп» останавливает его. */
  reviewPhase: boolean;
  /** Состояние execution до задания (задача 9.1). */
  baselineId: string | null;
  /** Исправление замечаний проверенной версии: исходные требования и замечания (задача 9.1). */
  fixOf: { versionId: string; findings: string; requirements: string; state: string; reviewer: AgentId; roles: Roles } | null;
  /** Повтор проверки без выполнения. */
  retry: boolean;
  /** Идёт приёмка или восстановление (задача 10): «Стоп» останавливает их. */
  acceptPhase: boolean;
  /** Когда задание начато: автопилот действует только на задания после его включения. */
  createdAt: number;
  /** Исполнитель и проверяющий — фиксируются до подготовки и выполнения и не меняются (задачи 13, 14). */
  roles: Roles;
  /** Роли уже назначены (до этого roles — заготовка и наружу не показываются). */
  rolesFixed: boolean;
  rolesSource: RolesSource;
  rolesReason: string | null;
  /** «Команда: автоматически»: роли назначает анализ, без анализа — схема по умолчанию. */
  autoTeam: boolean;
  /** Задание отклонено как недоступное — причина (доработка 14.1; сохраняется при повторе). */
  unsupported: string | null;
  /** Вопрос о переносе в чате (задача 14.4). */
  acceptQuestion?: TaskView['acceptQuestion'];
}

/**
 * Ответ на вопрос «Перенести изменения в проект?» (задача 14.4) — без модели, по словам
 * целиком. yes — только слова согласия («да», «да, перенеси»); no — только отказ («нет»,
 * «не переноси», «отмена»); unclear — сомнение или смесь («может быть», «да нет»); other —
 * длинное сообщение, вопрос или текст без этих слов: это новое сообщение, а не ответ.
 */
const YES_WORDS = new Set(['да', 'ага', 'угу', 'ок', 'окей', 'ok', 'okay', 'yes', 'конечно', 'давай', 'согласен', 'согласна', 'переноси', 'перенеси', 'перенести', 'переносите', 'перенесите']);
/** Вежливые дополнения: сами по себе не согласие и не отказ (доработка 14.4.1). */
const POLITE_WORDS = new Set(['пожалуйста', 'спасибо', 'плиз']);
const NEG_WORDS = new Set(['нет', 'не', 'неа', 'no', 'отказ', 'отмена', 'отменить', 'отмени']);
const NO_TAIL = new Set(['надо', 'нужно', 'переноси', 'переносить', 'перенеси', 'пока', 'спасибо']);
const HEDGE_WORDS = new Set(['может', 'быть', 'наверное', 'возможно', 'хз', 'знаю', 'незнаю', 'потом', 'позже', 'подумаю', 'посмотрим']);
const FILLER_WORDS = new Set(['ну', 'я', 'и', 'а', 'так', 'сейчас', 'еще', 'пожалуй', 'всё', 'все']);
export function classifyAcceptAnswer(text: string): 'yes' | 'no' | 'unclear' | 'other' {
  const t = text.toLowerCase().replace(/ё/g, 'е').replace(/[.!…]+$/g, '').trim();
  if (!t || t.length > 40 || t.includes('?')) return 'other';
  const words = t.split(/[\s,;:—-]+/).filter(Boolean);
  // Ответ — только из слов ответа; любое другое слово — новое сообщение (например, «Не трогай a.txt»).
  if (!words.every((w) => YES_WORDS.has(w) || NEG_WORDS.has(w) || NO_TAIL.has(w) || HEDGE_WORDS.has(w) || POLITE_WORDS.has(w) || FILLER_WORDS.has(w))) return 'other';
  const yes = words.filter((w) => YES_WORDS.has(w)).length;
  const neg = words.filter((w) => NEG_WORDS.has(w)).length;
  const hedge = words.some((w) => HEDGE_WORDS.has(w));
  const polite = words.some((w) => POLITE_WORDS.has(w));
  if (!yes && !neg && !hedge && !polite) return 'other';
  if (hedge || (yes && neg && words.some((w) => w === 'да' || w === 'ок' || w === 'ага'))) return 'unclear';
  if (neg && words.every((w) => NEG_WORDS.has(w) || NO_TAIL.has(w) || POLITE_WORDS.has(w))) return 'no';
  // Согласие — только при слове согласия; одно «пожалуйста» — уточнение.
  if (!neg && yes && words.every((w) => YES_WORDS.has(w) || POLITE_WORDS.has(w) || FILLER_WORDS.has(w))) return 'yes';
  return 'unclear';
}

const RESUME_VERBS = new Set(['перенеси', 'перенести', 'переноси', 'перенесите', 'прими', 'примите', 'принять']);
const RESUME_OBJECTS = new Set(['результат', 'изменения', 'правки', 'версию']);
const RESUME_EXTRA = new Set(['в', 'проект', 'основную', 'папку', 'пожалуйста', 'последний', 'последние', 'последнюю', 'проверенный', 'проверенные', 'проверенную', 'этот', 'эти', 'эту', 'задания', 'мой', 'мои']);
/**
 * Команда «Перенеси результат» (доработка 14.4.1): только из слов команды, с глаголом и предметом.
 * После двоеточия можно уточнить задание: «Перенеси результат: Добавь отчёт». null — не команда.
 */
export function parseResumeCommand(text: string): { fragment: string | null } | null {
  const raw = text.trim();
  if (!raw || raw.length > 200) return null;
  const colon = raw.indexOf(':');
  const head = (colon >= 0 ? raw.slice(0, colon) : raw).toLowerCase().replace(/ё/g, 'е').replace(/[.!…]+$/g, '').trim();
  const fragment = colon >= 0 ? raw.slice(colon + 1).trim() || null : null;
  if (!head || head.length > 60 || head.includes('?')) return null;
  const words = head.split(/[\s,;—-]+/).filter(Boolean);
  if (!words.every((w) => RESUME_VERBS.has(w) || RESUME_OBJECTS.has(w) || RESUME_EXTRA.has(w))) return null;
  if (!words.some((w) => RESUME_VERBS.has(w)) || !words.some((w) => RESUME_OBJECTS.has(w))) return null;
  return { fragment };
}

/**
 * Получатель контекста — отдельная сессия: Коди и Клод в обсуждении, Клод в
 * выполнении ('exec'), Коди в выполнении ('exec-kodi'). Файловые сессии Коди и
 * Клода — разные получатели.
 */
type Recipient = AgentId | 'exec' | 'exec-kodi';
const execRecipient = (executor: AgentId): Recipient => (executor === 'kodi' ? 'exec-kodi' : 'exec');
const isExec = (r: Recipient | null): r is 'exec' | 'exec-kodi' => r === 'exec' || r === 'exec-kodi';

interface Entry {
  /** Сквозной номер в разговоре (не меняется при обрезке истории). */
  seq: number;
  /** 'review' — проверка Коди (и записи прежней схемы), 'review-klod' — проверка Клода. */
  source: 'user' | Recipient | 'review' | 'review-klod';
  text: string;
  /** Текст сокращён при записи. */
  clipped: boolean;
  /** Задание, к которому относится сообщение пользователя. */
  taskId: string | null;
}

interface History {
  entries: Entry[];
  next: number;
  /** Что каждая сессия уже получила (до номера upto) и в какой своей сессии. */
  seen: Partial<Record<Recipient, { upto: number; session: string | null }>>;
}

export interface TaskFlowOptions {
  currentProject: () => string | null;
  worktrees: WorktreeService;
  pairs: PairStore;
  execution: ExecutionService;
  /** Экземпляр Клода в режиме выполнения. */
  exec: ExecAgent;
  /** Экземпляр Коди в режиме выполнения (задача 13); нет — Коди не выполняет задания. */
  execKodi?: ExecAgent;
  /** Текстовые агенты обсуждения. */
  discuss: Record<AgentId, TextAgent>;
  analyzer: IntentAnalyzer;
  consent: ConsentStore;
  read: GitRunner;
  /** Папка, где Dashboard создаёт рабочие копии (для подтверждения). */
  worktreeDir: string;
  /** Почему сейчас нельзя начинать задание (проверка управления и т. п.); null — можно. */
  blocked: () => string | null;
  /** Сохранённый в истории вид задания — для нового вопроса о переносе после перезапуска (доработка 14.4.1). */
  savedTaskView?: (conversationId: string, taskId: string) => TaskView | null;
  /** Подготовка версии и проверка Коди (задача 9). */
  review: ReviewService;
  /** Приёмка и перенос в основную папку (задача 10). */
  accept: AcceptService;
  /** Разрешение автопилота (задача 11). */
  autopilot: AutopilotStore;
  /**
   * Могут ли агенты выполнять файловые задания в этой конфигурации (задача 14.2).
   * Без функции — оба могут (если есть экземпляр выполнения).
   */
  execSupport?: () => ExecSupportMap;
}

const TERMINAL: TaskState[] = ['done', 'failed', 'stopped', 'declined', 'needs_project'];
const BUSY: TaskState[] = ['analyzing', 'discussing', 'preparing', 'running', 'review_preparing', 'reviewing', 'accepting', 'restoring', 'stop_unconfirmed'];
const SAVED = 'Текст сообщения сохранён — его можно отправить снова кнопкой «Повторить».';
const DEFAULT_QUESTION = 'Обсудить вариант или внести изменения?';
const NAME: Record<AgentId, string> = { klod: 'Клод', kodi: 'Коди' };
/** Родительный падеж — «изменений Клода», «проверка Коди». */
const OF: Record<AgentId, string> = { klod: 'Клода', kodi: 'Коди' };
const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
/** Пределы истории и контекста одной отправки. */
const HISTORY_LIMIT = 200;
const STORE_CHARS = 4000;
const CONTEXT_CHARS = 16_000;
const ENTRY_CHARS = { user: 3000, agent: 1500 };
const LABEL: Record<Entry['source'], string> = { user: 'Пользователь', kodi: 'Коди (обсуждение)', klod: 'Клод (обсуждение)', exec: 'Клод (выполнение)', 'exec-kodi': 'Коди (выполнение)', review: 'Коди (проверка изменений)', 'review-klod': 'Клод (проверка изменений)' };
const reviewSource = (reviewer: AgentId): Entry['source'] => (reviewer === 'klod' ? 'review-klod' : 'review');
/** Сколько ждать сбора изменений и остановки процессов исполнителя после задания. */
const COLLECT_WAIT_MS = 60_000;
const EXEC_EXIT_WAIT_MS = 15_000;
const reviewNote = (reviewer: AgentId) => `Проверка ${OF[reviewer]} — анализ изменений; команды и тесты не запускались.`;

export class TaskFlow extends EventEmitter<{ event: [AgentEvent] }> {
  private active: Task | null = null;
  private closing = false;
  /**
   * Ожидающие вопросы о переносе (задача 14.4): по разговору — задание, точная версия и проект.
   * Только в памяти: после перезапуска ничего не переносится само.
   */
  private readonly acceptAsk = new Map<string, { taskId: string; versionId: string; repo: string }>();
  /** Разговоры, где вопрос о переносе уже закрыт (повторный ответ ничего не переносит). */
  private readonly acceptClosed = new Set<string>();
  /** Последнее состояние карточки задания — для обновлений по ответу на вопрос. */
  private readonly lastViews = new Map<string, TaskView>();
  /** История разговора — для анализа и для передачи контекста между сессиями (только в памяти). */
  private readonly history = new Map<string, History>();
  /** Отправленный контекст: отмечается полученным только после завершённого ответа получателя. */
  private readonly pending = new Map<string, { conversationId: string; recipient: Recipient; upto: number }>();
  /** Собранные изменения и итоговый отчёт выполнения — по ключу ответа (для проверки Коди). */
  private readonly collected = new Map<string, ChangeSet>();
  private readonly execReports = new Map<string, string>();
  private readonly collectWaiters = new Map<string, (c: ChangeSet) => void>();

  constructor(private readonly opt: TaskFlowOptions) {
    super();
    opt.exec.on('event', (ev) => this.onAgentEvent('exec', ev));
    opt.execKodi?.on('event', (ev) => this.onAgentEvent('exec-kodi', ev));
    for (const id of ['klod', 'kodi'] as const) opt.discuss[id].on('event', (ev) => this.onAgentEvent(id, ev));
    opt.execution.on('event', (ev) => {
      if (ev.kind !== 'changes') return;
      if (ev.changes.files.length) {
        this.push(ev.conversationId, 'exec', `Изменённые файлы в рабочей копии: ${ev.changes.files.map((f) => `${f.path} (${f.status})`).slice(0, 20).join(', ')}`);
      }
      this.collected.set(ev.turnKey, ev.changes);
      const w = this.collectWaiters.get(ev.turnKey);
      if (w) {
        this.collectWaiters.delete(ev.turnKey);
        w(ev.changes);
      }
    });
    // Этап проверки внутри задания: «Коди проверяет» / «Клод проверяет».
    opt.review.on('event', (ev) => {
      const t = this.active;
      if (ev.kind !== 'review' || !t || !t.reviewPhase || ev.review.taskId !== t.id) return;
      if (ev.review.state === 'reviewing' && t.state === 'review_preparing') {
        t.state = 'reviewing';
        t.requests++;
        this.emitTask(t, `${NAME[t.roles.reviewer]} проверяет`);
      }
    });
  }

  /**
   * Восстановленная история разговора (задача 12) — для контекста агентов по правилам 8.5.1.
   * Только если в этом запуске разговор ещё пуст: внутренние сессии агентов новые, поэтому
   * каждому получателю передаётся нужная история (с пометкой о сокращении). Действий не запускает.
   */
  seedHistory(conversationId: string, entries: { source: 'user' | 'klod' | 'kodi' | 'exec' | 'exec-kodi' | 'review' | 'review-klod'; text: string }[]): void {
    const h = this.hist(conversationId);
    if (h.entries.length || h.next) return;
    for (const e of entries) this.push(conversationId, e.source, e.text);
  }

  /** Идёт анализ, ответ, подготовка, выполнение или неподтверждённая остановка (закрытие и смена проекта запрещены). */
  isBusy(): boolean {
    return this.active !== null && BUSY.includes(this.active.state);
  }

  hasTask(): boolean {
    return this.active !== null;
  }

  /**
   * Сообщение из единого поля. Резерв — синхронно: двойной клик и параллельный
   * вызов получают отказ. Пока ждёт уточнение, новое сообщение в том же разговоре
   * считается ответом на него.
   */
  submit(conversationId: string, text: string, opts: SubmitMessageOptions): SubmitTaskResult {
    if (this.closing) return { ok: false, reason: 'Приложение закрывается.' };
    // Ответ на вопрос о переносе (задача 14.4) — без модели; длинное сообщение — новое, вопрос снимается.
    if (!this.active) {
      const ask = this.acceptAsk.get(conversationId);
      const plain = !opts.intent && !opts.fixOf && !opts.refusal;
      // Порядок однозначный (доработка 14.4.1): сначала команда «Перенеси результат» — она только задаёт
      // новый вопрос и никогда не считается согласием; затем ответ на открытый вопрос; иначе — новое сообщение.
      const resume = plain ? parseResumeCommand(text) : null;
      if (resume) return this.resumeAccept(conversationId, text, resume.fragment);
      const kind = plain ? classifyAcceptAnswer(text) : 'other';
      if (ask && kind !== 'other') return this.answerAccept(conversationId, ask, text, kind);
      // Любое другое сообщение (в том числе кнопкой) — не ответ: вопрос больше не действует.
      if (ask) this.closeAsk(conversationId, 'expired', null);
      else if ((kind === 'yes' || kind === 'no') && (this.acceptClosed.has(conversationId) || this.resumeCandidates(conversationId).ok.length > 0)) {
        // Согласие без действующего вопроса (в том числе старое «да» после перезапуска) ничего не разрешает и не уходит модели.
        const head = this.acceptClosed.has(conversationId) ? 'Вопрос о переносе уже закрыт — повторный ответ ничего не переносит.' : 'Вопроса о переносе сейчас нет — ответ ничего не переносит.';
        return { ok: false, reason: `${head} Чтобы перенести результат, напишите «Перенеси результат».` };
      }
    }
    const a = this.active;
    if (a) {
      if (a.state === 'awaiting_clarification' && a.conversationId === conversationId && !opts.intent && !opts.fixOf) return this.answerTyped(a, text, opts);
      return { ok: false, reason: this.busyReason(a, conversationId) };
    }
    if (opts.intent === 'change' && opts.noChanges) return { ok: false, reason: 'Включено «Не менять файлы» — изменения в этом разговоре не выполняются.' };
    // Исправление замечаний: связь с исходным заданием и проверенной версией сохраняется.
    let fix: Task['fixOf'] = null;
    if (opts.fixOf) {
      if (opts.noChanges) return { ok: false, reason: 'Включено «Не менять файлы» — исправления в этом разговоре не выполняются.' };
      const v = this.opt.review.versionInfo(opts.fixOf);
      if (!v || v.conversationId !== conversationId) return { ok: false, reason: 'Версия с замечаниями не найдена.' };
      if (!v.scopeKnown) return { ok: false, reason: 'Версия записана без границ задания — исправление по её замечаниям недоступно.' };
      const findings = [...v.findings.map((f, i) => `${i + 1}. ${f.file || 'общее'}${f.line ? `:${f.line}` : ''} — ${f.problem}${f.suggestion ? ` Что сделать: ${f.suggestion}` : ''}`), ...v.limitations.map((l) => `- ограничение проверки: ${l}`)].join('\n') || '(замечаний нет)';
      fix = { versionId: opts.fixOf, findings, requirements: v.requirements, state: v.state, reviewer: v.roles.reviewer, roles: v.roles };
    }
    const why = this.opt.blocked();
    if (why) return { ok: false, reason: why };
    const t: Task = {
      id: `task-${randomUUID()}`, conversationId, text, actionText: text, repo: this.opt.currentProject(), state: 'analyzing',
      turnKey: null, turnAgent: null, identity: null, stopRequested: false, intent: null, question: null, choices: false,
      requests: 0, noChanges: opts.noChanges, discussWith: opts.discussWith, reviewPhase: false, baselineId: null, fixOf: null, retry: false, acceptPhase: false, createdAt: Date.now(),
      // Явная схема фиксируется сейчас: переключение потом относится только к следующим заданиям.
      roles: { ...SCHEMES[opts.scheme ?? 'klod-kodi'] }, rolesFixed: !!opts.scheme || !opts.autoTeam,
      rolesSource: opts.scheme ? (opts.schemeFrom === 'previous' ? 'previous' : 'manual') : 'default',
      rolesReason: opts.scheme ? (opts.schemeFrom === 'previous' ? 'Повтор сообщения — роли прежней попытки.' : 'Схема выбрана вручную в дополнительных настройках.') : null,
      autoTeam: !opts.scheme && !!opts.autoTeam, unsupported: null
    };
    if (fix) {
      // Исправление замечаний — роли проверенной версии, без нового назначения.
      t.roles = { ...fix.roles };
      t.rolesFixed = true;
      t.rolesSource = 'version';
      t.rolesReason = 'Исправление замечаний — та же команда, что у проверенной версии.';
    }
    this.active = t;
    this.push(conversationId, 'user', text, t.id);
    if (opts.refusal && !fix) {
      // «Повторить» отклонённого задания (доработка 14.1): причина отказа сохраняется —
      // без анализа и выполнения, при любой команде.
      this.refuse(t, opts.refusal);
      return { ok: true, taskId: t.id };
    }
    if (fix) {
      // Исполнитель получает и просьбу, и исходные требования, и замечания: «исправь» их не заменяет.
      t.fixOf = fix;
      t.actionText = `${text}\n\nИсходные требования (они остаются в силе):\n${fix.requirements}\n\nЗамечания проверки ${OF[fix.reviewer]} к версии ${fix.versionId}:\n${fix.findings}`;
      t.intent = 'change';
      t.state = 'preparing';
      void this.change(t);
    } else if (opts.intent === 'change') {
      t.intent = 'change';
      t.state = 'preparing';
      void this.change(t);
    } else if (opts.intent === 'discuss' || opts.noChanges) {
      // «Не менять файлы» или явный выбор: анализ не нужен — сразу текстовый ответ (один запрос).
      // Агент отказал сразу (недоступен и т. п.) — отказ без задания, как у обычной отправки.
      t.state = 'discussing';
      const refused = this.discuss(t, true);
      if (refused) {
        this.active = null;
        this.history.get(conversationId)?.entries.pop(); // сообщение не принято — в истории его нет
        return { ok: false, reason: refused };
      }
    } else {
      void this.analyze(t, null);
    }
    return { ok: true, taskId: t.id };
  }

  /** Ответ на уточнение кнопкой — без нового анализа. */
  async respondClarification(taskId: string, choice: MessageIntent, noChanges: boolean): Promise<{ ok: true } | { ok: false; reason: string }> {
    const t = this.active;
    if (!t || t.id !== taskId || t.state !== 'awaiting_clarification') return { ok: false, reason: 'Это уточнение уже не действует.' };
    if (choice === 'change' && noChanges) return { ok: false, reason: 'Включено «Не менять файлы» — изменения в этом разговоре не выполняются.' };
    t.noChanges = noChanges;
    t.choices = false;
    this.push(t.conversationId, 'user', `Ответ на уточнение «${t.question ?? DEFAULT_QUESTION}»: ${choice === 'discuss' ? 'обсудить' : 'внести изменения'}`, t.id);
    t.question = null;
    if (choice === 'discuss') {
      t.state = 'discussing';
      this.discuss(t);
    } else {
      t.intent = 'change';
      t.state = 'preparing'; // резерв до первого await
      void this.change(t);
    }
    return { ok: true };
  }

  /** Ответ на первое подтверждение для проекта. Повторный ответ не запускает задание второй раз. */
  async respond(taskId: string, accept: boolean): Promise<{ ok: true } | { ok: false; reason: string }> {
    const t = this.active;
    if (!t || t.id !== taskId || t.state !== 'awaiting_consent') return { ok: false, reason: 'Это подтверждение уже не действует.' };
    if (!accept) {
      this.end(t, 'declined', 'Разрешение не дано — изменения не выполнялись, в проекте ничего не изменено.');
      return { ok: true };
    }
    t.state = 'preparing'; // резерв до первого await
    this.emitTask(t, 'Проверяю проект');
    if (!t.repo || !same(this.opt.currentProject(), t.repo)) {
      this.end(t, 'failed', `Выбран другой проект — изменения не запущены. ${SAVED}`);
      return { ok: true };
    }
    const id = await projectIdentity(t.repo, this.opt.read);
    if (this.active !== t) return { ok: true };
    if (!id.ok || !t.identity || JSON.stringify(id.identity) !== JSON.stringify(t.identity)) {
      this.end(t, 'failed', `Проект изменился после запроса разрешения — изменения не запущены. ${SAVED}`);
      return { ok: true };
    }
    this.opt.consent.grant(t.repo, id.identity, t.roles.executor);
    void this.proceed(t);
    return { ok: true };
  }

  /** «Стоп» в разговоре — на любом этапе задания. */
  async stop(conversationId: string): Promise<void> {
    const t = this.active;
    if (!t || t.conversationId !== conversationId) return;
    if (t.state === 'awaiting_consent' || t.state === 'awaiting_clarification') {
      this.end(t, 'declined', 'Отменено — ничего не выполнялось.');
      return;
    }
    if (t.state === 'stop_unconfirmed' && t.turnKey && isExec(t.turnAgent) && !t.stopRequested) {
      // Выполнение закончилось, но остановка процессов исполнителя не подтверждена
      // (доработка 13.1): «Стоп» только повторяет её; итог задания остаётся прежним.
      await this.agentFor(t.turnAgent).stop(conversationId);
      return;
    }
    t.stopRequested = true;
    if (t.acceptPhase) {
      // До первой записи — отмена; после — частичное состояние в безопасной точке. Итог придёт из переноса.
      await this.opt.accept.stop();
      return;
    }
    if (t.reviewPhase) {
      // Подготовка версии или проверка Коди: итог задания придёт из этапа проверки.
      const ok = await this.opt.review.stop();
      if (!ok && this.active === t) this.unconfirmed(t, 'Остановка проверки не подтверждена. Нажмите «Стоп» ещё раз; до подтверждения новые сообщения, смена проекта и закрытие недоступны.');
      return;
    }
    if (t.state === 'analyzing') {
      const ok = await this.opt.analyzer.stop(conversationId);
      if (this.active !== t) return;
      if (ok) this.end(t, 'stopped', `Анализ остановлен — ничего не выполнялось. ${SAVED}`);
      else this.unconfirmed(t, 'Остановка анализа не подтверждена. Нажмите «Стоп» ещё раз.');
      return;
    }
    if (t.turnKey) {
      // Итог придёт событием ответа (обсуждение или выполнение).
      if (isExec(t.turnAgent)) await this.agentFor(t.turnAgent).stop(conversationId);
      else if (t.turnAgent) await this.opt.discuss[t.turnAgent].stop(conversationId);
      return;
    }
    this.emitTask(t, 'Останавливаю подготовку…');
    const ok = await this.opt.worktrees.cancel();
    if (this.active !== t || t.turnKey) return;
    if (ok) this.end(t, 'stopped', `Подготовка остановлена — ${NAME[t.roles.executor]} не запускался. Можно отправить снова: подготовка продолжится с того же места. ${SAVED}`);
    else this.unconfirmed(t, 'Остановка подготовки не подтверждена: процессы Git ещё работают. Нажмите «Стоп» ещё раз; до подтверждения новые сообщения, смена проекта и закрытие недоступны.');
  }

  /** Закрытие: ожидающие ответа задания отменяются; процессы останавливают службы и агенты. */
  async shutdown(): Promise<boolean> {
    this.closing = true;
    const t = this.active;
    if (t && (t.state === 'awaiting_consent' || t.state === 'awaiting_clarification')) this.end(t, 'declined', 'Приложение закрывается — ничего не выполнялось.');
    return true;
  }

  /** Почему новое сообщение сейчас не принимается (активно другое задание). */
  private busyReason(a: Task, conversationId: string): string {
    const there = a.conversationId !== conversationId;
    if (a.state === 'awaiting_consent') return `Сначала ответьте на подтверждение предыдущего задания${there ? ' в другом разговоре' : ''}.`;
    if (a.state === 'awaiting_clarification') return `Сначала ответьте на уточнение предыдущего сообщения${there ? ' в другом разговоре' : ''}.`;
    if (a.state === 'discussing' && a.turnAgent && !isExec(a.turnAgent)) {
      return `Сейчас отвечает ${NAME[a.turnAgent]}${there ? ' в другом разговоре' : ''}. Дождитесь ответа или остановите его${there ? ' там' : ''}.`;
    }
    if (a.acceptPhase) return `Идёт перенос в основную папку${there ? ' в другом разговоре' : ''}. Дождитесь окончания или нажмите «Стоп».`;
    if (a.reviewPhase) return `Идёт проверка изменений ${OF[a.roles.executor]} агентом ${NAME[a.roles.reviewer]}${there ? ' в другом разговоре' : ''}. Дождитесь окончания или нажмите «Стоп».`;
    if (a.state === 'analyzing') return `Клод определяет, что сделать с предыдущим сообщением${there ? ' в другом разговоре' : ''}. Дождитесь окончания или нажмите «Стоп».`;
    return `Идёт задача по проекту${there ? ' в другом разговоре' : ''}. Дождитесь окончания или нажмите «Стоп».`;
  }

  /* ---------------- этапы ---------------- */

  private answerTyped(t: Task, answer: string, opts: SubmitMessageOptions): SubmitTaskResult {
    const question = t.question ?? DEFAULT_QUESTION;
    this.push(t.conversationId, 'user', `Ответ на уточнение «${question}»: ${answer}`, t.id);
    t.actionText = `${t.text}\n\nУточнение пользователя: ${answer}`;
    t.noChanges = opts.noChanges;
    t.choices = false;
    t.question = null;
    if (opts.noChanges) {
      t.state = 'discussing';
      this.discuss(t);
    } else {
      t.state = 'analyzing';
      void this.analyze(t, { question, answer });
    }
    return { ok: true, taskId: t.id };
  }

  private async analyze(t: Task, clar: { question: string; answer: string } | null): Promise<void> {
    t.state = 'analyzing';
    t.requests++;
    this.emitTask(t, 'Воркаю…');
    try {
      const r = await this.opt.analyzer.analyze(t.conversationId, this.analysisPrompt(t, clar));
      if (this.active !== t || t.stopRequested) return;
      if (!r.ok) {
        this.end(t, 'failed', `Не удалось определить, что сделать: ${r.reason}. Ничего не выполнялось. Сообщение сохранено — выберите «Обсудить» или «Внести изменения».`, true);
        return;
      }
      if (r.intent === 'discuss' || (r.intent === 'change' && t.noChanges)) {
        t.state = 'discussing';
        this.discuss(t);
      } else if (r.intent === 'change') {
        // Недоступное задание — отказ при любом способе назначения команды (доработка 14.1).
        if (r.team && 'unsupported' in r.team) {
          this.refuse(t, r.team.unsupported);
          return;
        }
        // «Команда: автоматически» — роли из того же ответа анализа, фиксируются до подготовки.
        if (t.autoTeam && !t.rolesFixed) {
          const team = r.team;
          if (!team || 'error' in team) {
            this.end(t, 'failed', `Не удалось назначить команду: ${team ? team.error : 'анализ не назначил исполнителя и проверяющего'}. Ничего не выполнялось. Сообщение сохранено — выберите «Обсудить» или «Внести изменения».`, true);
            return;
          }
          // Анализ выбрал исполнителя, который сейчас не может выполнять, — причина, без замены.
          const cannot = this.unsupported(team.roles);
          if (cannot) {
            this.end(t, 'failed', `Не удалось назначить команду: анализ выбрал исполнителем ${NAME[team.roles.executor]}, но ${cannot.replace(/[.\s]+$/, '')}. Исполнитель не заменён. Сообщение сохранено — выберите «Обсудить» или «Внести изменения».`, true);
            return;
          }
          t.roles = { ...team.roles };
          t.rolesFixed = true;
          t.rolesSource = 'auto';
          t.rolesReason = team.reason;
        }
        t.intent = 'change';
        t.state = 'preparing';
        await this.change(t);
      } else {
        t.state = 'awaiting_clarification';
        t.question = r.question ?? DEFAULT_QUESTION;
        t.choices = true;
        this.emitTask(t, t.question);
      }
    } catch (err) {
      if (this.active === t) this.end(t, 'failed', `Не удалось определить, что сделать: ${String((err as Error).message)}. ${SAVED}`, true);
    }
  }

  /** Текстовый ответ без прав записи (сессия обсуждения выбранного агента). */
  /** immediate — вызов из submit: при отказе агента вернуть причину, а не завершать задание. */
  private discuss(t: Task, immediate = false): string | null {
    t.intent = 'discuss';
    t.choices = false;
    const agent = this.opt.discuss[t.discussWith];
    const ctx = this.withContext(t, t.discussWith);
    const s = agent.send(t.conversationId, ctx.text);
    if (!s.ok) {
      // Контекст не передан — он остаётся непереданным и уйдёт со следующей отправкой.
      if (immediate) return s.reason;
      this.end(t, 'failed', `Сообщение не передано: ${s.reason} ${SAVED}`);
      return null;
    }
    this.pending.set(s.turnKey, { conversationId: t.conversationId, recipient: t.discussWith, upto: ctx.upto });
    t.turnKey = s.turnKey;
    t.turnAgent = t.discussWith;
    t.requests++;
    this.emitTask(t, `Отвечает ${NAME[t.discussWith]} — без изменения файлов`);
    return null;
  }

  /** Изменение файлов: проект, разрешение, подготовка, выполнение (сценарий 8.4). */
  private async change(t: Task): Promise<void> {
    if (!t.rolesFixed) {
      // Однозначное правило (задача 14): задание без анализа (явное «Внести изменения», ответ кнопкой
      // на уточнение) при «Команда: автоматически» — схема по умолчанию; дополнительного анализа нет.
      t.roles = { ...SCHEMES['klod-kodi'] };
      t.rolesFixed = true;
      t.rolesSource = 'default';
      t.rolesReason = 'Задание отправлено без анализа — схема по умолчанию. Другую можно выбрать в дополнительных настройках.';
    }
    try {
      t.repo = this.opt.currentProject();
      if (!t.repo) {
        this.end(t, 'needs_project', 'Чтобы изменить файлы, выберите папку проекта. Задание сохранено — после выбора нажмите «Выполнить».');
        return;
      }
      this.emitTask(t, 'Проверяю проект');
      const id = await projectIdentity(t.repo, this.opt.read);
      if (this.active !== t || t.stopRequested) return;
      if (!id.ok) {
        this.end(t, 'failed', `Изменения не запущены: ${id.reason} ${SAVED}`);
        return;
      }
      t.identity = id.identity;
      const why = this.unsupported(t.roles);
      if (why) {
        this.end(t, 'failed', `Изменения не запущены: ${why} Исполнитель не заменён. ${SAVED}`);
        return;
      }
      if (!this.opt.consent.matches(t.repo, id.identity, t.roles.executor)) {
        t.state = 'awaiting_consent';
        const rec = this.opt.pairs.get(t.repo);
        this.emitTask(t, null, {
          project: t.repo,
          copyDir: rec ? rec.copies.execution.path : `${this.opt.worktreeDir}\\<новая папка>\\execution`,
          tools: t.roles.executor === 'kodi' ? [...CODEX_EXEC_ACTIONS] : [...EXEC_TOOLS],
          executor: t.roles.executor
        });
        return;
      }
      await this.proceed(t);
    } catch (err) {
      if (this.active === t) this.end(t, 'failed', `Изменения не запущены: ${String((err as Error).message)} ${SAVED}`);
    }
  }

  private async proceed(t: Task): Promise<void> {
    try {
      if (!t.repo || !same(this.opt.currentProject(), t.repo)) {
        this.end(t, 'failed', `Выбран другой проект — изменения не запущены. ${SAVED}`);
        return;
      }
      // Копии готовы и проверены — без повторной подготовки.
      const rec = this.opt.pairs.get(t.repo);
      const ready = rec ? (await inspectPair(rec, this.opt.read)).copies.every((c) => c.state === 'ok') : false;
      if (this.active !== t || t.stopRequested) return;
      if (!ready) {
        this.emitTask(t, 'Подготавливаю проект');
        const r = await this.opt.worktrees.prepare(t.repo);
        if (this.active !== t || t.stopRequested) return;
        if (!r.ok) {
          this.end(t, 'failed', `Не удалось подготовить проект: ${r.reason} ${SAVED}`);
          return;
        }
      }
      // Доступность выбранных агентов — до выполнения; замены исполнителя или проверяющего нет.
      const avail = await this.checkAgents(t.roles);
      if (this.active !== t || t.stopRequested) return;
      if (avail) {
        this.end(t, 'failed', `Задание не запущено: ${avail} Исполнитель и проверяющий не заменяются. ${SAVED}`);
        return;
      }
      const st = await this.opt.execution.start(t.conversationId);
      if (this.active !== t || t.stopRequested) return;
      if (!st.ok) {
        this.end(t, 'failed', `Изменения не запущены: ${st.reason} ${SAVED}`);
        return;
      }
      // Состояние execution до задания (задача 9.1): без него границы задания не определить — не запускаем.
      const before = await this.opt.review.captureBefore(t.repo, t.id);
      if (this.active !== t || t.stopRequested) return;
      if (!before.ok) {
        this.end(t, 'failed', `Задание не запущено: не удалось достоверно сохранить состояние execution до задания (${before.reason}). ${SAVED}`);
        return;
      }
      t.baselineId = before.id;
      // Ровно одна отправка: дальше итог определяет только ответ исполнителя.
      const r = execRecipient(t.roles.executor);
      const ctx = this.withContext(t, r);
      const s = this.agentFor(r).send(t.conversationId, ctx.text);
      if (!s.ok) {
        this.end(t, 'failed', `Задание не отправлено: ${s.reason} ${SAVED}`);
        return;
      }
      this.pending.set(s.turnKey, { conversationId: t.conversationId, recipient: r, upto: ctx.upto });
      t.turnKey = s.turnKey;
      t.turnAgent = r;
      t.state = 'running';
      t.requests++;
      this.emitTask(t, `${NAME[t.roles.executor]} выполняет`);
    } catch (err) {
      if (this.active === t) this.end(t, 'failed', `Изменения не запущены: ${String((err as Error).message)} ${SAVED}`);
    }
  }

  private onAgentEvent(source: Recipient, ev: AgentEvent): void {
    if (ev.kind === 'final') {
      this.push(ev.conversationId, source, ev.text);
      if (isExec(source)) this.execReports.set(ev.turnKey, ev.text);
      return;
    }
    if (ev.kind === 'turn') this.settleContext(source, ev);
    const t = this.active;
    if (!t || ev.kind !== 'turn' || ev.turnKey !== t.turnKey || source !== t.turnAgent) return; // чужие и запоздалые события не трогают задание
    const what = isExec(source) ? 'Выполнение' : 'Ответ';
    if (ev.state === 'completed' && isExec(source)) void this.afterExec(t, ev.turnKey);
    else if (ev.state === 'completed') this.end(t, 'done', 'Ответ получен — файлы не менялись.');
    else if (ev.state === 'stopped') this.end(t, 'stopped', `${what} остановлено. ${SAVED}`);
    else if (ev.state === 'failed') this.end(t, 'failed', `${ev.message ?? 'Ошибка.'} Автоматически не повторяется. ${SAVED}`);
    else if (ev.state === 'stop_unconfirmed') this.unconfirmed(t, 'Остановка не подтверждена. Нажмите «Стоп» ещё раз; до подтверждения новые сообщения, смена проекта и закрытие недоступны.');
  }

  private execSupportOf(id: AgentId): { state: 'supported' | 'unsupported' | 'unknown'; reason: string | null } {
    return this.opt.execSupport?.()[id] ?? { state: 'supported', reason: null };
  }

  /** Отказ: задание требует недоступного (команды, тесты, сеть, удаление, переименование). Ничего не выполняется. */
  private refuse(t: Task, why: string): void {
    t.intent = 'change';
    t.unsupported = why.replace(/\s+/g, ' ').trim().slice(0, 200);
    this.end(t, 'failed', `Задание не запущено: ${t.unsupported.replace(/[.\s]+$/, '')}. Сейчас агенты только добавляют и изменяют файлы в рабочей копии — команды, тесты, сеть, удаление и переименование недоступны. Переформулируйте задание без этого.`);
  }

  /** Почему выбранная схема не поддерживается этой сборкой; null — поддерживается. */
  private unsupported(roles: Roles): string | null {
    if (roles.executor === 'kodi' && !this.opt.execKodi) return 'выполнение заданий Коди в этой сборке недоступно.';
    const s = this.execSupportOf(roles.executor);
    if (s.state !== 'supported') {
      return `${NAME[roles.executor]} сейчас не может выполнять файловые задания${s.state === 'unknown' ? ' (проверить не удалось)' : ''}: ${(s.reason ?? 'причина неизвестна').replace(/[.\s]+$/, '')}.`;
    }
    if (!this.opt.review.reviewerOf(roles.reviewer)) return `проверка агентом ${NAME[roles.reviewer]} в этой сборке недоступна.`;
    return null;
  }

  /**
   * Доступность исполнителя и проверяющего до выполнения (без обращения к моделям:
   * вход, настройки и ограничения). null — оба доступны, иначе понятная причина.
   */
  private async checkAgents(roles: Roles): Promise<string | null> {
    const why = this.unsupported(roles);
    if (why) return why;
    const ex = this.agentFor(execRecipient(roles.executor)) as ExecAgent;
    if (typeof ex.connect === 'function' && !(await ex.connect())) return `исполнитель ${NAME[roles.executor]} недоступен — ${ex.getStatus().reason.replace(/[.\s]+$/, '')}.`;
    const rv = this.opt.review.reviewerOf(roles.reviewer)!;
    if (!(await rv.agent.connect())) return `проверяющий ${NAME[roles.reviewer]} недоступен — ${rv.agent.getStatus().reason.replace(/[.\s]+$/, '')}.`;
    return null;
  }

  /* ---------------- проверка (задачи 9, 13) ---------------- */

  /**
   * После успешного задания: дождаться полного сбора изменений и остановки
   * процессов исполнителя, затем — снимок, review и проверка Коди. После ошибки
   * или «Стопа» выполнения сюда не попадаем. Ошибка проверки не отменяет
   * результат Клода: изменения остаются «Не проверены».
   */
  private async afterExec(t: Task, turnKey: string): Promise<void> {
    t.state = 'review_preparing';
    t.reviewPhase = true;
    this.emitTask(t, 'Готовлю версию для проверки');
    try {
      const changes = this.collected.get(turnKey) ?? await new Promise<ChangeSet | null>((resolve) => {
        const timer = setTimeout(() => {
          this.collectWaiters.delete(turnKey);
          resolve(null);
        }, COLLECT_WAIT_MS);
        this.collectWaiters.set(turnKey, (c) => {
          clearTimeout(timer);
          resolve(c);
        });
      });
      this.collected.delete(turnKey);
      if (this.active !== t) return;
      if (t.stopRequested) return this.endReview(t, { state: 'not_reviewed', reason: 'проверка остановлена', versionId: null });
      const incomplete = !changes ? 'изменения не собраны вовремя' : changes.error ? changes.error : changes.truncated ? 'изменений больше, чем показано' : changes.warning;
      if (incomplete) return this.endReview(t, { state: 'not_reviewed', reason: `результат неполный (${incomplete.replace(/[.\s]+$/, '')})`, versionId: null });
      // Процессы исполнителя завершены и это подтверждено.
      const ex = this.agentFor(execRecipient(t.roles.executor)) as ExecAgent;
      const until = Date.now() + EXEC_EXIT_WAIT_MS;
      while (ex.hasProcess() && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
      if (this.active !== t) return;
      if (ex.hasProcess()) return this.endReview(t, { state: 'not_reviewed', reason: 'остановка процессов исполнителя не подтверждена', versionId: null });
      if (t.stopRequested) return this.endReview(t, { state: 'not_reviewed', reason: 'проверка остановлена', versionId: null });
      const report = this.execReports.get(turnKey) ?? '';
      this.execReports.delete(turnKey);
      // Итог задания (задача 14.2): завершённый ответ — ещё не выполненная задача. Итог по схеме
      // сверяется с фактическими изменениями и ошибками инструментов; свободный текст не разбирается.
      const raw = ex.outcomeOf?.(turnKey) ?? null;
      const res = raw ? validateExecResult(raw.structured) : { ok: false as const, reason: 'исполнитель не сообщил итог' };
      const toolErrors = raw?.toolErrors ?? 0;
      const clean = (s: string) => s.replace(/\s+/g, ' ').replace(/[.\s]+$/, '');
      if (res.ok && res.status === 'not_done') {
        t.reviewPhase = false;
        this.end(t, 'failed', `Задача не выполнена: ${clean(res.summary)}. Изменения рабочей копии, если они есть, не проверялись и в проект не переносятся. ${SAVED}`);
        return;
      }
      const requirements = t.fixOf ? `${t.fixOf.requirements}\n\nИсправление по просьбе пользователя: ${t.text}` : t.actionText;
      const outcome = await this.opt.review.afterTask({
        repo: t.repo!, conversationId: t.conversationId, taskId: t.id, task: t.actionText, report, baselineId: t.baselineId, requirements,
        fixOf: t.fixOf ? { versionId: t.fixOf.versionId, findings: t.fixOf.findings } : null, roles: t.roles
      });
      if (this.active !== t) return;
      const errs = toolErrors > 0 ? `инструменты сообщили об ошибках (${toolErrors})` : null;
      if (outcome.noTaskChanges) {
        if (res.ok && res.status === 'no_changes_needed' && !errs) return this.endReview(t, outcome, { noChanges: clean(res.summary) });
        // Ничего не изменено, а итог не подтверждает, что изменения не требовались.
        const why = !res.ok ? res.reason : res.status === 'done' ? 'исполнитель сообщил о выполнении, но изменений в рабочей копии нет' : errs!;
        t.reviewPhase = false;
        this.end(t, 'failed', `Выполнение не подтверждено: ${clean(why)}. Изменений в рабочей копии нет. ${SAVED}`);
        return;
      }
      const unconfirmed = !res.ok ? res.reason : res.status === 'no_changes_needed' ? 'исполнитель сообщил, что изменения не требовались, но файлы изменены' : errs;
      // Автопилот: после проверки без замечаний и подтверждённого выполнения — автоматический перенос.
      const ap = unconfirmed ? null : await this.autopilotFor(t);
      if (ap && outcome.state === 'no_issues' && outcome.versionId && !t.stopRequested) {
        await this.autoAccept(t, outcome);
        return;
      }
      this.endReview(t, outcome, unconfirmed ? { unconfirmed } : undefined);
    } catch (err) {
      this.endReview(t, { state: 'not_reviewed', reason: String((err as Error).message), versionId: null });
    }
  }

  /**
   * «Принять» (задача 10): перенос изменений задания из проверенного снимка в
   * основную папку. Резерв — синхронно; во время переноса — без выполнения,
   * проверки, смены проекта и конкурирующего переноса.
   */
  acceptVersion(conversationId: string, versionId: string): SubmitTaskResult {
    return this.acceptOp(conversationId, versionId, 'accept');
  }

  /** Восстановление основной папки после частичного переноса (по нажатию пользователя). */
  restoreAcceptance(conversationId: string, versionId: string): SubmitTaskResult {
    return this.acceptOp(conversationId, versionId, 'restore');
  }

  /** Ответ на вопрос о переносе: согласие — перенос точной версии после всех прежних проверок; отказ — отмена; иначе — уточнение. */
  private answerAccept(conversationId: string, ask: { taskId: string; versionId: string; repo: string }, text: string, kind: 'yes' | 'no' | 'unclear'): SubmitTaskResult {
    this.push(conversationId, 'user', text, ask.taskId);
    if (kind === 'unclear') {
      this.emitAsk(ask.taskId, 'unclear', null);
      return { ok: true, taskId: ask.taskId };
    }
    if (kind === 'no') {
      this.closeAsk(conversationId, 'declined', 'Перенос отменён — изменения остались в рабочей копии и в проект не перенесены.');
      return { ok: true, taskId: ask.taskId };
    }
    // Согласие относится только к той версии и тому проекту, о которых спрашивали.
    const v = this.opt.review.versionInfo(ask.versionId);
    const repo = this.opt.currentProject();
    const why = this.opt.blocked()
      ?? (!v || v.conversationId !== conversationId ? 'версия не найдена'
        : !repo || !same(repo, ask.repo) ? 'выбран другой проект'
          : v.stale ? 'в рабочей копии есть более новые изменения — согласие относится к прежней версии'
            : this.opt.accept.precheck(ask.versionId, 'chat'));
    if (why) {
      this.closeAsk(conversationId, 'expired', `Перенос не выполнен: ${why.replace(/^Принять нельзя:\s*/, '').replace(/[.\s]+$/, '')}.`);
      return { ok: true, taskId: ask.taskId };
    }
    this.acceptAsk.delete(conversationId);
    this.acceptClosed.add(conversationId);
    return this.acceptOp(conversationId, ask.versionId, 'accept', true);
  }

  /** Подходящие для переноса версии разговора в текущем проекте (по порядку создания). */
  private resumeCandidates(conversationId: string): { here: { id: string; v: NonNullable<ReturnType<ReviewService['versionInfo']>> }[]; ok: { id: string; v: NonNullable<ReturnType<ReviewService['versionInfo']>> }[]; all: number } {
    const repo = this.opt.currentProject();
    const all = this.opt.review.conversationVersions(conversationId)
      .map((id) => ({ id, v: this.opt.review.versionInfo(id) }))
      .filter((x): x is { id: string; v: NonNullable<ReturnType<ReviewService['versionInfo']>> } => !!x.v && x.v.conversationId === conversationId);
    const here = repo ? all.filter((x) => same(x.v.repo, repo)) : [];
    const ok = here.filter((x) => x.v.state === 'no_issues' && !x.v.stale && !this.opt.accept.precheck(x.id, 'chat'));
    return { here, ok, all: all.length };
  }

  /**
   * «Перенеси результат» (доработка 14.4.1): без модели, без выполнения и проверки — только новый вопрос
   * о точной версии этого разговора и текущего проекта. Сам ничего не переносит.
   */
  private resumeAccept(conversationId: string, text: string, fragment: string | null): SubmitTaskResult {
    const why = this.opt.blocked();
    if (why) return { ok: false, reason: why };
    const repo = this.opt.currentProject();
    const { here, ok, all } = this.resumeCandidates(conversationId);
    const refuse = (reason: string): SubmitTaskResult => ({ ok: false, reason: `Перенос не предложен: ${reason}` });
    if (!all) return refuse('в этом разговоре нет проверенной версии.');
    if (!repo) return refuse('проект не выбран.');
    if (!here.length) return refuse('выбран другой проект — проверенные версии этого разговора относятся к другому проекту.');
    let pick = ok;
    if (fragment) {
      const f = fragment.toLowerCase().replace(/ё/g, 'е');
      pick = ok.filter((x) => x.v.task.toLowerCase().replace(/ё/g, 'е').includes(f));
      if (!pick.length) return refuse(`нет подходящей версии задания «${fragment}».`);
    }
    if (!pick.length) {
      const last = here[here.length - 1]!;
      const pre = this.opt.accept.precheck(last.id, 'chat');
      const reason = last.v.stale ? 'в рабочей копии есть более новые изменения — последняя проверенная версия устарела.'
        : last.v.state !== 'no_issues' ? 'последняя версия не прошла проверку без замечаний.'
          : pre ? `${pre.replace(/^Принять нельзя:\s*/, '').replace(/[.\s]+$/, '')}.` : 'подходящей версии нет.';
      return refuse(reason);
    }
    if (pick.length > 1) {
      // Не угадываем: просим назвать задание.
      const list = pick.map((x) => `«${x.v.task.slice(0, 60)}»`).join(', ');
      return refuse(`подходящих версий несколько (${list}). Уточните: «Перенеси результат: <начало текста задания>».`);
    }
    const { id: versionId, v } = pick[0]!;
    const base = this.lastViews.get(v.taskId) ?? this.opt.savedTaskView?.(conversationId, v.taskId) ?? null;
    if (!base || base.taskId !== v.taskId || base.conversationId !== conversationId) return refuse('задание этой версии не найдено в истории разговора.');
    // Прежний вопрос (если был) больше не действует; новый — о точной версии и проекте.
    const prev = this.acceptAsk.get(conversationId);
    if (prev && prev.versionId !== versionId) this.closeAsk(conversationId, 'expired', null);
    this.push(conversationId, 'user', text, v.taskId);
    this.acceptAsk.set(conversationId, { taskId: v.taskId, versionId, repo: v.repo });
    this.acceptClosed.delete(conversationId);
    const view: TaskView = { ...base, acceptQuestion: { versionId, project: path.basename(v.repo), state: 'pending' } };
    this.lastViews.set(v.taskId, view);
    this.emit('event', { kind: 'task', task: view });
    return { ok: true, taskId: v.taskId };
  }

  /** Снять вопрос о переносе и показать, чем он закончился. */
  private closeAsk(conversationId: string, state: 'declined' | 'expired', message: string | null): void {
    const ask = this.acceptAsk.get(conversationId);
    if (!ask) return;
    this.acceptAsk.delete(conversationId);
    if (state === 'declined') this.acceptClosed.add(conversationId);
    this.emitAsk(ask.taskId, state, message);
  }

  private emitAsk(taskId: string, state: 'pending' | 'unclear' | 'declined' | 'expired', message: string | null): void {
    const last = this.lastViews.get(taskId);
    if (!last || !last.acceptQuestion) return;
    const view: TaskView = { ...last, acceptQuestion: { ...last.acceptQuestion, state }, ...(message ? { message } : {}) };
    this.lastViews.set(taskId, view);
    this.emit('event', { kind: 'task', task: view });
  }

  private acceptOp(conversationId: string, versionId: string, kind: 'accept' | 'restore', chat = false): SubmitTaskResult {
    if (this.closing) return { ok: false, reason: 'Приложение закрывается.' };
    if (this.active) return { ok: false, reason: this.busyReason(this.active, conversationId) };
    const why = this.opt.blocked();
    if (why) return { ok: false, reason: why };
    const v = this.opt.review.versionInfo(versionId);
    if (!v || v.conversationId !== conversationId) return { ok: false, reason: 'Эта версия не найдена.' };
    const repo = this.opt.currentProject();
    if (!repo || !same(repo, v.repo)) return { ok: false, reason: 'Выбран другой проект — эта версия относится к другому проекту.' };
    if (kind === 'accept') {
      const pre = this.opt.accept.precheck(versionId, chat ? 'chat' : 'view');
      if (pre) return { ok: false, reason: pre };
    }
    const t: Task = {
      id: v.taskId, conversationId, text: v.task, actionText: v.task, repo, state: kind === 'accept' ? 'accepting' : 'restoring', turnKey: null, turnAgent: null,
      identity: null, stopRequested: false, intent: 'change', question: null, choices: false, requests: 0, noChanges: false,
      discussWith: 'kodi', reviewPhase: false, baselineId: null, fixOf: null, retry: false, acceptPhase: true, createdAt: Date.now(), roles: v.roles,
      // Перенос не меняет команду задания: способ и основание назначения — как были показаны.
      rolesFixed: true, rolesSource: this.lastViews.get(v.taskId)?.rolesSource ?? 'version', rolesReason: this.lastViews.get(v.taskId)?.rolesReason ?? null, autoTeam: false, unsupported: null
    };
    this.active = t;
    this.emitTask(t, kind === 'accept' ? 'Переношу в основную папку' : 'Восстанавливаю основную папку');
    const run = kind === 'accept' ? this.opt.accept.accept(versionId, chat ? { chatConfirmed: versionId } : {}) : this.opt.accept.restore(versionId);
    void run.then((o) => this.endAccept(t, kind, o), (err: unknown) => this.endAccept(t, kind, { ok: false, reason: String(err), partial: false, cancelled: false }));
    return { ok: true, taskId: t.id };
  }

  private endAccept(t: Task, kind: 'accept' | 'restore', o: AcceptOutcome): void {
    t.acceptPhase = false;
    const why = (s: string) => s.replace(/[.\s]+$/, '');
    let head: string;
    if (o.ok) head = o.message;
    else if (kind === 'restore') head = `Восстановление остановлено: ${why(o.reason)}.`;
    else if (o.partial) head = `Перенос не завершён · основная папка изменена частично: ${why(o.reason)}. Можно восстановить.`;
    else if (o.cancelled) head = 'Перенос отменён · основная папка не менялась.';
    else head = `Перенос не выполнен: ${why(o.reason)}. Основная папка не менялась.`;
    if (o.ok && kind === 'accept') this.push(t.conversationId, reviewSource(t.roles.reviewer), 'Изменения задания перенесены пользователем в основную папку (не закоммичены).');
    this.end(t, 'done', head);
  }

  /** Явный повтор проверки сохранённой версии: одно зарезервированное задание, без выполнения. */
  retryReview(conversationId: string, versionId: string): SubmitTaskResult {
    if (this.closing) return { ok: false, reason: 'Приложение закрывается.' };
    if (this.active) return { ok: false, reason: this.busyReason(this.active, conversationId) };
    const why = this.opt.blocked();
    if (why) return { ok: false, reason: why };
    const v = this.opt.review.versionInfo(versionId);
    if (!v || v.conversationId !== conversationId) return { ok: false, reason: 'Эта версия не найдена.' };
    const repo = this.opt.currentProject();
    if (!repo || !same(repo, v.repo)) return { ok: false, reason: 'Выбран другой проект — проверка этой версии недоступна.' };
    if (!v.canRetry) return { ok: false, reason: v.stale ? 'В execution есть более новые изменения — эта версия устарела.' : 'Эту версию сейчас повторно проверять не нужно.' };
    // То же задание, что и раньше: карточка обновляется, дубликата нет.
    // Роли — версии: повтор проверяет тот же проверяющий, исполнитель не меняется.
    const t: Task = {
      id: v.taskId, conversationId, text: v.task, actionText: v.task, repo, state: 'review_preparing', turnKey: null, turnAgent: null,
      identity: null, stopRequested: false, intent: 'change', question: null, choices: false, requests: 0, noChanges: false,
      discussWith: 'kodi', reviewPhase: true, baselineId: null, fixOf: null, retry: true, acceptPhase: false, createdAt: Date.now(), roles: v.roles,
      rolesFixed: true, rolesSource: 'version', rolesReason: 'Повтор проверки — роли этой версии.', autoTeam: false, unsupported: null
    };
    this.active = t;
    this.emitTask(t, 'Готовлю версию для проверки');
    // Границы и требования — сохранённые в версии: повтор их не меняет и ничего не выполняет.
    void this.opt.review.retry({ repo, conversationId, taskId: t.id, task: v.task, report: v.report, baselineId: null, requirements: v.requirements, fixOf: v.fixOf ?? null, roles: v.roles }, versionId)
      .then((o) => this.endReview(t, o), (err: unknown) => this.endReview(t, { state: 'not_reviewed', reason: String(err), versionId }));
    return { ok: true, taskId: t.id };
  }

  /** Действует ли автопилот для этого задания (включён, тот же проект и права, задание начато после включения). */
  private async autopilotFor(t: Task): Promise<ProjectIdentityRecord | null> {
    if (!t.repo || t.retry) return null;
    // Без включённого разрешения — сразу «нет», без обращений к Git: задание завершается без лишней задержки.
    const g = this.opt.autopilot.broken ? null : this.opt.autopilot.get(t.repo);
    if (!g || !g.enabled || !g.enabledAt) return null;
    const id = await this.opt.accept.identityOf(t.repo).catch(() => null);
    if (!id || 'error' in id) return null;
    return this.autopilotReason(t, id) ? null : id;
  }

  /** null — автопилот разрешает перенос этого задания; иначе причина. Проверяется и перед первой записью. */
  private autopilotReason(t: Task, identity: ProjectIdentityRecord): string | null {
    if (!t.repo) return 'проект не выбран';
    if (this.opt.autopilot.broken) return 'настройка автопилота повреждена — автопилот выключен';
    const g = this.opt.autopilot.get(t.repo);
    if (!g || !g.enabled || !g.enabledAt) return 'автопилот выключен';
    if (!this.opt.autopilot.valid(t.repo, identity) || !sameIdentity(g.identity, identity)) return 'разрешение автопилота относится к другому проекту или другим правам';
    if (t.createdAt < Date.parse(g.enabledAt)) return 'задание начато до включения автопилота';
    return null;
  }

  /** Автоматический перенос: те же проверки, журнал и резервные копии, что у «Принять». */
  private async autoAccept(t: Task, o: ReviewOutcome): Promise<void> {
    t.reviewPhase = false;
    const r = this.opt.review.versionInfo(o.versionId!);
    if (r) this.push(t.conversationId, reviewSource(t.roles.reviewer), [`${reviewNote(t.roles.reviewer)} Проверка ${OF[t.roles.reviewer]}: замечаний нет.`, r.summary ?? ''].filter(Boolean).join('\n'));
    t.state = 'accepting';
    t.acceptPhase = true;
    this.emitTask(t, 'Переношу в основную папку');
    let res: AcceptOutcome;
    try {
      res = await this.opt.accept.accept(o.versionId!, { authorize: (identity) => this.autopilotReason(t, identity) });
    } catch (err) {
      res = { ok: false, reason: String((err as Error).message), partial: false, cancelled: false };
    }
    t.acceptPhase = false;
    const why = (s: string) => s.replace(/[.\s]+$/, '');
    const by = `проверено ${t.roles.reviewer === 'kodi' ? 'Коди' : 'Клодом'}`;
    const head = res.ok ? `Сделано · ${by} · перенесено.`
      : res.partial ? `Сделано · ${by} · перенос не завершён: ${why(res.reason)}. Можно восстановить.`
        : `Сделано · ${by} · не перенесено: ${why(res.reason)}.`;
    if (res.ok) this.push(t.conversationId, reviewSource(t.roles.reviewer), 'Изменения задания автоматически перенесены в основную папку (не закоммичены).');
    this.end(t, 'done', head);
  }

  /**
   * Итоговая подпись задания (задача 9.1): без безусловного «Готово» —
   * «Задание завершено · нужны исправления», «Изменений нет · замечания остаются»,
   * при неполной проверке — причина.
   */
  private endReview(t: Task, o: ReviewOutcome, exec?: { noChanges?: string; unconfirmed?: string }): void {
    t.reviewPhase = false;
    const why = (s: string | null) => (s ? s.replace(/[.\s]+$/, '') : '');
    const lead = t.retry ? 'Повторная проверка' : 'Задание завершено';
    let head: string;
    if (o.noTaskChanges) {
      // Сюда попадают только подтверждённые итогом «изменения не требовались» (задача 14.2).
      const rest = t.fixOf && t.fixOf.state !== 'no_issues' ? ' · замечания остаются.' : '.';
      head = `Изменения не требовались: ${why(exec?.noChanges ?? 'исполнитель так сообщил')}${rest}`;
    } else if (o.state === 'no_issues') {
      head = `${lead} · замечаний нет${o.reason ? ` (${why(o.reason)})` : ''}.`;
    } else if (o.state === 'changes_needed') {
      head = `${lead} · нужны исправления${o.reason ? ` (${why(o.reason)})` : ''}.`;
    } else if (o.state === 'incomplete') {
      head = `${lead} · проверка не завершена${o.reason ? `: ${why(o.reason)}` : ''}.`;
    } else {
      head = `${lead} · изменения не проверены: ${why(o.reason) || 'причина неизвестна'}.`;
    }
    // Изменения есть, но итог исполнителя их не подтверждает — автопереноса нет (задача 14.2).
    if (exec?.unconfirmed) head = `Выполнение не подтверждено (${why(exec.unconfirmed)}) · ${head}`;
    // Ручной режим (задача 14.4): вместо кнопки «Принять» — вопрос в чате о точной версии этого проекта.
    if (o.state === 'no_issues' && o.versionId && t.repo && same(this.opt.currentProject(), t.repo) && !this.opt.accept.precheck(o.versionId, 'chat')) {
      this.acceptAsk.set(t.conversationId, { taskId: t.id, versionId: o.versionId, repo: t.repo });
      this.acceptClosed.delete(t.conversationId);
      t.acceptQuestion = { versionId: o.versionId, project: path.basename(t.repo), state: 'pending' };
    }
    const r = o.versionId ? this.opt.review.versionInfo(o.versionId) : null;
    if (r && (o.state === 'no_issues' || o.state === 'changes_needed' || o.state === 'incomplete')) {
      const lines = [`${reviewNote(t.roles.reviewer)} ${head}`, r.summary ?? '', ...r.findings.slice(0, 10).map((f) => `- ${f.file}${f.line ? `:${f.line}` : ''}: ${f.problem}`)];
      this.push(t.conversationId, reviewSource(t.roles.reviewer), lines.filter(Boolean).join('\n'));
    }
    this.end(t, 'done', head);
  }

  /* ---------------- контекст ---------------- */

  private hist(conversationId: string): History {
    let h = this.history.get(conversationId);
    if (!h) this.history.set(conversationId, (h = { entries: [], next: 0, seen: {} }));
    return h;
  }

  private push(conversationId: string, source: Entry['source'], text: string, taskId: string | null = null): void {
    const h = this.hist(conversationId);
    h.entries.push({ seq: h.next++, source, text: clip(text, STORE_CHARS), clipped: text.length > STORE_CHARS, taskId });
    if (h.entries.length > HISTORY_LIMIT) h.entries.splice(0, h.entries.length - HISTORY_LIMIT);
  }

  private agentFor(r: Recipient): TextAgent {
    if (r === 'exec') return this.opt.exec;
    if (r === 'exec-kodi') return this.opt.execKodi!;
    return this.opt.discuss[r];
  }

  /** Контекст считается полученным только после завершённого ответа (сессия получателя его сохранила). */
  private settleContext(source: Recipient, ev: Extract<AgentEvent, { kind: 'turn' }>): void {
    const p = this.pending.get(ev.turnKey);
    if (!p || p.recipient !== source) return;
    if (ev.state === 'completed') {
      const h = this.hist(p.conversationId);
      h.seen[p.recipient] = { upto: p.upto, session: this.agentFor(p.recipient).sessionOf(p.conversationId) };
    }
    if (['completed', 'failed', 'stopped'].includes(ev.state)) this.pending.delete(ev.turnKey);
  }

  /** Текст для анализа: последние сообщения разговора и новое сообщение (или ответ на уточнение). */
  private analysisPrompt(t: Task, clar: { question: string; answer: string } | null): string {
    // Актуальные ограничения для назначения команды (задача 14.2).
    const caps = t.autoTeam && !t.rolesFixed
      ? (['klod', 'kodi'] as const).map((id) => {
        const s = id === 'kodi' && !this.opt.execKodi ? { state: 'unsupported' as const, reason: 'выполнение заданий Коди в этой сборке недоступно' } : this.execSupportOf(id);
        return `- ${NAME[id]} (${id}): ${s.state === 'supported' ? 'может выполнять файловые задания' : `не может быть исполнителем${s.state === 'unknown' ? ' (проверить не удалось)' : ''}: ${s.reason ?? 'причина неизвестна'}`}`;
      })
      : [];
    const before = this.hist(t.conversationId).entries.filter((e) => e.taskId !== t.id);
    const prior = before.slice(-8).map((e) => `${LABEL[e.source]}: ${clip(e.text, 600)}`);
    const older = before.length - prior.length + (before[0]?.seq ?? 0);
    const parts = ['Контекст разговора (последние сообщения):', ...(older > 0 ? [`(ещё ${older} более ранних сообщений не показаны)`] : []), prior.length ? prior.join('\n') : '(нет)', ''];
    if (caps.length) parts.push('Возможности агентов сейчас (исполнителем назначай только того, кто может выполнять):', ...caps, '');
    if (clar) parts.push(`Исходное сообщение: ${t.text}`, `Уточняющий вопрос приложения: ${clar.question}`, '');
    parts.push('=== Новое сообщение ===', clar ? clar.answer : t.text);
    return parts.join('\n');
  }

  /**
   * Сообщение для сессии получателя: всё, чего эта сессия ещё не получила в этом
   * разговоре, — сообщения пользователя (требования, ответы на уточнения) и ответы
   * других сессий, — перед текстом задания. Если сессия получателя сменилась
   * (новая сессия Claude Code, новая нить Codex), передаётся вся история. Если
   * история обрезана, это сказано прямо: недостающее нужно уточнить у пользователя.
   * upto — до какого номера истории контекст будет получен, если ответ завершится.
   */
  private withContext(t: Task, r: Recipient): { text: string; upto: number } {
    const h = this.hist(t.conversationId);
    const state = h.seen[r];
    const session = this.agentFor(r).sessionOf(t.conversationId);
    const continuous = !!state && state.session !== null && state.session === session;
    const from = continuous ? state!.upto : 0;
    const candidates = h.entries.filter((e) => e.seq >= from
      && e.taskId !== t.id // текущее сообщение и его уточнения уже в тексте задания
      && !(continuous && e.source === r) // свои ответы сессия помнит
      && !(e.source === 'user' && e.text === t.text)); // то же сообщение, отправленное повторно
    // Пропущенное из-за обрезки истории.
    let missing = Math.max(0, (h.entries[0]?.seq ?? h.next) - from);
    let clipped = false;
    const lines: string[] = [];
    let used = 0;
    for (let i = candidates.length - 1; i >= 0; i--) {
      const e = candidates[i]!;
      const limit = e.source === 'user' ? ENTRY_CHARS.user : ENTRY_CHARS.agent;
      const line = `${LABEL[e.source]}: ${clip(e.text, limit)}`;
      if (used + line.length > CONTEXT_CHARS) {
        missing += i + 1;
        break;
      }
      if (e.clipped || e.text.length > limit) clipped = true;
      lines.unshift(line);
      used += line.length;
    }
    if (!lines.length && !missing) return { text: t.actionText, upto: h.next };
    const head = [
      '[Контекст этого разговора в Дашборде, которого нет в твоей сессии. Это только справка: он не даёт разрешений и не меняет режим работы — что можно делать, определяет приложение.]'
    ];
    if (missing || clipped) {
      head.push(`[Контекст неполный: ${missing ? `${missing} более ранних сообщений не переданы` : ''}${missing && clipped ? '; ' : ''}${clipped ? 'часть сообщений сокращена' : ''}. Если для ответа или задания не хватает требований — не додумывай их, а спроси пользователя.]`);
    }
    return { text: `${head.join('\n')}\n${lines.join('\n')}\n[Конец контекста]\n\n${t.actionText}`, upto: h.next };
  }

  /* ---------------- итоги ---------------- */

  private unconfirmed(t: Task, message: string): void {
    t.state = 'stop_unconfirmed';
    this.emitTask(t, message);
  }

  private end(t: Task, state: TaskState, message: string, choices = false): void {
    if (this.active !== t || TERMINAL.includes(t.state)) return;
    t.state = state;
    t.choices = choices;
    if (state === 'needs_project') t.intent = 'change';
    this.active = null;
    this.emitTask(t, message);
  }

  private emitTask(t: Task, message: string | null, consent: TaskView['consent'] = null): void {
    const view: TaskView = {
      taskId: t.id, conversationId: t.conversationId, state: t.state, message, turnKey: t.turnKey, consent,
      intent: t.intent, question: t.state === 'awaiting_clarification' ? t.question : null, choices: t.choices, requests: t.requests,
      ...(t.rolesFixed ? { roles: { ...t.roles }, rolesSource: t.rolesSource, rolesReason: t.rolesReason } : {}),
      ...(t.unsupported ? { unsupported: t.unsupported } : {}),
      acceptQuestion: t.acceptQuestion ?? null
    };
    this.lastViews.set(t.id, view);
    if (this.lastViews.size > 300) this.lastViews.delete(this.lastViews.keys().next().value!);
    this.emit('event', { kind: 'task', task: view });
  }
}
