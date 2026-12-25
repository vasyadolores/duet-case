import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { CopyRole, WorktreesView } from '../src/shared/types';
import { gitRunner, readGitInfo, type RunResult } from '../src/main/project/git';
import { JobGitRunner, locateGit } from '../src/main/project/gitJob';
import { PairStore, WorktreeService } from '../src/main/project/worktrees';

// Только временные репозитории; модели, сеть и проекты пользователя не используются.
// Git подготовки — настоящий, через объект задания Windows.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-wttest-'));
const env = { ...process.env, GIT_CEILING_DIRECTORIES: root };
const read = gitRunner('git', env);
const GIT = locateGit()!;

afterAll(async () => {
  // Папку могут ещё держать завершающиеся процессы — несколько попыток.
  for (let i = 0; i < 20; i++) {
    try {
      fs.rmSync(root, { recursive: true, force: true });
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 500));
    }
  }
});
const lf = (s: string) => s.replace(/\r\n/g, '\n');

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
function repo(name = 'Исходный проект'): string {
  const d = fresh(name);
  g(d, 'init', '-q');
  fs.writeFileSync(path.join(d, 'a.txt'), 'a\n');
  fs.mkdirSync(path.join(d, 'src'));
  fs.writeFileSync(path.join(d, 'src', 'b.txt'), 'b\n');
  g(d, 'add', '.');
  g(d, 'commit', '-q', '-m', 'first');
  return d;
}

class TestRunner extends JobGitRunner {
  adds = 0;
  failAddNo: number | null = null;
  override async run(args: string[], timeoutMs?: number): Promise<RunResult> {
    if (args.includes('worktree') && args.includes('add')) {
      this.adds++;
      if (this.adds === this.failAddNo) return { code: 128, stdout: '', stderr: 'fatal: тестовый сбой второй копии' };
    }
    return super.run(args, timeoutMs);
  }
}

function service(extra: { data?: string; beforeCopy?: (r: CopyRole) => Promise<void>; runner?: TestRunner } = {}) {
  const data = extra.data ?? fresh('dashboard-data');
  const wt = path.join(data, 'wt');
  fs.mkdirSync(wt, { recursive: true });
  const runner = extra.runner ?? new TestRunner({ gitPath: GIT, cwd: wt, env });
  const s = new WorktreeService({ store: new PairStore(data), dataDir: wt, git: runner, read, beforeCopy: extra.beforeCopy });
  return { s, data, wt, runner };
}

/** Снимок исходного репозитория: ветка, HEAD, индекс, файлы, ссылки. */
function snapshot(d: string) {
  const files = (dir: string): string[] => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.name === '.git' ? [] : e.isDirectory() ? files(path.join(dir, e.name)).map((f) => `${e.name}/${f}`) : [`${e.name}:${fs.readFileSync(path.join(dir, e.name), 'utf8')}`]);
  return {
    head: fs.readFileSync(path.join(d, '.git', 'HEAD'), 'utf8'),
    commit: g(d, 'rev-parse', 'HEAD'),
    index: createHash('sha256').update(fs.readFileSync(path.join(d, '.git', 'index'))).digest('hex'),
    files: files(d).sort(),
    status: g(d, 'status', '--porcelain'),
    config: fs.readFileSync(path.join(d, '.git', 'config'), 'utf8')
  };
}
const branches = (d: string) => g(d, 'branch', '--format=%(refname:short)').split(/\r?\n/).filter(Boolean).sort();
const worktreeCount = (d: string) => g(d, 'worktree', 'list', '--porcelain').split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length;
async function describe_(s: WorktreeService, d: string): Promise<WorktreesView> {
  return s.describe(d, await readGitInfo(d, read));
}
const pair = (v: WorktreesView) => {
  if (v.kind !== 'pair') throw new Error(`ожидалась пара, получено ${v.kind}`);
  return v;
};

