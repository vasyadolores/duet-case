import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent, ExecSupportMap, ReviewView, SubmitMessageOptions, TaskView } from '../src/shared/types';
import { ClaudeAgent } from '../src/main/agents/claude/claudeAgent';
import { CodexAgent } from '../src/main/agents/codex/codexAgent';
import { REVIEW_INSTRUCTIONS, REVIEW_SCHEMA, reviewInstructions } from '../src/main/agents/codex/reviewPolicy';
import { checkRelPath, ClaudeReviewer, CodeReviewer, ReviewService, ReviewStore, reviewKey } from '../src/main/project/review';
import { AcceptJournal, AcceptService, MainLedger } from '../src/main/project/accept';
import { AUTOPILOT_SCOPE, AutopilotStore } from '../src/main/project/autopilot';
import { analysisArgs, INTENT_SCHEMA, validateIntent, verifyAnalysisInit } from '../src/main/agents/claude/intentPolicy';
import { gitRunner } from '../src/main/project/git';
import { JobGitRunner, locateGit } from '../src/main/project/gitJob';
import { ExecutionService, RunStore } from '../src/main/project/execution';
import { classifyAcceptAnswer, parseResumeCommand, ConsentStore, EXEC_SCOPE, IntentAnalyzer, projectIdentity, TaskFlow } from '../src/main/project/taskFlow';
import { PairStore, WorktreeService } from '../src/main/project/worktrees';
import { root as repoRoot, waitFor } from './helpers';

// Сообщение из единого поля (задачи 8.4–8.5): анализ, уточнение, обсуждение, подготовка и выполнение.
// Только заменитель Claude Code и временные репозитории; живых запросов к моделям нет.
const FAKE = path.join(repoRoot, 'tests', 'fixtures', 'fake-claude-code.mjs');
const FAKE_CODEX = path.join(repoRoot, 'tests', 'fixtures', 'fake-codex-app-server.mjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-flowtest-'));
const env = { ...process.env, GIT_CEILING_DIRECTORIES: root };
const GIT = locateGit()!;
const read = gitRunner('git', env);
const agents: { shutdown(): Promise<unknown> }[] = [];

afterEach(async () => {
  for (const a of agents.splice(0)) await a.shutdown();
});
afterAll(async () => {
  for (let i = 0; i < 20; i++) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
});

let n = 0;
const fresh = (name: string) => {
  const d = path.join(root, `${++n}`, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
const g = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, env
  }).trim();
function makeRepo(dir: string, content = 'a\n') {
  fs.mkdirSync(dir, { recursive: true });
  g(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'a.txt'), content);
  g(dir, 'add', '.');
  g(dir, 'commit', '-q', '-m', 'first');
}
const worktreeCount = (dir: string) => g(dir, 'worktree', 'list', '--porcelain').split('\n').filter((l) => l.startsWith('worktree ')).length;
const CONV = 'conv-00000000-0000-4000-8000-0000000000f1';
const OPTS: SubmitMessageOptions = { noChanges: false, discussWith: 'klod' };

interface SetupOptions {
  steps?: unknown[];
  /** Режимы заменителя для анализа и для текстового ответа. */
  analysis?: string;
  discuss?: string;
  intents?: { match: string; out: unknown }[];
  /** Сразу дать разрешение для проекта (первое подтверждение уже было). */
  granted?: boolean;
  /** Проверка Коди (задача 9): режимы заменителя Codex и ответ проверки. */
  review?: { mode?: string; reply?: string };
  /** Дополнительные файлы исходного коммита. */
  extra?: Record<string, string>;
  /** Пауза перед записью в review (ReviewService.beforeWrite). */
  beforeWrite?: (rel: string) => Promise<void>;
  /** Своя папка данных (для «перезапуска» с тем же журналом). */
  data?: string;
  /** Пауза или сбой перед записью в основную папку (AcceptService.beforeWrite). */
  acceptBeforeWrite?: (rel: string) => Promise<void>;
  /** Настроить репозиторий до создания копий (фильтры и т. п.). */
  repoSetup?: (repo: string) => void;
  /** Задача 13: Коди-исполнитель (сценарий заменителя Codex) и Клод-проверяющий. */
  kodiExec?: { steps?: unknown[]; mode?: string; report?: string };
  klodReview?: { mode?: string; reply?: string; auth?: string };
  /** Разрешение выполнения Коди для проекта уже дано. */
  grantedKodi?: boolean;
  /** Задача 14.2: режимы заменителя Claude Code в выполнении, итоги по схеме, возможности агентов. */
  execMode?: string;
  execResults?: { match: string; out: unknown }[];
  execSupport?: ExecSupportMap;
}

