// Общие типы интерфейса и главного процесса. Здесь только типы и чистые данные,
// без зависимостей от Node.js или DOM.

export type AgentId = 'kodi' | 'klod';

export interface AgentStatus {
  id: AgentId;
  name: string;
  /** Роль в совместной работе (согласовано в docs/handoff.md). */
  role: string;
  connection: AgentConnection;
  label: string;
  reason: string;
  checkedAt: string | null;
  /** Можно ли проверить подключение (у реализованных адаптеров). */
  checkable: boolean;
  /** Подробности подключения без личных данных, например вид авторизации. */
  detail?: string;
  model?: string;
}

/** not_connected — адаптер не реализован; not_checked — реализован, но ещё не проверялся. */
export type AgentConnection = 'not_connected' | 'not_checked' | 'checking' | 'connected' | 'unavailable';

export type AgentTurnState =
  | 'connecting'
  | 'streaming'
  | 'stopping'
  | 'stopped'
  | 'stop_unconfirmed'
  | 'completed'
  | 'failed'
  | 'blocked';

/** События агента привязаны к разговору и к конкретному запуску (turnKey). */
export type AgentEvent =
  | { kind: 'status'; agent: AgentStatus }
  /** delivered — Codex принял сообщение (turn/start подтверждён). */
  | { kind: 'turn'; conversationId: string; turnKey: string; agent: AgentId; state: AgentTurnState; delivered: boolean; message?: string }
  | { kind: 'delta'; conversationId: string; turnKey: string; text: string }
  | { kind: 'final'; conversationId: string; turnKey: string; text: string }
  /** Режим выполнения: изменения файлов в копии execution после ответа (ещё не проверены). */
  | { kind: 'changes'; conversationId: string; turnKey: string; changes: ChangeSet }
  /** Задача по проекту: этапы управляющего сценария. */
  | { kind: 'task'; task: TaskView }
  | { kind: 'review'; conversationId: string; review: ReviewView };

/**
 * Сообщение в едином поле — одно зарезервированное задание. analyzing — отдельный
 * запрос к Клоду: обсудить или изменить файлы; awaiting_clarification — короткий
 * вопрос пользователю; discussing — текстовый ответ без прав записи;
 * awaiting_consent — первое разрешение для проекта; preparing — проверка и
 * подготовка копий; running — Клод выполняет; needs_project — для изменений нужна
 * папка проекта (задание сохранено); остальное — итог.
 */
export type TaskState =
  | 'analyzing' | 'awaiting_clarification' | 'discussing' | 'awaiting_consent' | 'preparing' | 'running'
  | 'review_preparing' | 'reviewing' | 'accepting' | 'restoring'
  | 'needs_project' | 'done' | 'failed' | 'stopped' | 'stop_unconfirmed' | 'declined';
export const ACTIVE_TASK_STATES: readonly TaskState[] = ['analyzing', 'awaiting_clarification', 'discussing', 'awaiting_consent', 'preparing', 'running', 'review_preparing', 'reviewing', 'accepting', 'restoring', 'stop_unconfirmed'];

/** Явный выбор пользователя (кнопки уточнения, «Повторить»): анализ не повторяется. */
export type MessageIntent = 'discuss' | 'change';

/**
 * Схема файлового задания (задача 13): кто выполняет и кто проверяет. Выбор
 * фиксируется в задании до запуска и не меняется во время выполнения.
 */
export type RoleScheme = 'klod-kodi' | 'kodi-klod';
export interface Roles {
  executor: AgentId;
  reviewer: AgentId;
}
export const SCHEMES: Record<RoleScheme, Roles> = {
  'klod-kodi': { executor: 'klod', reviewer: 'kodi' },
  'kodi-klod': { executor: 'kodi', reviewer: 'klod' }
};
/** Прежняя схема: записи до задачи 13 трактуются так, без переписывания авторства. */
export const LEGACY_ROLES: Roles = SCHEMES['klod-kodi'];
/** Роли из сохранённой записи; без них или с неверными — прежняя схема. */
export function rolesOf(v: unknown): Roles {
  const r = v as Partial<Roles> | null | undefined;
  if (r && typeof r === 'object' && ((r.executor === 'klod' && r.reviewer === 'kodi') || (r.executor === 'kodi' && r.reviewer === 'klod'))) return { executor: r.executor, reviewer: r.reviewer };
  return { ...LEGACY_ROLES };
}

