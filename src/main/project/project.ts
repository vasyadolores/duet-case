import fs from 'node:fs';
import path from 'node:path';
import type { ChooseProjectResult, ProjectView } from '../../shared/types.js';
import { gitRunner, readGitInfo, type GitRunner } from './git.js';
import { SettingsStore, type AppSettings } from './settings.js';
import type { WorktreeService } from './worktrees.js';

// Выбранная папка проекта: проверка доступности, состояние Git (только
// чтение) и сохранение выбора в локальных настройках. Папка не становится
// рабочей папкой агентов и ничем не изменяется.

/** Доступна ли папка; если нет — понятная причина. */
export function checkFolder(dir: string): { ok: true } | { ok: false; reason: string } {
  if (!path.isAbsolute(dir)) return { ok: false, reason: 'Путь к папке неполный.' };
  let st: fs.Stats;
  try {
    st = fs.statSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { ok: false, reason: 'Папка не найдена: возможно, она удалена, перемещена или диск отключён.' };
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, reason: 'Нет доступа к папке.' };
    return { ok: false, reason: `Папка недоступна (${code ?? String(err)}).` };
  }
  if (!st.isDirectory()) return { ok: false, reason: 'По этому пути находится файл, а не папка.' };
  try {
    fs.readdirSync(dir);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, reason: 'Нет доступа к папке: её содержимое нельзя прочитать.' };
    return { ok: false, reason: `Папка недоступна (${code ?? String(err)}).` };
  }
  return { ok: true };
}

/** Настоящее название папки (для корня диска — сам путь). */
export const folderName = (dir: string): string => path.basename(dir) || dir;

export class ProjectService {
  private settings: AppSettings;
  private notice: string | null;

  constructor(private readonly store: SettingsStore, private readonly git: GitRunner = gitRunner(), private readonly worktrees?: WorktreeService) {
    const loaded = store.load();
    this.settings = loaded.settings;
    this.notice = loaded.notice;
  }

  get path(): string | null {
    return this.settings.projectPath;
  }

  /** Состояние выбранной папки — проверяется заново при каждом запросе. */
  async view(): Promise<ProjectView> {
    const dir = this.settings.projectPath;
    if (dir === null) return { selected: false, notice: this.notice };
    const name = folderName(dir);
    const check = checkFolder(dir);
    // Недоступная папка остаётся выбранной: её не подменяет никакая другая.
    if (!check.ok) return { selected: true, path: dir, name, available: false, reason: check.reason, notice: this.notice };
    const git = await readGitInfo(dir, this.git);
    const worktrees = this.worktrees && git.state === 'repo' ? await this.worktrees.describe(dir, git) : null;
    return { selected: true, path: dir, name, available: true, git, worktrees, notice: this.notice };
  }

  /** Выбор папки из системного окна; null — пользователь отменил выбор. */
  async choose(picked: string | null): Promise<ChooseProjectResult> {
    if (picked === null) return { ok: false, canceled: true };
    const dir = path.resolve(picked);
    const check = checkFolder(dir);
    if (!check.ok) return { ok: false, canceled: false, reason: `${check.reason} Выберите другую папку.` };
    try {
      this.store.save({ version: 1, projectPath: dir });
    } catch (err) {
      return { ok: false, canceled: false, reason: `Не удалось сохранить выбор: ${String(err)}` };
    }
    this.settings = { version: 1, projectPath: dir };
    this.notice = null;
    return { ok: true, project: await this.view() };
  }
}
