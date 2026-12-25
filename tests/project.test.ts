import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { gitRunner, readGitInfo } from '../src/main/project/git';
import { checkFolder, folderName, ProjectService } from '../src/main/project/project';
import { SettingsStore } from '../src/main/project/settings';

// Только временные папки и временные репозитории; модели, сеть и проекты пользователя не используются.
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dashboard-projtest-'));
// Поиск репозитория не поднимается выше временной папки тестов.
const git = gitRunner('git', { ...process.env, GIT_CEILING_DIRECTORIES: root });

afterAll(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

let n = 0;
const dir = (name: string) => {
  const d = path.join(root, `${++n}`, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
};
/** Git для подготовки тестовых репозиториев (не для проверяемого кода). */
const g = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], {
    cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, GIT_CEILING_DIRECTORIES: root }
  });
function repo(name: string): string {
  const d = dir(name);
  g(d, 'init', '-q');
  fs.writeFileSync(path.join(d, 'a.txt'), 'a\n');
  g(d, 'add', 'a.txt');
  g(d, 'commit', '-q', '-m', 'first');
  return d;
}

describe('локальные настройки приложения', () => {
  it('сохраняются атомарно и читаются снова; временных файлов не остаётся', () => {
    const d = dir('settings');
    const s = new SettingsStore(d);
    expect(s.load()).toEqual({ settings: { version: 1, projectPath: null }, notice: null });
    s.save({ version: 1, projectPath: 'C:\\Проекты\\Мой проект' });
    expect(new SettingsStore(d).load()).toEqual({ settings: { version: 1, projectPath: 'C:\\Проекты\\Мой проект' }, notice: null });
    expect(fs.readdirSync(d)).toEqual(['settings.json']);
  });

  for (const [what, content] of [
    ['не JSON', '{"version":1,"projectPath":'],
    ['неизвестная версия', '{"version":2,"projectPath":null}'],
    ['неполный путь', '{"version":1,"projectPath":"folder"}'],
    ['пустой файл', '']
  ] as const) {
    it(`повреждённый файл (${what}) не ломает запуск и откладывается в сторону`, () => {
      const d = dir('corrupt');
      fs.writeFileSync(path.join(d, 'settings.json'), content);
      const r = new SettingsStore(d).load();
      expect(r.settings).toEqual({ version: 1, projectPath: null });
      expect(r.notice).toContain('повреждён');
      const files = fs.readdirSync(d);
      expect(files).not.toContain('settings.json');
      expect(files.some((f) => f.startsWith('settings.json.corrupt-'))).toBe(true);
    });
  }
});

describe('проверка папки', () => {
  it('существующая папка, отсутствующая папка, файл вместо папки', () => {
    const d = dir('Папка с пробелами');
    expect(checkFolder(d)).toEqual({ ok: true });
    const missing = checkFolder(path.join(d, 'нет такой'));
    expect(missing.ok).toBe(false);
    expect(!missing.ok && missing.reason).toContain('не найдена');
    fs.writeFileSync(path.join(d, 'file.txt'), 'x');
    const file = checkFolder(path.join(d, 'file.txt'));
    expect(!file.ok && file.reason).toContain('файл, а не папка');
    expect(checkFolder('relative\\path').ok).toBe(false);
    expect(folderName(d)).toBe('Папка с пробелами');
    expect(folderName('C:\\')).toBe('C:\\');
  });
});