async function setup(o: SetupOptions = {}) {
  const repo = fresh('Проект');
  makeRepo(repo);
  if (o.extra) {
    for (const [f, c] of Object.entries(o.extra)) {
      fs.mkdirSync(path.dirname(path.join(repo, f)), { recursive: true });
      fs.writeFileSync(path.join(repo, f), c);
    }
    g(repo, 'add', '.');
    g(repo, 'commit', '-q', '-m', 'extra');
  }
  o.repoSetup?.(repo);
  const data = o.data ?? fresh('data');
  const wt = path.join(data, 'wt');
  fs.mkdirSync(wt, { recursive: true });
  let current: string | null = repo;
  const pairs = new PairStore(data);
  const worktrees = new WorktreeService({ store: pairs, dataDir: wt, git: new JobGitRunner({ gitPath: GIT, cwd: wt, env }), read });
  const execution = new ExecutionService({ pairs, runs: new RunStore(data), git: new JobGitRunner({ gitPath: GIT, cwd: wt, env }), dataDir: wt, currentProject: () => current });
  const log = path.join(data, 'fake.log');
  const failFlag = path.join(data, 'fail-once');
  const base = { ...env, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_STATE: fresh('state'), FAKE_CLAUDE_INTENT: JSON.stringify(o.intents ?? []), FAKE_CLAUDE_FAIL_ONCE: failFlag };
  const launch = () => ({ command: process.execPath, prefixArgs: [FAKE] });
  const exec = new ClaudeAgent({
    launch, env: { ...base, FAKE_CLAUDE_EXEC: JSON.stringify(o.steps ?? []), FAKE_CLAUDE_MODE: o.execMode ?? '', FAKE_CLAUDE_EXEC_RESULT: JSON.stringify(o.execResults ?? []) },
    execution: { preflight: (c, k, t) => execution.preflight(c, k, t), finished: (c, k, s) => execution.finished(c, k, s) }
  });
  const klod = new ClaudeAgent({ launch, env: { ...base, FAKE_CLAUDE_MODE: o.discuss ?? '' } });
  const kodi = new ClaudeAgent({ launch, env: { ...base, FAKE_CLAUDE_MODE: o.discuss ?? '' } });
  const analyzer = new IntentAnalyzer((hooks) => new ClaudeAgent({ launch, env: { ...base, FAKE_CLAUDE_MODE: o.analysis ?? '' }, analysis: hooks }));
  const codexLog = path.join(data, 'codex.log');
  const reviewer = new CodeReviewer(new CodexAgent({
    launch: () => ({ command: process.execPath, prefixArgs: [FAKE_CODEX] }),
    env: { ...env, FAKE_CODEX_MODE: o.review?.mode ?? '', FAKE_CODEX_LOG: codexLog, ...(o.review?.reply !== undefined ? { FAKE_CODEX_REVIEW: o.review.reply } : {}) },
    review: { developerInstructions: REVIEW_INSTRUCTIONS, outputSchema: REVIEW_SCHEMA }
  }));
  const reviewStore = new ReviewStore(data);
  const acceptJournal = new AcceptJournal(data);
  const ledger = new MainLedger(data);
  const accept = new AcceptService({
    store: reviewStore, journal: acceptJournal, pairs, dataDir: wt, git: new JobGitRunner({ gitPath: GIT, cwd: wt, env }), currentProject: () => current, beforeWrite: o.acceptBeforeWrite, ledger
  });
  const autopilot = new AutopilotStore(data);
  // Обратная схема (задача 13): отдельные экземпляры выполнения Коди и проверки Клодом.
  const execLog = path.join(data, 'codex-exec.log');
  const execKodi = new CodexAgent({
    launch: () => ({ command: process.execPath, prefixArgs: [FAKE_CODEX] }),
    env: { ...env, FAKE_CODEX_MODE: o.kodiExec?.mode ?? '', FAKE_CODEX_LOG: execLog, FAKE_CODEX_EXEC: JSON.stringify(o.kodiExec?.steps ?? []), ...(o.kodiExec?.report ? { FAKE_CODEX_EXEC_REPORT: o.kodiExec.report } : {}) },
    interruptConfirmMs: 3000,
    execution: { preflight: (c, k, t) => execution.preflight(c, k, t, 'kodi'), finished: (c, k, s) => execution.finished(c, k, s), files: (c) => execution.projectFiles(c) }
  });
  const klodReviewer = new ClaudeReviewer((hooks) => new ClaudeAgent({
    launch, env: { ...base, FAKE_CLAUDE_MODE: o.klodReview?.mode ?? '', ...(o.klodReview?.reply !== undefined ? { FAKE_CLAUDE_REVIEW: o.klodReview.reply } : {}), ...(o.klodReview?.auth ? { FAKE_CLAUDE_AUTH: o.klodReview.auth } : {}) },
    analysis: hooks, structured: { systemPrompt: reviewInstructions('klod', 'kodi'), schema: JSON.stringify(REVIEW_SCHEMA), label: 'проверки' }
  }));
  const review = new ReviewService({ store: reviewStore, pairs, reviewer, reviewers: { kodi: reviewer, klod: klodReviewer }, dataDir: wt, git: new JobGitRunner({ gitPath: GIT, cwd: wt, env }), beforeWrite: o.beforeWrite, acceptView: (v) => accept.view(v) });
  accept.on('changed', (versionId) => review.refresh(versionId));
  agents.push(exec, klod, kodi, analyzer.agent, reviewer.agent, execKodi, klodReviewer.agent);
  let blocked: string | null = null;
  const consent = new ConsentStore(data);
  if (o.granted) {
    const id = await projectIdentity(repo, read);
    if (id.ok) consent.grant(repo, id.identity);
  }
  if (o.grantedKodi) {
    const id = await projectIdentity(repo, read);
    if (id.ok) consent.grant(repo, id.identity, 'kodi');
  }
  const flow = new TaskFlow({
    currentProject: () => current, worktrees, pairs, execution, exec, execKodi, discuss: { klod, kodi }, analyzer, consent, read, worktreeDir: wt, blocked: () => blocked, review, accept, autopilot,
    ...(o.execSupport ? { execSupport: () => o.execSupport! } : {})
  });
  const tasks: TaskView[] = [];
  flow.on('event', (e: AgentEvent) => { if (e.kind === 'task') tasks.push(e.task); });
  const reviews: ReviewView[] = [];
  review.on('event', (e: AgentEvent) => { if (e.kind === 'review') reviews.push(e.review); });
  const codexLines = () => (fs.existsSync(codexLog) ? fs.readFileSync(codexLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  // Запросы проверки к Коди (turn/start со схемой ответа).
  const reviewTurns = () => codexLines().filter((l) => l.method === 'turn/start' && l.params?.outputSchema);
  const last = (id: string) => tasks.filter((t) => t.taskId === id).at(-1);
  const until = (id: string, states: TaskView['state'][]) => waitFor(() => states.includes(last(id)?.state as TaskView['state']) && last(id), 60_000, `задача: ${states.join('/')}`);
  const lines = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.start) : []);
  // Запуски по этапам: выполнение (--restricted), анализ (--json-schema), текстовый ответ (остальные).
  const starts = () => lines().filter((l) => l.args.includes('--restricted'));
  // Выполнение тоже со схемой итога (задача 14.2) — анализ отличается отсутствием --restricted.
  const analyses = () => lines().filter((l) => l.args.includes('--json-schema') && !l.args.includes('--restricted'));
  const replies = () => lines().filter((l) => !l.args.includes('--restricted') && !l.args.includes('--json-schema'));
  const submit = (text: string, extra: Partial<SubmitMessageOptions> = {}) => flow.submit(CONV, text, { ...OPTS, ...extra });
  const execLines = () => (fs.existsSync(execLog) ? fs.readFileSync(execLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  // Проверки Клодом: запуски со схемой проверки (поле verdict).
  const klodReviews = () => analyses().filter((l) => (l.args[l.args.indexOf('--json-schema') + 1] ?? '').includes('verdict'));
  return {
    execKodi, klodReviewer, execLines, klodReviews, execution,
    repo, data, flow, consent, tasks, last, until, starts, analyses, replies, submit, worktrees, klod, kodi, exec,
    review, reviewStore, reviewer, reviews, codexLines, reviewTurns, pair: () => pairs.get(repo)!, accept, acceptJournal, wt,
    /** «Перезапуск»: новые журнал и служба приёмки поверх тех же данных. */
    reopenAccept: () => new AcceptService({ store: new ReviewStore(data), journal: new AcceptJournal(data), pairs, dataDir: wt, git: new JobGitRunner({ gitPath: GIT, cwd: wt, env }), currentProject: () => current, ledger: new MainLedger(data) }),
    autopilot, ledger,
    /** Подтверждённое включение автопилота (как после подтверждения в окне). */
    enableAutopilot: async () => {
      const ident = await accept.identityOf(repo);
      if ('error' in ident) throw new Error(ident.error);
      autopilot.grant(repo, ident);
      await new Promise((r) => setTimeout(r, 5)); // задания после включения — строго позже enabledAt
    },
    lastReview: (versionId?: string) => (versionId ? reviews.filter((r) => r.versionId === versionId) : reviews).at(-1),
    /** Следующий текстовый ответ завершится ошибкой (один раз). */
    failNextReply: () => fs.writeFileSync(failFlag, '1'),
    setProject: (p: string | null) => (current = p), setBlocked: (b: string | null) => (blocked = b)
  };
}
const id = (r: ReturnType<TaskFlow['submit']>) => (r.ok ? r.taskId : '');
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('анализ намерения: правила и проверка результата', () => {
  it('отдельный запрос со структурированным ответом: без инструментов, MCP, плагинов; всегда новая сессия', () => {
    const a = analysisArgs('S9');
    const at = (f: string) => a[a.indexOf(f) + 1];
    expect(at('--tools')).toBe('');
    expect(at('--disallowedTools')).toContain('Bash');
    expect(at('--disallowedTools')).toContain('Write');
    expect(a).toContain('--strict-mcp-config');
    expect(a).toContain('--safe-mode');
    expect(at('--permission-mode')).toBe('dontAsk');
    expect(at('--json-schema')).toBe(INTENT_SCHEMA);
    expect(at('--session-id')).toBe('S9');
    expect(a).not.toContain('--resume');
    expect(a).not.toContain('--restricted');
    expect(JSON.parse(INTENT_SCHEMA).properties.intent.enum).toEqual(['discuss', 'change', 'clarify']);
    // init: допустим только StructuredOutput.
    const init = { tools: ['StructuredOutput'], mcp_servers: [], permissionMode: 'dontAsk', plugins: [] };
    expect(verifyAnalysisInit(init)).toEqual([]);
    expect(verifyAnalysisInit({ ...init, tools: [] })).toEqual([]);
    expect(verifyAnalysisInit({ ...init, tools: ['StructuredOutput', 'Read'] })).toEqual([expect.stringContaining('Read')]);
    expect(verifyAnalysisInit({ ...init, mcp_servers: [{ name: 'x' }] })).not.toEqual([]);
    expect(verifyAnalysisInit({ ...init, permissionMode: 'default' })).not.toEqual([]);
  });

  it('приложение само проверяет structured_output: лишнее и неизвестное — отказ', () => {
    expect(validateIntent({ intent: 'change' })).toEqual({ ok: true, intent: 'change', question: null });
    expect(validateIntent({ intent: 'clarify', question: '  Обсудить\nили менять? ' })).toEqual({ ok: true, intent: 'clarify', question: 'Обсудить или менять?' });
    for (const bad of [null, 'change', ['change'], {}, { intent: 'run' }, { intent: 'change', tools: ['Bash'] }, { intent: 'clarify', question: 'x'.repeat(301) }, { intent: 'discuss', question: 5 }]) {
      expect(validateIntent(bad).ok).toBe(false);
    }
  });
});

describe('единое поле: примеры задачи 8.5 (заменитель Claude Code)', () => {
  it('вопросы и планы — текстовый ответ без выполнения: два запроса (анализ и ответ)', async () => {
    for (const text of ['Что думаешь о дизайне?', 'Как добавить тёмную тему?', 'Пока ничего не меняй, предложи план']) {
      const h = await setup({ granted: true });
      const a = h.submit(text);
      expect(h.last(id(a))?.state).toBe('analyzing');
      const t = await h.until(id(a), ['done', 'failed']);
      expect(t).toMatchObject({ state: 'done', intent: 'discuss', requests: 2 });
      expect(h.analyses()).toHaveLength(1);
      expect(h.replies()).toHaveLength(1);
      expect(h.replies()[0].prompt).toBe(text);
      expect(h.starts()).toHaveLength(0);
      expect(worktreeCount(h.repo)).toBe(1);
    }
  });

  it('«Добавь тёмную тему» — выполнение Клодом: одна отправка; с проверкой Коди — три запроса', async () => {
    const h = await setup({ granted: true, steps: [{ tool: 'Write', input: { file_path: 'theme.css' }, write: { file: 'theme.css', content: 'dark' } }] });
    const a = h.submit('Добавь тёмную тему');
    const t = await h.until(id(a), ['done', 'failed']);
    expect(t).toMatchObject({ state: 'done', intent: 'change', requests: 3 });
    expect(h.analyses()).toHaveLength(1);
    expect(h.starts()).toHaveLength(1);
    expect(h.reviewTurns()).toHaveLength(1); // проверка Коди — третий запрос
    expect(h.starts()[0].prompt).toBe('Добавь тёмную тему');
    expect(h.replies()).toHaveLength(0);
    // Первое разрешение по-прежнему обязательно, если его нет.
    const h2 = await setup();
    const b = h2.submit('Добавь тёмную тему');
    await h2.until(id(b), ['awaiting_consent']);
    expect(h2.starts()).toHaveLength(0);
  });

  it('«А давай иначе» — короткий вопрос; ответ кнопкой не запускает новый анализ', async () => {
    const h = await setup({ granted: true });
    const a = h.submit('А давай иначе');
    const q = await h.until(id(a), ['awaiting_clarification']);
    expect(q).toMatchObject({ question: expect.stringContaining('Обсудить'), choices: true, requests: 1 });
    expect(h.flow.isBusy()).toBe(false); // ожидание ответа не держит процессы
    expect(h.flow.hasTask()).toBe(true); // но задание зарезервировано
    expect(h.submit('Другое', { intent: 'change' })).toMatchObject({ ok: false });
    const [r1, r2] = await Promise.all([h.flow.respondClarification(id(a), 'change', false), h.flow.respondClarification(id(a), 'change', false)]);
    expect([r1, r2].filter((r) => r.ok)).toHaveLength(1);
    const t = await h.until(id(a), ['done', 'failed']);
    expect(t).toMatchObject({ state: 'done', intent: 'change', requests: 2 });
    expect(h.analyses()).toHaveLength(1);
    expect(h.starts()).toHaveLength(1);
    expect(h.starts()[0].prompt).toBe('А давай иначе');
  });

  it('ответ на уточнение сообщением — новый анализ с исходным текстом и вопросом; три запроса', async () => {
    const h = await setup({ granted: true });
    const a = h.submit('А давай иначе');
    await h.until(id(a), ['awaiting_clarification']);
    const b = h.submit('Внеси изменения');
    expect(b).toEqual({ ok: true, taskId: id(a) }); // то же задание
    const t = await h.until(id(a), ['done', 'failed']);
    expect(t).toMatchObject({ state: 'done', intent: 'change', requests: 3 });
    expect(h.analyses()).toHaveLength(2);
    const p = h.analyses()[1].prompt as string;
    expect(p).toContain('Исходное сообщение: А давай иначе');
    expect(p).toContain('Уточняющий вопрос приложения:');
    expect(p.trim().endsWith('=== Новое сообщение ===\nВнеси изменения')).toBe(true);
    expect(h.starts()).toHaveLength(1);
    expect(h.starts()[0].prompt).toBe('А давай иначе\n\nУточнение пользователя: Внеси изменения');
    // Ответ «обсудить» — текстовый ответ без выполнения.
    const c = h.submit('А давай иначе');
    await h.until(id(c), ['awaiting_clarification']);
    await h.flow.respondClarification(id(c), 'discuss', false);
    expect(await h.until(id(c), ['done', 'failed'])).toMatchObject({ state: 'done', intent: 'discuss' });
    expect(h.starts()).toHaveLength(1);
  });

  it('неверный или отсутствующий структурированный ответ — выполнение не запускается, сообщение сохранено', async () => {
    const cases: SetupOptions[] = [
      { intents: [{ match: 'тему', out: { intent: 'run' } }] },
      { intents: [{ match: 'тему', out: { intent: 'change', tools: ['Bash'] } }] },
      { intents: [{ match: 'тему', out: 'change' }] },
      { analysis: 'intent-none' },
      { analysis: 'intent-retries' },
      { analysis: 'intent-fail' },
      { analysis: 'ignore-flags' },
      { analysis: 'intent-tool' }
    ];
    for (const c of cases) {
      const h = await setup({ ...c, granted: true });
      const a = h.submit('Добавь тёмную тему');
      const t = await h.until(id(a), ['failed', 'done']);
      expect(t, JSON.stringify(c)).toMatchObject({ state: 'failed', choices: true, message: expect.stringContaining('Ничего не выполнялось') });
      expect(h.starts()).toHaveLength(0);
      expect(h.replies()).toHaveLength(0);
      expect(h.flow.hasTask()).toBe(false);
      await pause(200);
      expect(h.analyses()).toHaveLength(1); // без повторного анализа
    }
  });

  it('без проекта: обсуждение доступно; изменение предлагает выбрать папку и сохраняет задание', async () => {
    const h = await setup();
    h.setProject(null);
    const a = h.submit('Что думаешь о дизайне?');
    expect(await h.until(id(a), ['done', 'failed'])).toMatchObject({ state: 'done', intent: 'discuss' });
    const b = h.submit('Добавь тёмную тему');
    const t = await h.until(id(b), ['needs_project', 'failed']);
    expect(t).toMatchObject({ state: 'needs_project', intent: 'change', message: expect.stringContaining('выберите папку проекта') });
    expect(h.starts()).toHaveLength(0);
    expect(h.flow.hasTask()).toBe(false);
    // После выбора папки «Выполнить» — явный выбор: без нового анализа, но с первым разрешением.
    h.setProject(h.repo);
    const c = h.submit('Добавь тёмную тему', { intent: 'change' });
    await h.until(id(c), ['awaiting_consent']);
    expect(h.analyses()).toHaveLength(2);
    expect(h.starts()).toHaveLength(0);
  });

  it('«Не менять файлы»: анализа нет, один текстовый ответ; изменение недоступно ни кнопкой, ни ответом', async () => {
    const h = await setup({ granted: true });
    const a = h.submit('Добавь тёмную тему', { noChanges: true });
    expect(await h.until(id(a), ['done', 'failed'])).toMatchObject({ state: 'done', intent: 'discuss', requests: 1 });
    expect(h.analyses()).toHaveLength(0);
    expect(h.starts()).toHaveLength(0);
    expect(h.submit('Добавь тёмную тему', { noChanges: true, intent: 'change' })).toMatchObject({ ok: false, reason: expect.stringContaining('Не менять файлы') });
    // Включили во время уточнения: «Внести изменения» отклоняется, ответ сообщением — обсуждение.
    const b = h.submit('А давай иначе');
    await h.until(id(b), ['awaiting_clarification']);
    expect(await h.flow.respondClarification(id(b), 'change', true)).toMatchObject({ ok: false });
    h.submit('Внеси изменения', { noChanges: true });
    expect(await h.until(id(b), ['done', 'failed'])).toMatchObject({ state: 'done', intent: 'discuss' });
    expect(h.analyses()).toHaveLength(1);
    expect(h.starts()).toHaveLength(0);
  });

  it('контекст между сессиями обсуждения и выполнения передаётся один раз, без повторов', async () => {
    const h = await setup({ granted: true });
    const a = h.submit('Что думаешь о дизайне?');
    await h.until(id(a), ['done']);
    const b = h.submit('Добавь тёмную тему');
    await h.until(id(b), ['done']);
    const exec = h.starts()[0].prompt as string;
    expect(exec).toContain('[Контекст этого разговора');
    expect(exec).toContain('Клод (обсуждение): Ответ на «Что думаешь о дизайне?»');
    expect(exec.endsWith('Добавь тёмную тему')).toBe(true);
    // Анализ видит предыдущие сообщения разговора.
    expect(h.analyses()[1].prompt).toContain('Пользователь: Что думаешь о дизайне?');
    const c = h.submit('Как проверить изменения?');
    await h.until(id(c), ['done']);
    const reply = h.replies()[1].prompt as string;
    expect(reply).toContain('Клод (выполнение): Всё уже так, как просили.'); // итог без изменений файлов (задача 14.2)
    expect(reply).not.toContain('Клод (обсуждение)'); // свой ответ этой сессии не повторяется
    const d = h.submit('Почему так?');
    await h.until(id(d), ['done']);
    expect(h.replies()[2].prompt).toBe('Почему так?'); // нового контекста нет
    expect(h.starts()).toHaveLength(1);
  });

  it('обсуждение с Коди — через выбранного агента; выполнение всё равно у Клода', async () => {
    const h = await setup({ granted: true });
    const a = h.submit('Что думаешь о дизайне?', { discussWith: 'kodi' });
    const t = await h.until(id(a), ['done', 'failed']);
    expect(t).toMatchObject({ state: 'done', message: expect.stringContaining('файлы не менялись') });
    expect(h.replies()).toHaveLength(1);
  });
});

describe('единое поле: остановка, ошибки, двойные нажатия', () => {
  it('«Стоп» во время анализа: ничего не запускается, запоздалый итог не действует', async () => {
    const h = await setup({ granted: true, analysis: 'intent-slow' });
    const a = h.submit('Добавь тёмную тему');
    expect(h.submit('Добавь тёмную тему')).toMatchObject({ ok: false }); // двойной клик
    await waitFor(() => h.analyses().length === 1, 15_000, 'анализ запущен');
    expect(h.flow.isBusy()).toBe(true);
    await h.flow.stop(CONV);
    expect(h.last(id(a))).toMatchObject({ state: 'stopped', message: expect.stringContaining('Анализ остановлен') });
    expect(h.flow.hasTask()).toBe(false);
    await pause(500);
    expect(h.starts()).toHaveLength(0);
    expect(h.replies()).toHaveLength(0);
    expect(h.last(id(a))?.state).toBe('stopped');
  });

  it('«Стоп» при уточнении — отмена без запросов; закрытие при уточнении — ничего не отправляется', async () => {
    const h = await setup({ granted: true });
    const a = h.submit('А давай иначе');
    await h.until(id(a), ['awaiting_clarification']);
    await h.flow.stop(CONV);
    expect(h.last(id(a))?.state).toBe('declined');
    expect(await h.flow.respondClarification(id(a), 'change', false)).toMatchObject({ ok: false });
    const b = h.submit('А давай иначе');
    await h.until(id(b), ['awaiting_clarification']);
    await h.flow.shutdown();
    expect(h.last(id(b))?.state).toBe('declined');
    expect(h.submit('Добавь тёмную тему')).toMatchObject({ ok: false, reason: expect.stringContaining('закрывается') });
    await pause(300);
    expect(h.analyses()).toHaveLength(2);
    expect(h.starts()).toHaveLength(0);
    expect(h.replies()).toHaveLength(0);
  });

  it('«Стоп» во время текстового ответа и ошибка ответа — без автоматического повтора', async () => {
    const h = await setup({ discuss: 'slow' });
    const a = h.submit('Что думаешь о дизайне?');
    await h.until(id(a), ['discussing']);
    await waitFor(() => h.replies().length === 1, 15_000, 'ответ запущен');
    await h.flow.stop(CONV);
    expect(await h.until(id(a), ['stopped', 'failed'])).toMatchObject({ state: 'stopped' });
    const e = await setup({ discuss: 'result-error' });
    const b = e.submit('Что думаешь о дизайне?');
    expect(await e.until(id(b), ['failed', 'done'])).toMatchObject({ state: 'failed', message: expect.stringContaining('Автоматически не повторяется') });
    await pause(500);
    expect(e.replies()).toHaveLength(1);
    expect(e.starts()).toHaveLength(0);
  });
});

describe('управляющий сценарий задачи по проекту', () => {
  it('резерв до первого await: второй вызов сразу получает отказ; подтверждение действует один раз', async () => {
    const h = await setup();
    const a = h.submit('Добавь файл');
    const b = h.submit('Добавь файл');
    expect(a.ok).toBe(true);
    expect(b).toMatchObject({ ok: false });
    await h.until(id(a), ['awaiting_consent']);
    expect(h.starts()).toHaveLength(0);
    const [p, q] = await Promise.all([h.flow.respond(id(a), true), h.flow.respond(id(a), true)]);
    expect([p, q].filter((r) => r.ok)).toHaveLength(1);
    await h.until(id(a), ['done']);
    expect(h.starts()).toHaveLength(1);
    expect(h.starts()[0].prompt).toBe('Добавь файл');
  });

  it('проверка управления или ответ агента — отказ без резерва', async () => {
    const h = await setup();
    h.setBlocked('Идёт проверка управления.');
    expect(h.submit('Добавь файл')).toEqual({ ok: false, reason: 'Идёт проверка управления.' });
    expect(h.flow.hasTask()).toBe(false);
    expect(h.analyses()).toHaveLength(0);
  });

  it('отказ от подтверждения: ни Git, ни модели; разрешение не записано', async () => {
    const h = await setup();
    const a = h.submit('Добавь файл');
    await h.until(id(a), ['awaiting_consent']);
    await h.flow.respond(id(a), false);
    expect(h.last(id(a))?.state).toBe('declined');
    expect(worktreeCount(h.repo)).toBe(1);
    expect(fs.existsSync(path.join(h.data, 'project-consent.json'))).toBe(false);
    expect(h.starts()).toHaveLength(0);
    expect(h.flow.hasTask()).toBe(false);
  });

  it('смена проекта во время ожидания подтверждения — задание не запускается в другом проекте', async () => {
    const h = await setup();
    const a = h.submit('Добавь файл');
    await h.until(id(a), ['awaiting_consent']);
    const other = fresh('другой');
    makeRepo(other);
    h.setProject(other);
    await h.flow.respond(id(a), true);
    expect(h.last(id(a))).toMatchObject({ state: 'failed', message: expect.stringContaining('другой проект') });
    expect(h.starts()).toHaveLength(0);
    expect(worktreeCount(other)).toBe(1);
  });

  it('разрешение привязано к идентичности проекта и правам: подмена репозитория требует нового подтверждения', async () => {
    const h = await setup();
    const before = await projectIdentity(h.repo, read);
    expect(before.ok).toBe(true);
    if (!before.ok) return;
    h.consent.grant(h.repo, before.identity);
    expect(h.consent.matches(h.repo, before.identity)).toBe(true);
    // На том же месте — другой репозиторий (другие корневые коммиты).
    fs.rmSync(h.repo, { recursive: true, force: true });
    makeRepo(h.repo, 'другой\n');
    const after = await projectIdentity(h.repo, read);
    expect(after.ok && h.consent.matches(h.repo, after.identity)).toBe(false);
    // Другие права: запись в файле с прежней областью не подходит.
    const file = path.join(h.data, 'project-consent.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const k of Object.keys(data.grants)) data.grants[k] = { ...data.grants[k], identity: after.ok ? after.identity : null, scope: 'execution-v0:Read' };
    fs.writeFileSync(file, JSON.stringify(data));
    expect(after.ok && h.consent.matches(h.repo, after.identity)).toBe(false);
    expect(EXEC_SCOPE).toContain('Read,Edit,Write,Glob,Grep');
    const a = h.submit('Добавь файл');
    await h.until(id(a), ['awaiting_consent']); // спрашивает снова
  });

  it('«Стоп» во время подготовки — без перезапуска следующая задача продолжает подготовку и выполняется', async () => {
    const h = await setup({ granted: true });
    // Пауза перед второй копией — чтобы остановить подготовку посередине.
    const ws = h.worktrees as unknown as { opt: { beforeCopy?: (r: string) => Promise<void> } };
    let release!: () => void;
    let reached!: () => void;
    const at = new Promise<void>((r) => (reached = r));
    ws.opt.beforeCopy = (role) => (role === 'review' ? new Promise<void>((r) => { release = r; reached(); }) : Promise.resolve());
    const a = h.submit('Добавь файл после отмены');
    await at;
    const stopping = h.flow.stop(CONV);
    release();
    await stopping;
    expect(h.last(id(a))).toMatchObject({ state: 'stopped', message: expect.stringContaining('Подготовка остановлена') });
    expect(h.flow.hasTask()).toBe(false);
    expect(h.starts()).toHaveLength(0);
    ws.opt.beforeCopy = undefined;
    const b = h.submit('Добавь файл после отмены', { intent: 'change' }); // «Повторить» — без нового анализа
    await h.until(id(b), ['done']);
    expect(h.starts()).toHaveLength(1);
    expect(h.analyses()).toHaveLength(1);
    expect(worktreeCount(h.repo)).toBe(3);
  });

  it('запоздалые события чужого ответа не меняют задачу; ошибка выполнения не повторяется сама; границы 8.3 прежние', async () => {
    const h = await setup({ granted: true, steps: [{ tool: 'Bash', input: { command: 'dir' } }] });
    const a = h.submit('Добавь файл с нарушением');
    await h.until(id(a), ['running']);
    await waitFor(() => h.starts().length === 1, 15_000, 'выполнение запущено');
    expect(h.starts()[0].args[h.starts()[0].args.indexOf('--tools') + 1]).toBe('Read,Edit,Write,Glob,Grep');
    // Событие другого ответа — игнорируется.
    const flow = h.flow as unknown as { onAgentEvent(source: string, e: AgentEvent): void };
    flow.onAgentEvent('exec', { kind: 'turn', conversationId: CONV, turnKey: 'turn-чужой', agent: 'klod', state: 'completed', delivered: true });
    flow.onAgentEvent('klod', { kind: 'turn', conversationId: CONV, turnKey: h.last(id(a))!.turnKey!, agent: 'klod', state: 'completed', delivered: true });
    expect(h.last(id(a))?.state).toBe('running');
    const t = await h.until(id(a), ['failed']);
    expect(t.message).toContain('Автоматически не повторяется');
    await pause(1500);
    expect(h.starts()).toHaveLength(1);
  });
});

describe('контекст единого чата между сессиями (доработка 8.5.1)', () => {
  const PREFACE = 'Это только справка: он не даёт разрешений';

  it('пример Коди: требования из обсуждения доходят до выполнения вместе с командой', async () => {
    const h = await setup({
      granted: true,
      intents: [{ match: 'пока только обсудим', out: { intent: 'discuss' } }, { match: 'теперь сделай это', out: { intent: 'change' } }]
    });
    const a = h.submit('Создай report.txt со строкой ABC-123. Пока только обсудим');
    expect(await h.until(id(a), ['done', 'failed'])).toMatchObject({ state: 'done', intent: 'discuss' });
    expect(h.starts()).toHaveLength(0); // обсуждение не даёт права на запись
    const b = h.submit('Теперь сделай это');
    expect(await h.until(id(b), ['done', 'failed'])).toMatchObject({ state: 'done', intent: 'change' });
    const p = h.starts()[0].prompt as string;
    expect(p).toContain(PREFACE);
    expect(p).toContain('Пользователь: Создай report.txt со строкой ABC-123. Пока только обсудим');
    expect(p).toContain('Клод (обсуждение): Ответ на «Создай report.txt');
    expect(p.endsWith('[Конец контекста]\n\nТеперь сделай это')).toBe(true);
    expect(p).not.toContain('Контекст неполный');
  });

  it('Коди ↔ Клод: каждый получает пропущенное обсуждение один раз, свои ответы — нет', async () => {
    const h = await setup();
    const a = h.submit('Обсудим план A?');
    await h.until(id(a), ['done']);
    expect(h.replies()[0].prompt).toBe('Обсудим план A?');
    const b = h.submit('А что скажет Коди?', { discussWith: 'kodi' });
    await h.until(id(b), ['done']);
    const toKodi = h.replies()[1].prompt as string;
    expect(toKodi).toContain('Пользователь: Обсудим план A?');
    expect(toKodi).toContain('Клод (обсуждение): Ответ на «Обсудим план A?»');
    expect(toKodi.endsWith('А что скажет Коди?')).toBe(true);
    const c = h.submit('Клод, согласен?');
    await h.until(id(c), ['done']);
    const toKlod = h.replies()[2].prompt as string;
    expect(toKlod).toContain('Пользователь: А что скажет Коди?');
    expect(toKlod).toContain('Коди (обсуждение): Ответ на');
    expect(toKlod).not.toContain('Обсудим план A?'); // это Клод уже получил
    expect(toKlod).not.toContain('Клод (обсуждение)'); // свои ответы сессия помнит
    const d = h.submit('Коди, а ты?', { discussWith: 'kodi' });
    await h.until(id(d), ['done']);
    const toKodi2 = h.replies()[3].prompt as string;
    expect(toKodi2).toContain('Пользователь: Клод, согласен?');
    expect(toKodi2).not.toContain('А что скажет Коди?');
    expect(toKodi2).not.toContain('Коди (обсуждение)');
  });

  it('уточнения сохраняются в контексте: ответ сообщением и ответ кнопкой', async () => {
    const h = await setup({ granted: true });
    const a = h.submit('А давай иначе');
    await h.until(id(a), ['awaiting_clarification']);
    h.submit('Обсудить');
    await h.until(id(a), ['done']);
    expect(h.replies()[0].prompt).toBe('А давай иначе\n\nУточнение пользователя: Обсудить');
    const b = h.submit('А давай иначе, но с синим цветом');
    await h.until(id(b), ['awaiting_clarification']);
    await h.flow.respondClarification(id(b), 'discuss', false);
    await h.until(id(b), ['done']);
    const c = h.submit('Добавь тёмную тему');
    await h.until(id(c), ['done']);
    const p = h.starts()[0].prompt as string;
    expect(p).toContain('Пользователь: А давай иначе');
    expect(p).toContain('Пользователь: Ответ на уточнение «Обсудить другой вариант или сразу внести изменения?»: Обсудить');
    expect(p).toContain('Пользователь: А давай иначе, но с синим цветом');
    expect(p).toContain('Пользователь: Ответ на уточнение «Обсудить другой вариант или сразу внести изменения?»: обсудить');
    expect(p.endsWith('Добавь тёмную тему')).toBe(true);
  });

  it('ошибка ответа: контекст не отмечен полученным, повтор передаёт его снова без дублей', async () => {
    const h = await setup();
    const a = h.submit('Обсудим план A?', { discussWith: 'kodi' });
    await h.until(id(a), ['done']);
    h.failNextReply();
    const b = h.submit('Клод, что думаешь?');
    expect(await h.until(id(b), ['failed', 'done'])).toMatchObject({ state: 'failed' });
    expect(h.replies()[1].prompt).toContain('Коди (обсуждение): Ответ на «Обсудим план A?»');
    const c = h.submit('Клод, что думаешь?', { intent: 'discuss' }); // «Повторить»
    await h.until(id(c), ['done']);
    const retry = h.replies()[2].prompt as string;
    expect(retry).toContain('Пользователь: Обсудим план A?');
    expect(retry).toContain('Коди (обсуждение): Ответ на «Обсудим план A?»');
    expect(retry.match(/Клод, что думаешь\?/g)).toHaveLength(1); // неудачная попытка не дублирует сообщение
    // Отказ агента при отправке (сразу) — контекст тоже остаётся непереданным.
    const send = h.klod.send.bind(h.klod);
    h.klod.send = () => ({ ok: false, reason: 'тестовый отказ' });
    const d = h.submit('Ещё вопрос', { noChanges: true });
    expect(d).toEqual({ ok: false, reason: 'тестовый отказ' });
    h.klod.send = send;
    const e = h.submit('Коди, добавь мысль', { discussWith: 'kodi' });
    await h.until(id(e), ['done']);
    expect(h.replies()[3].prompt).not.toContain('Ещё вопрос'); // непринятое сообщение не попало в историю
  });

  it('новая сессия получателя (сессия потеряна) — передаётся вся история, включая его прежние ответы', async () => {
    const h = await setup();
    const a = h.submit('Обсудим план A?');
    await h.until(id(a), ['done']);
    expect(h.klod.sessionOf(CONV)).not.toBeNull();
    (h.klod as unknown as { sessions: Map<string, unknown> }).sessions.clear();
    const b = h.submit('Продолжим');
    await h.until(id(b), ['done']);
    const p = h.replies()[1].prompt as string;
    expect(p).toContain('Пользователь: Обсудим план A?');
    expect(p).toContain('Клод (обсуждение): Ответ на «Обсудим план A?»');
  });

  it('обрезанная история и длинные сообщения: контекст честно помечен неполным', async () => {
    const h = await setup();
    const f = h.flow as unknown as {
      push(c: string, s: string, text: string, taskId?: string | null): void;
      withContext(t: { id: string; text: string; actionText: string; conversationId: string }, r: string): { text: string; upto: number };
    };
    const task = { id: 'task-x', text: 'Сделай это', actionText: 'Сделай это', conversationId: CONV };
    f.push(CONV, 'user', 'Требование: файл report.txt со строкой ABC-123');
    for (let i = 0; i < 230; i++) f.push(CONV, i % 2 ? 'klod' : 'user', `реплика ${i}`);
    const cut = f.withContext(task, 'exec').text;
    expect(cut).toContain('[Контекст неполный: ');
    expect(cut).toContain('более ранних сообщений не переданы');
    expect(cut).toContain('не додумывай их, а спроси пользователя');
    expect(cut).not.toContain('ABC-123'); // выпало при обрезке — и это сказано
    expect(cut).toContain('реплика 229');
    expect(cut.endsWith('Сделай это')).toBe(true);
    // Короткая история, но слишком длинные сообщения: сокращение тоже отмечено.
    const conv2 = 'conv-00000000-0000-4000-8000-0000000000f2';
    for (let i = 0; i < 3; i++) f.push(conv2, 'user', 'x'.repeat(5000));
    const long = f.withContext({ ...task, conversationId: conv2 }, 'exec').text;
    expect(long).toContain('часть сообщений сокращена');
    expect(long).toContain(PREFACE);
  });
});

describe('проверка изменений Клода агентом Коди (задача 9)', () => {
  // Без trim: первая строка состояния начинается с пробела (« M a.txt»).
  const statusOf = (dir: string) => execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: dir, encoding: 'utf8', windowsHide: true, env }).split('\n').filter(Boolean).sort();
  const STEPS = [
    { tool: 'Edit', input: { file_path: 'a.txt' }, write: { file: 'a.txt', content: 'a\nновая строка\n' } },
    { tool: 'Write', input: { file_path: 'new/b.txt' }, write: { file: 'new/b.txt', content: 'новый файл\n' } },
    { del: 'c.txt' }
  ];
  const EXTRA = { 'c.txt': 'удалить\n' };
  const verdict = (o: object) => JSON.stringify({ verdict: 'no_issues', summary: '', findings: [], limitations: [], ...o });

  it('выполнение → снимок → review → проверка: три запроса; основная папка и execution не меняются', async () => {
    const h = await setup({ granted: true, extra: EXTRA, steps: STEPS });
    const mainHead = g(h.repo, 'rev-parse', 'HEAD');
    const a = h.submit('Добавь строку и новый файл, удали c.txt');
    const t = await h.until(id(a), ['done', 'failed']);
    expect(t).toMatchObject({ state: 'done', requests: 3, message: expect.stringContaining('Задание завершено · замечаний нет') });
    expect(h.tasks.filter((x) => x.taskId === id(a)).map((x) => x.state)).toEqual(expect.arrayContaining(['running', 'review_preparing', 'reviewing', 'done']));
    const v = h.lastReview()!;
    expect(v).toMatchObject({ state: 'no_issues', stale: false, attempts: 1, canRetry: false });
    expect(v.details.files.map((f) => [f.path, f.status])).toEqual([['a.txt', 'modified'], ['c.txt', 'deleted'], ['new/b.txt', 'added']]);
    expect(v.details.files.find((f) => f.path === 'c.txt')!.sha256).toBeNull();
    const ex = h.pair().copies.execution.path;
    const rv = h.pair().copies.review.path;
    // review — точно снимок; Git видит те же изменения, коммитов нет.
    expect(fs.readFileSync(path.join(rv, 'a.txt'))).toEqual(fs.readFileSync(path.join(ex, 'a.txt')));
    expect(fs.readFileSync(path.join(rv, 'new', 'b.txt'), 'utf8')).toBe('новый файл\n');
    expect(fs.existsSync(path.join(rv, 'c.txt'))).toBe(false);
    expect(statusOf(rv)).toEqual(statusOf(ex));
    expect(g(rv, 'rev-parse', 'HEAD')).toBe(h.pair().baseCommit);
    // Основная папка и execution не изменились.
    expect(statusOf(h.repo)).toEqual([]);
    expect(g(h.repo, 'rev-parse', 'HEAD')).toBe(mainHead);
    expect(statusOf(ex)).toEqual([' D c.txt', ' M a.txt', '?? new/b.txt']);
    // Коди: отдельная сессия «только чтение», данные в тексте, схема ответа.
    const turns = h.reviewTurns();
    expect(turns).toHaveLength(1);
    expect(turns[0].params.outputSchema).toEqual(REVIEW_SCHEMA);
    const text = turns[0].params.input[0].text as string;
    for (const s of ['Добавь строку и новый файл, удали c.txt', 'Готово: задание выполнено в копии.', '+новая строка', '### new/b.txt — добавлен в этом задании', '### c.txt — удалён в этом задании', 'Переданы все изменения этого задания', '=== ДАННЫЕ']) expect(text).toContain(s);
    const ts = h.codexLines().find((l) => l.method === 'thread/start');
    expect(ts.params).toMatchObject({ sandbox: 'read-only', developerInstructions: REVIEW_INSTRUCTIONS });
    expect(path.resolve(ts.params.cwd).toLowerCase().startsWith(path.resolve(h.repo).toLowerCase())).toBe(false);
    expect(h.starts()).toHaveLength(1);
  });

  it('«нужны исправления»: замечания, итог в контексте разговора; повтор проверенной версии не нужен', async () => {
    const reply = verdict({ verdict: 'changes_needed', summary: 'Есть ошибка.', findings: [{ file: 'a.txt', line: 2, severity: 'major', problem: 'Опечатка в строке', suggestion: 'Исправить слово' }] });
    const h = await setup({ granted: true, extra: EXTRA, steps: STEPS, review: { reply } });
    const a = h.submit('Добавь строку');
    expect(await h.until(id(a), ['done', 'failed'])).toMatchObject({ state: 'done', message: expect.stringContaining('нужны исправления') });
    const v = h.lastReview()!;
    expect(v).toMatchObject({ state: 'changes_needed', summary: 'Есть ошибка.', findings: [{ file: 'a.txt', line: 2, severity: 'major', problem: 'Опечатка в строке' }] });
    expect(h.flow.retryReview(CONV, v.versionId)).toMatchObject({ ok: false });
    const b = h.submit('Что скажешь о замечаниях?');
    await h.until(id(b), ['done']);
    expect(h.replies().at(-1).prompt).toContain('Коди (проверка изменений): Проверка Коди — анализ изменений; команды и тесты не запускались.');
    expect(h.replies().at(-1).prompt).toContain('a.txt:2: Опечатка в строке');
  });

  it('невалидный или свободный ответ проверки не считается проверкой', async () => {
    const bad = [
      'Всё хорошо, замечаний нет.',
      verdict({ verdict: 'changes_needed', findings: [{ file: 'zzz.txt', line: null, severity: 'minor', problem: 'x', suggestion: '' }] }),
      verdict({ findings: [{ file: 'a.txt', line: 1, severity: 'minor', problem: 'x', suggestion: '' }] }),
      verdict({ extra: 1 }),
      verdict({ verdict: 'approved' })
    ];
    for (const reply of bad) {
      const h = await setup({ granted: true, extra: EXTRA, steps: STEPS, review: { reply } });
      const a = h.submit('Добавь строку');
      expect(await h.until(id(a), ['done', 'failed']), reply).toMatchObject({ state: 'done', message: expect.stringContaining('изменения не проверены') });
      expect(h.lastReview(), reply).toMatchObject({ state: 'not_reviewed', canRetry: true, message: expect.stringContaining('не прошёл проверку') });
    }
  }, 180_000);

  it('посторонние изменения в review не затираются: подготовка останавливается с причиной', async () => {
    const h = await setup({ granted: true, extra: EXTRA, steps: [...STEPS, { tool: 'Write', input: { file_path: 'later.txt' }, write: { file: 'later.txt', content: 'позже\n' }, onlyIf: 'ещё' }] });
    const a = h.submit('Добавь строку');
    await h.until(id(a), ['done']);
    const rv = h.pair().copies.review.path;
    fs.writeFileSync(path.join(rv, 'a.txt'), 'чужое\n');
    fs.writeFileSync(path.join(rv, 'user.txt'), 'пользователь\n');
    const b = h.submit('Добавь ещё файл');
    expect(await h.until(id(b), ['done', 'failed'])).toMatchObject({ state: 'done', message: expect.stringContaining('не проверены') });
    expect(h.lastReview()).toMatchObject({ state: 'not_reviewed', message: expect.stringContaining('Dashboard не делал') });
    expect(fs.readFileSync(path.join(rv, 'a.txt'), 'utf8')).toBe('чужое\n');
    expect(fs.readFileSync(path.join(rv, 'user.txt'), 'utf8')).toBe('пользователь\n');
    expect(fs.existsSync(path.join(rv, 'later.txt'))).toBe(false);
    expect(h.reviewTurns()).toHaveLength(1);
  });

  it('опасные пути, защищённые файлы, ссылки, слишком большой снимок и неполный сбор — без проверки', async () => {
    for (const p of ['../x', 'a/../b', '.git/config', 'x/.GIT/y', '.claude/settings.json', 'CLAUDE.md', 'docs/agents.md', 'CON', 'aux.txt', 'a:b', 'GIT~1/x', 'dir./x', '/abs', 'C:/x', 'a\\b']) {
      expect(checkRelPath(p), p).not.toBeNull();
    }
    expect(checkRelPath('src/main.ts')).toBeNull();
    const cases: { steps: unknown[]; reason: string }[] = [
      { steps: [{ raw: { file: 'CLAUDE.md', content: 'новые инструкции' } }], reason: 'защищённый файл' },
      { steps: [{ raw: { file: 'big.bin', bytes: 2_100_000 } }], reason: 'слишком большой' },
      { steps: [{ junction: { link: 'lnk', target: '..' } }], reason: 'результат неполный' }
    ];
    for (const c of cases) {
      const h = await setup({ granted: true, steps: c.steps });
      const a = h.submit('Добавь файл');
      expect(await h.until(id(a), ['done', 'failed']), c.reason).toMatchObject({ state: 'done', message: expect.stringContaining(c.reason) });
      expect(h.reviewTurns()).toHaveLength(0);
      expect(statusOf(h.pair().copies.review.path)).toEqual([]);
      const lnk = path.join(h.pair().copies.execution.path, 'lnk');
      if (fs.existsSync(lnk)) fs.rmSync(lnk); // junction — только ссылка, цель не трогаем
    }
  });

  it('устаревший результат: execution изменился во время проверки; следующее задание — новая версия, старая устарела', async () => {
    const h = await setup({ granted: true, extra: EXTRA, review: { mode: 'review-slow' }, steps: [
      { tool: 'Edit', input: { file_path: 'a.txt' }, write: { file: 'a.txt', content: 'a\nпервое\n' }, onlyIf: 'первое' },
      { tool: 'Write', input: { file_path: 'two.txt' }, write: { file: 'two.txt', content: 'второе\n' }, onlyIf: 'второе' }
    ] });
    const a = h.submit('Добавь первое');
    await h.until(id(a), ['reviewing']);
    const ex = h.pair().copies.execution.path;
    fs.writeFileSync(path.join(ex, 'a.txt'), 'a\nправка пользователя\n');
    expect(await h.until(id(a), ['done'])).toMatchObject({ message: expect.stringContaining('замечаний нет') });
    const v1 = h.lastReview()!;
    expect(v1).toMatchObject({ state: 'no_issues', stale: true, canRetry: false });
  });

  it('второе задание — новая версия (накопительно), прежняя устарела; без изменений — без повторной проверки', async () => {
    const h = await setup({ granted: true, steps: [
      { tool: 'Edit', input: { file_path: 'a.txt' }, write: { file: 'a.txt', content: 'a\nпервое\n' }, onlyIf: 'первое' },
      { tool: 'Write', input: { file_path: 'two.txt' }, write: { file: 'two.txt', content: 'второе\n' }, onlyIf: 'второе' }
    ] });
    const a = h.submit('Добавь первое');
    await h.until(id(a), ['done']);
    const v1 = h.lastReview()!;
    const b = h.submit('Добавь второе');
    await h.until(id(b), ['done']);
    const v2 = h.lastReview()!;
    expect(v2.versionId).not.toBe(v1.versionId);
    expect(v2.details.files.map((f) => f.path)).toEqual(['a.txt', 'two.txt']);
    expect(h.lastReview(v1.versionId)).toMatchObject({ stale: true });
    expect(statusOf(h.pair().copies.review.path)).toEqual([' M a.txt', '?? two.txt']);
    const c = h.submit('Добавь третье');
    expect(await h.until(id(c), ['done'])).toMatchObject({ message: 'Изменения не требовались: Всё уже так, как просили.' });
    expect(h.reviewTurns()).toHaveLength(2);
    expect(h.starts()).toHaveLength(3);
  });

  it('«Стоп» во время проверки Коди и явный повтор без повторного выполнения; двойные вызовы', async () => {
    const h = await setup({ granted: true, extra: EXTRA, steps: STEPS, review: { mode: 'review-slow' } });
    const a = h.submit('Добавь строку');
    await h.until(id(a), ['reviewing']);
    await waitFor(() => h.reviewTurns().length === 1, 30_000, 'запрос проверки отправлен');
    expect(h.flow.isBusy()).toBe(true);
    expect(h.submit('Добавь ещё')).toMatchObject({ ok: false, reason: expect.stringContaining('проверка изменений') });
    await Promise.all([h.flow.stop(CONV), h.flow.stop(CONV)]);
    expect(await h.until(id(a), ['done'])).toMatchObject({ message: expect.stringContaining('проверка остановлена') });
    const v = h.lastReview()!;
    expect(v).toMatchObject({ state: 'not_reviewed', canRetry: true });
    // Запоздалое событие проверки другого задания не меняет задание.
    h.review.emit('event', { kind: 'review', conversationId: CONV, review: { ...v, taskId: 'task-чужое', state: 'reviewing' } });
    const r1 = h.flow.retryReview(CONV, v.versionId);
    const r2 = h.flow.retryReview(CONV, v.versionId);
    expect(r1).toEqual({ ok: true, taskId: id(a) }); // то же задание — карточка обновляется
    expect(r2).toMatchObject({ ok: false });
    expect(await h.until(id(a), ['done'])).toMatchObject({ message: expect.stringContaining('замечаний нет') });
    expect(h.lastReview(v.versionId)).toMatchObject({ state: 'no_issues', attempts: 2 });
    expect(h.starts()).toHaveLength(1);
    expect(h.reviewTurns()).toHaveLength(2);
  }, 90_000);

  it('ошибка Коди: результат Клода остаётся «Не проверены»; неподтверждённая остановка сохраняет блокировку', async () => {
    const h = await setup({ granted: true, extra: EXTRA, steps: STEPS, review: { mode: 'review-fail' } });
    const a = h.submit('Добавь строку');
    expect(await h.until(id(a), ['done'])).toMatchObject({ message: expect.stringContaining('изменения не проверены') });
    expect(h.lastReview()).toMatchObject({ state: 'not_reviewed', canRetry: true, message: expect.stringContaining('тестовый сбой проверки') });
    expect(fs.readFileSync(path.join(h.pair().copies.execution.path, 'a.txt'), 'utf8')).toBe('a\nновая строка\n');
    const u = await setup({ granted: true, extra: EXTRA, steps: STEPS, review: { mode: 'review-slow,review-ignore-interrupt' } });
    const b = u.submit('Добавь строку');
    await u.until(id(b), ['reviewing']);
    await waitFor(() => u.reviewTurns().length === 1, 30_000, 'запрос проверки отправлен');
    await u.flow.stop(CONV);
    expect(u.last(id(b))?.state).toBe('stop_unconfirmed');
    expect(u.flow.isBusy()).toBe(true);
    expect(u.submit('Ещё')).toMatchObject({ ok: false });
    await u.flow.stop(CONV); // второй «Стоп» завершает процесс Codex
    expect(await u.until(id(b), ['done'])).toMatchObject({ message: expect.stringContaining('остановлена') });
    expect(u.flow.isBusy()).toBe(false);
  }, 90_000);

  it('«Стоп» во время записи review: частичная запись журналируется, после «перезапуска» распознаётся и исправляется', async () => {
    let release!: () => void;
    let reached!: () => void;
    const at = new Promise<void>((r) => (reached = r));
    let n = 0;
    const beforeWrite = (rel: string) => (++n === 2 ? new Promise<void>((r) => { release = r; reached(); void rel; }) : Promise.resolve());
    const h = await setup({ granted: true, extra: EXTRA, steps: STEPS, beforeWrite });
    const a = h.submit('Добавь строку');
    await at;
    const rv = h.pair().copies.review.path;
    const stopping = h.flow.stop(CONV);
    release();
    await stopping;
    expect(await h.until(id(a), ['done'])).toMatchObject({ message: expect.stringContaining('остановлена') });
    const v = h.lastReview()!;
    expect(v).toMatchObject({ state: 'not_reviewed', canRetry: true });
    const copy = h.reviewStore.copy(h.repo)!;
    expect(copy.applying).not.toBeNull(); // частичная запись — не готовая версия
    expect(copy.applied).toBeNull();
    expect(statusOf(rv).length).toBeGreaterThan(0);
    expect(statusOf(rv).length).toBeLessThan(3);
    // «Авария»: остался временный файл записи; журнал читается заново, «идущая» проверка — прервана.
    fs.writeFileSync(path.join(rv, '.dashboard-review-tmp-0123456789ab'), 'обрывок');
    const j = JSON.parse(fs.readFileSync(path.join(h.data, 'review-journal.json'), 'utf8'));
    j.versions[0].state = 'reviewing';
    fs.writeFileSync(path.join(h.data, 'review-journal.json'), JSON.stringify(j));
    const reopened = new ReviewStore(h.data);
    expect(reopened.version(v.versionId)).toMatchObject({ state: 'interrupted' });
    expect(h.reviewTurns()).toHaveLength(0); // после «перезапуска» ничего не отправлено само
    // Явный повтор: частичная запись распознана, временный файл убран, версия перенесена и сверена.
    expect(h.flow.retryReview(CONV, v.versionId)).toMatchObject({ ok: true });
    expect(await h.until(id(a), ['done'])).toMatchObject({ message: expect.stringContaining('замечаний нет') });
    expect(statusOf(rv)).toEqual(statusOf(h.pair().copies.execution.path));
    expect(fs.existsSync(path.join(rv, '.dashboard-review-tmp-0123456789ab'))).toBe(false);
    expect(h.reviewStore.copy(h.repo)).toMatchObject({ applying: null, applied: { versionId: v.versionId } });
  });

  it('после ошибки или «Стопа» выполнения проверка не запускается', async () => {
    const h = await setup({ granted: true, steps: [{ tool: 'Write', input: { file_path: 'x.txt' }, write: { file: 'x.txt', content: 'x' } }, { tool: 'Bash', input: { command: 'dir' } }] });
    const a = h.submit('Добавь файл с нарушением');
    await h.until(id(a), ['failed']);
    await pause(1500);
    expect(h.reviewTurns()).toHaveLength(0);
    expect(h.reviews).toHaveLength(0);
  });
});

describe('границы проверяемого задания (задача 9.1)', () => {
  const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
  const reviewText = (h: Awaited<ReturnType<typeof setup>>, i: number) => h.reviewTurns()[i]!.params.input[0].text as string;
  const section = (text: string, from: string, to: string) => text.slice(text.indexOf(from), text.indexOf(to, text.indexOf(from)));

  it('прежние hello.txt и report.txt — контекст; Коди получает только review-demo.txt как изменение задания', async () => {
    const h = await setup({ granted: true, steps: [
      W('hello.txt', 'hello\n', 'первое'), W('report.txt', 'ABC-123\n', 'первое'), W('review-demo.txt', 'demo\n', 'демо')
    ] });
    const a = h.submit('Создай первое: hello.txt и report.txt');
    await h.until(id(a), ['done']);
    const ex = h.pair().copies.execution.path;
    const b = h.submit('Создай файл демо review-demo.txt и больше ничего');
    expect(await h.until(id(b), ['done'])).toMatchObject({ message: 'Задание завершено · замечаний нет.' });
    const v = h.lastReview()!;
    expect(v.scope).toEqual({
      known: true,
      task: [{ path: 'review-demo.txt', change: 'added', prior: false }],
      prior: [{ path: 'hello.txt', status: 'added', changedInTask: false }, { path: 'report.txt', status: 'added', changedInTask: false }]
    });
    const text = reviewText(h, 1);
    const own = section(text, '=== ДАННЫЕ: изменения этого задания', '=== ДАННЫЕ: ранее');
    expect(own).toContain('### review-demo.txt — добавлен в этом задании');
    expect(own).not.toContain('hello.txt');
    expect(own).not.toContain('report.txt');
    expect(text).toContain('- hello.txt — добавлен до задания, в этом задании не менялся');
    expect(text).toContain('- report.txt — добавлен до задания, в этом задании не менялся');
    expect(text).toContain('изменений в этом задании: 1; ранее существовавших изменений: 2');
    // Прежние файлы не тронуты ни в execution, ни в review; накопительная версия — в review.
    expect(fs.readFileSync(path.join(ex, 'hello.txt'), 'utf8')).toBe('hello\n');
    expect(fs.readFileSync(path.join(ex, 'report.txt'), 'utf8')).toBe('ABC-123\n');
    expect(v.details.files.map((f) => f.path)).toEqual(['hello.txt', 'report.txt', 'review-demo.txt']);
    const rv = h.pair().copies.review.path;
    for (const f of ['hello.txt', 'report.txt', 'review-demo.txt']) expect(fs.readFileSync(path.join(rv, f))).toEqual(fs.readFileSync(path.join(ex, f)));
  });

  it('повторное изменение прежнего файла: точная разница «до задания → после»; прежний новый файл — правка и удаление', async () => {
    const h = await setup({ granted: true, steps: [
      { tool: 'Edit', input: { file_path: 'a.txt' }, write: { file: 'a.txt', content: 'a\nпервое\n' }, onlyIf: 'первое' },
      W('n.txt', 'один\n', 'первое'),
      { tool: 'Edit', input: { file_path: 'a.txt' }, write: { file: 'a.txt', content: 'a\nпервое\nвторое\n' }, onlyIf: 'второе' },
      { tool: 'Edit', input: { file_path: 'n.txt' }, write: { file: 'n.txt', content: 'один\nдва\n' }, onlyIf: 'второе' },
      { del: 'n.txt', onlyIf: 'третье' }
    ] });
    const a = h.submit('Добавь первое');
    await h.until(id(a), ['done']);
    const b = h.submit('Добавь второе');
    await h.until(id(b), ['done']);
    expect(h.lastReview()!.scope.task).toEqual([
      { path: 'a.txt', change: 'modified', prior: true },
      { path: 'n.txt', change: 'modified', prior: true }
    ]);
    const second = section(reviewText(h, 1), '=== ДАННЫЕ: изменения этого задания', '=== ДАННЫЕ: ранее');
    expect(second).toContain('### a.txt — изменён в этом задании (файл был изменён ещё до задания)');
    expect(second).toContain('--- до задания');
    expect(second).toContain('+второе');
    expect(second).toContain('+два');
    expect(second).not.toContain('+первое'); // прежнее изменение — контекст, а не новое
    expect(second).not.toContain('+один');
    const c = h.submit('Добавь третье');
    await h.until(id(c), ['done']);
    expect(h.lastReview()!.scope.task).toEqual([{ path: 'n.txt', change: 'deleted', prior: true }]);
    const third = section(reviewText(h, 2), '=== ДАННЫЕ: изменения этого задания', '=== ДАННЫЕ: ранее');
    expect(third).toContain('### n.txt — удалён в этом задании');
    expect(third).toContain('(файл удалён)');
    expect(third).toContain('-один');
    expect(third).toContain('-два');
    expect(reviewText(h, 2)).toContain('- a.txt — изменён до задания, в этом задании не менялся');
  });

  it('новая задача без изменений файлов с иными требованиями — прежняя проверка не подставляется; ключ зависит от требований', async () => {
    const h = await setup({ granted: true, steps: [W('x.txt', 'x\n', 'первое')] });
    const a = h.submit('Добавь первое');
    await h.until(id(a), ['done']);
    const v1 = h.lastReview()!;
    const b = h.submit('Добавь в x.txt строку «y»');
    expect(await h.until(id(b), ['done'])).toMatchObject({ message: 'Изменения не требовались: Всё уже так, как просили.' });
    expect(h.reviewTurns()).toHaveLength(1);
    expect(h.lastReview()).toMatchObject({ versionId: v1.versionId, attempts: 1 });
    expect(reviewKey('A', 'B', 'требования 1', null)).not.toBe(reviewKey('A', 'B', 'требования 2', null));
    expect(reviewKey('A', 'B', 'т', null)).not.toBe(reviewKey('A', 'C', 'т', null));
    expect(reviewKey('A', 'B', 'т', null)).not.toBe(reviewKey('A', 'B', 'т', 'ver-x'));
  });

  it('исправление замечаний сохраняет исходные требования; неизменившееся исправление не выдаётся за успех', async () => {
    const reply = JSON.stringify({ verdict: 'changes_needed', summary: 'Нет строки ABC-123.', findings: [{ file: 'report.txt', line: 1, severity: 'major', problem: 'Нет строки ABC-123', suggestion: 'Добавить ABC-123' }], limitations: [] });
    const h = await setup({ granted: true, review: { reply }, steps: [
      W('report.txt', 'XYZ\n', 'Создай report.txt'), W('report.txt', 'ABC-123\n', 'Исправь')
    ] });
    const a = h.submit('Создай report.txt со строкой ABC-123');
    expect(await h.until(id(a), ['done'])).toMatchObject({ message: 'Задание завершено · нужны исправления.' });
    const v1 = h.lastReview()!;
    // Исправление: исполнитель получает просьбу, исходные требования и замечания.
    const b = h.flow.submit(CONV, 'Исправь замечания Коди к проверенной версии.', { ...OPTS, fixOf: v1.versionId });
    expect(b.ok).toBe(true);
    expect(await h.until(id(b), ['done'])).toMatchObject({ message: 'Задание завершено · нужны исправления.' });
    expect(h.analyses()).toHaveLength(1); // явное исправление — без нового анализа
    const execPrompt = h.starts()[1].prompt as string;
    expect(execPrompt).toContain('Исправь замечания Коди к проверенной версии.');
    expect(execPrompt).toContain('Исходные требования (они остаются в силе):\nСоздай report.txt со строкой ABC-123');
    expect(execPrompt).toContain('Нет строки ABC-123');
    const text = reviewText(h, 1);
    expect(section(text, '=== ДАННЫЕ: требования', '=== ДАННЫЕ: замечания')).toContain('Создай report.txt со строкой ABC-123');
    expect(text).toContain(`=== ДАННЫЕ: замечания предыдущей проверки версии ${v1.versionId}`);
    expect(h.lastReview()).toMatchObject({ fixOf: v1.versionId, scope: { task: [{ path: 'report.txt', change: 'modified', prior: true }] } });
    // Исправление, которое ничего не изменило: «замечания остаются», без нового запроса Коди.
    const v2 = h.lastReview()!;
    const c = h.flow.submit(CONV, 'Исправь ещё раз', { ...OPTS, fixOf: v2.versionId });
    // Заменитель снова «записал» то же содержимое и сообщил done, а изменений нет — не подтверждено (задача 14.2).
    expect(await h.until(id(c), ['done', 'failed'])).toMatchObject({ state: 'failed', message: expect.stringContaining('Выполнение не подтверждено: исполнитель сообщил о выполнении, но изменений в рабочей копии нет') });
    expect(h.reviewTurns()).toHaveLength(2);
    // «Не менять файлы» и чужая версия — отказ.
    expect(h.flow.submit(CONV, 'Исправь', { ...OPTS, noChanges: true, fixOf: v2.versionId })).toMatchObject({ ok: false });
    expect(h.flow.submit(CONV, 'Исправь', { ...OPTS, fixOf: 'ver-00000000-0000-4000-8000-000000000000' })).toMatchObject({ ok: false });
  });

  it('состояние до задания не сохранено полностью — задание не запускается, границы не угадываются', async () => {
    const h = await setup({ granted: true, steps: [{ raw: { file: 'big.bin', bytes: 2_100_000 }, onlyIf: 'первое' }] });
    const a = h.submit('Добавь первое');
    expect(await h.until(id(a), ['done'])).toMatchObject({ message: expect.stringContaining('слишком большой') });
    const b = h.submit('Добавь второе');
    expect(await h.until(id(b), ['failed', 'done'])).toMatchObject({ state: 'failed', message: expect.stringContaining('не удалось достоверно сохранить состояние execution до задания') });
    expect(h.starts()).toHaveLength(1); // второе задание не запускалось
    expect(h.reviewTurns()).toHaveLength(0);
  });

  it('старые записи журнала без состояния до задания: не проверки с известными границами; ничего не перезаписывается', async () => {
    const h = await setup({ granted: true, steps: [W('x.txt', 'x\n', 'первое')], review: { reply: JSON.stringify({ verdict: 'incomplete', summary: '', findings: [], limitations: ['часть не проверена'] }) } });
    const a = h.submit('Добавь первое');
    expect(await h.until(id(a), ['done'])).toMatchObject({ message: 'Задание завершено · проверка не завершена: часть не проверена.' });
    const file = path.join(h.data, 'review-journal.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const old = { ...j.versions[0], id: 'ver-00000000-0000-4000-8000-0000000000aa', state: 'not_reviewed', stale: false };
    delete old.scope; delete old.requirements; delete old.key; delete old.fixOf;
    j.versions.push(old);
    fs.writeFileSync(file, JSON.stringify(j));
    const before = fs.readFileSync(file, 'utf8');
    const store = new ReviewStore(h.data);
    const view = h.review.view(store.version(old.id)!);
    expect(view).toMatchObject({ canRetry: false, scope: { known: false, task: [], prior: [] } });
    expect(h.flow.retryReview(CONV, old.id)).toMatchObject({ ok: false });
    expect(h.flow.submit(CONV, 'Исправь', { ...OPTS, fixOf: old.id })).toMatchObject({ ok: false, reason: expect.stringContaining('без границ задания') });
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  });
});

describe('приёмка проверенной версии и перенос в основную папку (задача 10)', () => {
  const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
  const statusOf = (dir: string) => execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: dir, encoding: 'utf8', windowsHide: true, env }).split('\n').filter(Boolean).sort();
  const indexClean = (dir: string) => {
    try {
      execFileSync('git', ['diff', '--cached', '--quiet'], { cwd: dir, windowsHide: true, env });
      return true;
    } catch {
      return false;
    }
  };
  // Задание 1 — прежнее (hello.txt не принят); задание 2 — добавляет, изменяет и удаляет.
  const STEPS = [
    W('hello.txt', 'hello\n', 'первое'),
    W('review-demo.txt', 'demo\n', 'второе'),
    { tool: 'Edit', input: { file_path: 'a.txt' }, write: { file: 'a.txt', content: 'a\nновое\n' }, onlyIf: 'второе' },
    { del: 'c.txt', onlyIf: 'второе' }
  ];
  const twoTasks = async (o: SetupOptions = {}) => {
    const h = await setup({ granted: true, extra: { 'c.txt': 'удалить\n' }, steps: STEPS, ...o });
    const a = h.submit('Добавь первое');
    await h.until(id(a), ['done']);
    const b = h.submit('Добавь второе');
    await h.until(id(b), ['done']);
    const v = h.lastReview()!;
    expect(v.state).toBe('no_issues');
    return { h, v, b: id(b), head: g(h.repo, 'rev-parse', 'HEAD'), commits: g(h.repo, 'rev-list', '--count', 'HEAD') };
  };

  it('просмотр обязателен; перенос точный (добавление, изменение, удаление); прежние файлы не переносятся; HEAD и индекс не меняются', async () => {
    const { h, v, b, head, commits } = await twoTasks();
    expect(v.accept).toMatchObject({ status: 'available', viewed: false });
    expect(h.flow.acceptVersion(CONV, v.versionId)).toMatchObject({ ok: false, reason: expect.stringContaining('Сначала откройте результат') });
    const r = (await h.accept.result(v.versionId))!;
    expect(r.files.map((f) => [f.path, f.change])).toEqual([['a.txt', 'modified'], ['c.txt', 'deleted'], ['review-demo.txt', 'added']]);
    expect(r.files.find((f) => f.path === 'review-demo.txt')!.diff).toContain('+demo');
    expect(r.files.find((f) => f.path === 'a.txt')!.diff).toContain('+новое');
    expect(r.project).toMatchObject({ name: 'Проект', branch: 'main' });
    // Двойной вызов — один перенос.
    const x = h.flow.acceptVersion(CONV, v.versionId);
    const y = h.flow.acceptVersion(CONV, v.versionId);
    expect(x).toEqual({ ok: true, taskId: b });
    expect(y).toMatchObject({ ok: false });
    expect(await h.until(b, ['done'])).toMatchObject({ message: 'Перенесено в основную папку · изменения не закоммичены.' });
    const ex = h.pair().copies.execution.path;
    expect(fs.readFileSync(path.join(h.repo, 'review-demo.txt'))).toEqual(fs.readFileSync(path.join(ex, 'review-demo.txt')));
    expect(fs.readFileSync(path.join(h.repo, 'a.txt'))).toEqual(fs.readFileSync(path.join(ex, 'a.txt')));
    expect(fs.existsSync(path.join(h.repo, 'c.txt'))).toBe(false);
    expect(fs.existsSync(path.join(h.repo, 'hello.txt'))).toBe(false); // прежнее непринятое задание не переносится
    expect(statusOf(h.repo)).toEqual([' D c.txt', ' M a.txt', '?? review-demo.txt']);
    expect(g(h.repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(g(h.repo, 'rev-list', '--count', 'HEAD')).toBe(commits);
    expect(g(h.repo, 'symbolic-ref', '--short', 'HEAD')).toBe('main');
    expect(indexClean(h.repo)).toBe(true);
    expect(h.lastReview(v.versionId)!.accept).toMatchObject({ status: 'accepted', files: expect.arrayContaining([expect.objectContaining({ path: 'a.txt', op: 'modify', done: true })]) });
    // Повтор той же версии — нет, в том числе после «перезапуска».
    expect(h.flow.acceptVersion(CONV, v.versionId)).toMatchObject({ ok: false, reason: expect.stringContaining('уже перенесена') });
    const again = h.reopenAccept();
    expect(again.eligibility(h.reviewStore.version(v.versionId)!)).toContain('уже перенесена');
    expect(await again.accept(v.versionId)).toMatchObject({ ok: false });
  }, 240_000);

  it('зависимость от непринятого прежнего изменения обнаруживается и объясняется', async () => {
    const h = await setup({ granted: true, steps: [W('hello.txt', 'hello\n', 'первое'), W('hello.txt', 'hello\nещё\n', 'второе')] });
    await h.until(id(h.submit('Добавь первое')), ['done']);
    const b = h.submit('Добавь второе');
    await h.until(id(b), ['done']);
    const v = h.lastReview()!;
    expect(v.accept).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('hello.txt') });
    expect(v.accept.reason).toContain('ещё не принятые');
    await h.accept.result(v.versionId);
    expect(h.flow.acceptVersion(CONV, v.versionId)).toMatchObject({ ok: false, reason: expect.stringContaining('прежние') });
    expect(statusOf(h.repo)).toEqual([]);
  }, 240_000);

  it('грязная основная папка, другой HEAD или ветка, неподходящая версия — отказ; основная папка не меняется', async () => {
    const { h, v, b } = await twoTasks();
    await h.accept.result(v.versionId);
    fs.writeFileSync(path.join(h.repo, 'user.txt'), 'моё\n');
    h.flow.acceptVersion(CONV, v.versionId);
    expect(await h.until(b, ['done'])).toMatchObject({ message: expect.stringContaining('в основной папке есть изменения не от Dashboard (user.txt)') });
    expect(statusOf(h.repo)).toEqual(['?? user.txt']);
    fs.rmSync(path.join(h.repo, 'user.txt'));
    g(h.repo, 'checkout', '-q', '-b', 'другая');
    h.flow.acceptVersion(CONV, v.versionId);
    expect(await h.until(b, ['done'])).toMatchObject({ message: expect.stringContaining('другая ветка') });
    g(h.repo, 'checkout', '-q', 'main');
    g(h.repo, 'commit', '-q', '--allow-empty', '-m', 'ещё коммит');
    h.flow.acceptVersion(CONV, v.versionId);
    expect(await h.until(b, ['done'])).toMatchObject({ message: expect.stringContaining('HEAD основной папки отличается') });
    expect(statusOf(h.repo)).toEqual([]);
    // Версия с замечаниями — приёмка недоступна.
    const reply = JSON.stringify({ verdict: 'changes_needed', summary: 'Нет.', findings: [{ file: 'x.txt', line: null, severity: 'major', problem: 'плохо', suggestion: '' }], limitations: [] });
    const u = await setup({ granted: true, review: { reply }, steps: [W('x.txt', 'x\n', 'первое')] });
    await u.until(id(u.submit('Добавь первое')), ['done']);
    const uv = u.lastReview()!;
    expect(uv.accept).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('нужны исправления') });
  }, 240_000);

  it('опасные пути и ссылки в основной папке отклоняются; изменение execution после проверки не подменяет снимок', async () => {
    const h = await setup({ granted: true, steps: [W('sub/new.txt', 'новый\n', 'первое')] });
    const a = h.submit('Добавь первое');
    await h.until(id(a), ['done']);
    const v = h.lastReview()!;
    await h.accept.result(v.versionId);
    // Execution изменён после проверки — переносится проверенный снимок.
    const ex = h.pair().copies.execution.path;
    fs.writeFileSync(path.join(ex, 'sub', 'new.txt'), 'подмена\n');
    // Защищённый путь в версии (подделанная запись журнала) — отказ без записи.
    const file = path.join(h.data, 'review-journal.json');
    const saved = fs.readFileSync(file, 'utf8');
    const j = JSON.parse(saved);
    j.versions[0].scope.task[0].path = 'CLAUDE.md';
    j.versions[0].files[0].path = 'CLAUDE.md';
    fs.writeFileSync(file, JSON.stringify(j));
    expect(await h.accept.accept(v.versionId)).toMatchObject({ ok: false, reason: expect.stringContaining('защищённый') });
    expect(fs.existsSync(path.join(h.repo, 'CLAUDE.md'))).toBe(false);
    fs.writeFileSync(file, saved);
    // Ссылка в пути основной папки — отказ, за её пределы ничего не пишется.
    const outside = fresh('снаружи');
    fs.symlinkSync(outside, path.join(h.repo, 'sub'), 'junction');
    expect(await h.accept.accept(v.versionId)).toMatchObject({ ok: false });
    expect(fs.readdirSync(outside)).toEqual([]);
    fs.rmSync(path.join(h.repo, 'sub'));
    h.flow.acceptVersion(CONV, v.versionId);
    expect(await h.until(id(a), ['done'])).toMatchObject({ message: 'Перенесено в основную папку · изменения не закоммичены.' });
    expect(fs.readFileSync(path.join(h.repo, 'sub', 'new.txt'), 'utf8')).toBe('новый\n');
  }, 240_000);

  it('«Стоп» до записи — отмена; частичный сбой — не успех; восстановление; ручное изменение останавливает восстановление', async () => {
    let mode: 'block' | 'fail2' | 'none' = 'block';
    let release!: () => void;
    let reached!: () => void;
    let at = new Promise<void>((r) => (reached = r));
    let n = 0;
    const acceptBeforeWrite = async () => {
      n++;
      if (mode === 'block' && n === 1) await new Promise<void>((r) => { release = r; reached(); });
      if (mode === 'fail2' && n === 2) throw new Error('тестовый сбой записи');
    };
    const { h, v, b } = await twoTasks({ acceptBeforeWrite });
    await h.accept.result(v.versionId);
    // «Стоп» до первой записи.
    h.flow.acceptVersion(CONV, v.versionId);
    await at;
    const stopping = h.flow.stop(CONV);
    release();
    await stopping;
    expect(await h.until(b, ['done'])).toMatchObject({ message: 'Перенос отменён · основная папка не менялась.' });
    expect(statusOf(h.repo)).toEqual([]);
    // Сбой на втором файле — частичный перенос, не успех.
    mode = 'fail2';
    n = 0;
    h.flow.acceptVersion(CONV, v.versionId);
    expect(await h.until(b, ['done'])).toMatchObject({ message: expect.stringContaining('Перенос не завершён · основная папка изменена частично') });
    expect(statusOf(h.repo)).toHaveLength(1);
    expect(h.lastReview(v.versionId)!.accept.status).toBe('partial');
    expect(h.flow.acceptVersion(CONV, v.versionId)).toMatchObject({ ok: false, reason: expect.stringContaining('восстановите') });
    // Восстановление возвращает основную папку.
    mode = 'none';
    expect(h.flow.restoreAcceptance(CONV, v.versionId)).toMatchObject({ ok: true });
    expect(await h.until(b, ['done'])).toMatchObject({ message: 'Восстановлено · основная папка возвращена к состоянию до переноса.' });
    expect(statusOf(h.repo)).toEqual([]);
    // Снова частичный перенос, затем ручное изменение — восстановление останавливается, файл не тронут.
    mode = 'fail2';
    n = 0;
    h.flow.acceptVersion(CONV, v.versionId);
    await h.until(b, ['done']);
    const written = statusOf(h.repo)[0]!.slice(3);
    fs.writeFileSync(path.join(h.repo, written), 'ручная правка\n');
    h.flow.restoreAcceptance(CONV, v.versionId);
    expect(await h.until(b, ['done'])).toMatchObject({ message: expect.stringContaining('изменён после переноса') });
    expect(fs.readFileSync(path.join(h.repo, written), 'utf8')).toBe('ручная правка\n');
    expect(h.lastReview(v.versionId)!.accept.status).toBe('restore_stopped');
    at = Promise.resolve();
  }, 240_000);

  it('закрытие во время записи — безопасная точка; после «перезапуска» состояние показано, ничего не возобновляется', async () => {
    let release!: () => void;
    let reached!: () => void;
    const at = new Promise<void>((r) => (reached = r));
    let n = 0;
    const acceptBeforeWrite = async () => {
      if (++n === 2) await new Promise<void>((r) => { release = r; reached(); });
    };
    const { h, v } = await twoTasks({ acceptBeforeWrite });
    await h.accept.result(v.versionId);
    const run = h.accept.accept(v.versionId);
    await at;
    const closing = h.accept.shutdown();
    release();
    await closing;
    expect(await run).toMatchObject({ ok: false, partial: true });
    expect(statusOf(h.repo)).toHaveLength(1);
    // «Авария» посреди записи: запись журнала «writing» после перезапуска — частичный перенос.
    const file = path.join(h.data, 'accept-journal.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    j.entries[j.entries.length - 1].state = 'writing';
    fs.writeFileSync(file, JSON.stringify(j));
    const reopened = h.reopenAccept();
    expect(reopened.view(h.reviewStore.version(v.versionId)!)).toMatchObject({ status: 'partial', message: expect.stringContaining('Ничего не возобновлялось') });
    expect(statusOf(h.repo)).toHaveLength(1);
    expect(await reopened.restore(v.versionId)).toMatchObject({ ok: true });
    expect(statusOf(h.repo)).toEqual([]);
  }, 240_000);

  it('команды проекта (фильтры Git) не запускаются при переносе; HEAD и индекс не меняются', async () => {
    // Копии с активными фильтрами не готовятся (задача 8.2), поэтому фильтр включается в основной
    // папке после проверки — перед самым переносом. Его команда оставила бы файл-метку.
    const marker = path.join(root, `marker-${Date.now()}.txt`).replace(/\\/g, '/');
    // Меняется отслеживаемый a.txt: обычная команда Git запустила бы для него фильтр.
    const h = await setup({ granted: true, steps: [{ tool: 'Edit', input: { file_path: 'a.txt' }, write: { file: 'a.txt', content: 'a\nновое\n' }, onlyIf: 'первое' }], extra: { '.gitattributes': '*.txt filter=mark\n' } });
    const a = h.submit('Добавь первое');
    await h.until(id(a), ['done']);
    const v = h.lastReview()!;
    const head = g(h.repo, 'rev-parse', 'HEAD');
    g(h.repo, 'config', 'filter.mark.clean', `touch "${marker}" && cat`);
    g(h.repo, 'config', 'filter.mark.smudge', `touch "${marker}" && cat`);
    fs.rmSync(marker, { force: true });
    await h.accept.result(v.versionId);
    h.flow.acceptVersion(CONV, v.versionId);
    expect(await h.until(id(a), ['done'])).toMatchObject({ message: 'Перенесено в основную папку · изменения не закоммичены.' });
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(path.join(h.repo, 'a.txt'), 'utf8')).toBe('a\nновое\n');
    // Контроль: обычный git diff в этой папке фильтр запускает — значит, проверка выше осмысленна.
    execFileSync('git', ['diff'], { cwd: h.repo, windowsHide: true, env });
    expect(fs.existsSync(marker)).toBe(true);
    fs.rmSync(marker, { force: true });
    g(h.repo, 'config', '--unset', 'filter.mark.clean');
    g(h.repo, 'config', '--unset', 'filter.mark.smudge');
    expect(g(h.repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(indexClean(h.repo)).toBe(true);
  }, 240_000);
});

