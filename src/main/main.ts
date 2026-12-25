import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, powerMonitor, session, shell, type IpcMainInvokeEvent } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import fs from 'node:fs';
import { checkExternalUrl } from '../shared/links.js';
import { CONVERSATION_ID_PATTERN, MAX_MESSAGE_LENGTH, RUN_ID_PATTERN, TASK_ID_PATTERN, type AgentEvent, type RunEvent, type SubmitMessageOptions } from '../shared/types.js';
import { RouteGuard } from './agents/routeGuard.js';
import { ClaudeAgent, type ClaudeLaunch } from './agents/claude/claudeAgent.js';
import { CodexAgent, type CodexLaunch } from './agents/codex/codexAgent.js';
import type { JobFault } from './controller/jobHost.js';
import { systemProcessOps, type ProcessOps } from './controller/processTree.js';
import { RunController } from './controller/runController.js';
import { HistoryStore, type HistoryItem } from './history/historyStore.js';
import { contextEntries, reconcile } from './history/reconcile.js';
import { ProjectService } from './project/project.js';
import { gitRunner } from './project/git.js';
import { JobGitRunner, locateGit } from './project/gitJob.js';
import { SettingsStore } from './project/settings.js';
import { PairStore, WorktreeService } from './project/worktrees.js';
import { ExecutionService, RunStore } from './project/execution.js';
import { ConsentStore, IntentAnalyzer, TaskFlow } from './project/taskFlow.js';
import { ClaudeReviewer, CodeReviewer, ReviewService, ReviewStore } from './project/review.js';
import { AcceptJournal, AcceptService, MainLedger } from './project/accept.js';
import { AutopilotStore } from './project/autopilot.js';
import type { AutopilotView, TaskView } from '../shared/types.js';
import { REVIEW_INSTRUCTIONS, REVIEW_SCHEMA, reviewInstructions } from './agents/codex/reviewPolicy.js';
import { KODI_EXEC_UNSUPPORTED } from './agents/codex/execPolicy.js';
import type { ExecSupportMap } from '../shared/types.js';

const distDir = path.resolve(__dirname, '..');
const rendererDir = path.join(distDir, 'renderer');
const indexHtml = path.join(rendererDir, 'index.html');
const rendererUrl = pathToFileURL(indexHtml).href;
const rendererDirUrl = pathToFileURL(rendererDir + path.sep).href;

// Искусственные сбои для сквозных тестов. Действуют только в неупакованной
// сборке и задаются переменными окружения главного процесса, не из окна.
function testOverrides(): { processOps?: ProcessOps; jobFaults?: () => JobFault[]; confirmTimeoutMs?: number } {
  if (app.isPackaged) return {};
  const faults = (process.env.DASHBOARD_TEST_FAULTS ?? '').split(',');
  const ms = Number(process.env.DASHBOARD_TEST_CONFIRM_MS);
  const out: { processOps?: ProcessOps; jobFaults?: () => JobFault[]; confirmTimeoutMs?: number } = {};
  const jobFaults: JobFault[] = [];
  if (faults.includes('no-kill')) {
    // Windows: помощник не вызывает TerminateJobObject; вне Windows — не завершаются процессы.
    jobFaults.push('no-terminate');
    out.processOps = { snapshot: () => systemProcessOps.snapshot(), killOwnChild: () => undefined, kill: async () => undefined };
  }
  if (faults.includes('deny-assign')) jobFaults.push('deny-assign');
  if (jobFaults.length) out.jobFaults = () => jobFaults;
  if (Number.isInteger(ms) && ms >= 500 && ms <= 60_000) out.confirmTimeoutMs = ms;
  return out;
}

// Тестовый сервер вместо настоящего Codex — только в неупакованной сборке и
// только по переменной окружения главного процесса (сквозные тесты без расхода лимитов).
function testCodexLaunch(): (() => CodexLaunch | null) | undefined {
  const fake = process.env.DASHBOARD_TEST_CODEX_FAKE;
  if (app.isPackaged || !fake) return undefined;
  if (!path.isAbsolute(fake) || !fs.existsSync(fake)) return () => null;
  return () => ({ command: process.execPath, prefixArgs: [fake] });
}

// Заменитель Claude Code для сквозных тестов — так же только вне упакованной сборки.
function testClaudeLaunch(): (() => ClaudeLaunch | null) | undefined {
  const fake = process.env.DASHBOARD_TEST_CLAUDE_FAKE;
  if (app.isPackaged || !fake) return undefined;
  if (!path.isAbsolute(fake) || !fs.existsSync(fake)) return () => null;
  return () => ({ command: process.execPath, prefixArgs: [fake] });
}

