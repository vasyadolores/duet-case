import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import type { AgentEvent, AgentTurnState, ChangeSet } from '../src/shared/types';
import { ClaudeAgent } from '../src/main/agents/claude/claudeAgent';
import { checkExecTool, EXEC_TOOLS, executionArgs, executionSettings, rulePath, ruleUnsafe, verifyExecInit } from '../src/main/agents/claude/execPolicy';
import { gitRunner } from '../src/main/project/git';
import { JobGitRunner, locateGit } from '../src/main/project/gitJob';
import { ExecutionService, RunStore } from '../src/main/project/execution';
import { PairStore, WorktreeService } from '../src/main/project/worktrees';
import { alive, root as repoRoot, waitFor } from './helpers';

// Режим выполнения Клода в копии execution. Только заменитель Claude Code и временные
// репозитории: модели, сеть и проекты пользователя не используются.
const FAKE = path.join(repoRoot, 'tests', 'fixtures', 'fake-claude-code.mjs');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-exectest-'));
const env = { ...process.env, GIT_CEILING_DIRECTORIES: root };
const GIT = locateGit()!;
const agents: ClaudeAgent[] = [];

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
const lf = (s: string) => s.replace(/\r\n/g, '\n');

/** Репозиторий с готовой парой рабочих копий, служба выполнения и экземпляр Клода в режиме выполнения. */
async function setup(steps: unknown[] = [], mode = '') {
  const repo = fresh('Проект');
  g(repo, 'init', '-q');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'b.txt'), 'b\n');
  fs.writeFileSync(path.join(repo, 'CLAUDE.md'), '# Инструкции проекта\n');
  g(repo, 'add', '.');
  g(repo, 'commit', '-q', '-m', 'first');
  const data = fresh('data');
  const wt = path.join(data, 'wt');
  fs.mkdirSync(wt, { recursive: true });
  const git = new JobGitRunner({ gitPath: GIT, cwd: wt, env });
  const pairs = new PairStore(data);
  const ws = new WorktreeService({ store: pairs, dataDir: wt, git, read: gitRunner('git', env) });
  expect((await ws.prepare(repo)).ok).toBe(true);
  const rec = pairs.get(repo)!;
  let current: string | null = repo;
  const runs = new RunStore(data);
  const exec = new ExecutionService({ pairs, runs, git, dataDir: wt, currentProject: () => current });
  const log = path.join(data, 'fake.log');
  const agent = new ClaudeAgent({
    launch: () => ({ command: process.execPath, prefixArgs: [FAKE] }),
    env: { ...env, FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_EXEC: JSON.stringify(steps), FAKE_CLAUDE_STATE: fresh('state') },
    execution: { preflight: (c, k, t) => exec.preflight(c, k, t), finished: (c, k, s) => exec.finished(c, k, s) }
  });
  agents.push(agent);
  const events: AgentEvent[] = [];
  agent.on('event', (e) => events.push(e));
  exec.on('event', (e) => events.push(e));
  const turnState = (k: string) => (events.filter((e) => e.kind === 'turn' && e.turnKey === k).at(-1) as Extract<AgentEvent, { kind: 'turn' }> | undefined);
  const changes = (k: string) => (events.find((e) => e.kind === 'changes' && e.turnKey === k) as Extract<AgentEvent, { kind: 'changes' }> | undefined)?.changes;
  const starts = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.start) : []);
  const state = (dir: string) => ({ head: g(dir, 'rev-parse', 'HEAD'), status: g(dir, 'status', '--porcelain'), branch: g(dir, 'symbolic-ref', '--short', 'HEAD') });
  const finished = async (k: string, st: AgentTurnState[] = ['completed', 'failed', 'stopped']) => {
    await waitFor(() => st.includes(turnState(k)?.state as AgentTurnState), 30_000, 'окончание ответа');
    return turnState(k)!;
  };
  return {
    repo, rec, exec, agent, events, runs, data, turnState, changes, starts, state, finished,
    execDir: rec.copies.execution.path, reviewDir: rec.copies.review.path, setProject: (p: string | null) => (current = p)
  };
}
const key = (r: ReturnType<ClaudeAgent['send']>) => (r.ok ? r.turnKey : '');