describe('восстановление: идентичность проекта (доработка 10.1)', () => {
  const W = (file: string, content: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content } });
  const statusOf = (dir: string) => execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: dir, encoding: 'utf8', windowsHide: true, env }).split('\n').filter(Boolean).sort();
  /** Частичный перенос: test.txt добавлен, на втором файле — сбой. */
  const partial = async () => {
    let n = 0;
    const h = await setup({ granted: true, steps: [W('test.txt', 'test\n'), W('zz.txt', 'zz\n')], acceptBeforeWrite: async () => { if (++n === 2) throw new Error('тестовый сбой записи'); } });
    const a = h.submit('Добавь test.txt и zz.txt');
    await h.until(id(a), ['done']);
    const v = h.lastReview()!;
    await h.accept.result(v.versionId);
    expect(await h.accept.accept(v.versionId)).toMatchObject({ ok: false, partial: true });
    expect(statusOf(h.repo)).toEqual(['?? test.txt']);
    return { h, v };
  };

  it('подмена корня junction, другой репозиторий, другой выбранный проект — без файловых изменений; затем обычное восстановление', async () => {
    const { h, v } = await partial();
    const moved = `${h.repo}-перенесён`;
    // 1. Корень заменён junction на чужую папку с test.txt того же содержимого.
    fs.renameSync(h.repo, moved);
    const other = fresh('чужая');
    fs.writeFileSync(path.join(other, 'test.txt'), 'test\n');
    fs.symlinkSync(other, h.repo, 'junction');
    expect(await h.accept.restore(v.versionId)).toMatchObject({ ok: false, reason: expect.stringContaining('подменена') });
    expect(fs.readFileSync(path.join(other, 'test.txt'), 'utf8')).toBe('test\n');
    fs.rmSync(h.repo);
    // 2. На месте основной папки — другой репозиторий с тем же test.txt.
    makeRepo(h.repo, 'другой\n');
    fs.writeFileSync(path.join(h.repo, 'test.txt'), 'test\n');
    expect(await h.accept.restore(v.versionId)).toMatchObject({ ok: false, reason: expect.stringContaining('другой') });
    expect(fs.readFileSync(path.join(h.repo, 'test.txt'), 'utf8')).toBe('test\n');
    fs.rmSync(h.repo, { recursive: true, force: true });
    fs.renameSync(moved, h.repo);
    // 3. Выбран другой проект.
    const project2 = fresh('другой проект');
    makeRepo(project2);
    h.setProject(project2);
    expect(await h.accept.restore(v.versionId)).toMatchObject({ ok: false, reason: expect.stringContaining('другой проект') });
    expect(h.flow.restoreAcceptance(CONV, v.versionId)).toMatchObject({ ok: false });
    expect(statusOf(h.repo)).toEqual(['?? test.txt']);
    h.setProject(h.repo);
    // Принадлежность доказана — восстановление проходит; грязь от самого переноса допустима.
    expect(await h.accept.restore(v.versionId)).toMatchObject({ ok: true });
    expect(statusOf(h.repo)).toEqual([]);
  }, 240_000);

  it('временные файлы — только по записанным путям: посторонний .dashboard-accept-tmp-<12 hex> сохраняется', async () => {
    const { h, v } = await partial();
    const foreign = path.join(h.repo, '.dashboard-accept-tmp-0123456789ab');
    fs.writeFileSync(foreign, 'чужой файл\n');
    // «Авария» посреди записи zz.txt: в журнале записан точный путь его временного файла.
    const ours = path.join(h.repo, '.dashboard-accept-tmp-aaaaaaaaaaaa');
    fs.writeFileSync(ours, 'обрывок');
    const file = path.join(h.data, 'accept-journal.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    j.entries.at(-1).files.find((f: { path: string }) => f.path === 'zz.txt').tmp = ours;
    fs.writeFileSync(file, JSON.stringify(j));
    expect(await h.reopenAccept().restore(v.versionId)).toMatchObject({ ok: true });
    expect(fs.existsSync(ours)).toBe(false);
    expect(fs.readFileSync(foreign, 'utf8')).toBe('чужой файл\n');
    expect(fs.existsSync(path.join(h.repo, 'test.txt'))).toBe(false);
  }, 240_000);

  it('старая запись без сведений об идентичности автоматически не восстанавливается', async () => {
    const { h, v } = await partial();
    const file = path.join(h.data, 'accept-journal.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    delete j.entries.at(-1).identity;
    fs.writeFileSync(file, JSON.stringify(j));
    expect(await h.reopenAccept().restore(v.versionId)).toMatchObject({ ok: false, reason: expect.stringContaining('нет сведений об идентичности') });
    expect(statusOf(h.repo)).toEqual(['?? test.txt']);
  }, 240_000);
});