export interface SubmitMessageOptions {
  /** «Не менять файлы»: никакой результат анализа не запускает выполнение. */
  noChanges: boolean;
  /** Кто отвечает в обсуждении. Анализ — Клод; выполнение и проверка — по схеме. */
  discussWith: AgentId;
  /** Схема файлового задания, выбранная явно (ручная схема или роли прежней попытки). */
  scheme?: RoleScheme;
  /** Откуда явная схема: роли прежней попытки этого сообщения («Повторить»). Без поля — ручной выбор. */
  schemeFrom?: 'previous';
  /**
   * «Команда: автоматически» (задача 14): роли назначает этап определения намерения.
   * Без анализа (явное «Внести изменения», ответ кнопкой на уточнение) — схема по умолчанию
   * «Клод делает · Коди проверяет» с этим основанием. Без поля и без scheme — прежняя схема.
   */
  autoTeam?: boolean;
  /** Причина отказа прежней попытки (доработка 14.1): «Повторить» отклонённого задания снова отказывает. */
  refusal?: string;
  /** Явный выбор пользователя вместо анализа. */
  intent?: MessageIntent;
  /** «Попросить исправить» (задача 9.1): версия, замечания к которой исправляются; исходные требования сохраняются. */
  fixOf?: string;
}

export interface TaskView {
  taskId: string;
  conversationId: string;
  state: TaskState;
  message: string | null;
  /** Ответ агента этого задания (обсуждение или выполнение), когда оно отправлено. */
  turnKey: string | null;
  /** Что решено: обсуждение или изменение файлов (null — ещё не определено). */
  intent: MessageIntent | null;
  /** Вопрос уточнения (только при awaiting_clarification). */
  question: string | null;
  /** Показать выбор «Обсудить» / «Внести изменения» (уточнение или сбой анализа). */
  choices: boolean;
  /** Сколько запросов к моделям сделано по этому сообщению (анализ, ответ, выполнение). */
  requests: number;
  /** Подробности для подтверждения (только при awaiting_consent). */
  consent: { project: string; copyDir: string; tools: string[]; executor?: AgentId } | null;
  /** Исполнитель и проверяющий файлового задания (задача 13); нет — прежняя схема или ещё не назначены. */
  roles?: Roles;
  /** Как назначены роли (задача 14). */
  rolesSource?: RolesSource;
  /** Основание назначения — коротко, для подробностей задания. */
  rolesReason?: string | null;
  /** Задание отклонено как недоступное — причина (сохраняется в истории для «Повторить»). */
  unsupported?: string;
  /**
   * Вопрос «Перенести изменения в проект?» (задача 14.4): точная версия и проект. pending — ждёт
   * ответа; unclear — ответ не понят; declined — отказ; expired — больше не действует.
   */
  acceptQuestion?: { versionId: string; project: string; state: 'pending' | 'unclear' | 'declined' | 'expired' } | null;
}

/**
 * auto — предложены анализом; manual — выбраны в настройках; previous — роли прежней
 * попытки этого сообщения; default — схема по умолчанию (задание без анализа);
 * version — роли проверенной версии (исправление замечаний).
 */
/**
 * Может ли агент выполнять файловые задания в этой конфигурации (задача 14.2):
 * supported — подтверждено настройками; unsupported — нет; unknown — проверить не удалось.
 */
export interface ExecSupport {
  state: 'supported' | 'unsupported' | 'unknown';
  reason: string | null;
}
export type ExecSupportMap = Record<AgentId, ExecSupport>;

export type RolesSource = 'auto' | 'manual' | 'previous' | 'default' | 'version';

export type SubmitTaskResult = { ok: true; taskId: string } | { ok: false; reason: string };

/**
 * Проверка версии Коди (задача 9): подготовка review, проверка, итог.
 * not_reviewed — изменения не проверены (ошибка, остановка, невалидный ответ);
 * interrupted — приложение закрылось во время подготовки или проверки.
 */