// Сквозные тесты держат настройки в своей временной папке, а не в настройках пользователя.
if (!app.isPackaged && process.env.DASHBOARD_TEST_USER_DATA && path.isAbsolute(process.env.DASHBOARD_TEST_USER_DATA)) {
  app.setPath('userData', process.env.DASHBOARD_TEST_USER_DATA);
}
// Выбранная папка проекта хранится в локальных настройках приложения (%APPDATA%\dashboard\settings.json).
// Рабочие копии — в локальной (не перемещаемой) папке данных Dashboard, вне выбранного проекта.
// В сквозных тестах — внутри их временной папки настроек.
const worktreeDir = !app.isPackaged && process.env.DASHBOARD_TEST_USER_DATA
  ? path.join(app.getPath('userData'), 'wt')
  : path.join(process.env.LOCALAPPDATA ?? app.getPath('userData'), 'dashboard', 'wt');
const worktreeDelay = Number(process.env.DASHBOARD_TEST_WORKTREE_DELAY_MS);
const pairStore = new PairStore(app.getPath('userData'));
const worktreeGit = new JobGitRunner({ gitPath: locateGit(), cwd: (fs.mkdirSync(worktreeDir, { recursive: true }), worktreeDir) });
// Режим выполнения Клода в копии execution (задача 8.3); журнал запусков — локально.
const execution = new ExecutionService({
  // Свой запуск Git: проверки режима выполнения не выдаются за подготовку копий.
  pairs: pairStore, runs: new RunStore(app.getPath('userData')), git: new JobGitRunner({ gitPath: locateGit(), cwd: worktreeDir }), dataDir: worktreeDir,
  currentProject: () => project.path
});
const worktrees = new WorktreeService({
  lastRun: (repo) => execution.lastRun(repo),
  store: pairStore,
  dataDir: worktreeDir,
  git: worktreeGit,
  read: gitRunner(),
  // Только для сквозных тестов: пауза перед второй копией, чтобы проверить запреты и закрытие во время подготовки.
  ...(!app.isPackaged && Number.isInteger(worktreeDelay) && worktreeDelay > 0 && worktreeDelay <= 60_000
    ? { beforeCopy: (role) => (role === 'review' ? new Promise<void>((r) => setTimeout(r, worktreeDelay)) : Promise.resolve()) }
    : {})
});
const project = new ProjectService(new SettingsStore(app.getPath('userData')), gitRunner(), worktrees);
const PREPARING = 'Идёт подготовка рабочих копий. Дождитесь её окончания.';

const routeGuard = new RouteGuard(app.getPath('userData'), (view) => {
  if (win && !win.isDestroyed()) win.webContents.send('dashboard:route-guard', view);
});
const checkRoute = () => routeGuard.requireRoute();