describe('автопилот проекта и последовательные переносы (задача 11)', () => {
  const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
  const statusOf = (dir: string) => execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: dir, encoding: 'utf8', windowsHide: true, env }).split('\n').filter(Boolean).sort();
  const indexClean = (dir: string) => {
    try {
      execFileSync('git', ['diff', '--cached', '--quiet'], { cwd: dir, windowsHide: true, env });
      return true;
    } catch {
      return false;
    }
  };
  const DONE = 'Сделано · проверено Коди · перенесено.';
  const run = async (h: Awaited<ReturnType<typeof setup>>, text: string) => {
    const a = h.submit(text);
    expect(a.ok).toBe(true);
    return h.until(id(a), ['done', 'failed']);
  };

  it('одно включение, два задания — два автоматических переноса; второе меняет файл первого; без просмотра и «Принять»', async () => {
    const h = await setup({ granted: true, steps: [W('one.txt', '1\n', 'первое'), W('one.txt', '1\n2\n', 'второе'), W('two.txt', '2\n', 'второе')] });
    const head = g(h.repo, 'rev-parse', 'HEAD');
    await h.enableAutopilot();
    expect(await run(h, 'Добавь первое')).toMatchObject({ message: DONE, requests: 3 });
    const v1 = h.lastReview()!;
    expect(v1.accept).toMatchObject({ status: 'accepted', mode: 'auto', viewed: false }); // отметка просмотра не подделана
    expect(fs.readFileSync(path.join(h.repo, 'one.txt'), 'utf8')).toBe('1\n');
    expect(await run(h, 'Добавь второе')).toMatchObject({ message: DONE });
    const v2 = h.lastReview()!;
    expect(v2.scope.task).toEqual([{ path: 'one.txt', change: 'modified', prior: true }, { path: 'two.txt', change: 'added', prior: false }]);
    expect(fs.readFileSync(path.join(h.repo, 'one.txt'), 'utf8')).toBe('1\n2\n');
    expect(fs.readFileSync(path.join(h.repo, 'two.txt'), 'utf8')).toBe('2\n');
    expect(statusOf(h.repo)).toEqual(['?? one.txt', '?? two.txt']);
    expect(g(h.repo, 'rev-parse', 'HEAD')).toBe(head);
    expect(indexClean(h.repo)).toBe(true);
    expect(Object.keys(h.ledger.get(h.repo)!.files).sort()).toEqual(['one.txt', 'two.txt']);
    // Повторно не переносится.
    expect(await h.accept.accept(v2.versionId, { authorize: () => null })).toMatchObject({ ok: false, reason: expect.stringContaining('уже перенесена') });
  }, 300_000);

  it('ручной режим прежний, но последовательные ручные приёмки теперь возможны без коммита', async () => {
    const h = await setup({ granted: true, steps: [W('one.txt', '1\n', 'первое'), W('one.txt', '1\n2\n', 'второе')] });
    expect(await run(h, 'Добавь первое')).toMatchObject({ message: 'Задание завершено · замечаний нет.' });
    expect(statusOf(h.repo)).toEqual([]);
    const v1 = h.lastReview()!;
    expect(h.flow.acceptVersion(CONV, v1.versionId)).toMatchObject({ ok: false, reason: expect.stringContaining('Сначала откройте результат') });
    await h.accept.result(v1.versionId);
    h.flow.acceptVersion(CONV, v1.versionId);
    await waitFor(() => h.lastReview(v1.versionId)?.accept.status === 'accepted', 60_000, 'перенос 1');
    expect(await run(h, 'Добавь второе')).toMatchObject({ message: 'Задание завершено · замечаний нет.' });
    const v2 = h.lastReview()!;
    expect(v2.accept.status).toBe('available');
    await h.accept.result(v2.versionId);
    h.flow.acceptVersion(CONV, v2.versionId);
    await waitFor(() => h.lastReview(v2.versionId)?.accept.status === 'accepted', 60_000, 'перенос 2');
    expect(fs.readFileSync(path.join(h.repo, 'one.txt'), 'utf8')).toBe('1\n2\n');
    expect(h.lastReview(v2.versionId)!.accept.mode).toBe('manual');
  }, 300_000);

  it('чужие изменения, staging, ручная правка перенесённого файла и смена HEAD блокируют автоматический перенос', async () => {
    const h = await setup({ granted: true, steps: [
      W('one.txt', '1\n', 'первое'), W('b.txt', 'b\n', 'второе'), W('c.txt', 'c\n', 'третье'), W('d.txt', 'd\n', 'четвёртое'), W('e.txt', 'e\n', 'пятое')
    ] });
    await h.enableAutopilot();
    expect(await run(h, 'Добавь первое')).toMatchObject({ message: DONE });
    fs.writeFileSync(path.join(h.repo, 'user.txt'), 'моё\n');
    expect(await run(h, 'Добавь второе')).toMatchObject({ message: expect.stringContaining('не перенесено: в основной папке есть изменения не от Dashboard (user.txt)') });
    fs.rmSync(path.join(h.repo, 'user.txt'));
    g(h.repo, 'add', 'one.txt');
    expect(await run(h, 'Добавь третье')).toMatchObject({ message: expect.stringContaining('не перенесено: в индексе основной папки есть изменения') });
    g(h.repo, 'rm', '-q', '--cached', 'one.txt');
    fs.writeFileSync(path.join(h.repo, 'one.txt'), 'ручная правка\n');
    expect(await run(h, 'Добавь четвёртое')).toMatchObject({ message: expect.stringContaining('изменён вне Dashboard') });
    fs.writeFileSync(path.join(h.repo, 'one.txt'), '1\n');
    g(h.repo, 'commit', '-q', '--allow-empty', '-m', 'ручной коммит');
    expect(await run(h, 'Добавь пятое')).toMatchObject({ message: expect.stringContaining('не перенесено: HEAD') });
    // Перенесён только первый файл; остальное — нет.
    expect(statusOf(h.repo)).toEqual(['?? one.txt']);
  }, 400_000);

  it('непринятые зависимости и неполная проверка останавливают; старые непринятые файлы не попадают в основную папку', async () => {
    const h = await setup({ granted: true, steps: [W('hello.txt', 'hello\n', 'первое'), W('hello.txt', 'hello\nещё\n', 'второе'), W('new.txt', 'new\n', 'третье')] });
    expect(await run(h, 'Добавь первое')).toMatchObject({ message: 'Задание завершено · замечаний нет.' }); // автопилот ещё выключен
    await h.enableAutopilot();
    expect(statusOf(h.repo)).toEqual([]); // старая ожидающая версия после включения не переносится
    expect(await run(h, 'Добавь второе')).toMatchObject({ message: expect.stringContaining('прежние, ещё не принятые') });
    expect(await run(h, 'Добавь третье')).toMatchObject({ message: DONE });
    expect(statusOf(h.repo)).toEqual(['?? new.txt']); // hello.txt (непринятый) не попал
    const reply = JSON.stringify({ verdict: 'incomplete', summary: '', findings: [], limitations: ['часть не проверена'] });
    const u = await setup({ granted: true, review: { reply }, steps: [W('x.txt', 'x\n', 'первое')] });
    await u.enableAutopilot();
    expect(await run(u, 'Добавь первое')).toMatchObject({ message: 'Задание завершено · проверка не завершена: часть не проверена.' });
    expect(statusOf(u.repo)).toEqual([]);
  }, 400_000);

  it('выключение автопилота во время работы — перенос не начинается', async () => {
    const h = await setup({ granted: true, review: { mode: 'review-slow' }, steps: [W('x.txt', 'x\n', 'первое')] });
    await h.enableAutopilot();
    const a = h.submit('Добавь первое');
    await h.until(id(a), ['reviewing']);
    h.autopilot.setEnabled(h.repo, false);
    expect(await h.until(id(a), ['done'])).toMatchObject({ message: 'Задание завершено · замечаний нет.' });
    expect(statusOf(h.repo)).toEqual([]);
    // Повторное включение — по прежнему разрешению, без нового подтверждения.
    expect(h.autopilot.setEnabled(h.repo, true)).toBe(true);
    const ident = await h.accept.identityOf(h.repo);
    expect(!('error' in ident) && h.autopilot.active(h.repo, ident)).toBeTruthy();
  }, 300_000);

  it('частичный сбой автопереноса, перезапуск и восстановление; следующий перенос — после восстановления', async () => {
    let n = 0;
    let fail = true;
    const h = await setup({ granted: true, steps: [W('a1.txt', '1\n', 'первое'), W('a2.txt', '2\n', 'первое'), W('b.txt', 'b\n', 'второе')], acceptBeforeWrite: async () => { if (fail && ++n === 2) throw new Error('тестовый сбой записи'); } });
    await h.enableAutopilot();
    const v1msg = await run(h, 'Добавь первое');
    expect(v1msg).toMatchObject({ message: expect.stringContaining('перенос не завершён') });
    const v1 = h.lastReview()!;
    expect(h.reopenAccept().view(h.reviewStore.version(v1.versionId)!)).toMatchObject({ status: 'partial' });
    fail = false;
    expect(await run(h, 'Добавь второе')).toMatchObject({ message: expect.stringContaining('не перенесено') });
    expect(await h.accept.restore(v1.versionId)).toMatchObject({ ok: true });
    expect(statusOf(h.repo)).toEqual([]);
    expect(h.ledger.get(h.repo)).toBeNull(); // частичный перенос в журнал ожидаемого состояния не попал
  }, 300_000);

  it('разрешение не действует для подменённого проекта или других прав; повреждённые настройка и журнал — без молчаливого включения', async () => {
    const h = await setup({ granted: true, steps: [W('x.txt', 'x\n', 'первое'), W('y.txt', 'y\n', 'второе')] });
    await h.enableAutopilot();
    const file = path.join(h.data, 'autopilot.json');
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    const key = Object.keys(j.grants)[0]!;
    j.grants[key].identity.roots = '0000000000000000000000000000000000000000';
    fs.writeFileSync(file, JSON.stringify(j));
    expect(await run(h, 'Добавь первое')).toMatchObject({ message: 'Задание завершено · замечаний нет.' });
    expect(statusOf(h.repo)).toEqual([]);
    const ident = await h.accept.identityOf(h.repo);
    if ('error' in ident) throw new Error(ident.error);
    j.grants[key].identity = ident;
    j.grants[key].scope = AUTOPILOT_SCOPE + ':расширено';
    fs.writeFileSync(file, JSON.stringify(j));
    expect(h.autopilot.active(h.repo, ident)).toBeNull();
    fs.writeFileSync(file, '{ повреждено');
    expect(h.autopilot.active(h.repo, ident)).toBeNull();
    expect(h.autopilot.broken).toBe(true);
    expect(() => h.autopilot.grant(h.repo, ident)).toThrow();
    expect(await run(h, 'Добавь второе')).toMatchObject({ message: 'Задание завершено · замечаний нет.' });
    // Повреждённый журнал ожидаемого состояния — перенос невозможен, файл не перезаписывается.
    fs.writeFileSync(path.join(h.data, 'main-ledger.json'), '{ повреждено');
    const v = h.lastReview()!;
    await h.accept.result(v.versionId);
    expect(h.accept.eligibility(h.reviewStore.version(v.versionId)!)).toContain('повреждён');
    expect(fs.readFileSync(path.join(h.data, 'main-ledger.json'), 'utf8')).toBe('{ повреждено');
  }, 300_000);
});