describe('состояние Git (временные репозитории, только чтение)', () => {
  it('чистый репозиторий: ветка, нет изменений', async () => {
    const d = repo('чистый');
    expect(await readGitInfo(d, git)).toEqual({ state: 'repo', toplevel: d.replace(/\\/g, '/'), branch: 'main', detachedAt: null, unborn: false, changes: 0, unverified: null });
  });

  it('с изменениями: изменённый и новый файлы', async () => {
    const d = repo('с изменениями');
    fs.writeFileSync(path.join(d, 'a.txt'), 'changed\n');
    fs.writeFileSync(path.join(d, 'новый.txt'), 'new\n');
    const info = await readGitInfo(d, git);
    expect(info.state === 'repo' && info.changes).toBe(2);
  });

  it('отсоединённый HEAD (detached): ветки нет, есть коммит', async () => {
    const d = repo('detached');
    g(d, 'checkout', '-q', '--detach');
    const info = await readGitInfo(d, git);
    expect(info.state).toBe('repo');
    expect(info.state === 'repo' && info.branch).toBeNull();
    expect(info.state === 'repo' && info.detachedAt).toMatch(/^[0-9a-f]{7,}$/);
  });

  it('репозиторий без коммитов', async () => {
    const d = dir('пустой');
    g(d, 'init', '-q');
    const info = await readGitInfo(d, git);
    expect(info).toMatchObject({ state: 'repo', branch: 'main', unborn: true, detachedAt: null, changes: 0 });
  });

  it('папка без Git — «Git не настроен», репозиторий не создаётся', async () => {
    const d = dir('без гита');
    const info = await readGitInfo(d, git);
    expect(info.state).toBe('not_repo');
    expect(info.state !== 'repo' && info.message).toContain('Git не настроен');
    expect(fs.existsSync(path.join(d, '.git'))).toBe(false);
  });

  it('путь с пробелами и кириллицей', async () => {
    const d = repo('Мой проект — с пробелами');
    const info = await readGitInfo(d, git);
    expect(info).toMatchObject({ state: 'repo', toplevel: d.replace(/\\/g, '/'), branch: 'main', changes: 0 });
  });

  it('Git не установлен — понятное сообщение', async () => {
    const info = await readGitInfo(dir('любая'), gitRunner(path.join(root, 'нет-git', 'git.exe')));
    expect(info).toEqual({ state: 'no_git', message: 'Git не установлен или не найден в PATH.' });
  });

  it('чтение ничего не меняет в проекте и не запускает команду core.fsmonitor из настроек репозитория', async () => {
    const d = repo('неизменный');
    fs.writeFileSync(path.join(d, 'a.txt'), 'stat-dirty\n'); // status захотел бы обновить индекс
    const marker = path.join(root, `fsmonitor-${Date.now()}.txt`);
    const script = path.join(root, `fsmonitor-${Date.now()}.cmd`);
    fs.writeFileSync(script, `@echo ran> "${marker}"\r\n`);
    g(d, 'config', 'core.fsmonitor', script.replace(/\\/g, '/'));
    const configBefore = fs.readFileSync(path.join(d, '.git', 'config'), 'utf8');
    const indexBefore = fs.statSync(path.join(d, '.git', 'index'));
    const listBefore = fs.readdirSync(path.join(d, '.git')).sort();
    const info = await readGitInfo(d, git);
    expect(info.state === 'repo' && info.changes).toBe(1);
    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.readFileSync(path.join(d, '.git', 'config'), 'utf8')).toBe(configBefore);
    const indexAfter = fs.statSync(path.join(d, '.git', 'index'));
    expect([indexAfter.mtimeMs, indexAfter.size]).toEqual([indexBefore.mtimeMs, indexBefore.size]);
    expect(fs.readdirSync(path.join(d, '.git')).sort()).toEqual(listBefore);
  });
});

describe('выбор папки проекта', () => {
  it('отмена, неудачный выбор, успешный выбор, восстановление после перезапуска', async () => {
    const data = dir('userData');
    const p = new ProjectService(new SettingsStore(data), git);
    expect(await p.view()).toEqual({ selected: false, notice: null });
    expect(await p.choose(null)).toEqual({ ok: false, canceled: true });
    const bad = await p.choose(path.join(root, 'нет-такой-папки'));
    expect(bad.ok === false && !bad.canceled && bad.reason).toContain('Выберите другую папку');
    expect(fs.existsSync(path.join(data, 'settings.json'))).toBe(false); // неудачный выбор не сохраняется

    const r = repo('Выбранный проект');
    const ok = await p.choose(r);
    expect(ok).toMatchObject({ ok: true, project: { selected: true, path: r, name: 'Выбранный проект', available: true, git: { state: 'repo', branch: 'main' } } });
    // «Перезапуск» — новая служба с тем же файлом настроек.
    const again = await new ProjectService(new SettingsStore(data), git).view();
    expect(again).toMatchObject({ selected: true, path: r, name: 'Выбранный проект', available: true });
  });

  it('удалённая папка: причина показывается, выбор не подменяется другой папкой', async () => {
    const data = dir('userData');
    const gone = dir('Удалённая');
    const p = new ProjectService(new SettingsStore(data), git);
    await p.choose(gone);
    fs.rmSync(gone, { recursive: true });
    const v = await new ProjectService(new SettingsStore(data), git).view();
    expect(v).toMatchObject({ selected: true, path: gone, name: 'Удалённая', available: false });
    expect(v.selected && !v.available && v.reason).toContain('не найдена');
    expect(JSON.parse(fs.readFileSync(path.join(data, 'settings.json'), 'utf8')).projectPath).toBe(gone);
  });
});