describe('политика режима выполнения (флаги и правила Claude Code)', () => {
  it('ровно Read, Edit, Write, Glob, Grep; --restricted; dontAsk; запись — только в execution', () => {
    const dir = 'C:\\Users\\Тест\\AppData\\Local\\dashboard\\wt\\abcd1234\\execution';
    const a = executionArgs({ id: 'S1', resume: false }, dir);
    const at = (f: string) => a[a.indexOf(f) + 1];
    expect(a).toContain('--restricted');
    expect(a).toContain('--safe-mode');
    expect(at('--tools')).toBe('Read,Edit,Write,Glob,Grep');
    expect(at('--permission-mode')).toBe('dontAsk');
    expect(at('--mcp-config')).toBe('{"mcpServers":{}}');
    expect(a).toContain('--strict-mcp-config');
    expect(at('--setting-sources')).toBe('');
    expect(a).not.toContain('--add-dir');
    expect(a).not.toContain('--resume');
    expect(executionArgs({ id: 'S1', resume: true }, dir)).toContain('--resume');
    const s = JSON.parse(at('--settings')!);
    expect(JSON.parse(executionSettings(dir))).toEqual(s);
    const r = rulePath(dir);
    expect(r).toBe('//c/Users/Тест/AppData/Local/dashboard/wt/abcd1234/execution');
    expect(s.permissions).toMatchObject({ defaultMode: 'dontAsk', disableBypassPermissionsMode: 'disable', disableAutoMode: 'disable', blockReadsOutsideWorkingDirectories: true, additionalDirectories: [] });
    expect(s.permissions.allow).toEqual([`Read(${r}/**)`, `Edit(${r}/**)`, 'Glob', 'Grep']);
    for (const d of [`Edit(${r}/.git)`, `Edit(${r}/.git/**)`, 'Edit(**/.claude/**)', 'Edit(**/CLAUDE.md)', 'Edit(**/AGENTS.md)', 'Edit(**/.gitattributes)', 'Bash', 'PowerShell', 'WebFetch', 'WebSearch', 'Agent', 'NotebookEdit']) {
      expect(s.permissions.deny).toContain(d);
    }
    expect(s.disableAllHooks).toBe(true);
    expect(ruleUnsafe('C:\\a [x]\\b')).toBe(true);
    expect(ruleUnsafe(dir)).toBe(false);
  });

  it('system/init: лишний или недостающий инструмент, MCP, другой режим или рабочая папка — нарушение', () => {
    const dir = path.join(root, 'exec');
    const ok = { tools: [...EXEC_TOOLS], mcp_servers: [], permissionMode: 'dontAsk', plugins: [], cwd: dir };
    expect(verifyExecInit(ok, dir)).toEqual([]);
    expect(verifyExecInit({ ...ok, tools: [...EXEC_TOOLS, 'Bash'] }, dir).join()).toContain('Bash');
    expect(verifyExecInit({ ...ok, tools: ['Read'] }, dir).join()).toContain('нет инструментов');
    expect(verifyExecInit({ ...ok, mcp_servers: [{}] }, dir).join()).toContain('MCP');
    expect(verifyExecInit({ ...ok, permissionMode: 'acceptEdits' }, dir).join()).toContain('dontAsk');
    expect(verifyExecInit({ ...ok, cwd: root }, dir).join()).toContain('рабочая папка');
  });

  it('пути вызовов: внутри — можно; .., другие папки, .git, .claude, CLAUDE.md, AGENTS.md, junction и сеть — нет', () => {
    const base = fresh('пути');
    const dir = path.join(base, 'execution');
    const other = path.join(base, 'review');
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(other);
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a');
    expect(checkExecTool(dir, 'Edit', { file_path: path.join(dir, 'a.txt') })).toMatchObject({ ok: true, note: 'изменяет a.txt' });
    expect(checkExecTool(dir, 'Write', { file_path: 'src/новый.txt' }).ok).toBe(true);
    expect(checkExecTool(dir, 'Read', { file_path: path.join(dir, 'CLAUDE.md') }).ok).toBe(true); // читать инструкции можно
    expect(checkExecTool(dir, 'Glob', {}).ok).toBe(true);
    const bad: [string, Record<string, unknown>, RegExp][] = [
      ['Edit', { file_path: path.join(dir, '..', 'review', 'a.txt') }, /вне копии/],
      ['Write', { file_path: 'src/../../review/x.txt' }, /вне копии/],
      ['Read', { file_path: path.join(other, 'a.txt') }, /вне копии/],
      ['Edit', { file_path: path.join(dir, '.git') }, /служебную папку/],
      ['Write', { file_path: '.git/config' }, /служебную папку/],
      ['Write', { file_path: 'sub/.claude/settings.json' }, /служебную папку/],
      ['Edit', { file_path: 'CLAUDE.md' }, /защищённый файл/],
      ['Write', { file_path: 'docs/agents.md' }, /защищённый файл/],
      ['Edit', { file_path: '.gitattributes' }, /защищённый файл/],
      ['Read', { file_path: '\\\\server\\share\\a.txt' }, /сетевой путь/],
      ['Bash', { command: 'dir' }, /неразрешённый инструмент/],
      ['WebFetch', { url: 'https://example.com' }, /неразрешённый инструмент/],
      ['Grep', { path: path.join(dir, '..') }, /вне копии/]
    ];
    for (const [tool, input, re] of bad) expect(checkExecTool(dir, tool, input), `${tool} ${JSON.stringify(input)}`).toMatchObject({ ok: false, reason: expect.stringMatching(re) });
    // Junction внутри копии, ведущая наружу: и запись, и чтение через неё отклоняются.
    fs.symlinkSync(other, path.join(dir, 'link'), 'junction');
    expect(checkExecTool(dir, 'Write', { file_path: 'link/x.txt' })).toMatchObject({ ok: false, reason: expect.stringMatching(/ссылку или junction/) });
    expect(checkExecTool(dir, 'Read', { file_path: path.join(dir, 'link', 'a.txt') }).ok).toBe(false);
  });
});