export type ReviewState = 'preparing' | 'reviewing' | 'no_issues' | 'changes_needed' | 'incomplete' | 'not_reviewed' | 'interrupted';

/**
 * Приёмка версии (задача 10). available — можно принять (после просмотра результата);
 * unavailable — нельзя, reason объясняет; accepted — перенесено, не закоммичено;
 * partial — перенос не завершён, основная папка изменена частично; restore_stopped —
 * восстановление остановлено (например, из-за ручных изменений).
 */
export interface AcceptView {
  status: 'available' | 'unavailable' | 'accepting' | 'accepted' | 'partial' | 'restoring' | 'restore_stopped';
  reason: string | null;
  /** Результат этой версии открыт в этом запуске приложения. */
  viewed: boolean;
  journalId: string | null;
  message: string | null;
  /** Последний частичный перенос был восстановлен. */
  restored: boolean;
  /** Как выполнен перенос: вручную («Принять») или автопилотом (задача 11). */
  /** manual — «Принять» после просмотра; chat — согласие на вопрос в чате (задача 14.4); auto — автопилот. */
  mode: 'manual' | 'chat' | 'auto' | null;
  backupsDir: string;
  files: { path: string; op: 'add' | 'modify' | 'delete'; backup: string | null; done: boolean; restored: boolean }[];
}

/** «Посмотреть результат»: изменения этого задания «до → после», итог Коди, ограничения. */
export interface ResultView {
  versionId: string;
  state: ReviewState;
  summary: string | null;
  findings: ReviewView['findings'];
  limitations: string[];
  project: { name: string; path: string; branch: string | null; baseCommit: string };
  files: { path: string; change: 'added' | 'modified' | 'deleted'; diff: string | null; skipped: string | null }[];
  accept: AcceptView;
}

export interface ReviewFileView {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  sha256: string | null;
  size: number;
}

export interface ReviewView {
  versionId: string;
  conversationId: string;
  taskId: string;
  state: ReviewState;
  message: string | null;
  summary: string | null;
  findings: { file: string; line: number | null; severity: 'blocker' | 'major' | 'minor'; problem: string; suggestion: string }[];
  limitations: string[];
  /** В execution есть более новые изменения: результат относится только к этой версии. */
  stale: boolean;
  attempts: number;
  canRetry: boolean;
  /**
   * Границы задания (задача 9.1): изменения именно этого задания и ранее существовавшие.
   * known=false — запись без состояния до задания: границы неизвестны.
   */
  scope: {
    known: boolean;
    task: { path: string; change: 'added' | 'modified' | 'deleted'; prior: boolean }[];
    prior: { path: string; status: 'added' | 'modified' | 'deleted'; changedInTask: boolean }[];
  };
  /** Версия, замечания к которой исправлялись этим заданием. */
  fixOf: string | null;
  /** Кто выполнил и кто проверяет (задача 13); у старых записей — прежняя схема. */
  roles: Roles;
  /** Приёмка и перенос в основную папку (задача 10). */
  accept: AcceptView;
  details: {
    baseCommit: string;
    fingerprint: string;
    createdAt: string;
    checkedAt: string | null;
    omitted: string[];
    reviewDir: string | null;
    snapshotDir: string;
    files: ReviewFileView[];
  };
}

/** Изменение файла в копии execution. diff — текст (показывается только как текст, без разметки). */
export interface FileChange {
  path: string;
  status: 'modified' | 'added' | 'deleted';
  kind: 'text' | 'binary' | 'too_large' | 'unreadable' | 'not_shown';
  diff: string | null;
}

export interface ChangeSet {
  dir: string;
  baseCommit: string;
  files: FileChange[];
  truncated: boolean;
  error: string | null;
  /** Предупреждение проверок Dashboard (например, изменилась основная папка или review). */
  warning: string | null;
}

/** Последний запуск задания в копии execution (журнал хранится локально). */
export interface LastRunView {
  state: 'running' | 'completed' | 'failed' | 'stopped' | 'interrupted';
  startedAt: string;
  finishedAt: string | null;
  task: string;
  changes: number | null;
  note: string | null;
  /** Исполнитель запуска (задача 13); у старых записей — Клод. */
  agent: AgentId;
}