describe('фильтры Git не запускаются при просмотре состояния (задача 8.1.1)', () => {
  /** Репозиторий с файлом a.dat под фильтром mark; фильтр настраивается после коммита. */
  function filteredRepo(name: string, kind: 'clean' | 'process') {
    const d = dir(name);
    g(d, 'init', '-q');
    fs.writeFileSync(path.join(d, '.gitattributes'), '*.dat filter=mark\n');
    fs.writeFileSync(path.join(d, 'a.dat'), 'one\n');
    fs.writeFileSync(path.join(d, 'b.txt'), 'b\n');
    g(d, 'add', '.');
    g(d, 'commit', '-q', '-m', 'first');
    const marker = path.join(root, `filter-${kind}-${++n}.txt`);
    const script = path.join(root, `filter-${kind}-${n}.cmd`);
    fs.writeFileSync(script, `@echo ran> "${marker}"\r\n@more\r\n`);
    g(d, 'config', `filter.mark.${kind}`, script.replace(/\\/g, '/'));
    g(d, 'config', 'filter.mark.required', 'true');
    return { d, marker };
  }
  /** Обычный git status (не код приложения): показывает, что фильтр действительно запустился бы. */
  const plainStatus = (d: string) =>
    spawnSync('git', ['--no-optional-locks', 'status', '--porcelain'], { cwd: d, windowsHide: true, env: { ...process.env, GIT_CEILING_DIRECTORIES: root } });

  for (const kind of ['clean', 'process'] as const) {
    it(`filter.*.${kind} с required=true: метка не создаётся, вместо «чисто» — ограничение`, async () => {
      const { d, marker } = filteredRepo(`фильтр-${kind}`, kind);
      fs.writeFileSync(path.join(d, 'a.dat'), 'two\n'); // изменён только файл с фильтром
      const configBefore = fs.readFileSync(path.join(d, '.git', 'config'), 'utf8');
      const info = await readGitInfo(d, git);
      expect(fs.existsSync(marker)).toBe(false);
      expect(info.state).toBe('repo');
      expect(info.state === 'repo' && info.changes).toBe(0);
      expect(info.state === 'repo' && info.unverified).toContain('файлы с фильтрами Git (mark: 1) не проверены');
      expect(fs.readFileSync(path.join(d, '.git', 'config'), 'utf8')).toBe(configBefore);

      // Достоверные изменения вне фильтров по-прежнему видны.
      fs.writeFileSync(path.join(d, 'b.txt'), 'changed\n');
      fs.writeFileSync(path.join(d, 'новый.txt'), 'new\n');
      const more = await readGitInfo(d, git);
      expect(fs.existsSync(marker)).toBe(false);
      expect(more.state === 'repo' && more.changes).toBe(2);
      expect(more.state === 'repo' && more.unverified).toContain('не проверены');

      // Проверка самой проверки: обычный git status этот фильтр запускает.
      plainStatus(d);
      expect(fs.existsSync(marker)).toBe(true);
    });
  }

  it('неизменённый файл с фильтром — тоже «не определено», а не «чисто»', async () => {
    const { d, marker } = filteredRepo('фильтр-без-изменений', 'clean');
    const info = await readGitInfo(d, git);
    expect(fs.existsSync(marker)).toBe(false);
    expect(info).toMatchObject({ state: 'repo', changes: 0 });
    expect(info.state === 'repo' && info.unverified).not.toBeNull();
  });

  it('фильтр настроен, но ни к одному файлу не применяется — проверено всё', async () => {
    const d = repo('фильтр-не-используется');
    const marker = path.join(root, `unused-${++n}.txt`);
    const script = path.join(root, `unused-${n}.cmd`);
    fs.writeFileSync(script, `@echo ran> "${marker}"\r\n@more\r\n`);
    g(d, 'config', 'filter.mark.clean', script.replace(/\\/g, '/'));
    fs.writeFileSync(path.join(d, 'a.txt'), 'changed\n');
    const info = await readGitInfo(d, git);
    expect(fs.existsSync(marker)).toBe(false);
    expect(info).toMatchObject({ state: 'repo', changes: 1, unverified: null });
  });

  it('имя фильтра, которое нельзя безопасно выключить через -c: status не запускается', async () => {
    const d = dir('фильтр-с-пробелом');
    g(d, 'init', '-q');
    fs.writeFileSync(path.join(d, '.gitattributes'), '*.dat filter="a b"\n');
    fs.writeFileSync(path.join(d, 'a.dat'), 'one\n');
    g(d, 'add', '.');
    g(d, 'commit', '-q', '-m', 'first');
    const marker = path.join(root, `space-${++n}.txt`);
    const script = path.join(root, `space-${n}.cmd`);
    fs.writeFileSync(script, `@echo ran> "${marker}"\r\n@more\r\n`);
    g(d, 'config', 'filter.a b.clean', script.replace(/\\/g, '/'));
    fs.writeFileSync(path.join(d, 'a.dat'), 'two\n');
    const info = await readGitInfo(d, git);
    expect(fs.existsSync(marker)).toBe(false);
    expect(info).toMatchObject({ state: 'repo', changes: 0 });
    expect(info.state === 'repo' && info.unverified).toContain('нельзя безопасно выключить');
  });

  it('подмодули не обходятся, и это сказано', async () => {
    const d = repo('с-подмодулями');
    fs.writeFileSync(path.join(d, '.gitmodules'), '[submodule "x"]\n\tpath = x\n\turl = ./x\n');
    const info = await readGitInfo(d, git);
    expect(info.state === 'repo' && info.unverified).toContain('подмодулей не проверяются');
  });
});