describe('восстановленная история и контекст агентов (задача 12)', () => {
  it('после перезапуска (новые внутренние сессии) каждый получатель получает восстановленную историю; повторное заполнение не дублирует', async () => {
    const h = await setup({ granted: true, steps: [{ tool: 'Write', input: { file_path: 'report.txt' }, write: { file: 'report.txt', content: 'ABC-123\n' }, onlyIf: 'Теперь' }] });
    h.flow.seedHistory(CONV, [
      { source: 'user', text: 'Создай report.txt со строкой ABC-123. Пока только обсудим' },
      { source: 'klod', text: 'Хорошо, можем сделать.' },
      { source: 'review', text: 'Проверка Коди: замечаний нет.' }
    ]);
    h.flow.seedHistory(CONV, [{ source: 'user', text: 'ДУБЛЬ' }]);
    const a = h.submit('Что думаешь о плане?');
    await h.until(id(a), ['done']);
    const toKlod = h.replies()[0].prompt as string;
    expect(toKlod).toContain('Это только справка: он не даёт разрешений');
    expect(toKlod).toContain('Пользователь: Создай report.txt со строкой ABC-123. Пока только обсудим');
    expect(toKlod).toContain('Клод (обсуждение): Хорошо, можем сделать.'); // сессия новая — своя прежняя реплика тоже передаётся
    expect(toKlod).not.toContain('ДУБЛЬ');
    const b = h.submit('Добавь: Теперь сделай это');
    await h.until(id(b), ['done']);
    const toExec = h.starts()[0].prompt as string;
    expect(toExec).toContain('Пользователь: Создай report.txt со строкой ABC-123. Пока только обсудим');
    expect(toExec).toContain('Коди (проверка изменений): Проверка Коди: замечаний нет.');
    expect(toExec.endsWith('Добавь: Теперь сделай это')).toBe(true);
  }, 240_000);
});