export type SendResult = { ok: true; turnKey: string } | { ok: false; reason: string };

export const CONVERSATION_ID_PATTERN = /^conv-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MAX_MESSAGE_LENGTH = 20_000;
export const ACTIVE_TURN_STATES: readonly AgentTurnState[] = ['connecting', 'streaming', 'stopping', 'stop_unconfirmed'];

export type ExecutorChoice = 'together' | 'kodi' | 'klod';

export type RunState =
  | 'starting'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'stop_unconfirmed'
  | 'completed'
  | 'failed';

export type ProcessRole = 'executor' | 'child' | 'descendant';

export type RunEvent =
  | { kind: 'state'; runId: string; at: string; state: RunState; message: string; remainingPids?: number[] }
  | { kind: 'progress'; runId: string; at: string; step: number; total: number; message: string }
  | { kind: 'process'; runId: string; at: string; pid: number; role: ProcessRole }
  | { kind: 'info'; runId: string; at: string; message: string; workDir?: string };

export type StartResult = { ok: true; runId: string } | { ok: false; reason: string };

/** Состояние Git выбранной папки (только чтение). */
export type GitInfo =
  /** changes — достоверно найденные изменения; unverified — что не проверено (например, файлы с фильтрами Git), null — проверено всё. */
  | { state: 'repo'; toplevel: string; branch: string | null; detachedAt: string | null; unborn: boolean; changes: number; unverified: string | null }
  | { state: 'not_repo' | 'no_git' | 'error'; message: string };

/** Назначение рабочей копии: выполнение — для Клода, проверка — для Коди. */
export type CopyRole = 'execution' | 'review';

export interface WorktreeCopyView {
  role: CopyRole;
  path: string;
  branch: string;
  /** ok — копия есть и на своей ветке; not_created/branch_only — можно доделать; остальное — нужно разобраться вручную. */
  state: 'ok' | 'not_created' | 'branch_only' | 'missing' | 'not_registered' | 'wrong_branch' | 'error';
  detail: string;
  head: string | null;
}

/** Рабочие копии (worktree) выбранного Git-проекта. Это отдельные папки, а не изоляция файлов. */
export type WorktreesView =
  | { kind: 'unavailable'; reason: string; baseBranch: string | null; baseCommit: string | null }
  | { kind: 'ready_to_prepare'; baseBranch: string; baseCommit: string }
  | {
    kind: 'pair'; complete: boolean; baseBranch: string; baseCommit: string; createdAt: string;
    copies: WorktreeCopyView[]; note: string | null; canContinue: boolean; continueBlocked: string | null;
    lastRun: LastRunView | null;
  };

/** Выбранная папка проекта. Агенты в ней не работают. */
export type ProjectView =
  | { selected: false; notice: string | null }
  | { selected: true; path: string; name: string; available: true; git: GitInfo; worktrees: WorktreesView | null; notice: string | null }
  | { selected: true; path: string; name: string; available: false; reason: string; notice: string | null };

/** Разговор в истории (задача 12): метаданные без сообщений. */
export interface ConversationSummary {
  id: string;
  title: string;
  projectPath: string | null;
  createdAt: string;
  updatedAt: string;
  noChanges: boolean;
}

export interface HistoryList {
  conversations: ConversationSummary[];
  /** Последний открытый разговор выбранного проекта. */
  lastOpened: string | null;
  /** Уведомления о повреждённых записях (без текстов сообщений). */
  notices: string[];
  /** Папка хранилища — для подробностей. */
  storeDir: string;
}

export interface HistoryLoad {
  /** Элементы чата, сверенные с журналами версий, выполнения и переноса. */
  items: unknown[];
  notices: string[];
  file: string;
}

/** Автопилот выбранного проекта (задача 11). */
export interface AutopilotView {
  /** Имя выбранного проекта; null — проект не выбран. */
  project: string | null;
  /** Включён и действует для этого проекта и объёма прав. */
  enabled: boolean;
  /** Есть действительное разрешение (повторное включение — без подтверждения). */
  granted: boolean;
  /** Почему автопилот недоступен (повреждённая настройка и т. п.); null — доступен. */
  problem: string | null;
}