const claude = new ClaudeAgent({ checkRoute, launch: testClaudeLaunch() });
// Отдельный экземпляр Клода для режима выполнения: свои сессии, своя политика разрешений.
const claudeExec = new ClaudeAgent({
  checkRoute, launch: testClaudeLaunch(),
  execution: {
    preflight: (conversationId, turnKey, task) => execution.preflight(conversationId, turnKey, task),
    finished: (conversationId, turnKey, state) => execution.finished(conversationId, turnKey, state)
  }
});
const EXEC_ACTIVE = 'Идёт выполнение задачи по проекту. Дождитесь окончания или нажмите «Стоп».';
// Анализ намерения (задача 8.5): отдельный экземпляр Клода, только структурированный ответ, без инструментов.
const analyzer = new IntentAnalyzer((hooks) => new ClaudeAgent({ checkRoute, launch: testClaudeLaunch(), analysis: hooks }));
const codexConfirmMs = Number(process.env.DASHBOARD_TEST_CODEX_CONFIRM_MS);
const codexConfirm = !app.isPackaged && Number.isInteger(codexConfirmMs) && codexConfirmMs >= 500 && codexConfirmMs <= 60_000 ? { interruptConfirmMs: codexConfirmMs } : {};
const codex = new CodexAgent({ checkRoute, launch: testCodexLaunch(), ...codexConfirm });
// Выполнение заданий Коди (задача 13): отдельный экземпляр — свой процесс на каждое задание,
// песочница «только чтение», каждое изменение файла одобряет Dashboard до записи.
const codexExec = new CodexAgent({
  checkRoute, launch: testCodexLaunch(), ...codexConfirm,
  execution: {
    preflight: (conversationId, turnKey, task) => execution.preflight(conversationId, turnKey, task, 'kodi'),
    finished: (conversationId, turnKey, state) => execution.finished(conversationId, turnKey, state),
    files: (conversationId) => execution.projectFiles(conversationId)
  }
});
// Проверка изменений Клода агентом Коди (задача 9): отдельный экземпляр Codex «только текст»
// со схемой ответа, свой запуск Git (только чтение копий) и локальный журнал версий.
const reviewer = new CodeReviewer(new CodexAgent({ checkRoute, launch: testCodexLaunch(), review: { developerInstructions: REVIEW_INSTRUCTIONS, outputSchema: REVIEW_SCHEMA } }));
// Проверка изменений Коди Клодом (задача 13): отдельный экземпляр Claude Code без файловых
// инструментов и команд, только структурированный ответ по схеме проверки.
const claudeReviewer = new ClaudeReviewer((hooks) => new ClaudeAgent({
  checkRoute, launch: testClaudeLaunch(), analysis: hooks,
  structured: { systemPrompt: reviewInstructions('klod', 'kodi'), schema: JSON.stringify(REVIEW_SCHEMA), label: 'проверки' }
}));
const reviewStore = new ReviewStore(app.getPath('userData'));
// Приёмка (задача 10): перенос изменений задания из проверенного снимка в основную папку по нажатию пользователя.
const acceptFailAt = Number(process.env.DASHBOARD_TEST_ACCEPT_FAIL_AT);
const accept = new AcceptService({
  store: reviewStore, journal: new AcceptJournal(app.getPath('userData')), pairs: pairStore, dataDir: worktreeDir,
  git: new JobGitRunner({ gitPath: locateGit(), cwd: worktreeDir }), currentProject: () => project.path,
  ledger: new MainLedger(app.getPath('userData')),
  // Только для сквозных тестов: сбой записи на N-м файле (частичный перенос и восстановление).
  ...(!app.isPackaged && Number.isInteger(acceptFailAt) && acceptFailAt > 0
    ? (() => {
      let n = 0;
      return { beforeWrite: async () => { if (++n === acceptFailAt) throw new Error('тестовый сбой записи'); } };
    })()
    : {})
});
const review = new ReviewService({
  store: reviewStore, pairs: pairStore, reviewer, reviewers: { kodi: reviewer, klod: claudeReviewer }, dataDir: worktreeDir,
  git: new JobGitRunner({ gitPath: locateGit(), cwd: worktreeDir }),
  acceptView: (v) => accept.view(v)
});
accept.on('changed', (versionId) => review.refresh(versionId));
// Сообщение в едином поле — одно задание (задачи 8.4–9): анализ, уточнение, обсуждение или подготовка, выполнение и проверка.
// История разговоров (задача 12): локально в папке данных приложения, не в проекте и не в Git.
const history = new HistoryStore(app.getPath('userData'));
// Автопилот (задача 11): разрешение проекта — локально, по идентичности проекта и объёму прав.
const autopilot = new AutopilotStore(app.getPath('userData'));
// Возможности выполнения (задача 14.2): Клод — подтверждается ограничениями Claude Code при
// каждом запуске; Коди — не поддерживается в этой конфигурации (KODI_EXEC_UNSUPPORTED).
// Только для сквозных тестов с заменителем Codex (неупакованная сборка) — можно включить.
const kodiExecForTests = !app.isPackaged && process.env.DASHBOARD_TEST_KODI_EXEC === 'supported';
const execSupport = (): ExecSupportMap => ({
  klod: { state: 'supported', reason: null },
  kodi: kodiExecForTests ? { state: 'supported', reason: null } : { state: 'unsupported', reason: KODI_EXEC_UNSUPPORTED }
});
const flow = new TaskFlow({
  execSupport,
  review, accept, autopilot,
  currentProject: () => project.path,
  worktrees, pairs: pairStore, execution, exec: claudeExec, execKodi: codexExec, discuss: { klod: claude, kodi: codex }, analyzer,
  consent: new ConsentStore(app.getPath('userData')),
  read: gitRunner(), worktreeDir,
  // Последний сохранённый вид задания — чтобы после перезапуска задать новый вопрос о переносе в его строке.
  savedTaskView: (conversationId, taskId) => {
    const items = history.load(conversationId)?.items ?? [];
    const it = [...items].reverse().find((x) => x.type === 'task' && x.taskId === taskId);
    const v = it?.view as TaskView | undefined;
    return v && typeof v === 'object' && v.taskId === taskId && v.conversationId === conversationId ? v : null;
  },
  blocked: () => {
    if (codex.hasActiveTurn() || claude.hasActiveTurn() || claudeExec.hasActiveTurn() || codexExec.hasActiveTurn() || analyzer.agent.hasActiveTurn() || reviewer.agent.hasActiveTurn() || claudeReviewer.agent.hasActiveTurn()) return 'Агент ещё отвечает на предыдущее сообщение. Дождитесь окончания или нажмите «Стоп».';
    if (controller.isBusy()) return 'Идёт проверка управления. Дождитесь её окончания или остановите её.';
    if (choosing) return 'Открыто окно выбора папки.';
    return null;
  }
});
// Подготовка подключения тоже считается занятостью: закрытие должно её дождаться.
const isBusy = () => controller.isBusy() || codex.isBusy() || claude.isBusy() || claudeExec.isBusy() || codexExec.isBusy() || analyzer.agent.isBusy() || execution.isBusy() || worktrees.isBusy() || flow.isBusy() || review.isBusy() || accept.isBusy();
const controller = new RunController({
  nodeExecPath: process.execPath,
  nodeEnv: { ELECTRON_RUN_AS_NODE: '1' },
  executorScript: path.join(distDir, 'executor', 'testExecutor.js'),
  childScript: path.join(distDir, 'executor', 'testChild.js'),
  ...testOverrides()
});