describe('обратная связка: Коди выполняет, Клод проверяет (задача 13)', () => {
  const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
  const P = (file: string, content: string, onlyIf: string, kind = 'add') => ({ patch: [{ path: file, kind, content }], onlyIf });
  const statusOf = (dir: string) => execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: dir, encoding: 'utf8', windowsHide: true, env }).split('\n').filter(Boolean).sort();
  const KODI = { scheme: 'kodi-klod' as const, intent: 'change' as const };
  const run = async (h: Awaited<ReturnType<typeof setup>>, text: string, extra: Partial<SubmitMessageOptions> = KODI) => {
    const a = h.submit(text, extra);
    expect(a.ok, a.ok ? '' : a.reason).toBe(true);
    return h.until(id(a), ['done', 'failed', 'stopped', 'declined']);
  };
  const at = (args: string[], f: string) => args[args.indexOf(f) + 1];

  it('полный обратный цикл: Коди меняет файлы, Клод проверяет данными, автопилот переносит точный снимок', async () => {
    const h = await setup({
      grantedKodi: true,
      kodiExec: { steps: [{ patch: [{ path: 'a.txt', kind: 'update', content: 'a\nКоди\n' }, { path: 'src/b.txt', kind: 'add', content: 'новый\n' }] }], report: 'Изменил a.txt, добавил src/b.txt.' }
    });
    await h.enableAutopilot();
    const t = await run(h, 'Добавь строку и файл');
    expect(t).toMatchObject({ state: 'done', message: 'Сделано · проверено Клодом · перенесено.', roles: { executor: 'kodi', reviewer: 'klod' } });
    const stages = h.tasks.filter((x) => x.taskId === t.taskId);
    expect(stages.every((x) => x.roles?.executor === 'kodi' && x.roles?.reviewer === 'klod')).toBe(true);
    expect(stages.map((x) => x.message)).toEqual(expect.arrayContaining(['Коди выполняет', 'Клод проверяет']));
    // Основная папка — ровно проверенный снимок.
    expect(fs.readFileSync(path.join(h.repo, 'a.txt'), 'utf8')).toBe('a\nКоди\n');
    expect(fs.readFileSync(path.join(h.repo, 'src', 'b.txt'), 'utf8')).toBe('новый\n');
    const v = h.lastReview()!;
    expect(v).toMatchObject({ state: 'no_issues', roles: { executor: 'kodi', reviewer: 'klod' } });
    expect(v.accept).toMatchObject({ status: 'accepted', mode: 'auto' });
    // Отдельные сессии: Клод не выполнял, Коди не проверял; одна проверка Клодом, одно задание Коди.
    expect(h.starts()).toHaveLength(0);
    expect(h.reviewTurns()).toHaveLength(0);
    expect(h.klodReviews()).toHaveLength(1);
    expect(h.execLines().filter((l) => l.method === 'turn/start')).toHaveLength(1);
    // Проверка Клодом — без файловых инструментов и команд, данные — в тексте.
    const rv = h.klodReviews()[0];
    expect(at(rv.args, '--tools')).toBe('');
    expect(at(rv.args, '--disallowedTools')).toContain('Read');
    expect(rv.args).not.toContain('--restricted');
    expect(at(rv.args, '--system-prompt')).toContain('Ты — Клод, проверяющий');
    expect(at(rv.args, '--system-prompt')).toContain('исполнитель Коди');
    expect(rv.prompt).toContain('исполнитель Коди сделал в ЭТОМ задании');
    expect(rv.prompt).toContain('Добавь строку и файл');
    expect(rv.prompt).toContain('Изменил a.txt, добавил src/b.txt.');
    expect(rv.prompt).toContain('+Коди');
    // Задание Коди — новая сессия в execution, данные файлов — в тексте.
    const turn = h.execLines().find((l) => l.method === 'turn/start');
    expect(turn.params.input[0].text).toContain('Добавь строку и файл');
    expect(turn.params.input[0].text).toContain('### a.txt');
    expect(h.execLines().find((l) => l.method === 'thread/start').params).toMatchObject({ cwd: h.pair().copies.execution.path, sandbox: 'read-only', approvalsReviewer: 'user' });
    expect(h.execution.lastRun(h.repo)).toMatchObject({ state: 'completed', agent: 'kodi' });
    // Контекст: отчёт Коди — от «Коди (выполнение)», итог — от проверки Клода.
    const s = h.submit('Что сделано?', { discussWith: 'klod', intent: 'discuss' });
    await h.until(id(s), ['done', 'failed']);
    const reply = h.replies().at(-1)!.prompt as string;
    expect(reply).toContain('Коди (выполнение): Изменил a.txt, добавил src/b.txt.');
    expect(reply).toContain('Клод (проверка изменений): Проверка Клода — анализ изменений; команды и тесты не запускались. Проверка Клода: замечаний нет.');
  }, 240_000);

  it('прежняя схема без изменений; ручной режим — приёмка; разрешения исполнителей раздельные', async () => {
    const h = await setup({ granted: true, steps: [W('one.txt', '1\n', 'первое')], kodiExec: { steps: [P('two.txt', '2\n', 'второе')] } });
    const t1 = await run(h, 'Добавь первое', { intent: 'change' });
    expect(t1).toMatchObject({ state: 'done', message: 'Задание завершено · замечаний нет.', roles: { executor: 'klod', reviewer: 'kodi' } });
    expect(h.starts()).toHaveLength(1);
    expect(h.reviewTurns()).toHaveLength(1);
    expect(h.lastReview()).toMatchObject({ roles: { executor: 'klod', reviewer: 'kodi' }, accept: { status: 'available' } });
    // Разрешение Клода не даёт права Коди: нужно отдельное подтверждение.
    const a2 = h.submit('Добавь второе', KODI);
    const c = await h.until(id(a2), ['awaiting_consent', 'failed']);
    expect(c.consent).toMatchObject({ executor: 'kodi', tools: ['apply_patch: добавить файл', 'apply_patch: изменить файл'] });
    await h.flow.respond(id(a2), true);
    const t2 = await h.until(id(a2), ['done', 'failed']);
    expect(t2).toMatchObject({ message: 'Задание завершено · замечаний нет.', roles: { executor: 'kodi', reviewer: 'klod' } });
    // Ручной режим: ничего не перенесено без «Принять»; изменения второго задания не включают файл первого.
    expect(statusOf(h.repo)).toEqual([]);
    const v2 = h.lastReview()!;
    expect(v2.scope.task).toEqual([{ path: 'two.txt', change: 'added', prior: false }]);
    expect(v2.scope.prior.map((p) => p.path)).toEqual(['one.txt']);
    expect(v2.accept.status).toBe('available');
    expect(h.klodReviews().at(-1)!.prompt).toContain('one.txt — добавлен до задания, в этом задании не менялся');
  }, 240_000);

  it('невалидный ответ Клода и неполная проверка не разрешают автоперенос', async () => {
    for (const k of [
      { review: { reply: JSON.stringify({ verdict: 'no_issues', summary: 'ок', findings: [{ file: 'a.txt' }], limitations: [] }) }, want: 'ответ Клод не прошёл проверку' },
      { review: { mode: 'review-none' }, want: 'Клод не вернул структурированный результат проверки' },
      { review: { reply: JSON.stringify({ verdict: 'incomplete', summary: '', findings: [], limitations: ['не хватает данных'] }) }, want: 'проверка не завершена: не хватает данных' }
    ]) {
      const h = await setup({ grantedKodi: true, klodReview: k.review, kodiExec: { steps: [P('x.txt', 'x\n', 'Добавь')] } });
      await h.enableAutopilot();
      const t = await run(h, 'Добавь x');
      expect(t.message, k.want).toContain(k.want);
      expect(statusOf(h.repo), k.want).toEqual([]);
      expect(h.lastReview()!.accept.status, k.want).not.toBe('accepted');
    }
  }, 300_000);

  it('недоступный агент — понятная причина до выполнения, без скрытой замены', async () => {
    const a = await setup({ grantedKodi: true, kodiExec: { mode: 'unauth', steps: [P('x.txt', 'x\n', 'Добавь')] } });
    const t = await run(a, 'Добавь x');
    expect(t.state).toBe('failed');
    expect(t.message).toContain('исполнитель Коди недоступен');
    expect(t.message).toContain('не заменяются');
    expect(a.starts()).toHaveLength(0); // Клод не выполнял вместо Коди
    expect(a.execLines().some((l) => l.method === 'turn/start')).toBe(false);
    const b = await setup({ grantedKodi: true, klodReview: { auth: 'none' }, kodiExec: { steps: [P('x.txt', 'x\n', 'Добавь')] } });
    const u = await run(b, 'Добавь x');
    expect(u.message).toContain('проверяющий Клод недоступен');
    expect(b.execLines().some((l) => l.method === 'turn/start')).toBe(false); // без проверки не выполняем
    expect(b.reviewTurns()).toHaveLength(0); // Коди не проверял вместо Клода
  }, 180_000);

  it('запрещённое действие Коди прерывает задание; «Стоп» и закрытие; переключение схемы не меняет идущее задание', async () => {
    const h = await setup({
      grantedKodi: true, granted: true, steps: [W('k.txt', 'k\n', 'после')],
      kodiExec: { steps: [P('../escape.txt', 'x', 'наружу'), P('AGENTS.md', 'x', 'инструкции'), { sleep: 2500, onlyIf: 'медленно' }, P('slow.txt', 's\n', 'медленно')] }
    });
    const t1 = await run(h, 'Запиши наружу');
    const exec = h.pair().copies.execution.path;
    expect(t1.state).toBe('failed');
    expect(t1.message).toContain('Задание прервано: изменение отклонено');
    expect(fs.existsSync(path.join(path.dirname(exec), 'escape.txt'))).toBe(false);
    const t2 = await run(h, 'Перепиши инструкции');
    expect(t2.message).toContain('защищ');
    expect(fs.existsSync(path.join(exec, 'AGENTS.md'))).toBe(false);
    // Идёт задание Коди: новое не принимается, «Стоп» — изменение не одобряется.
    const a3 = h.submit('Пиши медленно', KODI);
    await h.until(id(a3), ['running']);
    const other = h.submit('Пиши после', { intent: 'change', scheme: 'klod-kodi' });
    expect(other.ok).toBe(false);
    await h.flow.stop(CONV);
    const t3 = await h.until(id(a3), ['stopped', 'failed']);
    expect(t3).toMatchObject({ state: 'stopped', roles: { executor: 'kodi', reviewer: 'klod' } });
    await pause(3000);
    expect(fs.existsSync(path.join(exec, 'slow.txt'))).toBe(false);
    await waitFor(() => !h.execKodi.hasProcess(), 10_000, 'процесс Коди завершён');
    // Следующее задание — по новой схеме, исполнитель Клод.
    const t4 = await run(h, 'Пиши после', { intent: 'change', scheme: 'klod-kodi' });
    expect(t4).toMatchObject({ roles: { executor: 'klod', reviewer: 'kodi' } });
    expect(h.starts()).toHaveLength(1);
    // Журнал запусков хранит исполнителя каждого запуска.
    const runs = new RunStore(h.data).load();
    expect(runs.map((r) => [r.agent ?? 'klod', r.state])).toEqual([['kodi', 'failed'], ['kodi', 'failed'], ['kodi', 'stopped'], ['klod', 'completed']]);
  }, 300_000);
});