export type AutopilotResult = { ok: true; view: AutopilotView } | { ok: false; needsConfirm: boolean; reason: string };

export type ChooseProjectResult =
  | { ok: true; project: ProjectView }
  | { ok: false; canceled: true }
  | { ok: false; canceled: false; reason: string };

export interface RouteGuardView {
  expectedIp: string | null;
  state: 'off' | 'unchecked' | 'checking' | 'verified' | 'blocked';
  reason: string | null;
}

export interface DashboardApi {
  getRouteGuard(): Promise<RouteGuardView>;
  configureRouteGuard(expectedIp: string | null): Promise<RouteGuardView>;
  checkRouteGuard(): Promise<RouteGuardView>;
  onRouteGuard(listener: (view: RouteGuardView) => void): () => void;
  getAgents(): Promise<AgentStatus[]>;
  /** Кто может выполнять файловые задания в этой конфигурации (задача 14.2). */
  getExecSupport(): Promise<ExecSupportMap>;
  startControlCheck(): Promise<StartResult>;
  stopRun(runId: string): Promise<void>;
  onRunEvent(listener: (event: RunEvent) => void): () => void;
  checkAgent(agent: AgentId): Promise<AgentStatus>;
  stopAgentTurn(conversationId: string): Promise<void>;
  onAgentEvent(listener: (event: AgentEvent) => void): () => void;
  getProject(): Promise<ProjectView>;
  /** Системное окно выбора папки открывает главный процесс; интерфейс путь не передаёт. */
  chooseProject(): Promise<ChooseProjectResult>;
  /** Сообщение в едином поле: анализ, уточнение, обсуждение или подготовка и выполнение — одним заданием. */
  submitMessage(conversationId: string, text: string, options: SubmitMessageOptions): Promise<SubmitTaskResult>;
  /** Ответ на уточнение кнопкой: обсудить или внести изменения. */
  respondClarification(taskId: string, choice: MessageIntent, noChanges: boolean): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Ответ на первое подтверждение для проекта. */
  respondTaskConsent(taskId: string, accept: boolean): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** «Посмотреть результат» версии (задача 10); открытие — условие «Принять». */
  getResult(conversationId: string, versionId: string): Promise<ResultView | null>;
  /** «Принять»: перенос изменений задания в основную папку (после подтверждения в окне). */
  acceptVersion(conversationId: string, versionId: string): Promise<SubmitTaskResult>;
  /** Восстановление основной папки после частичного переноса. */
  restoreAcceptance(conversationId: string, versionId: string): Promise<SubmitTaskResult>;
  /** История разговоров (задача 12): список выбранного проекта — без сообщений. */
  historyList(): Promise<HistoryList>;
  /** Сообщения разговора — при открытии; сверены с журналами; ничего не запускают. */
  historyLoad(conversationId: string): Promise<HistoryLoad | null>;
  /** Создать или обновить разговор (название, «Не менять файлы»; привязать к выбранному проекту). */
  historySaveMeta(conversationId: string, patch: { title?: string; noChanges?: boolean; bindProject?: boolean }): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Сохранить снимок элемента чата. */
  historySaveItem(conversationId: string, item: unknown): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Отметить разговор последним открытым. */
  historyOpen(conversationId: string): Promise<void>;
  /** Автопилот выбранного проекта. */
  getAutopilot(): Promise<AutopilotView>;
  /** Включить (первый раз — после подтверждения в окне: confirmed) или выключить автопилот. */
  setAutopilot(enabled: boolean, confirmed: boolean): Promise<AutopilotResult>;
  /** Явный повтор проверки Коди сохранённой версии (без повторного выполнения). */
  retryReview(conversationId: string, versionId: string): Promise<SubmitTaskResult>;
  /** Ссылка из ответа агента — во внешнем браузере; только http/https (проверяет главный процесс). */
  openLink(url: string): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Скопировать текст (блок кода из ответа) в буфер обмена. */
  copyText(text: string): Promise<{ ok: true }>;
}

export const TASK_ID_PATTERN = /^task-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export const TERMINAL_STATES: readonly RunState[] = ['stopped', 'completed', 'failed'];

export const RUN_ID_PATTERN = /^run-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