let win: BrowserWindow | null = null;

function createWindow(): void {
  win = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 520,
    backgroundColor: '#161618',
    title: 'Дашборд',
    show: false,
    webPreferences: {
      preload: path.join(distDir, 'preload', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
      spellcheck: false
    }
  });
  win.once('ready-to-show', () => win?.show());
  // Пока есть что останавливать, окно не закрывается: сначала проверка завершения.
  win.on('close', (e) => {
    if (exitAllowed || !isBusy()) return;
    e.preventDefault();
    requestExit();
  });
  win.on('closed', () => {
    win = null;
  });
  void win.loadFile(indexHtml);
}

function assertTrustedSender(e: IpcMainInvokeEvent): void {
  const url = e.senderFrame?.url.split('#')[0];
  if (url !== rendererUrl) throw new Error('Запрос не из окна приложения');
}

function assertNoArgs(args: unknown[]): void {
  if (args.length !== 0) throw new Error('Лишние параметры');
}

/**
 * Почему сейчас нельзя сменить проект; null — можно. Смена запрещена, пока
 * отвечает агент (в том числе пока его остановка не подтверждена) или идёт
 * проверка управления.
 */
function projectSwitchBlocked(): string | null {
  if (codex.hasActiveTurn()) return 'Сейчас отвечает Коди. Дождитесь ответа или остановите его — тогда можно сменить проект.';
  if (claude.hasActiveTurn()) return 'Сейчас отвечает Клод. Дождитесь ответа или остановите его — тогда можно сменить проект.';
  if (flow.isBusy()) return 'Идёт обработка сообщения или задача по проекту. Дождитесь окончания или нажмите «Стоп».';
  if (worktrees.isBusy()) return PREPARING;
  if (claudeExec.hasActiveTurn() || codexExec.hasActiveTurn()) return EXEC_ACTIVE;
  if (controller.isBusy()) return 'Идёт проверка управления. Дождитесь её окончания или остановите её — тогда можно сменить проект.';
  return null;
}

/**
 * Папка из системного окна Windows. В сквозных тестах (только неупакованная
 * сборка) окно заменяет файл: его содержимое — выбранный путь, пустой файл — отмена.
 */
async function pickFolder(): Promise<string | null> {
  const testPick = process.env.DASHBOARD_TEST_PICK_FILE;
  if (!app.isPackaged && testPick && path.isAbsolute(testPick)) {
    const v = fs.readFileSync(testPick, 'utf8').trim();
    return v.length ? v : null;
  }
  const opts: Electron.OpenDialogOptions = { title: 'Выберите папку проекта', properties: ['openDirectory', 'dontAddToRecent'] };
  const r = win && !win.isDestroyed() ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
  return r.canceled || r.filePaths.length === 0 ? null : r.filePaths[0]!;
}

let choosing = false;

/** Наибольший текст для «Копировать» (блок кода из ответа). */
const MAX_COPY_LENGTH = 1_000_000;

/**
 * Ссылка из ответа агента — во внешнем браузере, только http/https, только по
 * нажатию пользователя. Окно приложения никуда не переходит. В сквозных тестах
 * (только неупакованная сборка) вместо браузера адрес записывается в файл.
 */
async function openLink(raw: unknown): Promise<{ ok: true } | { ok: false; reason: string }> {
  const c = checkExternalUrl(raw);
  if (!c.ok) return c;
  const testLog = process.env.DASHBOARD_TEST_LINK_LOG;
  if (!app.isPackaged && testLog && path.isAbsolute(testLog)) {
    fs.appendFileSync(testLog, c.href + '\n');
    return { ok: true };
  }
  try {
    await shell.openExternal(c.href, { activate: true });
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `Не удалось открыть ссылку: ${(err as Error).message}` };
  }
}