describe('роли в идентичности проверки (доработка 13.1)', () => {
  const W = (file: string, content: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content } });

  it('одинаковые данные при другой схеме — новая проверка другим проверяющим; та же схема — повтор не нужен; старая запись без ролей — прежняя схема', async () => {
    const h = await setup({ granted: true, steps: [W('one.txt', '1\n')] });
    const a = h.submit('Добавь one.txt', { intent: 'change' });
    const t1 = await h.until(id(a), ['done', 'failed']);
    expect(t1.message).toBe('Задание завершено · замечаний нет.');
    const v1 = h.lastReview()!;
    const info = h.review.versionInfo(v1.versionId)!;
    const baselineId = h.reviewStore.version(v1.versionId)!.scope!.baselineId;
    // Старая запись: роли в журнале отсутствуют (как до задачи 13).
    const jf = path.join(h.data, 'review-journal.json');
    const j = JSON.parse(fs.readFileSync(jf, 'utf8'));
    for (const v of j.versions) delete v.roles;
    fs.writeFileSync(jf, JSON.stringify(j));
    expect(h.review.versionInfo(v1.versionId)!.roles).toEqual({ executor: 'klod', reviewer: 'kodi' });
    const input = (roles?: { executor: 'klod' | 'kodi'; reviewer: 'klod' | 'kodi' }) => ({
      repo: h.repo, conversationId: CONV, taskId: info.taskId, task: info.task, report: info.report, baselineId, requirements: info.requirements, fixOf: null, ...(roles ? { roles } : {})
    });
    const codexReviews = () => h.reviewTurns().length;
    // Прежняя схема, те же данные: старая запись подходит — результат Коди без новой проверки.
    const same = await h.review.afterTask(input({ executor: 'klod', reviewer: 'kodi' }));
    expect(same).toMatchObject({ state: 'no_issues', versionId: v1.versionId, reason: 'та же версия с теми же требованиями уже проверена' });
    expect(codexReviews()).toBe(1);
    expect(h.klodReviews()).toHaveLength(0);
    // Обратная схема, те же содержимое и требования: результат Коди не подставляется — проверяет Клод.
    const rev = await h.review.afterTask(input({ executor: 'kodi', reviewer: 'klod' }));
    expect(rev.versionId).not.toBe(v1.versionId);
    expect(rev.state).toBe('no_issues');
    expect(h.klodReviews()).toHaveLength(1);
    expect(h.review.versionInfo(rev.versionId!)!.roles).toEqual({ executor: 'kodi', reviewer: 'klod' });
    // Повтор в той же (обратной) схеме — без новой проверки.
    const again = await h.review.afterTask(input({ executor: 'kodi', reviewer: 'klod' }));
    expect(again).toMatchObject({ versionId: rev.versionId, reason: 'та же версия с теми же требованиями уже проверена' });
    expect(h.klodReviews()).toHaveLength(1);
    // Снова прежняя схема: последняя версия — другого проверяющего, поэтому проверяет Коди заново.
    const back = await h.review.afterTask(input());
    expect(back.versionId).not.toBe(rev.versionId);
    expect(codexReviews()).toBe(2);
    expect(h.review.versionInfo(back.versionId!)!.roles).toEqual({ executor: 'klod', reviewer: 'kodi' });
    // Ключ: прежняя схема — прежний вид (совместимость), другая схема — другой ключ.
    expect(reviewKey('A', 'B', 'т', null)).toBe(reviewKey('A', 'B', 'т', null, { executor: 'klod', reviewer: 'kodi' }));
    expect(reviewKey('A', 'B', 'т', null)).not.toBe(reviewKey('A', 'B', 'т', null, { executor: 'kodi', reviewer: 'klod' }));
  }, 240_000);

  it('явный повтор версии проверяется её сохранёнными ролями, а не текущей схемой', async () => {
    const h = await setup({ grantedKodi: true, klodReview: { mode: 'review-fail' }, kodiExec: { steps: [{ patch: [{ path: 'x.txt', kind: 'add', content: 'x\n' }] }] } });
    const a = h.submit('Добавь x', { intent: 'change', scheme: 'kodi-klod' });
    const t = await h.until(id(a), ['done', 'failed']);
    expect(t.message).toContain('изменения не проверены');
    const v = h.lastReview()!;
    expect(v.roles).toEqual({ executor: 'kodi', reviewer: 'klod' });
    expect(v.canRetry).toBe(true);
    const before = { codex: h.reviewTurns().length, klod: h.klodReviews().length };
    const r = h.flow.retryReview(CONV, v.versionId);
    expect(r.ok).toBe(true);
    const done = await h.until(id(a), ['done', 'failed']);
    expect(done.roles).toEqual({ executor: 'kodi', reviewer: 'klod' });
    expect(h.klodReviews().length).toBe(before.klod + 1); // снова Клод
    expect(h.reviewTurns().length).toBe(before.codex); // Коди не подставлен
  }, 240_000);
});

describe('«Авто-команда»: назначение исполнителя и проверяющего под задание (задача 14)', () => {
  const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
  const P = (file: string, content: string, onlyIf: string) => ({ patch: [{ path: file, kind: 'add', content }], onlyIf });
  const KODI = { intent: 'change', executor: 'kodi', reviewer: 'klod', reason: 'Небольшая правка в одном известном файле — содержимое поместится в задание.' };
  const AUTO = { autoTeam: true };
  const intentRuns = (h: Awaited<ReturnType<typeof setup>>) => h.analyses().filter((l) => !(l.args[l.args.indexOf('--json-schema') + 1] ?? '').includes('verdict'));
  const stagesOf = (h: Awaited<ReturnType<typeof setup>>, taskId: string) => h.tasks.filter((x) => x.taskId === taskId);

  it('проверка ответа: роли разных агентов и основание; недоступное задание; ответ без ролей', () => {
    expect(validateIntent(KODI)).toEqual({ ok: true, intent: 'change', question: null, team: { roles: { executor: 'kodi', reviewer: 'klod' }, reason: KODI.reason } });
    expect(validateIntent({ intent: 'change', executor: 'klod', reviewer: 'klod', reason: 'x' })).toMatchObject({ team: { error: 'проверяющий должен быть другим агентом' } });
    expect(validateIntent({ intent: 'change', executor: 'kodi', reviewer: 'klod' })).toMatchObject({ team: { error: 'нет основания выбора ролей' } });
    expect(validateIntent({ intent: 'change', executor: 'gemini', reviewer: 'klod', reason: 'x' })).toMatchObject({ team: { error: 'исполнитель или проверяющий не назначен' } });
    expect(validateIntent({ intent: 'change', unsupported: 'нужно запустить тесты' })).toMatchObject({ team: { unsupported: 'нужно запустить тесты' } });
    expect(validateIntent({ intent: 'change', unsupported: 'x', executor: 'kodi' })).toMatchObject({ team: { error: expect.stringContaining('одновременно') } });
    expect(validateIntent({ intent: 'change' })).toEqual({ ok: true, intent: 'change', question: null }); // без назначения — решает сценарий
    expect(validateIntent({ intent: 'change', executor: 'kodi', reviewer: 'klod', reason: 'x', tools: ['Bash'] }).ok).toBe(false);
    const schema = JSON.parse(INTENT_SCHEMA);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.executor.enum).toEqual(['klod', 'kodi']);
  });

  it('автоматический выбор обеих схем — тем же анализом, без лишних запросов; отдельное разрешение выбранному исполнителю', async () => {
    const h = await setup({
      granted: true, intents: [{ match: 'опечатку', out: KODI }],
      steps: [W('big.txt', 'много\n', 'найди')], kodiExec: { steps: [P('typo.txt', 'исправлено\n', 'опечатку')] }
    });
    // Схема «Клод делает»: разрешение Клода уже есть — без подтверждения.
    const a = h.submit('Добавь и найди, где поменять big.txt', AUTO);
    const t1 = await h.until(id(a), ['done', 'failed']);
    expect(t1).toMatchObject({ state: 'done', roles: { executor: 'klod', reviewer: 'kodi' }, rolesSource: 'auto' });
    expect(t1.rolesReason).toContain('по умолчанию');
    expect(intentRuns(h)).toHaveLength(1);
    // Схема «Коди делает»: у Коди своё разрешение — подтверждение спрашивается именно для него.
    const b = h.submit('Исправь опечатку в typo.txt', AUTO);
    const c = await h.until(id(b), ['awaiting_consent', 'failed']);
    expect(c).toMatchObject({ roles: { executor: 'kodi', reviewer: 'klod' }, rolesSource: 'auto', rolesReason: KODI.reason, consent: { executor: 'kodi' } });
    await h.flow.respond(id(b), true);
    const t2 = await h.until(id(b), ['done', 'failed']);
    expect(t2).toMatchObject({ state: 'done', roles: { executor: 'kodi', reviewer: 'klod' } });
    expect(intentRuns(h)).toHaveLength(2); // по одному анализу на задание, отдельного запроса ради ролей нет
    expect(h.starts()).toHaveLength(1);
    expect(h.execLines().filter((l) => l.method === 'turn/start')).toHaveLength(1);
    expect(h.lastReview()!.roles).toEqual({ executor: 'kodi', reviewer: 'klod' });
    // Роли видны только после назначения и дальше не меняются.
    const s2 = stagesOf(h, id(b));
    expect(s2.filter((x) => x.state === 'analyzing').every((x) => x.roles === undefined)).toBe(true);
    expect(s2.filter((x) => x.roles).every((x) => x.roles!.executor === 'kodi' && x.roles!.reviewer === 'klod')).toBe(true);
  }, 300_000);

  it('ручное переопределение и правило для путей без анализа', async () => {
    const h = await setup({ granted: true, grantedKodi: true, intents: [{ match: 'опечатку', out: KODI }], steps: [W('m.txt', 'm\n', 'вручную'), W('d.txt', 'd\n', 'кнопкой')], kodiExec: { steps: [P('p.txt', 'p\n', 'повтор')] } });
    // Вручную «Клод делает», хотя анализ предложил бы Коди: анализ — только для намерения.
    const a = h.submit('Исправь опечатку вручную', { scheme: 'klod-kodi' });
    const t1 = await h.until(id(a), ['done', 'failed']);
    expect(t1).toMatchObject({ roles: { executor: 'klod', reviewer: 'kodi' }, rolesSource: 'manual' });
    // Явное «Внести изменения» без анализа — схема по умолчанию, дополнительного анализа нет.
    const before = intentRuns(h).length;
    const b = h.submit('Сделай кнопкой', { ...AUTO, intent: 'change' });
    const t2 = await h.until(id(b), ['done', 'failed']);
    expect(t2).toMatchObject({ roles: { executor: 'klod', reviewer: 'kodi' }, rolesSource: 'default' });
    expect(t2.rolesReason).toContain('без анализа');
    expect(intentRuns(h).length).toBe(before);
    // «Повторить» сообщения с назначенными ролями — те же роли (прежняя попытка), без анализа.
    const c = h.submit('Это повтор', { intent: 'change', scheme: 'kodi-klod', schemeFrom: 'previous' });
    const t3 = await h.until(id(c), ['done', 'failed']);
    expect(t3).toMatchObject({ roles: { executor: 'kodi', reviewer: 'klod' }, rolesSource: 'previous' });
    expect(intentRuns(h).length).toBe(before);
  }, 300_000);

  it('неверный ответ, недоступная задача и недоступный агент — понятная причина, без выполнения и замены', async () => {
    const h = await setup({ granted: true, grantedKodi: true, intents: [
      { match: 'одинаковые', out: { intent: 'change', executor: 'kodi', reviewer: 'kodi', reason: 'x' } },
      { match: 'тесты', out: { intent: 'change', unsupported: 'нужно запустить тесты проекта' } }
    ] });
    const a = h.submit('Сделай одинаковые роли', AUTO);
    const t1 = await h.until(id(a), ['done', 'failed']);
    expect(t1.message).toContain('Не удалось назначить команду: проверяющий должен быть другим агентом');
    expect(t1.choices).toBe(true);
    const b = h.submit('Почини и запусти тесты', AUTO);
    const t2 = await h.until(id(b), ['done', 'failed']);
    expect(t2.message).toContain('Задание не запущено: нужно запустить тесты проекта');
    expect(t2.message).toContain('команды, тесты, сеть, удаление и переименование недоступны');
    expect(h.starts()).toHaveLength(0);
    expect(h.execLines().some((l) => l.method === 'turn/start')).toBe(false);
    const n = await setup({ granted: true, analysis: 'intent-no-team' });
    const t3 = await n.until(id(n.submit('Добавь строку', AUTO)), ['done', 'failed']);
    expect(t3.message).toContain('анализ не назначил исполнителя и проверяющего');
    expect(n.starts()).toHaveLength(0);
    // Выбранный исполнитель недоступен: причина, Клод вместо Коди не выполняет.
    const u = await setup({ granted: true, grantedKodi: true, intents: [{ match: 'опечатку', out: KODI }], kodiExec: { mode: 'unauth', steps: [P('x.txt', 'x\n', 'опечатку')] } });
    const t4 = await u.until(id(u.submit('Исправь опечатку', AUTO)), ['done', 'failed']);
    expect(t4.message).toContain('исполнитель Коди недоступен');
    expect(t4.message).toContain('не заменяются');
    expect(u.starts()).toHaveLength(0);
  }, 300_000);

  it('исправление замечаний — роли и требования проверенной версии; роли не меняются во время задания; двойная отправка; автопилот', async () => {
    const reply = JSON.stringify({ verdict: 'changes_needed', summary: 'Есть ошибка.', findings: [{ file: 'n.txt', line: 1, severity: 'major', problem: 'Опечатка', suggestion: 'Исправить' }], limitations: [] });
    const h = await setup({ grantedKodi: true, granted: true, intents: [{ match: 'заметку', out: KODI }], klodReview: { reply }, kodiExec: { steps: [{ sleep: 1500, onlyIf: 'заметку' }, P('n.txt', 'н\n', 'заметку'), P('fix.txt', 'f\n', 'Исправь замечания')] } });
    const a = h.submit('Создай заметку n.txt', AUTO);
    await h.until(id(a), ['running']);
    // Пока идёт задание: новое сообщение не принимается, роли задания не меняются.
    expect(h.submit('Создай заметку ещё', { scheme: 'klod-kodi' }).ok).toBe(false);
    const t1 = await h.until(id(a), ['done', 'failed']);
    expect(t1.message).toBe('Задание завершено · нужны исправления.');
    expect(stagesOf(h, id(a)).filter((x) => x.roles).every((x) => x.roles!.executor === 'kodi')).toBe(true);
    const v = h.lastReview()!;
    // Исправление: даже при ручной схеме «Клод делает» — команда проверенной версии, без нового назначения.
    const before = intentRuns(h).length;
    const f = h.submit('Исправь замечания', { fixOf: v.versionId, scheme: 'klod-kodi' });
    const t2 = await h.until(id(f), ['done', 'failed']);
    expect(t2).toMatchObject({ roles: { executor: 'kodi', reviewer: 'klod' }, rolesSource: 'version' });
    expect(intentRuns(h).length).toBe(before);
    const turn = h.execLines().filter((l) => l.method === 'turn/start').at(-1);
    expect(turn.params.input[0].text).toContain('Исходные требования (они остаются в силе)');
    expect(turn.params.input[0].text).toContain('Создай заметку n.txt');
    expect(h.starts()).toHaveLength(0);
    // Автопилот: после проверки без замечаний переносит и при автоматической команде.
    const ap = await setup({ grantedKodi: true, intents: [{ match: 'ап', out: KODI }], kodiExec: { steps: [P('ap.txt', 'ap\n', 'ап')] } });
    await ap.enableAutopilot();
    const t3 = await ap.until(id(ap.submit('Создай ап', AUTO)), ['done', 'failed']);
    expect(t3.message).toBe('Сделано · проверено Клодом · перенесено.');
    expect(fs.readFileSync(path.join(ap.repo, 'ap.txt'), 'utf8')).toBe('ap\n');
  }, 400_000);
});

describe('отказ по недоступному заданию при любой команде (доработка 14.1)', () => {
  const W = (file: string, content: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content } });
  const P = (file: string, content: string) => ({ patch: [{ path: file, kind: 'add', content }] });
  const intentRuns = (h: Awaited<ReturnType<typeof setup>>) => h.analyses().filter((l) => !(l.args[l.args.indexOf('--json-schema') + 1] ?? '').includes('verdict'));
  const NOPE = 'нужно удалить старые файлы и запустить тесты';

  it('ручная схема не обходит отказ анализа; «Повторить» сохраняет причину — без анализа и выполнения', async () => {
    const h = await setup({ granted: true, grantedKodi: true, intents: [{ match: 'удали', out: { intent: 'change', unsupported: NOPE } }], steps: [W('x.txt', 'x\n')], kodiExec: { steps: [P('y.txt', 'y\n')] } });
    for (const scheme of ['klod-kodi', 'kodi-klod'] as const) {
      const a = h.submit('Удали старое и прогони тесты', { scheme });
      const t = await h.until(id(a), ['done', 'failed']);
      expect(t.state, scheme).toBe('failed');
      expect(t.message, scheme).toContain(`Задание не запущено: ${NOPE}`);
      expect(t).toMatchObject({ unsupported: NOPE, intent: 'change', rolesSource: 'manual' });
    }
    expect(intentRuns(h)).toHaveLength(2);
    // «Повторить» отклонённого: и ручная схема, и роли прошлой попытки, и автоматическая — отказ с той же причиной.
    for (const extra of [{ scheme: 'klod-kodi' as const }, { scheme: 'kodi-klod' as const, schemeFrom: 'previous' as const }, { autoTeam: true }]) {
      const b = h.submit('Удали старое и прогони тесты', { intent: 'change', refusal: NOPE, ...extra });
      const r = await h.until(id(b), ['done', 'failed']);
      expect(r.state).toBe('failed');
      expect(r.message).toContain(`Задание не запущено: ${NOPE}`);
      expect(r.unsupported).toBe(NOPE);
    }
    expect(intentRuns(h)).toHaveLength(2); // повтор не запускает анализ
    expect(h.starts()).toHaveLength(0); // ничего не выполнялось
    expect(h.execLines().some((l) => l.method === 'turn/start')).toBe(false);
    expect(h.tasks.some((x) => x.state === 'awaiting_consent' || x.state === 'preparing')).toBe(false);
  }, 240_000);
});