describe('рабочие копии выбранного проекта (настоящий Git, объект задания)', () => {
  it('две независимые копии от одного коммита; исходный проект не меняется', async () => {
    const d = repo();
    const before = snapshot(d);
    const { s, wt } = service();
    expect(await describe_(s, d)).toEqual({ kind: 'ready_to_prepare', baseBranch: 'main', baseCommit: before.commit });

    expect(await s.prepare(d)).toEqual({ ok: true, created: ['execution', 'review'] });
    const v = pair(await describe_(s, d));
    expect(v.complete).toBe(true);
    expect(v.baseCommit).toBe(before.commit);
    const [exec, rev] = v.copies;
    for (const c of v.copies) {
      expect(c.state).toBe('ok');
      expect(c.head).toBe(before.commit);
      expect(path.dirname(path.dirname(c.path))).toBe(wt); // в папке данных Dashboard, вне проекта
      expect(c.path.toLowerCase().startsWith(d.toLowerCase())).toBe(false);
      expect(g(c.path, 'symbolic-ref', '--short', 'HEAD')).toBe(c.branch);
      // Окончания строк — по core.autocrlf пользователя (на Windows обычно CRLF).
      expect(lf(fs.readFileSync(path.join(c.path, 'src', 'b.txt'), 'utf8'))).toBe('b\n');
    }
    expect(exec!.branch).not.toBe(rev!.branch);

    // Исходная ветка, HEAD, индекс, файлы и настройки сохранены; добавлены только две ветки.
    expect(snapshot(d)).toEqual(before);
    expect(branches(d)).toEqual([exec!.branch, rev!.branch, 'main'].sort());

    // Изменение в копии выполнения не затрагивает исходную папку и копию проверки.
    fs.writeFileSync(path.join(exec!.path, 'a.txt'), 'изменено в копии выполнения\n');
    expect(fs.readFileSync(path.join(d, 'a.txt'), 'utf8')).toBe('a\n');
    expect(lf(fs.readFileSync(path.join(rev!.path, 'a.txt'), 'utf8'))).toBe('a\n');
    expect(g(rev!.path, 'status', '--porcelain')).toBe('');
    expect(snapshot(d)).toEqual(before);
  });

  it('после перезапуска пара сверяется с Git; повторная подготовка не создаёт дубликатов', async () => {
    const d = repo();
    const first = service();
    await first.s.prepare(d);
    const v1 = pair(await describe_(first.s, d));
    // «Перезапуск» — новая служба с той же папкой данных.
    const again = service({ data: first.data });
    const v2 = pair(await describe_(again.s, d));
    expect(v2).toEqual(v1);
    expect(await again.s.prepare(d)).toEqual({ ok: true, created: [] });
    expect(worktreeCount(d)).toBe(3);
    expect(branches(d)).toHaveLength(3);
    // Копию удалили вручную вне Dashboard — это видно, ничего не пересоздаётся само.
    fs.rmSync(v1.copies[1]!.path, { recursive: true, force: true });
    const v3 = pair(await describe_(again.s, d));
    expect(v3.copies[1]!.state).toBe('missing');
    expect(v3.canContinue).toBe(false);
    expect(v3.continueBlocked).toContain('ничего не удаляет');
    expect((await again.s.prepare(d)).ok).toBe(false);
    expect(branches(d)).toHaveLength(3);
  });

  it('post-checkout и reference-transaction из проекта (в том числе через core.hooksPath) не выполняются', async () => {
    const d = repo();
    const marker = path.join(root, `hook-${++n}.txt`).replace(/\\/g, '/');
    const hookDir = fresh('project-hooks');
    for (const dir of [path.join(d, '.git', 'hooks'), hookDir]) {
      for (const h of ['post-checkout', 'reference-transaction']) fs.writeFileSync(path.join(dir, h), `#!/bin/sh\necho ${h} >> "${marker}"\n`);
    }
    const { s } = service();
    expect((await s.prepare(d)).ok).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    g(d, 'config', 'core.hooksPath', hookDir.replace(/\\/g, '/'));
    const d2 = repo();
    g(d2, 'config', 'core.hooksPath', hookDir.replace(/\\/g, '/'));
    expect((await service().s.prepare(d2)).ok).toBe(true);
    expect(fs.existsSync(marker)).toBe(false);
    // Проверка самой проверки: обычный git worktree add эти хуки запускает.
    spawnSync('git', ['worktree', 'add', '-b', 'plain', path.join(root, `plain-${n}`), 'HEAD'], { cwd: d, env, windowsHide: true });
    expect(fs.existsSync(marker)).toBe(true);
  });

  it('отклоняются: изменения, detached HEAD, нет коммитов, подмодули, фильтры, не корень, вторая worktree, незавершённое слияние', async () => {
    const { s } = service();
    const cases: [string, () => string, RegExp][] = [
      ['изменения', () => { const d = repo(); fs.writeFileSync(path.join(d, 'a.txt'), 'x\n'); return d; }, /незакоммиченные изменения/],
      ['новый файл', () => { const d = repo(); fs.writeFileSync(path.join(d, 'new.txt'), 'x\n'); return d; }, /незакоммиченные изменения/],
      ['detached', () => { const d = repo(); g(d, 'checkout', '-q', '--detach'); return d; }, /Отсоединённый HEAD/],
      ['без коммитов', () => { const d = fresh('пустой'); g(d, 'init', '-q'); return d; }, /нет коммитов/],
      ['подмодули', () => { const d = repo(); fs.writeFileSync(path.join(d, '.gitmodules'), '[submodule "x"]\n\tpath = x\n\turl = ./x\n'); g(d, 'add', '.gitmodules'); g(d, 'commit', '-q', '-m', 'sub'); return d; }, /подмодулей/],
      ['фильтры', () => {
        const d = repo(); fs.writeFileSync(path.join(d, '.gitattributes'), '*.txt filter=mark\n'); g(d, 'add', '.gitattributes'); g(d, 'commit', '-q', '-m', 'attr');
        g(d, 'config', 'filter.mark.clean', 'cat'); return d;
      }, /фильтрами Git/],
      ['не корень', () => path.join(repo(), 'src'), /корень репозитория/],
      ['вторая worktree', () => { const d = repo(); const w = path.join(root, `linked-${++n}`); g(d, 'worktree', 'add', '-q', '-b', `l${n}`, w); return w; }, /дополнительная рабочая копия/],
      ['слияние', () => { const d = repo(); fs.writeFileSync(path.join(d, '.git', 'MERGE_HEAD'), g(d, 'rev-parse', 'HEAD') + '\n'); return d; }, /Не завершена операция Git: слияние/]
    ];
    for (const [what, make, re] of cases) {
      const d = make();
      const v = await describe_(s, d);
      expect(v.kind, what).toBe('unavailable');
      expect(v.kind === 'unavailable' && v.reason, what).toMatch(re);
      const r = await s.prepare(d);
      expect(r.ok, what).toBe(false);
      expect(!r.ok && r.reason, what).toMatch(re);
    }
  });

  it('параллельный вызов отклоняется; создаётся одна пара', async () => {
    const d = repo();
    const { s } = service();
    const [a, b] = await Promise.all([s.prepare(d), s.prepare(d)]);
    expect(a).toEqual({ ok: true, created: ['execution', 'review'] });
    expect(b).toEqual({ ok: false, reason: 'Подготовка рабочих копий уже идёт.' });
    expect(worktreeCount(d)).toBe(3);
  });

  it('ошибка второй копии: видно, что создано; повтор доделывает без дубликатов и ничего не удаляет', async () => {
    const d = repo();
    const runner = new TestRunner({ gitPath: GIT, cwd: fresh('wt'), env });
    runner.failAddNo = 2;
    const { s, data } = service({ runner });
    const r = await s.prepare(d);
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toContain('Копия проверки');
    const v = pair(await describe_(s, d));
    expect(v.complete).toBe(false);
    expect(v.copies.map((c) => c.state)).toEqual(['ok', 'not_created']);
    expect(v.note).toContain('Создано: выполнение');
    expect(v.canContinue).toBe(true);
    const ids = v.copies.map((c) => c.branch);
    expect(JSON.parse(fs.readFileSync(path.join(data, 'worktrees.json'), 'utf8')).pairs[Object.keys(JSON.parse(fs.readFileSync(path.join(data, 'worktrees.json'), 'utf8')).pairs)[0]!].state).toBe('partial');

    expect(await s.prepare(d)).toEqual({ ok: true, created: ['review'] });
    const done = pair(await describe_(s, d));
    expect(done.complete).toBe(true);
    expect(done.copies.map((c) => c.branch)).toEqual(ids);
    expect(done.copies.every((c) => c.head === done.baseCommit)).toBe(true);
    expect(worktreeCount(d)).toBe(3);
  });

  it('закрытие во время подготовки: результат записан, после перезапуска сверен и доделан', async () => {
    const d = repo();
    let release!: () => void;
    let reached!: () => void;
    const atSecond = new Promise<void>((r) => (reached = r));
    const first = service({ beforeCopy: (role) => (role === 'review' ? new Promise<void>((r) => { release = r; reached(); }) : Promise.resolve()) });
    const preparing = first.s.prepare(d);
    await atSecond;
    expect(first.s.isBusy()).toBe(true);
    const closing = first.s.shutdown();
    release();
    expect(await closing).toBe(true);
    const r = await preparing;
    expect(!r.ok && r.reason).toContain('закрытием');
    expect(first.s.isBusy()).toBe(false);
    expect((await first.s.prepare(d)).ok).toBe(false); // после закрытия новых запусков нет

    const again = service({ data: first.data });
    const v = pair(await describe_(again.s, d));
    expect(v.copies.map((c) => c.state)).toEqual(['ok', 'not_created']);
    expect(v.note).toContain('Подготовка прервана закрытием');
    expect(await again.s.prepare(d)).toEqual({ ok: true, created: ['review'] });
    expect(worktreeCount(d)).toBe(3);
  });

  it('процессы Git идут через объект задания: остановка и срок прерывают их вместе с потомками', async () => {
    const runner = new JobGitRunner({ gitPath: GIT, cwd: fresh('wt'), env });
    // Тестовая команда Git с долгим потомком (sh → sleep) — только в этом тесте, не из настроек проекта.
    const slow = ['-c', 'alias.dashboard-slow=!sleep 60', 'dashboard-slow'];
    const t0 = Date.now();
    const timed = await runner.run(slow, 800);
    expect(timed.error?.code).toBe('ETIMEDOUT');
    expect(Date.now() - t0).toBeLessThan(15_000);
    expect(runner.busy).toBe(false); // остановка задания подтверждена

    const pending = runner.run(slow, 60_000);
    await new Promise((r) => setTimeout(r, 1500));
    expect(runner.busy).toBe(true);
    expect(await runner.abortAll()).toBe(true);
    expect((await pending).error?.code).toBe('EABORTED');
    expect(runner.busy).toBe(false);
  });
});