function registerIpc(): void {
  ipcMain.handle('dashboard:get-route-guard', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    assertNoArgs(args);
    return routeGuard.getView();
  });
  ipcMain.handle('dashboard:configure-route-guard', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    const [ip] = args;
    if (args.length !== 1 || (ip !== null && typeof ip !== 'string')) throw new Error('Недопустимый IPv4');
    return routeGuard.configure(ip);
  });
  ipcMain.handle('dashboard:check-route-guard', async (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    assertNoArgs(args);
    await routeGuard.requireRoute()?.catch(() => undefined);
    return routeGuard.getView();
  });
  // Задача по выбранному проекту: путь из окна не принимается, только разговор и текст.
  // Сообщение из единого поля: путь не принимается — только разговор, текст и настройки разговора.
  ipcMain.handle('dashboard:submit-message', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    const [conversationId, text, options] = args;
    if (args.length !== 3 || typeof conversationId !== 'string' || !CONVERSATION_ID_PATTERN.test(conversationId)) throw new Error('Недопустимый разговор');
    if (typeof text !== 'string' || text.trim().length === 0 || text.length > MAX_MESSAGE_LENGTH) throw new Error('Недопустимый текст сообщения');
    const o = options as Partial<SubmitMessageOptions> | null;
    if (typeof o !== 'object' || o === null || Object.keys(o).some((k) => !['noChanges', 'discussWith', 'intent', 'fixOf', 'scheme', 'schemeFrom', 'autoTeam', 'refusal'].includes(k))) throw new Error('Недопустимые настройки');
    if (o.refusal !== undefined && (typeof o.refusal !== 'string' || !o.refusal.trim() || o.refusal.length > 200)) throw new Error('Недопустимые настройки');
    if (o.scheme !== undefined && o.scheme !== 'klod-kodi' && o.scheme !== 'kodi-klod') throw new Error('Недопустимые настройки');
    if (o.schemeFrom !== undefined && (o.schemeFrom !== 'previous' || o.scheme === undefined)) throw new Error('Недопустимые настройки');
    if (o.autoTeam !== undefined && typeof o.autoTeam !== 'boolean') throw new Error('Недопустимые настройки');
    if (typeof o.noChanges !== 'boolean' || (o.discussWith !== 'kodi' && o.discussWith !== 'klod')) throw new Error('Недопустимые настройки');
    if (o.intent !== undefined && o.intent !== 'discuss' && o.intent !== 'change') throw new Error('Недопустимые настройки');
    if (o.fixOf !== undefined && (typeof o.fixOf !== 'string' || !/^ver-[0-9a-f-]{36}$/.test(o.fixOf))) throw new Error('Недопустимые настройки');
    if (worktrees.isBusy()) return { ok: false, reason: PREPARING };
    return flow.submit(conversationId, text, { noChanges: o.noChanges, discussWith: o.discussWith, ...(o.intent ? { intent: o.intent } : {}), ...(o.fixOf ? { fixOf: o.fixOf } : {}), ...(o.scheme ? { scheme: o.scheme } : {}), ...(o.schemeFrom ? { schemeFrom: o.schemeFrom } : {}), ...(o.autoTeam ? { autoTeam: true } : {}), ...(o.refusal ? { refusal: o.refusal } : {}) });
  });
  ipcMain.handle('dashboard:respond-clarification', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    const [taskId, choice, noChanges] = args;
    if (args.length !== 3 || typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId) || (choice !== 'discuss' && choice !== 'change') || typeof noChanges !== 'boolean') {
      throw new Error('Недопустимые параметры');
    }
    return flow.respondClarification(taskId, choice, noChanges);
  });
  // Ответы агентов (задача 8.6): ссылка по нажатию и копирование блока кода.
  ipcMain.handle('dashboard:open-link', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    if (args.length !== 1) throw new Error('Недопустимые параметры');
    return openLink(args[0]);
  });
  ipcMain.handle('dashboard:copy-text', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    const [text] = args;
    if (args.length !== 1 || typeof text !== 'string' || text.length > MAX_COPY_LENGTH) throw new Error('Недопустимые параметры');
    clipboard.writeText(text);
    return { ok: true };
  });
  // Приёмка (задача 10): просмотр результата, перенос по подтверждению пользователя, восстановление.
  const versionArgs = (args: unknown[]): [string, string] => {
    const [conversationId, versionId] = args;
    if (args.length !== 2 || typeof conversationId !== 'string' || !CONVERSATION_ID_PATTERN.test(conversationId)) throw new Error('Недопустимый разговор');
    if (typeof versionId !== 'string' || !/^ver-[0-9a-f-]{36}$/.test(versionId)) throw new Error('Недопустимая версия');
    return [conversationId, versionId];
  };
  ipcMain.handle('dashboard:get-result', async (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    const [conversationId, versionId] = versionArgs(args);
    const info = review.versionInfo(versionId);
    if (!info || info.conversationId !== conversationId) return null;
    return accept.result(versionId);
  });
  ipcMain.handle('dashboard:accept-version', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    const [conversationId, versionId] = versionArgs(args);
    if (worktrees.isBusy()) return { ok: false, reason: PREPARING };
    return flow.acceptVersion(conversationId, versionId);
  });
  ipcMain.handle('dashboard:restore-acceptance', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    const [conversationId, versionId] = versionArgs(args);
    if (worktrees.isBusy()) return { ok: false, reason: PREPARING };
    return flow.restoreAcceptance(conversationId, versionId);
  });
  // История разговоров (задача 12). Путь проекта окно не передаёт: разговор привязывается к выбранному проекту.
  const HISTORY_TYPES = new Set(['user', 'task', 'agent', 'changes', 'review', 'error']);
  const convArg = (v: unknown): string => {
    if (typeof v !== 'string' || !CONVERSATION_ID_PATTERN.test(v)) throw new Error('Недопустимый разговор');
    return v;
  };
  ipcMain.handle('dashboard:history-list', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    assertNoArgs(args);
    return { ...history.list(project.path), notices: history.notices, storeDir: history.dir };
  });
  ipcMain.handle('dashboard:history-load', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    if (args.length !== 1) throw new Error('Недопустимые параметры');
    const id = convArg(args[0]);
    const loaded = history.load(id);
    if (!loaded) return null;
    // Состояния — по журналам; незавершённое — «прервано»; ничего не возобновляется.
    const items = reconcile(loaded.items, {
      reviewView: (versionId) => review.viewById(versionId),
      runState: (turnKey) => execution.runState(turnKey),
      acceptedForTask: (taskId) => accept.acceptedForTask(taskId)
    });
    flow.seedHistory(id, contextEntries(items));
    return { items, notices: loaded.notices, file: history.fileOf(id) };
  });
  ipcMain.handle('dashboard:history-save-meta', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    if (args.length !== 2) throw new Error('Недопустимые параметры');
    const id = convArg(args[0]);
    const p = args[1] as { title?: unknown; noChanges?: unknown; bindProject?: unknown } | null;
    if (typeof p !== 'object' || p === null || Object.keys(p).some((k) => !['title', 'noChanges', 'bindProject'].includes(k))) throw new Error('Недопустимые параметры');
    if (p.title !== undefined && (typeof p.title !== 'string' || p.title.length > 200)) throw new Error('Недопустимое название');
    if (p.noChanges !== undefined && typeof p.noChanges !== 'boolean') throw new Error('Недопустимые параметры');
    if (p.bindProject !== undefined && typeof p.bindProject !== 'boolean') throw new Error('Недопустимые параметры');
    const prev = history.meta(id);
    try {
      history.saveMeta(id, {
        ...(p.title !== undefined ? { title: p.title as string } : {}),
        ...(p.noChanges !== undefined ? { noChanges: p.noChanges as boolean } : {}),
        // Новый разговор — в выбранном проекте; привязка разговора без проекта — к выбранному.
        ...(!prev || (p.bindProject && prev.projectPath === null) ? { projectPath: project.path } : {})
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  });
  ipcMain.handle('dashboard:history-save-item', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    if (args.length !== 2) throw new Error('Недопустимые параметры');
    const id = convArg(args[0]);
    const item = args[1] as HistoryItem | null;
    if (typeof item !== 'object' || item === null || typeof item.id !== 'number' || typeof item.type !== 'string' || !HISTORY_TYPES.has(item.type)) throw new Error('Недопустимый элемент');
    try {
      history.saveItem(id, item);
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: (err as Error).message };
    }
  });
  ipcMain.handle('dashboard:history-open', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    if (args.length !== 1) throw new Error('Недопустимые параметры');
    const id = convArg(args[0]);
    const meta = history.meta(id);
    if (meta) history.setLastOpened(meta.projectPath, id);
  });
  // Автопилот выбранного проекта (задача 11).
  const autopilotView = async (): Promise<AutopilotView> => {
    const repo = project.path;
    if (!repo) return { project: null, enabled: false, granted: false, problem: null };
    const name = path.basename(repo);
    if (autopilot.broken) return { project: name, enabled: false, granted: false, problem: 'Настройка автопилота повреждена — автопилот выключен.' };
    const id = await accept.identityOf(repo);
    if ('error' in id) return { project: name, enabled: false, granted: false, problem: `Проект не подтверждён: ${id.error}.` };
    return { project: name, enabled: autopilot.active(repo, id) !== null, granted: autopilot.valid(repo, id), problem: null };
  };
  ipcMain.handle('dashboard:get-autopilot', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    assertNoArgs(args);
    return autopilotView();
  });
  ipcMain.handle('dashboard:set-autopilot', async (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    const [enabled, confirmed] = args;
    if (args.length !== 2 || typeof enabled !== 'boolean' || typeof confirmed !== 'boolean') throw new Error('Недопустимые параметры');
    const repo = project.path;
    if (!repo) return { ok: false, needsConfirm: false, reason: 'Проект не выбран.' };
    if (!enabled) {
      if (!autopilot.setEnabled(repo, false)) return { ok: false, needsConfirm: false, reason: 'Настройка автопилота повреждена.' };
      return { ok: true, view: await autopilotView() };
    }
    if (autopilot.broken) return { ok: false, needsConfirm: false, reason: 'Настройка автопилота повреждена — молча не включается.' };
    const id = await accept.identityOf(repo);
    if ('error' in id) return { ok: false, needsConfirm: false, reason: `Проект не подтверждён: ${id.error}.` };
    // Действительное разрешение для этой идентичности и прав — без нового подтверждения; иначе — только после него.
    if (autopilot.valid(repo, id)) autopilot.setEnabled(repo, true);
    else if (!confirmed) return { ok: false, needsConfirm: true, reason: 'Нужно подтверждение включения автопилота.' };
    else autopilot.grant(repo, id);
    return { ok: true, view: await autopilotView() };
  });
  // Явный повтор проверки Коди сохранённой версии (задача 9): без повторного выполнения.
  ipcMain.handle('dashboard:retry-review', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    const [conversationId, versionId] = args;
    if (args.length !== 2 || typeof conversationId !== 'string' || !CONVERSATION_ID_PATTERN.test(conversationId)) throw new Error('Недопустимый разговор');
    if (typeof versionId !== 'string' || !/^ver-[0-9a-f-]{36}$/.test(versionId)) throw new Error('Недопустимая версия');
    if (worktrees.isBusy()) return { ok: false, reason: PREPARING };
    return flow.retryReview(conversationId, versionId);
  });
  ipcMain.handle('dashboard:respond-task-consent', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    const [taskId, accept] = args;
    if (args.length !== 2 || typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId) || typeof accept !== 'boolean') throw new Error('Недопустимые параметры');
    return flow.respond(taskId, accept);
  });
  ipcMain.handle('dashboard:get-project', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    assertNoArgs(args);
    return project.view();
  });
  ipcMain.handle('dashboard:choose-project', async (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    assertNoArgs(args);
    if (choosing) return { ok: false, canceled: false, reason: 'Окно выбора папки уже открыто.' };
    const blocked = projectSwitchBlocked();
    if (blocked) return { ok: false, canceled: false, reason: blocked };
    choosing = true;
    try {
      const picked = await pickFolder();
      if (picked === null) return { ok: false, canceled: true };
      // Пока было открыто окно, мог начаться ответ или проверка.
      const late = projectSwitchBlocked();
      if (late) return { ok: false, canceled: false, reason: late };
      return await project.choose(picked);
    } finally {
      choosing = false;
    }
  });
  ipcMain.handle('dashboard:get-exec-support', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    assertNoArgs(args);
    return execSupport();
  });
  ipcMain.handle('dashboard:get-agents', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    assertNoArgs(args);
    return [codex.getStatus(), claude.getStatus()];
  });
  ipcMain.handle('dashboard:check-agent', async (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    const [agent] = args;
    if (args.length !== 1 || (agent !== 'kodi' && agent !== 'klod')) throw new Error('Недопустимый агент');
    if (agent === 'klod') {
      await claude.connect();
      return claude.getStatus();
    }
    await codex.connect();
    return codex.getStatus();
  });
  ipcMain.handle('dashboard:stop-agent-turn', async (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    const [conversationId] = args;
    if (args.length !== 1 || typeof conversationId !== 'string' || !CONVERSATION_ID_PATTERN.test(conversationId)) throw new Error('Недопустимый разговор');
    await Promise.all([codex.stop(conversationId), claude.stop(conversationId), flow.stop(conversationId), claudeExec.stop(conversationId), codexExec.stop(conversationId)]);
  });
  claudeExec.on('event', (ev: AgentEvent) => {
    if (win && !win.isDestroyed()) win.webContents.send('dashboard:agent-event', ev);
  });
  codexExec.on('event', (ev: AgentEvent) => {
    if (win && !win.isDestroyed()) win.webContents.send('dashboard:agent-event', ev);
  });
  execution.on('event', (ev: AgentEvent) => {
    if (win && !win.isDestroyed()) win.webContents.send('dashboard:agent-event', ev);
  });
  flow.on('event', (ev: AgentEvent) => {
    if (win && !win.isDestroyed()) win.webContents.send('dashboard:agent-event', ev);
  });
  review.on('event', (ev: AgentEvent) => {
    if (win && !win.isDestroyed()) win.webContents.send('dashboard:agent-event', ev);
  });
  claude.on('event', (ev: AgentEvent) => {
    if (win && !win.isDestroyed()) win.webContents.send('dashboard:agent-event', ev);
  });
  codex.on('event', (ev: AgentEvent) => {
    if (win && !win.isDestroyed()) win.webContents.send('dashboard:agent-event', ev);
  });
  ipcMain.handle('dashboard:start-control-check', (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    assertNoArgs(args);
    if (worktrees.isBusy()) return { ok: false, reason: PREPARING };
    if (flow.isBusy() || claudeExec.hasActiveTurn() || codexExec.hasActiveTurn()) return { ok: false, reason: EXEC_ACTIVE };
    return controller.startControlCheck();
  });
  ipcMain.handle('dashboard:stop-run', async (e, ...args: unknown[]) => {
    assertTrustedSender(e);
    const [runId] = args;
    if (args.length !== 1 || typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId) || !controller.hasRun(runId)) {
      throw new Error('Недопустимый идентификатор запуска');
    }
    await controller.stop(runId);
  });
  controller.on('event', (ev: RunEvent) => {
    if (win && !win.isDestroyed()) win.webContents.send('dashboard:run-event', ev);
  });
}