describe('итог файлового задания и реальные возможности исполнителей (задача 14.2)', () => {
  const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
  const P = (file: string, content: string) => ({ patch: [{ path: file, kind: 'add', content }] });
  const KODI_NO: ExecSupportMap = { klod: { state: 'supported', reason: null }, kodi: { state: 'unsupported', reason: 'в установленном Codex модель меняет файлы только через code mode' } };
  const statusOf = (dir: string) => execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: dir, encoding: 'utf8', windowsHide: true, env }).split('\n').filter(Boolean).sort();
  const run = async (h: Awaited<ReturnType<typeof setup>>, text: string, extra: Partial<SubmitMessageOptions> = { intent: 'change' }) => h.until(id(h.submit(text, extra)), ['done', 'failed', 'stopped']);

  it('итог по схеме и факт: выполнено, не требовалось, не выполнено, не подтверждено; автоперенос только при подтверждённом', async () => {
    const h = await setup({
      granted: true,
      steps: [W('ok.txt', 'ok\n', 'обычное'), W('claim.txt', 'c\n', 'противоречие')],
      execResults: [
        { match: 'невозможное', out: { status: 'not_done', summary: 'Не нашёл файл, который нужно менять' } },
        { match: 'пустое заявление', out: { status: 'done', summary: 'Сделал' } },
        { match: 'противоречие', out: { status: 'no_changes_needed', summary: 'Ничего менять не нужно' } }
      ]
    });
    await h.enableAutopilot();
    // Нормальное выполнение — проверка и автоперенос.
    expect(await run(h, 'Сделай обычное')).toMatchObject({ state: 'done', message: 'Сделано · проверено Коди · перенесено.' });
    expect(fs.existsSync(path.join(h.repo, 'ok.txt'))).toBe(true);
    // Обоснованное отсутствие изменений.
    expect(await run(h, 'Проверь, что всё уже есть')).toMatchObject({ state: 'done', message: 'Изменения не требовались: Всё уже так, как просили.' });
    // Модель завершила ответ, но сообщила о невыполнении — не «проверять нечего».
    const reviews = h.reviewTurns().length;
    expect(await run(h, 'Сделай невозможное')).toMatchObject({ state: 'failed', message: expect.stringContaining('Задача не выполнена: Не нашёл файл, который нужно менять') });
    // Заявлено «выполнено», но изменений нет — не подтверждено.
    expect(await run(h, 'Сделай пустое заявление')).toMatchObject({ state: 'failed', message: expect.stringContaining('Выполнение не подтверждено: исполнитель сообщил о выполнении, но изменений в рабочей копии нет') });
    expect(h.reviewTurns().length).toBe(reviews); // проверять было нечего — проверка не запускалась
    // Итог противоречит факту (файлы изменены) — проверка есть, автопереноса нет.
    const t = await run(h, 'Сделай противоречие');
    expect(t.message).toBe('Выполнение не подтверждено (исполнитель сообщил, что изменения не требовались, но файлы изменены) · Задание завершено · замечаний нет.');
    expect(fs.existsSync(path.join(h.repo, 'claim.txt'))).toBe(false);
    expect(h.lastReview()!.accept.status).toBe('available'); // остаётся ручная приёмка
  }, 400_000);

  it('итог не получен и отказ инструмента во время задания — «Выполнение не подтверждено», без автопереноса', async () => {
    const h = await setup({ granted: true, execMode: 'exec-no-result', steps: [W('n.txt', 'n\n', 'с файлом')] });
    await h.enableAutopilot();
    expect(await run(h, 'Сделай без файла')).toMatchObject({ state: 'failed', message: expect.stringContaining('Выполнение не подтверждено: исполнитель не сообщил итог. Изменений в рабочей копии нет') });
    const t = await run(h, 'Сделай с файлом');
    expect(t.message).toBe('Выполнение не подтверждено (исполнитель не сообщил итог) · Задание завершено · замечаний нет.');
    expect(statusOf(h.repo)).toEqual([]); // автопереноса нет
    const d = await setup({ granted: true, steps: [{ tool: 'Write', input: { file_path: 'd.txt' }, write: { file: 'd.txt', content: 'd' }, deny: true }] });
    expect(await run(d, 'Запиши d.txt')).toMatchObject({ state: 'failed', message: expect.stringContaining('Выполнение не подтверждено: инструменты сообщили об ошибках (1)') });
    expect(fs.existsSync(path.join(d.pair().copies.execution.path, 'd.txt'))).toBe(false);
  }, 300_000);

  it('Коди не может выполнять — до запуска: ручная схема, роли прошлой попытки и автоматический выбор без замены; ограничения — в анализе', async () => {
    const h = await setup({ granted: true, grantedKodi: true, execSupport: KODI_NO, intents: [{ match: 'опечатку', out: { intent: 'change', executor: 'kodi', reviewer: 'klod', reason: 'Небольшая правка' } }], kodiExec: { steps: [P('k.txt', 'k\n')] } });
    for (const extra of [{ intent: 'change' as const, scheme: 'kodi-klod' as const }, { intent: 'change' as const, scheme: 'kodi-klod' as const, schemeFrom: 'previous' as const }]) {
      const t = await run(h, 'Добавь k.txt', extra);
      expect(t.state).toBe('failed');
      expect(t.message).toContain('Коди сейчас не может выполнять файловые задания: в установленном Codex модель меняет файлы только через code mode');
      expect(t.message).toContain('Исполнитель не заменён');
    }
    const a = await run(h, 'Исправь опечатку', { autoTeam: true });
    expect(a.message).toContain('Не удалось назначить команду: анализ выбрал исполнителем Коди, но Коди сейчас не может выполнять');
    expect(a.choices).toBe(true);
    expect(h.analyses().at(-1)!.prompt).toContain('Коди (kodi): не может быть исполнителем: в установленном Codex модель меняет файлы только через code mode');
    expect(h.analyses().at(-1)!.prompt).toContain('Клод (klod): может выполнять файловые задания');
    expect(h.starts()).toHaveLength(0); // Клод вместо Коди не выполнял
    expect(h.execLines().some((l) => l.method === 'turn/start')).toBe(false);
    expect(h.tasks.some((x) => x.state === 'awaiting_consent')).toBe(false);
    // «Не удалось проверить» — тоже не исполнитель, с этой пометкой.
    const u = await setup({ grantedKodi: true, execSupport: { klod: KODI_NO.klod, kodi: { state: 'unknown', reason: 'Codex не сообщил доступные инструменты' } } });
    expect((await run(u, 'Добавь k.txt', { intent: 'change', scheme: 'kodi-klod' })).message).toContain('Коди сейчас не может выполнять файловые задания (проверить не удалось): Codex не сообщил доступные инструменты');
  }, 300_000);

  it('поведение настоящего Codex с выключенным code-mode host: инструмента записи нет — «не выполнена» или «не подтверждено», не «проверять нечего»', async () => {
    const a = await setup({ grantedKodi: true, kodiExec: { mode: 'code-mode-only', steps: [P('k.txt', 'k\n')] } });
    const t1 = await run(a, 'Создай auto-team.txt', { intent: 'change', scheme: 'kodi-klod' });
    expect(t1).toMatchObject({ state: 'failed', message: expect.stringContaining('Задача не выполнена: Не могу изменить файлы: инструмент недоступен — code-mode host is disabled') });
    expect(a.klodReviews()).toHaveLength(0);
    const b = await setup({ grantedKodi: true, kodiExec: { mode: 'code-mode-only,free-text', steps: [P('k.txt', 'k\n')] } });
    const t2 = await run(b, 'Создай auto-team.txt', { intent: 'change', scheme: 'kodi-klod' });
    expect(t2).toMatchObject({ state: 'failed', message: expect.stringContaining('Выполнение не подтверждено: исполнитель не сообщил итог') });
    for (const t of [t1, t2]) expect(t.message).not.toContain('проверять нечего');
  }, 300_000);
});

describe('подтверждение переноса вопросом в чате (задача 14.4)', () => {
  const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
  const statusOf = (dir: string) => execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: dir, encoding: 'utf8', windowsHide: true, env }).split('\n').filter(Boolean).sort();
  const run = async (h: Awaited<ReturnType<typeof setup>>, text: string, conv = CONV) => h.until(id(h.flow.submit(conv, text, { ...OPTS, intent: 'change' })), ['done', 'failed']);
  const say = (h: Awaited<ReturnType<typeof setup>>, text: string, conv = CONV) => h.flow.submit(conv, text, OPTS);
  const lastQ = (h: Awaited<ReturnType<typeof setup>>, taskId: string) => h.tasks.filter((x) => x.taskId === taskId).at(-1)?.acceptQuestion ?? null;

  it('ответ без модели: да, нет, непонятно, новое сообщение', () => {
    for (const t of ['да', 'Да!', 'да, перенеси', 'ок', 'Переноси', 'конечно', 'да, пожалуйста', 'перенеси, пожалуйста']) expect(classifyAcceptAnswer(t), t).toBe('yes');
    for (const t of ['нет', 'Нет.', 'не надо', 'не переноси', 'отмена', 'нет, спасибо']) expect(classifyAcceptAnswer(t), t).toBe('no');
    for (const t of ['может быть', 'да нет', 'наверное', 'не знаю', 'потом', 'не сейчас', 'ну давай потом', 'пожалуйста', 'Пожалуйста!', 'спасибо']) expect(classifyAcceptAnswer(t), t).toBe('unclear');
    for (const t of ['Добавь второе', 'А что изменилось?', 'Не трогай a.txt, добавь b.txt', 'Добавь потом файл', 'да, но поправь заголовок', 'да, но сначала поправь заголовок и добавь раздел про установку']) expect(classifyAcceptAnswer(t), t).toBe('other');
  });

  it('согласие переносит точную версию без «посмотреть результат»; основание — чат; двойной ответ ничего не переносит; ответ — без модели', async () => {
    const h = await setup({ granted: true, steps: [W('one.txt', '1\n', 'первое')] });
    const t = await run(h, 'Добавь первое');
    expect(t.message).toBe('Задание завершено · замечаний нет.');
    const v = h.lastReview()!;
    expect(t.acceptQuestion).toEqual({ versionId: v.versionId, project: path.basename(h.repo), state: 'pending' });
    expect(v.accept).toMatchObject({ status: 'available', viewed: false });
    const calls = h.analyses().length + h.replies().length;
    const a = say(h, 'Да');
    expect(a).toMatchObject({ ok: true, taskId: t.taskId });
    await h.until(t.taskId, ['done']);
    await waitFor(() => h.lastReview(v.versionId)!.accept.status === 'accepted', 30_000, 'перенос');
    expect(h.lastReview(v.versionId)!.accept).toMatchObject({ mode: 'chat', viewed: false }); // отметка просмотра не подделана
    expect(statusOf(h.repo)).toEqual(['?? one.txt']);
    expect(h.analyses().length + h.replies().length).toBe(calls); // ответ обработан без модели
    expect(say(h, 'да')).toMatchObject({ ok: false, reason: expect.stringContaining('уже закрыт') });
  }, 240_000);

  it('отказ и неоднозначный ответ; отсутствие ответа — не согласие', async () => {
    const h = await setup({ granted: true, steps: [W('one.txt', '1\n', 'первое'), W('two.txt', '2\n', 'второе')] });
    const t1 = await run(h, 'Добавь первое');
    expect(say(h, 'может быть').ok).toBe(true);
    expect(lastQ(h, t1.taskId)).toMatchObject({ state: 'unclear' });
    expect(say(h, 'нет').ok).toBe(true);
    expect(lastQ(h, t1.taskId)).toMatchObject({ state: 'declined' });
    expect(h.tasks.filter((x) => x.taskId === t1.taskId).at(-1)!.message).toContain('Перенос отменён');
    expect(statusOf(h.repo)).toEqual([]);
    expect(say(h, 'да')).toMatchObject({ ok: false }); // вопрос закрыт отказом
    // Новое сообщение вместо ответа — вопрос перестаёт действовать, ничего не переносится.
    const t2 = await run(h, 'Добавь второе');
    expect(lastQ(h, t2.taskId)).toMatchObject({ state: 'pending' });
    await run(h, 'Добавь третье');
    expect(lastQ(h, t2.taskId)).toMatchObject({ state: 'expired' });
    expect(statusOf(h.repo)).toEqual([]);
  }, 300_000);

  it('устаревшее согласие: новая версия в другом разговоре и смена проекта; перезапуск — ничего само', async () => {
    const h = await setup({ granted: true, steps: [W('one.txt', '1\n', 'первое'), W('two.txt', '2\n', 'второе'), W('three.txt', '3\n', 'ещё раз'), W('four.txt', '4\n', 'снова')] });
    const OTHER = 'conv-00000000-0000-4000-8000-0000000000f2';
    const t1 = await run(h, 'Добавь первое');
    await run(h, 'Добавь второе', OTHER); // более новая версия того же проекта
    expect(say(h, 'да').ok).toBe(true);
    expect(lastQ(h, t1.taskId)).toMatchObject({ state: 'expired' });
    expect(h.tasks.filter((x) => x.taskId === t1.taskId).at(-1)!.message).toContain('Перенос не выполнен: в рабочей копии есть более новые изменения');
    expect(statusOf(h.repo)).toEqual([]);
    // Смена проекта: согласие на вопрос из прежнего проекта не переносит.
    const other = fresh('Другой');
    makeRepo(other);
    const t2 = await run(h, 'Добавь первое ещё раз', OTHER);
    expect(lastQ(h, t2.taskId)).toMatchObject({ state: 'pending' });
    h.setProject(other);
    expect(say(h, 'да', OTHER).ok).toBe(true);
    expect(h.tasks.filter((x) => x.taskId === t2.taskId).at(-1)!.message).toContain('Перенос не выполнен: выбран другой проект');
    expect(statusOf(h.repo)).toEqual([]);
    h.setProject(h.repo);
    // «Перезапуск»: новый сценарий без ожидающих вопросов — «да» не ответ, ничего не переносится.
    const t3 = await run(h, 'Добавь первое снова');
    expect(lastQ(h, t3.taskId)).toMatchObject({ state: 'pending' });
    const fresh2 = new TaskFlow({ ...(h.flow as unknown as { opt: ConstructorParameters<typeof TaskFlow>[0] }).opt });
    const r = fresh2.submit(CONV, 'да', { ...OPTS, intent: 'discuss' });
    expect(r.ok).toBe(true);
    await waitFor(() => !fresh2.isBusy(), 30_000, 'ответ');
    expect(statusOf(h.repo)).toEqual([]);
  }, 400_000);

  it('автопилот переносит без вопроса', async () => {
    const h = await setup({ granted: true, steps: [W('one.txt', '1\n', 'первое')] });
    await h.enableAutopilot();
    const t = await run(h, 'Добавь первое');
    expect(t.message).toBe('Сделано · проверено Коди · перенесено.');
    expect(h.tasks.filter((x) => x.taskId === t.taskId).every((x) => !x.acceptQuestion)).toBe(true);
  }, 240_000);
});

describe('возобновление переноса и однозначное согласие (доработка 14.4.1)', () => {
  const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
  const statusOf = (dir: string) => execFileSync('git', ['status', '--porcelain=v1', '--untracked-files=all'], { cwd: dir, encoding: 'utf8', windowsHide: true, env }).split('\n').filter(Boolean).sort();
  type H = Awaited<ReturnType<typeof setup>>;
  const run = async (h: H, text: string, conv = CONV) => h.until(id(h.flow.submit(conv, text, { ...OPTS, intent: 'change' })), ['done', 'failed']);
  const lastQ = (h: H, taskId: string) => h.tasks.filter((x) => x.taskId === taskId).at(-1)?.acceptQuestion ?? null;
  const calls = (h: H) => h.analyses().length + h.replies().length + h.starts().length + h.reviewTurns().length;
  /** «Перезапуск»: новый сценарий и служба приёмки поверх тех же данных; вид задания — из сохранённой истории. */
  const restart = (h: H) => {
    const events: TaskView[] = [];
    const opt = (h.flow as unknown as { opt: ConstructorParameters<typeof TaskFlow>[0] }).opt;
    const flow = new TaskFlow({ ...opt, accept: h.reopenAccept(), savedTaskView: (c, t) => h.tasks.filter((x) => x.conversationId === c && x.taskId === t).at(-1) ?? null });
    flow.on('event', (e: AgentEvent) => { if (e.kind === 'task') events.push(e.task); });
    const say = (text: string, conv = CONV) => flow.submit(conv, text, OPTS);
    const q = (taskId: string) => events.filter((x) => x.taskId === taskId).at(-1)?.acceptQuestion ?? null;
    return { flow, events, say, q };
  };

  it('команда возобновления распознаётся только целиком; согласие отделено от вежливости', () => {
    for (const t of ['Перенеси результат', 'перенеси изменения в проект', 'Перенести результат.', 'Прими изменения, пожалуйста']) expect(parseResumeCommand(t), t).toEqual({ fragment: null });
    expect(parseResumeCommand('Перенеси результат: Добавь отчёт')).toEqual({ fragment: 'Добавь отчёт' });
    for (const t of ['Перенеси функцию foo в utils', 'Перенеси изменения из a.txt в b.txt', 'Перенеси результат?', 'да', 'перенеси', 'Добавь результат']) expect(parseResumeCommand(t), t).toBeNull();
  });

  it('перезапуск → «Перенеси результат» → новый вопрос → «пожалуйста» уточняет → «да, пожалуйста» переносит один раз; без модели и повторного выполнения', async () => {
    const h = await setup({ granted: true, steps: [W('one.txt', '1\n', 'первое')] });
    const t = await run(h, 'Добавь первое');
    const v = h.lastReview()!;
    expect(lastQ(h, t.taskId)).toMatchObject({ state: 'pending', versionId: v.versionId });
    const before = calls(h);
    const r = restart(h);
    // Старое «да» после перезапуска ничего не разрешает и не уходит модели.
    expect(r.say('да')).toMatchObject({ ok: false, reason: expect.stringContaining('Вопроса о переносе сейчас нет') });
    expect(statusOf(h.repo)).toEqual([]);
    // Команда только задаёт новый вопрос о точной версии и проекте.
    expect(r.say('Перенеси результат')).toMatchObject({ ok: true, taskId: t.taskId });
    expect(r.q(t.taskId)).toEqual({ versionId: v.versionId, project: path.basename(h.repo), state: 'pending' });
    expect(r.events.at(-1)!.message).toBe(t.message); // строка задания сохраняется, без новых карточек
    expect(statusOf(h.repo)).toEqual([]);
    // «Пожалуйста» — уточнение, не согласие.
    expect(r.say('пожалуйста').ok).toBe(true);
    expect(r.q(t.taskId)).toMatchObject({ state: 'unclear' });
    expect(statusOf(h.repo)).toEqual([]);
    expect(r.say('да, пожалуйста')).toMatchObject({ ok: true, taskId: t.taskId });
    await waitFor(() => !r.flow.isBusy() && r.events.at(-1)?.state === 'done', 30_000, 'перенос');
    expect(r.events.at(-1)!.message).toBe('Перенесено в основную папку · изменения не закоммичены.');
    expect(statusOf(h.repo)).toEqual(['?? one.txt']);
    expect(h.acceptJournal.forVersion(v.versionId)).toMatchObject({ state: 'done', mode: 'chat' });
    expect(calls(h)).toBe(before); // ни запросов к модели, ни повторного выполнения или проверки
    // Повторное согласие и повторная команда ничего не переносят.
    expect(r.say('да')).toMatchObject({ ok: false, reason: expect.stringContaining('уже закрыт') });
    expect(r.say('Перенеси результат')).toMatchObject({ ok: false, reason: expect.stringContaining('уже перенесена') });
    expect(statusOf(h.repo)).toEqual(['?? one.txt']);
    expect(calls(h)).toBe(before);
  }, 240_000);

  it('отказ, неоднозначный ответ; другой проект; устаревшая версия; неоднозначный выбор версии — уточнение', async () => {
    const h = await setup({ granted: true, steps: [W('one.txt', '1\n', 'первое'), W('two.txt', '2\n', 'второе'), W('three.txt', '3\n', 'третье')] });
    const OTHER = 'conv-00000000-0000-4000-8000-0000000000f3';
    const say = (text: string, conv = CONV) => h.flow.submit(conv, text, OPTS);
    const t1 = await run(h, 'Добавь первое');
    const before = calls(h);
    // Команда при открытом вопросе — тот же вопрос, не согласие.
    expect(say('Перенеси результат').ok).toBe(true);
    expect(lastQ(h, t1.taskId)).toMatchObject({ state: 'pending' });
    expect(say('нет').ok).toBe(true);
    expect(lastQ(h, t1.taskId)).toMatchObject({ state: 'declined' });
    // После отказа — явный новый запрос; неоднозначный ответ — уточнение.
    expect(say('Перенеси результат').ok).toBe(true);
    expect(lastQ(h, t1.taskId)).toMatchObject({ state: 'pending' });
    expect(say('может быть').ok).toBe(true);
    expect(lastQ(h, t1.taskId)).toMatchObject({ state: 'unclear' });
    expect(say('нет').ok).toBe(true);
    expect(statusOf(h.repo)).toEqual([]);
    // Другой проект.
    const other = fresh('Другой');
    makeRepo(other);
    h.setProject(other);
    expect(say('Перенеси результат')).toMatchObject({ ok: false, reason: expect.stringContaining('другой проект') });
    h.setProject(h.repo);
    expect(calls(h)).toBe(before);
    // Более новая версия в другом разговоре — версия этого разговора устарела.
    await run(h, 'Добавь второе', OTHER);
    expect(say('Перенеси результат')).toMatchObject({ ok: false, reason: expect.stringContaining('устарела') });
    // Две подходящие версии одного разговора — не угадываем, просим назвать задание.
    const t3 = await run(h, 'Добавь третье', OTHER);
    const v3 = h.lastReview()!.versionId;
    const v2 = h.reviewStore.load().versions.find((x) => x.conversationId === OTHER && x.id !== v3)!;
    h.reviewStore.putVersion({ ...v2, stale: false });
    h.flow.submit(OTHER, 'Что-нибудь другое', { ...OPTS, intent: 'discuss' }); // снимает вопрос третьего задания
    await waitFor(() => !h.flow.isBusy(), 30_000, 'обсуждение');
    expect(say('Перенеси результат', OTHER)).toMatchObject({ ok: false, reason: expect.stringContaining('несколько') });
    expect(say('Перенеси результат: добавь третье', OTHER)).toMatchObject({ ok: true, taskId: t3.taskId });
    expect(lastQ(h, t3.taskId)).toMatchObject({ state: 'pending', versionId: v3 });
    expect(statusOf(h.repo)).toEqual([]);
  }, 400_000);
});