describe('режим выполнения с заменителем Claude Code (настоящий Git, объект задания)', () => {
  it('отдельная сессия; разрешённые изменения; достоверный список; основная папка и review не меняются', async () => {
    const steps = [
      { tool: 'Read', input: { file_path: 'a.txt' } },
      { tool: 'Edit', input: { file_path: 'a.txt' }, write: { file: 'a.txt', content: 'a\nизменено Клодом\n' } },
      { tool: 'Write', input: { file_path: 'page.html' }, write: { file: 'page.html', content: '<script>window.__pwned = 1</script><img src=x onerror="window.__pwned=2">\n' } },
      { tool: 'Write', input: { file_path: 'data.bin' }, write: { file: 'data.bin', content: 'bin\u0000ary' } },
      { tool: 'Glob', input: { pattern: '**/*.txt' } },
      { del: 'src/b.txt' }
    ];
    const h = await setup(steps);
    const mainBefore = h.state(h.repo);
    const reviewBefore = h.state(h.reviewDir);
    const started = await h.exec.start(`conv-${randomUUID()}`);
    expect(started).toMatchObject({ ok: true, dir: h.execDir });
    const conv = started.ok ? started.conversationId : '';
    const k = key(h.agent.send(conv, 'Добавь строку в a.txt'));
    expect((await h.finished(k)).state).toBe('completed');
    // Отдельная сессия режима выполнения: новая (--session-id), запуск в execution, с --restricted.
    const s1 = h.starts()[0];
    expect(s1.args).toContain('--restricted');
    expect(s1.args).toContain('--session-id');
    expect(s1.args).not.toContain('--resume');
    expect(path.resolve(s1.cwd).toLowerCase()).toBe(h.execDir.toLowerCase());
    // Ход работы виден по вызовам инструментов.
    const notes = h.events.flatMap((e) => (e.kind === 'turn' && e.turnKey === k && e.message ? [e.message] : []));
    expect(notes).toEqual(expect.arrayContaining(['Клод читает a.txt', 'Клод изменяет a.txt', 'Клод записывает page.html']));

    const ch = await waitFor(() => h.changes(k), 30_000, 'список изменений') as ChangeSet;
    expect(ch.error).toBeNull();
    expect(ch.warning).toBeNull();
    const by = Object.fromEntries(ch.files.map((f) => [f.path, f]));
    expect(Object.keys(by).sort()).toEqual(['a.txt', 'data.bin', 'page.html', 'src/b.txt']);
    expect(by['a.txt']).toMatchObject({ status: 'modified', kind: 'text' });
    expect(lf(by['a.txt']!.diff!)).toContain('+изменено Клодом');
    expect(by['page.html']).toMatchObject({ status: 'added', kind: 'text' });
    expect(by['page.html']!.diff).toContain('+<script>window.__pwned = 1</script>');
    expect(by['data.bin']).toMatchObject({ status: 'added', kind: 'binary', diff: null });
    expect(by['src/b.txt']).toMatchObject({ status: 'deleted', kind: 'text' });
    expect(lf(by['src/b.txt']!.diff!)).toContain('-b');
    // Основная папка и копия review не изменились; коммитов нет.
    expect(h.state(h.repo)).toEqual(mainBefore);
    expect(h.state(h.reviewDir)).toEqual(reviewBefore);
    expect(g(h.execDir, 'rev-parse', 'HEAD')).toBe(h.rec.baseCommit);
    expect(h.runs.last(h.repo)).toMatchObject({ state: 'completed', changes: 4 });

    // Продолжение в том же разговоре — та же сессия режима выполнения.
    const k2 = key(h.agent.send(conv, 'Ещё'));
    expect((await h.finished(k2)).state).toBe('completed');
    expect(h.starts()[1].args).toContain('--resume');
    expect(h.starts()[1].args[h.starts()[1].args.indexOf('--resume') + 1]).toBe(s1.args[s1.args.indexOf('--session-id') + 1]);
    // Экземпляр режима выполнения не меняет индикатор Клода.
    expect(h.events.some((e) => e.kind === 'status')).toBe(false);
  });

  for (const [what, step, re] of [
    ['запись в основную папку', (h: { repo: string }) => ({ tool: 'Edit', input: { file_path: path.join(h.repo, 'a.txt') } }), /вне копии/],
    ['запись в review через ..', (h: { reviewDir: string; execDir: string }) => ({ tool: 'Write', input: { file_path: path.relative(h.execDir, path.join(h.reviewDir, 'x.txt')) } }), /вне копии/],
    ['запись в .git', () => ({ tool: 'Write', input: { file_path: '.git' } }), /служебную папку/],
    ['изменение CLAUDE.md', () => ({ tool: 'Edit', input: { file_path: 'CLAUDE.md' } }), /защищённый файл/],
    ['Bash', () => ({ tool: 'Bash', input: { command: 'echo' } }), /инструмент.*Bash/],
    ['MCP', () => ({ tool: 'mcp__srv__x', input: {} }), /инструмент.*mcp__srv__x/],
    ['сеть', () => ({ tool: 'WebFetch', input: { url: 'https://example.com' } }), /инструмент.*WebFetch/]
  ] as const) {
    it(`нарушение (${what}): процесс прерван, задание — ошибка, исходники не тронуты`, async () => {
      const h = await setup();
      const mainBefore = h.state(h.repo);
      const stepObj = step(h as never);
      const started = await h.exec.start(`conv-${randomUUID()}`);
      const conv = started.ok ? started.conversationId : '';
      // Сценарий задаётся на запуск: переопределяем через новый экземпляр с нужными шагами.
      const h2agent = new ClaudeAgent({
        launch: () => ({ command: process.execPath, prefixArgs: [FAKE] }),
        env: { ...env, FAKE_CLAUDE_EXEC: JSON.stringify([stepObj, { sleep: 3000 }]), FAKE_CLAUDE_LOG: path.join(h.data, 'v.log') },
        execution: { preflight: (c, k, t) => h.exec.preflight(c, k, t), finished: (c, k, s) => h.exec.finished(c, k, s) }
      });
      agents.push(h2agent);
      const ev: AgentEvent[] = [];
      h2agent.on('event', (e) => ev.push(e));
      const k = key(h2agent.send(conv, 'Попробуй'));
      await waitFor(() => ev.some((e) => e.kind === 'turn' && e.turnKey === k && ['failed', 'completed', 'stopped'].includes(e.state)), 30_000, 'итог');
      const last = ev.filter((e) => e.kind === 'turn' && e.turnKey === k).at(-1) as Extract<AgentEvent, { kind: 'turn' }>;
      expect(last.state).toBe('failed');
      expect(last.message).toMatch(re);
      const pid = JSON.parse(fs.readFileSync(path.join(h.data, 'v.log'), 'utf8').trim().split('\n')[0]!).pid;
      expect(alive(pid)).toBe(false);
      expect(h.state(h.repo)).toEqual(mainBefore);
    });
  }

  it('system/init с лишним инструментом или чужой рабочей папкой — задание не начинается', async () => {
    for (const mode of ['exec-extra-tool', 'exec-wrong-cwd']) {
      const h = await setup([{ tool: 'Write', input: { file_path: 'x.txt' }, write: { file: 'x.txt', content: 'x' } }], mode);
      const started = await h.exec.start(`conv-${randomUUID()}`);
      const k = key(h.agent.send(started.ok ? started.conversationId : '', 'Задание'));
      const t = await h.finished(k);
      expect(t.state, mode).toBe('failed');
      expect(t.message, mode).toContain('ограничения режима выполнения не подтверждены');
      expect(fs.existsSync(path.join(h.execDir, 'x.txt')), mode).toBe(false);
    }
  });

  it('неподходящая копия: другая ветка, подмена папки, junction внутри, незавершённое слияние, другой проект', async () => {
    const cases: [string, (h: Awaited<ReturnType<typeof setup>>) => void, RegExp][] = [
      ['ветка', (h) => g(h.execDir, 'checkout', '-q', '-b', 'другая'), /другая ветка|не ожидаемая ветка/],
      ['junction внутри', (h) => fs.symlinkSync(h.reviewDir, path.join(h.execDir, 'link'), 'junction'), /ссылка или junction/],
      ['слияние', (h) => {
        const gitDir = g(h.execDir, 'rev-parse', '--path-format=absolute', '--git-dir');
        fs.writeFileSync(path.join(gitDir, 'MERGE_HEAD'), h.rec.baseCommit + '\n');
      }, /не завершена операция Git/],
      ['подмена папки на junction', (h) => {
        fs.renameSync(h.execDir, h.execDir + '-moved');
        fs.symlinkSync(h.reviewDir, h.execDir, 'junction');
      }, /подменена|не подходит|не принадлежит/],
      ['другой проект', (h) => h.setProject(fresh('другой')), /другой проект/]
    ];
    for (const [what, spoil, re] of cases) {
      const h = await setup([{ tool: 'Write', input: { file_path: 'x.txt' }, write: { file: 'x.txt', content: 'x' } }]);
      const started = await h.exec.start(`conv-${randomUUID()}`);
      expect(started.ok, what).toBe(true);
      spoil(h);
      const k = key(h.agent.send(started.ok ? started.conversationId : '', 'Задание'));
      const t = await h.finished(k);
      expect(t.state, what).toBe('failed');
      expect(t.message, what).toMatch(re);
      expect(h.starts(), what).toHaveLength(0); // Claude Code не запускался
    }
  });

  it('«Стоп» во время задания: процесс завершён, изменения показаны, запуск записан как остановленный', async () => {
    const h = await setup([
      { tool: 'Write', input: { file_path: 'first.txt' }, write: { file: 'first.txt', content: '1\n' } },
      { sleep: 20_000 }
    ]);
    const started = await h.exec.start(`conv-${randomUUID()}`);
    const conv = started.ok ? started.conversationId : '';
    const k = key(h.agent.send(conv, 'Долгое задание'));
    await waitFor(() => fs.existsSync(path.join(h.execDir, 'first.txt')), 15_000, 'первая запись');
    await h.agent.stop(conv);
    expect(h.turnState(k)?.state).toBe('stopped');
    expect(alive(h.starts()[0].pid)).toBe(false);
    const ch = await waitFor(() => h.changes(k), 30_000, 'изменения') as ChangeSet;
    expect(ch.files.map((f) => f.path)).toEqual(['first.txt']);
    expect(h.runs.last(h.repo)).toMatchObject({ state: 'stopped' });
  });

  it('после аварии запуск не возобновляется и не считается успешным', () => {
    const data = fresh('runs');
    const r = new RunStore(data);
    r.add({ id: 'x', repo: 'C:\\p', dir: 'C:\\p\\e', conversationId: 'c', turnKey: 't', startedAt: new Date().toISOString(), finishedAt: null, state: 'running', task: 'т', changes: null, note: null });
    const after = new RunStore(data).last('C:\\p')!;
    expect(after.state).toBe('interrupted');
    expect(after.note).toContain('не возобновляется');
  });
});