function hardenSession(): void {
  const ses = session.defaultSession;
  ses.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  ses.setPermissionCheckHandler(() => false);
  // Разрешены только файлы собранного интерфейса; любые сетевые адреса отклоняются.
  ses.webRequest.onBeforeRequest((details, cb) => {
    cb({ cancel: !details.url.startsWith(rendererDirUrl) });
  });
}

app.on('web-contents-created', (_e, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (ev) => ev.preventDefault());
  contents.on('will-redirect', (ev) => ev.preventDefault());
  contents.on('will-attach-webview', (ev) => ev.preventDefault());
});

// Закрытие приложения: активный тестовый запуск завершается вместе с дочерними
// процессами, и приложение выходит только после подтверждения. Если остановка
// не подтверждена, окно остаётся с объяснением; повторное закрытие снова
// запускает остановку и проверку, а не обходит их.
let exitAllowed = false;
let exitCheck: Promise<void> | null = null;

function requestExit(): void {
  if (exitCheck) return; // проверка уже идёт — ждём её результата
  exitCheck = (async () => {
    const [runsOk, codexOk, claudeOk, execOk, worktreesOk, , analysisOk, reviewOk, acceptOk, codexExecOk] = await Promise.all([controller.shutdown(), codex.shutdown(), claude.shutdown(), claudeExec.shutdown(), worktrees.shutdown(), flow.shutdown(), analyzer.agent.shutdown(), review.shutdown(), accept.shutdown(), codexExec.shutdown()]);
    // Проверки и сбор изменений режима выполнения — после остановки исполнителей (их итог их запускает).
    const execGitOk = await execution.shutdown();
    const confirmed = runsOk && codexOk && claudeOk && execOk && worktreesOk && analysisOk && reviewOk && acceptOk && codexExecOk && execGitOk;
    process.stdout.write(`dashboard: shutdown ${confirmed ? 'confirmed' : 'unconfirmed'}\n`);
    if (confirmed) {
      exitAllowed = true;
      app.quit();
      return;
    }
    if (!win || win.isDestroyed()) createWindow();
    else win.show();
    const runId = controller.activeRunId();
    if (runId) {
      controller.annotate(runId,
        'Приложение не закрыто: остановка не подтверждена. Повторите остановку; закрыть приложение можно после подтверждения.');
    }
  })().finally(() => {
    exitCheck = null;
  });
}

app.on('before-quit', (e) => {
  if (exitAllowed || !isBusy()) return;
  e.preventDefault();
  requestExit();
});

app.on('window-all-closed', () => app.quit());
app.on('will-quit', () => {
  try {
    history.flush();
  } catch {
    // индекс — кэш: при следующем запуске он пересобирается по файлам разговоров
  }
  codex.disposeSync();
  claude.disposeSync();
  claudeExec.disposeSync();
  analyzer.agent.disposeSync();
  reviewer.agent.disposeSync();
  codexExec.disposeSync();
  claudeReviewer.agent.disposeSync();
});

void app.whenReady().then(() => {
  Menu.setApplicationMenu(null);
  hardenSession();
  powerMonitor.on('suspend', () => routeGuard.setSuspended(true));
  powerMonitor.on('resume', () => routeGuard.setSuspended(false));
  registerIpc();
  createWindow();
});
