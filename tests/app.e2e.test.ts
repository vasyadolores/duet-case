import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HistoryStore } from '../src/main/history/historyStore';
import { _electron as electron, type ElectronApplication, type Page } from 'playwright';
import { afterEach, describe, expect, it } from 'vitest';
import { systemProcessOps } from '../src/main/controller/processTree';
import { alive, forceKill, root, waitFor } from './helpers';

const leftovers: number[] = [];
let app: ElectronApplication | null = null;
// PID главных процессов Electron этих тестов. На Windows a.process() — это cmd.exe,
// через который Playwright запускает Electron, а не сам главный процесс.
const mains: number[] = [];

afterEach(async () => {
  // Сначала убрать свои тестовые процессы, чтобы закрытие не застряло на проверке.
  forceKill(leftovers.splice(0));
  if (app) {
    const a = app;
    const closed = await Promise.race([
      a.close().then(() => true, () => true),
      new Promise<boolean>((r) => setTimeout(() => r(false), 40_000))
    ]);
    if (!closed) {
      // Заметно в выводе: принудительное завершение пропускает уборку при выходе.
      console.warn('[e2e] приложение не закрылось за 40 с — процесс Electron завершён принудительно');
      a.process().kill();
    }
  }
  app = null;
  // Главный процесс собственного тестового экземпляра не должен пережить тест.
  for (const pid of mains.splice(0)) {
    if (!alive(pid)) continue;
    await new Promise((r) => setTimeout(r, 3000));
    if (!alive(pid)) continue;
    console.warn(`[e2e] главный процесс Electron ${pid} пережил закрытие — завершён тестом`);
    forceKill([pid]);
  }
  for (const d of stateDirs.splice(0)) {
    // Папку данных Electron могут ещё держать завершающиеся процессы — несколько попыток.
    await waitFor(() => {
      try {
        fs.rmSync(d, { recursive: true, force: true });
        return true;
      } catch {
        return false;
      }
    }, 10_000, 'удаление временной папки теста').catch(() => console.warn(`[e2e] не удалось удалить ${d}`));
  }
});

// Сквозные тесты никогда не запускают настоящий Codex: вместо него — тестовый сервер.
const FAKE_CODEX = path.join(root, 'tests', 'fixtures', 'fake-codex-app-server.mjs');
// И настоящий Claude Code тоже: вместо него — заменитель.
const FAKE_CLAUDE = path.join(root, 'tests', 'fixtures', 'fake-claude-code.mjs');
const stateDirs: string[] = [];
const tempDir = (prefix: string) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  stateDirs.push(d);
  return d;
};
const claudeStateDir = () => tempDir('fake-claude-state-');

async function launch(extraEnv: Record<string, string> = {}): Promise<{ app: ElectronApplication; page: Page; stdout: () => string }> {
  let out = '';
  const env = {
    ...process.env, DASHBOARD_TEST_CODEX_FAKE: FAKE_CODEX, FAKE_CODEX_MODE: '',
    DASHBOARD_TEST_CLAUDE_FAKE: FAKE_CLAUDE, FAKE_CLAUDE_MODE: '', FAKE_CLAUDE_AUTH: 'claude.ai',
    FAKE_CLAUDE_STATE: claudeStateDir(),
    // Свои настройки приложения на каждый запуск: настройки пользователя тесты не трогают.
    DASHBOARD_TEST_USER_DATA: tempDir('dashboard-e2e-userdata-'),
    ...extraEnv
  } as Record<string, string>;
  delete env.ELECTRON_RUN_AS_NODE;
  const a = await electron.launch({ args: [root], cwd: root, env });
  a.process().stdout?.on('data', (d: Buffer) => (out += d.toString()));
  app = a;
  const page = await a.firstWindow();
  mains.push(await a.evaluate(() => process.pid));
  await page.waitForSelector('[data-testid="agent-klod"]');
  return { app: a, page, stdout: () => out };
}

async function startCheck(page: Page) {
  await page.click('[data-testid="control-check"]');
  await page.waitForFunction(() => {
    const t = document.querySelector('[data-testid="pid-child"]')?.textContent ?? '';
    return /^\d+$/.test(t);
  }, undefined, { timeout: 30_000 });
  const executor = Number(await page.textContent('[data-testid="pid-executor"]'));
  const child = Number(await page.textContent('[data-testid="pid-child"]'));
  leftovers.push(executor, child);
  return { executor, child };
}

describe('окно приложения (Electron)', () => {
  it('защищённый запуск блокирует интеграцию при повреждённой настройке и отключается из окна', async () => {
    const dir = tempDir('dashboard-e2e-route-');
    fs.writeFileSync(path.join(dir, 'route-guard.json'), '{}');
    const log = path.join(dir, 'codex.log');
    const { page } = await launch({ DASHBOARD_TEST_USER_DATA: dir, FAKE_CODEX_LOG: log });
    const route = page.getByRole('button', { name: 'Маршрут', exact: true });
    await route.click();
    const panel = page.getByRole('region', { name: 'Защищённый запуск' });
    await panel.getByText(/Отправка приостановлена/).waitFor();
    const blocked = await page.evaluate(() => window.dashboard.checkAgent('kodi'));
    expect(blocked.reason).toContain('не читаются');
    expect(fs.existsSync(log)).toBe(false);
    await panel.getByRole('button', { name: 'Выключить', exact: true }).click();
    await panel.getByText('Выключен', { exact: true }).waitFor();
    const allowed = await page.evaluate(() => window.dashboard.checkAgent('kodi'));
    expect(allowed.connection).toBe('connected');
    expect(fs.existsSync(log)).toBe(true);
  });

  it('безопасные настройки окна и узкий мост preload', async () => {
    const { page } = await launch();
    // contextBridge работает только при включённом contextIsolation: наличие
    // window.dashboard это подтверждает. require и process в окне отсутствуют —
    // значит, nodeIntegration выключен.

    const probe = await page.evaluate(async () => {
      const w = window as unknown as Record<string, unknown>;
      const api = window.dashboard as unknown as Record<string, unknown>;
      let badStop = 'accepted';
      try {
        await window.dashboard.stopRun('run-00000000-0000-0000-0000-000000000000');
      } catch {
        badStop = 'rejected';
      }
      let extraArgs = 'accepted';
      try {
        await (window.dashboard.startControlCheck as unknown as (cmd: string) => Promise<unknown>)('cmd.exe /c calc');
        extraArgs = 'accepted';
      } catch {
        extraArgs = 'rejected';
      }
      // Путь проекта из окна передать нельзя: выбор — только через системное окно главного процесса.
      const projectArgs: string[] = [];
      for (const call of [
        () => (window.dashboard.chooseProject as unknown as (p: string) => Promise<unknown>)('C:\\Windows'),
        () => (window.dashboard.getProject as unknown as (p: string) => Promise<unknown>)('C:\\Windows'),
        // Сообщение: путь не принимается, лишний параметр, неизвестное намерение и неверный тип отклоняются.
        () => (window.dashboard.submitMessage as unknown as (c: string, t: string, o: unknown, p: string) => Promise<unknown>)('conv-00000000-0000-4000-8000-000000000001', 'задача', { noChanges: false, discussWith: 'klod' }, 'C:\\Windows'),
        () => (window.dashboard.submitMessage as unknown as (c: string, t: string, o: unknown) => Promise<unknown>)('conv-00000000-0000-4000-8000-000000000001', 'задача', { noChanges: false, discussWith: 'klod', intent: 'run' }),
        () => (window.dashboard.submitMessage as unknown as (c: string, t: string, o: unknown) => Promise<unknown>)('conv-00000000-0000-4000-8000-000000000001', 'задача', { noChanges: 'нет', discussWith: 'klod' }),
        () => (window.dashboard.respondClarification as unknown as (id: string, c: string, n: boolean) => Promise<unknown>)('task-00000000-0000-4000-8000-000000000001', 'run', false),
        () => (window.dashboard.respondTaskConsent as unknown as (id: string, a: string) => Promise<unknown>)('task-00000000-0000-4000-8000-000000000001', 'да')
      ]) {
        try {
          await call();
          projectArgs.push('accepted');
        } catch {
          projectArgs.push('rejected');
        }
      }
      return {
        projectArgs,
        require: typeof w.require,
        process: typeof w.process,
        apiKeys: Object.keys(api).sort(),
        badStop,
        extraArgs,
        protocol: location.protocol
      };
    });
    expect(probe.require).toBe('undefined');
    expect(probe.process).toBe('undefined');
    expect(probe.apiKeys).toEqual(['acceptVersion', 'checkAgent', 'checkRouteGuard', 'chooseProject', 'configureRouteGuard', 'copyText', 'getAgents', 'getAutopilot', 'getExecSupport', 'getProject', 'getResult', 'getRouteGuard', 'historyList', 'historyLoad', 'historyOpen', 'historySaveItem', 'historySaveMeta', 'onAgentEvent', 'onRouteGuard', 'onRunEvent', 'openLink', 'respondClarification', 'respondTaskConsent', 'restoreAcceptance', 'retryReview', 'setAutopilot', 'startControlCheck', 'stopAgentTurn', 'stopRun', 'submitMessage']);
    expect(probe.projectArgs).toEqual(['rejected', 'rejected', 'rejected', 'rejected', 'rejected', 'rejected', 'rejected']);
    // Мост проверяет параметры: чужой агент, неверный разговор и лишние аргументы отклоняются.
    const bridge = await page.evaluate(async () => {
      const d = window.dashboard as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
      const tryIt = async (f: () => Promise<unknown>) => { try { await f(); return 'accepted'; } catch { return 'rejected'; } };
      return {
        badAgent: await tryIt(() => d.checkAgent!('codex')),
        badConv: await tryIt(() => d.submitMessage!('../etc', 'x', { noChanges: false, discussWith: 'kodi' })),
        extra: await tryIt(() => d.stopAgentTurn!('conv-00000000-0000-4000-8000-000000000000', 'x')),
        emptyText: await tryIt(() => d.submitMessage!('conv-00000000-0000-4000-8000-000000000000', '   ', { noChanges: false, discussWith: 'kodi' }))
      };
    });
    expect(bridge).toEqual({ badAgent: 'rejected', badConv: 'rejected', extra: 'rejected', emptyText: 'rejected' });
    expect(probe.badStop).toBe('rejected');
    expect(probe.protocol).toBe('file:');
    expect(probe.extraArgs).toBe('rejected');

    const blocked = await page.evaluate(async () => {
      try {
        await fetch('https://example.com/');
        return 'loaded';
      } catch {
        return 'blocked';
      }
    });
    expect(blocked).toBe('blocked');
  });

  it('честные состояния: агенты не проверялись, «Вместе» недоступен; без авторизации сообщение не передано', async () => {
    const { page } = await launch({ FAKE_CODEX_MODE: 'unauth' });
    expect(await page.getAttribute('[data-testid="agent-kodi"]', 'data-connection')).toBe('not_checked');
    expect(await page.getAttribute('[data-testid="agent-klod"]', 'data-connection')).toBe('not_checked');
    await page.click('[data-testid="agent-klod"]');
    const pop = await page.textContent('.pop');
    expect(pop).toContain('Исполнитель');
    expect(pop).toContain('по умолчанию Claude Code');
    expect(await page.$('[data-testid="agent-check"]')).not.toBeNull();
    await page.keyboard.press('Escape');
    // Скрепка и микрофон объявлены недоступными (aria-disabled), Playwright нажимает принудительно.
    expect(await page.getAttribute('[aria-label="Диктовка — не подключена"]', 'aria-disabled')).toBe('true');
    await page.click('[aria-label="Диктовка — не подключена"]', { force: true });
    expect(await page.textContent('.toast')).toContain('не подключена');
    // «Вместе» и «Клод» недоступны с объяснением; выбор остаётся «Коди».
    await page.click('#pick');
    const together = page.getByRole('menuitemradio', { name: /^Вместе/ });
    expect(await together.getAttribute('aria-disabled')).toBe('true');
    expect(await together.textContent()).toContain('появится позже');
    await together.click({ force: true });
    expect(await page.textContent('#pick')).toContain('Коди');
    await page.keyboard.press('Escape');
    // Без авторизации: понятная причина, сообщение не передано.
    await page.fill('#msg', 'Проверка без авторизации');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.notice');
    expect(await page.textContent('.notice')).toContain('Не передано');
    expect(await page.textContent('.notice')).toContain('не авторизован');
    expect(await page.getAttribute('[data-testid="agent-kodi"]', 'data-connection')).toBe('unavailable');
    expect(await page.textContent('body')).not.toMatch(/Принять|Утвердить|План/);
  });

  it('Коди: потоковый ответ, следующее сообщение, подписка без личных данных (тестовый сервер)', async () => {
    const { page } = await launch();
    await page.click('[data-testid="agent-kodi"]');
    await page.click('[data-testid="agent-check"]');
    await page.waitForSelector('[data-testid="agent-kodi"][data-connection="connected"]', { timeout: 20_000 });
    const pop = await page.textContent('.pop');
    expect(pop).toContain('план plus');
    expect(pop).not.toContain('secret@example.com');
    await page.keyboard.press('Escape');
    await page.fill('#msg', 'Привет');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="agent-message"][data-state="completed"]', { timeout: 20_000 });
    expect(await page.textContent('[data-testid="agent-text"]')).toContain('Ответ на «Привет»');
    expect(await page.getAttribute('.you-wrap .delivery-mark', 'aria-label')).toBe('Доставлено: Коди');
    expect(await page.getAttribute('.you-wrap .delivery-mark', 'data-state')).toBe('delivered');
    expect(await page.textContent('.you-wrap .ml')).not.toContain('Передано');
    await page.waitForFunction(() => { const c = document.querySelector('[data-testid="task-stage"][data-stage="done"][data-intent="discuss"]'); return !!c && getComputedStyle(c).display === 'none'; });
    await page.fill('#msg', 'Ещё');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="agent-message"][data-state="completed"]').length === 2, undefined, { timeout: 20_000 });
    const texts = await page.$$eval('[data-testid="agent-text"]', (els) => els.map((e) => e.textContent));
    expect(texts[1]).toContain('Ответ на «Ещё»');
    if (process.env.DASHBOARD_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.DASHBOARD_SCREENSHOT_DIR, 'dashboard-codex-chat.png') });
  });

  it('Коди: переключение разговоров не смешивает ответы; «Стоп» подтверждён Codex', async () => {
    const { page } = await launch({ FAKE_CODEX_MODE: 'slow' });
    await page.fill('#msg', 'Первый разговор');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (document.querySelector('[data-testid="agent-text"]')?.textContent ?? '').length > 10, undefined, { timeout: 20_000 });
    const convA = await page.getAttribute('.log', 'data-conv-id');
    // Новый разговор во время ответа в первом.
    await page.click('[data-testid="new-conversation"]');
    await page.fill('#msg', 'Второй разговор');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.notice');
    expect(await page.textContent('.notice')).toContain('другом разговоре');
    const convB = await page.getAttribute('.log', 'data-conv-id');
    expect(convB).not.toBe(convA);
    await page.waitForTimeout(600);
    expect(await page.$$('[data-testid="agent-message"]')).toHaveLength(0); // ответ A не попал в B
    if (process.env.DASHBOARD_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.DASHBOARD_SCREENSHOT_DIR, 'dashboard-codex-switch.png') });
    // Возврат в A: ответ продолжается там.
    await page.click(`[data-conv-id="${convA}"]`);
    const before = (await page.textContent('[data-testid="agent-text"]'))!.length;
    await page.waitForFunction((n) => (document.querySelector('[data-testid="agent-text"]')?.textContent ?? '').length > n, before, { timeout: 10_000 });
    expect(await page.textContent('[data-testid="agent-text"]')).not.toContain('Второй разговор');
    await page.click('[data-testid="stop-button"]');
    await page.waitForSelector('[data-testid="agent-message"][data-state="stopped"]', { timeout: 20_000 });
    expect(await page.textContent('[data-testid="agent-message"]')).toContain('Codex подтвердил');
    // После остановки второй разговор можно продолжить.
    await page.click(`[data-conv-id="${convB}"]`);
    await page.fill('#msg', 'Теперь можно');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (document.querySelector('[data-testid="agent-text"]')?.textContent ?? '').includes('Теперь можно'), undefined, { timeout: 20_000 });
    await page.click('[data-testid="stop-button"]');
    await page.waitForSelector('[data-testid="agent-message"][data-state="stopped"]', { timeout: 20_000 });
  });

  it('Коди: без подтверждения остановки — «Остановка не подтверждена», повтор завершает процесс', async () => {
    const { page } = await launch({ FAKE_CODEX_MODE: 'slow,ignore-interrupt', DASHBOARD_TEST_CODEX_CONFIRM_MS: '1500' });
    await page.fill('#msg', 'Долгий ответ');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (document.querySelector('[data-testid="agent-text"]')?.textContent ?? '').length > 10, undefined, { timeout: 20_000 });
    await page.click('[data-testid="stop-button"]');
    await page.waitForSelector('[data-testid="agent-message"][data-state="stop_unconfirmed"]', { timeout: 20_000 });
    expect(await page.textContent('[data-testid="agent-message"]')).toContain('не подтвердил остановку');
    if (process.env.DASHBOARD_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.DASHBOARD_SCREENSHOT_DIR, 'dashboard-codex-unconfirmed.png') });
    await page.click('[data-testid="agent-message"] button:has-text("Повторить остановку")');
    await page.waitForSelector('[data-testid="agent-message"][data-state="stopped"]', { timeout: 20_000 });
    expect(await page.textContent('[data-testid="agent-message"]')).toContain('Процесс Codex завершён');
  });

  it('закрытие приложения завершает процесс Codex и его потомков', async () => {
    const tag = `${process.pid}-${Date.now()}`;
    const logFile = path.join(os.tmpdir(), `fake-codex-e2e-${tag}.log`);
    const pidFile = logFile + '.pid';
    const { app: a, page, stdout } = await launch({ FAKE_CODEX_MODE: 'slow,grandchild', FAKE_CODEX_LOG: logFile, FAKE_CODEX_PIDFILE: pidFile });
    await page.fill('#msg', 'Ответ, который прервёт закрытие');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (document.querySelector('[data-testid="agent-text"]')?.textContent ?? '').length > 10, undefined, { timeout: 20_000 });
    const servers = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l)).filter((l) => l.start).map((l) => l.pid as number);
    const grands = fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number);
    leftovers.push(...servers, ...grands);
    expect(alive(servers.at(-1)!)).toBe(true);
    expect(alive(grands.at(-1)!)).toBe(true);
    const proc = a.process();
    const exited = new Promise<void>((r) => proc.once('exit', () => r()));
    await a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await exited;
    app = null;
    expect(stdout()).toContain('dashboard: shutdown confirmed');
    for (const pid of [...servers, ...grands]) expect(alive(pid)).toBe(false);
  });

  it('два одновременных запуска из окна: успех только у одного', async () => {
    const { page } = await launch();
    const res = await page.evaluate(() => Promise.all([window.dashboard.startControlCheck(), window.dashboard.startControlCheck()]));
    const ok = res.filter((r) => r.ok);
    expect(ok).toHaveLength(1);
    expect(res.filter((r) => !r.ok)).toHaveLength(1);
    const runId = ok[0]!.ok ? ok[0]!.runId : '';
    // Этот запуск начат в обход кнопки, поэтому останавливаем его через тот же узкий мост.
    await page.waitForFunction(() => document.querySelector('[data-testid="control-check"]')?.hasAttribute('disabled'));
    await page.evaluate((id) => window.dashboard.stopRun(id), runId);
    await page.waitForFunction(() => !document.querySelector('[data-testid="control-check"]')?.hasAttribute('disabled'), undefined, { timeout: 30_000 });
  });

  it('интерфейс → управляющий модуль → процессы → события; «Стоп» завершает дерево', async () => {
    const { page } = await launch();
    const { executor, child } = await startCheck(page);
    expect(alive(executor)).toBe(true);
    expect(alive(child)).toBe(true);
    // Ход работы показывается в одном месте — строке над полем ввода.
    await page.waitForFunction(() => /Шаг \d+ из \d+/.test(document.querySelector('[data-testid="run-progress"]')?.textContent ?? ''));
    expect(await page.isDisabled('[data-testid="control-check"]')).toBe(true);
    // Повторное нажатие на заблокированную кнопку не создаёт второй запуск.
    await page.click('[data-testid="control-check"]', { force: true });
    expect(await page.$$('[data-testid="check-card"]')).toHaveLength(1);

    const shot = process.env.DASHBOARD_SCREENSHOT_DIR;
    if (shot) await page.screenshot({ path: path.join(shot, 'dashboard-running.png') });

    await page.click('[data-testid="stop-button"]');
    await page.waitForSelector('[data-testid="run-state"]:is([data-state="stopped"], [data-state="stop_unconfirmed"])', { timeout: 30_000 });
    expect(await page.getAttribute('[data-testid="run-state"]', 'data-state')).toBe('stopped');
    expect(alive(executor)).toBe(false);
    expect(alive(child)).toBe(false);
    if (shot) await page.screenshot({ path: path.join(shot, 'dashboard-stopped.png') });
    expect(await page.isEnabled('[data-testid="control-check"]')).toBe(true);
  });

  it('закрытие окна завершает активный тестовый запуск вместе с дочерним процессом', async () => {
    const { app: a, page, stdout } = await launch();
    const { executor, child } = await startCheck(page);
    expect(alive(child)).toBe(true);
    const proc = a.process();
    const exited = new Promise<void>((r) => proc.once('exit', () => r()));
    // Как нажатие крестика: закрыть окно, дальше приложение выходит само.
    await a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await exited;
    app = null;
    expect(stdout()).toContain('dashboard: shutdown confirmed');
    expect(alive(executor)).toBe(false);
    expect(alive(child)).toBe(false);
  });

  it('неподтверждённая остановка не закрывает приложение, и повторное закрытие проверку не обходит', async () => {
    // Искусственный сбой: управляющий модуль не может завершать процессы.
    const { app: a, page, stdout } = await launch({ DASHBOARD_TEST_FAULTS: 'no-kill', DASHBOARD_TEST_CONFIRM_MS: '1500' });
    const { executor, child } = await startCheck(page);
    const windows = () => a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    const closeWindow = () => a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]?.close());
    const unconfirmedCount = () => stdout().split('dashboard: shutdown unconfirmed').length - 1;

    await closeWindow();
    await waitFor(() => unconfirmedCount() === 1, 30_000, 'первая проверка при закрытии');
    await page.waitForSelector('[data-testid="run-note"]', { timeout: 10_000 });
    expect(await page.getAttribute('[data-testid="run-state"]', 'data-state')).toBe('stop_unconfirmed');
    expect(await page.textContent('[data-testid="run-note"]')).toContain('Приложение не закрыто');
    if (process.env.DASHBOARD_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.DASHBOARD_SCREENSHOT_DIR, 'dashboard-unconfirmed.png') });
    expect(await windows()).toBe(1);
    expect(alive(executor)).toBe(true);
    expect(alive(child)).toBe(true);

    // Повторное закрытие снова идёт через остановку и проверку.
    await closeWindow();
    await waitFor(() => unconfirmedCount() === 2, 30_000, 'вторая проверка при закрытии');
    expect(await windows()).toBe(1);
    expect(stdout()).not.toContain('dashboard: shutdown confirmed');
    expect(a.process().exitCode).toBeNull();

    // Тест сам завершает свои процессы; «Повторить остановку» подтверждает это.
    forceKill([executor, child]);
    await page.click('button:has-text("Повторить остановку")');
    await page.waitForSelector('[data-testid="run-state"][data-state="stopped"]', { timeout: 30_000 });

    // Теперь останавливать нечего — окно закрывается, приложение выходит.
    const proc = a.process();
    const exited = new Promise<void>((r) => proc.once('exit', () => r()));
    await closeWindow();
    await exited;
    app = null;
  });

  it('окно читается при 1280, 860 и минимальной ширине окна (720)', async () => {
    const { app: a, page } = await launch();
    const shot = process.env.DASHBOARD_SCREENSHOT_DIR;
    const { executor, child } = await startCheck(page);
    for (const w of [1280, 860, 600]) {
      const size = await a.evaluate(({ BrowserWindow }, width) => {
        const win = BrowserWindow.getAllWindows()[0]!;
        win.setContentSize(width, 820);
        return { outer: win.getSize()[0]!, content: win.getContentSize()[0]! };
      }, w);
      await page.waitForTimeout(300);
      const vw = await page.evaluate(() => window.innerWidth);
      expect(vw).toBe(size.content);
      // Уже 720 (внешняя ширина окна, minWidth в main) окно не сужается.
      if (w < 720) expect(size.outer).toBe(720);
      else expect(vw).toBe(w);
      const layout = await page.evaluate(() => {
        const box = (s: string) => document.querySelector(s)!.getBoundingClientRect();
        const inView = (s: string) => { const r = box(s); return r.left >= 0 && r.right <= window.innerWidth && r.width > 0; };
        return {
          noHScroll: document.documentElement.scrollWidth <= document.documentElement.clientWidth,
          check: inView('[data-testid="control-check"]'),
          kodi: inView('[data-testid="agent-kodi"]'),
          klod: inView('[data-testid="agent-klod"]'),
          input: inView('#msg') && box('#msg').width > 300,
          log: box('.log').width >= 400,
          side: getComputedStyle(document.querySelector('.side')!).display !== 'none'
        };
      });
      expect(layout).toMatchObject({ noHScroll: true, check: true, kodi: true, klod: true, input: true, log: true });
      expect(layout.side).toBe(vw > 900);
      if (shot) await page.screenshot({ path: path.join(shot, `dashboard-${vw}.png`) });
      if (vw <= 900) {
        await page.click('.menu-btn');
        expect(await page.isVisible('.side')).toBe(true);
        if (shot) await page.screenshot({ path: path.join(shot, `dashboard-${vw}-menu.png`) });
        await page.keyboard.press('Escape');
        expect(await page.isVisible('.side')).toBe(false);
      }
    }
    await page.click('[data-testid="stop-button"]');
    await page.waitForSelector('[data-testid="run-state"][data-state="stopped"]', { timeout: 30_000 });
    expect(alive(executor)).toBe(false);
    expect(alive(child)).toBe(false);
  });

  it('Клод: потоковый ответ и продолжение той же сессии; подписка без личных данных (заменитель)', async () => {
    const { page } = await launch();
    await page.click('[data-testid="agent-klod"]');
    await page.click('[data-testid="agent-check"]');
    await page.waitForFunction(() => document.querySelector('.pop')?.textContent?.includes('доступ не проверен'), undefined, { timeout: 20_000 });
    expect(await page.getAttribute('[data-testid="agent-klod"]', 'data-connection')).toBe('not_checked');
    const pop = await page.textContent('.pop');
    expect(pop).toContain('план pro');
    expect(pop).not.toContain('secret@example.com');
    await page.keyboard.press('Escape');
    await page.click('#pick');
    await page.getByRole('menuitemradio', { name: /^Клод/ }).click();
    expect(await page.getAttribute('#msg', 'placeholder')).toBe('Напишите сообщение…');
    await page.fill('#msg', 'Привет');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="agent-message"][data-state="completed"]', { timeout: 20_000 });
    expect(await page.textContent('[data-testid="agent-message"] .hd b')).toBe('Клод');
    expect(await page.getAttribute('[data-testid="agent-klod"]', 'data-connection')).toBe('connected');
    expect(await page.getAttribute('.you-wrap .delivery-mark', 'aria-label')).toBe('Доставлено: Клод');
    expect(await page.getAttribute('.you-wrap .delivery-mark', 'data-state')).toBe('delivered');
    expect(await page.textContent('.you-wrap .ml')).not.toContain('Передано');
    await page.waitForFunction(() => { const c = document.querySelector('[data-testid="task-stage"][data-stage="done"][data-intent="discuss"]'); return !!c && getComputedStyle(c).display === 'none'; });
    await page.fill('#msg', 'Ещё');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="agent-message"][data-state="completed"]').length === 2, undefined, { timeout: 20_000 });
    const texts = await page.$$eval('[data-testid="agent-text"]', (els) => els.map((e) => e.textContent));
    expect(texts[1]).toContain('Предыдущее: «Привет»');
    if (process.env.DASHBOARD_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.DASHBOARD_SCREENSHOT_DIR, 'dashboard-claude-chat.png') });
  });

  it('один активный ответ на всё приложение: пока отвечает Коди, Клоду не отправить, и наоборот', async () => {
    const { page } = await launch({ FAKE_CODEX_MODE: 'slow', FAKE_CLAUDE_MODE: 'slow' });
    await page.fill('#msg', 'Коди, долгий ответ');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (document.querySelector('[data-testid="agent-text"]')?.textContent ?? '').length > 10, undefined, { timeout: 20_000 });
    const convKodi = await page.getAttribute('.log', 'data-conv-id');
    await page.click('[data-testid="new-conversation"]');
    await page.click('#pick');
    await page.getByRole('menuitemradio', { name: /^Клод/ }).click();
    await page.fill('#msg', 'Клод, ты тут?');
    await page.keyboard.press('Enter');
    await page.waitForSelector('.notice');
    expect(await page.textContent('.notice')).toContain('Сейчас отвечает Коди');
    if (process.env.DASHBOARD_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.DASHBOARD_SCREENSHOT_DIR, 'dashboard-claude-busy.png') });
    // Остановить Коди в его разговоре, затем Клод отвечает.
    await page.click(`.nb[data-conv-id="${convKodi}"]`);
    await page.waitForSelector('[data-testid="stop-button"]:not([disabled])', { timeout: 10_000 });
    await page.click('[data-testid="stop-button"]');
    await page.waitForSelector('[data-testid="agent-message"][data-state="stopped"]', { timeout: 20_000 });
    await page.click('[data-testid="new-conversation"]');
    await page.fill('#msg', 'Теперь Клод');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (document.querySelector('[data-testid="agent-text"]')?.textContent ?? '').includes('Теперь Клод'), undefined, { timeout: 20_000 });
    expect(await page.textContent('[data-testid="agent-message"] .hd b')).toBe('Клод');
    await page.click('[data-testid="stop-button"]');
    await page.waitForSelector('[data-testid="agent-message"][data-state="stopped"]', { timeout: 20_000 });
    expect(await page.textContent('[data-testid="agent-message"]')).toContain('подтверждено');
  });

  it('закрытие приложения завершает процесс Claude Code и его потомков', async () => {
    const tag = `${process.pid}-${Date.now()}`;
    const logFile = path.join(os.tmpdir(), `fake-claude-e2e-${tag}.log`);
    const pidFile = logFile + '.pid';
    const { app: a, page, stdout } = await launch({ FAKE_CLAUDE_MODE: 'slow,grandchild', FAKE_CLAUDE_LOG: logFile, FAKE_CLAUDE_PIDFILE: pidFile });
    await page.click('#pick');
    await page.getByRole('menuitemradio', { name: /^Клод/ }).click();
    await page.fill('#msg', 'Ответ, который прервёт закрытие');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (document.querySelector('[data-testid="agent-text"]')?.textContent ?? '').length > 10, undefined, { timeout: 20_000 });
    const starts = fs.readFileSync(logFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l)).filter((l) => l.start);
    // Анализ (--json-schema) уже завершён; идёт ответ — его процесс и «внук» живы.
    const procs = starts.map((l) => l.pid as number);
    const reply = starts.filter((l) => !l.args.includes('--json-schema')).map((l) => l.pid as number);
    const grands = fs.readFileSync(pidFile, 'utf8').trim().split(/\s+/).map(Number);
    leftovers.push(...procs, ...grands);
    expect(reply).toHaveLength(1);
    expect(alive(reply[0]!)).toBe(true);
    expect(alive(grands.at(-1)!)).toBe(true);
    const proc = a.process();
    const exited = new Promise<void>((r) => proc.once('exit', () => r()));
    await a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
    await exited;
    app = null;
    expect(stdout()).toContain('dashboard: shutdown confirmed');
    for (const pid of [...procs, ...grands]) expect(alive(pid)).toBe(false);
  });
});

it('Claude: account_on_hold turns the indicator red and auth recheck cannot hide it', async () => {
  const { page } = await launch({ FAKE_CLAUDE_MODE: 'account-hold-structured' });
  await page.click('#pick');
  await page.getByRole('menuitemradio', { name: /^Клод/ }).click();
  await page.fill('#msg', 'Привет');
  await page.keyboard.press('Enter');
  await page.waitForSelector('[data-testid="agent-klod"][data-connection="unavailable"]', { timeout: 20000 });
  await page.waitForSelector('[data-testid="agent-message"][data-state="failed"]', { timeout: 20000 });
  await page.click('[data-testid="agent-klod"]');
  expect(await page.textContent('.pop')).toContain('account_on_hold');
  await page.click('[data-testid="agent-check"]');
  expect(await page.getAttribute('[data-testid="agent-klod"]', 'data-connection')).toBe('unavailable');
  await page.keyboard.press('Escape');
  // Прямое обсуждение («Не менять файлы») — отказ недоступного агента сразу, без задания.
  await page.click('[data-testid="conv-settings"]');
  await page.check('[data-testid="no-changes-toggle"]');
  await page.click('[data-testid="conv-settings"]');
  await page.fill('#msg', 'Повтор');
  await page.keyboard.press('Enter');
  await page.waitForSelector('.notice');
  expect(await page.textContent('.notice')).toContain('account_on_hold');
  expect(await page.$$('[data-testid="agent-message"]')).toHaveLength(1);
});

describe('объект задания Windows в приложении (задача 7)', () => {
  it.skipIf(process.platform !== 'win32')('аварийное завершение тестового экземпляра Dashboard завершает его процессы', async () => {
    const { app: a, page } = await launch();
    const { executor, child } = await startCheck(page);
    const workDir = (await page.textContent('[data-testid="work-dir"]'))!;
    // Главный процесс — сам Dashboard (не cmd.exe, через который его запустил Playwright).
    const main = await a.evaluate(() => process.pid);
    const snap = await systemProcessOps.snapshot();
    // Помощник объекта задания — родитель исполнителя, а его родитель — главный процесс Dashboard.
    const helper = snap.find((p) => p.pid === executor)!.ppid;
    expect(snap.find((p) => p.pid === helper)!.ppid).toBe(main);
    leftovers.push(helper);
    expect(alive(executor)).toBe(true);
    expect(alive(child)).toBe(true);
    process.kill(main, 'SIGKILL'); // только собственный тестовый экземпляр: аварийно, без уборки при выходе
    await waitFor(() => !alive(main), 10_000, 'гибель главного процесса');
    app = null;
    await waitFor(() => !alive(executor) && !alive(child) && !alive(helper), 15_000, 'завершение процессов после гибели Dashboard');
    // После аварии приложение не убирает временную папку проверки — её убирает тест.
    expect(path.basename(workDir)).toMatch(/^dashboard-check-/);
    fs.rmSync(workDir, { recursive: true, force: true });
  });

  it.skipIf(process.platform !== 'win32')('отказ назначения в задание: проверка не начата, окно объясняет причину', async () => {
    const { page } = await launch({ DASHBOARD_TEST_FAULTS: 'deny-assign' });
    await page.click('[data-testid="control-check"]');
    await page.waitForSelector('[data-testid="run-state"][data-state="failed"]', { timeout: 30_000 });
    const text = await page.textContent('.state');
    expect(text).toContain('PROC_THREAD_ATTRIBUTE_JOB_LIST');
    expect(text).toContain('не начинал работу');
    expect(await page.textContent('[data-testid="pid-executor"]')).toBe('—');
  });
});

// Задача 8.1: временные папки и репозитории; проекты пользователя не используются.
const projRoot = () => tempDir('dashboard-e2e-proj-');
const gitPrep = (cwd: string, ...args: string[]) =>
  execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], {
    cwd, encoding: 'utf8', windowsHide: true
  });
function makeRepo(parent: string, name: string): string {
  const d = path.join(parent, name);
  fs.mkdirSync(d, { recursive: true });
  gitPrep(d, 'init', '-q');
  fs.writeFileSync(path.join(d, 'a.txt'), 'a\n');
  gitPrep(d, 'add', 'a.txt');
  gitPrep(d, 'commit', '-q', '-m', 'first');
  return d;
}
const shot = async (page: Page, name: string) => {
  if (process.env.DASHBOARD_SCREENSHOT_DIR) await page.screenshot({ path: path.join(process.env.DASHBOARD_SCREENSHOT_DIR, name) });
};
async function chooseVia(page: Page, pickFile: string, value: string, selector = '[data-testid="project-choose"]') {
  fs.writeFileSync(pickFile, value);
  await page.click(selector);
}
/** Команда следующего задания — в настройках разговора (задача 14). */
async function pickTeam(page: Page, team: 'auto' | 'klod-kodi' | 'kodi-klod') {
  await page.click('[data-testid="conv-settings"]');
  if (!(await page.getAttribute('[data-testid="team-settings"]', 'open') !== null)) await page.click('[data-testid="team-summary"]');
  await page.click(`[data-testid="team-${team}"]`);
  await page.click('[data-testid="conv-settings"]');
}
/** Раскрыть строку результата задания (задача 14.4). */
async function openResult(page: Page, which: 'first' | 'last' = 'last') {
  const all = page.locator('[data-testid="task-result-details"]');
  const d = which === 'last' ? all.last() : all.first();
  if ((await d.getAttribute('open')) === null) await d.locator('> summary').click();
}
async function closeApp(a: ElectronApplication) {
  const proc = a.process();
  const exited = new Promise<void>((r) => proc.once('exit', () => r()));
  await a.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close());
  await exited;
  app = null;
}

describe('папка проекта (задача 8.1)', () => {
  it('выбор, отмена, состояние Git, обновление и восстановление после перезапуска', async () => {
    const r = projRoot();
    const repoDir = makeRepo(r, 'Мой проект — с пробелами');
    const pick = path.join(r, 'pick.txt');
    const userData = tempDir('dashboard-e2e-userdata-');
    const env = { DASHBOARD_TEST_PICK_FILE: pick, DASHBOARD_TEST_USER_DATA: userData };
    const { app: a, page } = await launch(env);
    await page.waitForSelector('[data-testid="project-choose"]');
    expect(await page.textContent('[data-testid="crumb-project"]')).toBe('Проект не выбран');
    await shot(page, 'project-none.png');

    // Отмена выбора ничего не меняет.
    await chooseVia(page, pick, '');
    await page.waitForTimeout(300);
    expect(await page.$('[data-testid="project-button"]')).toBeNull();
    expect(fs.existsSync(path.join(userData, 'settings.json'))).toBe(false);

    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    expect(await page.textContent('[data-testid="project-button"]')).toBe('Мой проект — с пробелами');
    expect(await page.textContent('[data-testid="crumb-project"]')).toBe('Мой проект — с пробелами');
    await page.waitForSelector('[data-testid="project-pop"]');
    expect(await page.textContent('[data-testid="project-path"]')).toBe(repoDir);
    expect(await page.textContent('[data-testid="project-git"]')).toBe('Git-репозиторий');
    expect(await page.textContent('[data-testid="project-branch"]')).toBe('main');
    expect(await page.textContent('[data-testid="project-changes"]')).toBe('Нет незакоммиченных изменений');
    await shot(page, 'project-clean.png');

    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'changed\n');
    await page.click('[data-testid="project-refresh"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="project-changes"]')?.textContent?.startsWith('Есть'));
    expect(await page.textContent('[data-testid="project-changes"]')).toBe('Есть незакоммиченные изменения (1)');
    await shot(page, 'project-dirty.png');
    // Сохранено в настройках приложения, а не в проекте.
    expect(JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8')).projectPath).toBe(repoDir);
    expect(fs.readdirSync(repoDir).sort()).toEqual(['.git', 'a.txt']);

    await closeApp(a);
    const again = await launch(env);
    await again.page.waitForSelector('[data-testid="project-button"]');
    expect(await again.page.textContent('[data-testid="project-button"]')).toBe('Мой проект — с пробелами');
  });

  it('detached HEAD и папка без Git; смена проекта в покое открывает новый разговор; агенты не получают папку', async () => {
    const r = projRoot();
    const detached = makeRepo(r, 'detached-проект');
    gitPrep(detached, 'checkout', '-q', '--detach');
    const plain = path.join(r, 'Папка без Git');
    fs.mkdirSync(plain);
    const pick = path.join(r, 'pick.txt');
    const tag = `${process.pid}-${Date.now()}`;
    const codexLog = path.join(os.tmpdir(), `fake-codex-e2e-${tag}.log`);
    const claudeLog = path.join(os.tmpdir(), `fake-claude-e2e-${tag}.log`);
    const { page } = await launch({ DASHBOARD_TEST_PICK_FILE: pick, FAKE_CODEX_LOG: codexLog, FAKE_CLAUDE_LOG: claudeLog });

    await chooseVia(page, pick, detached);
    await page.waitForSelector('[data-testid="project-pop"]');
    expect(await page.textContent('[data-testid="project-branch"]')).toMatch(/^Отсоединённый HEAD \(detached\): не на ветке, коммит [0-9a-f]{7,}$/);
    await shot(page, 'project-detached.png');
    await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');

    // Обсуждение с обоими агентами: выбранная папка не становится их рабочей папкой (и папкой анализа).
    await page.fill('#msg', 'Привет, Коди');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="agent-message"][data-state="completed"]', { timeout: 30_000 });
    await page.click('#pick');
    await page.getByRole('menuitemradio', { name: /^Клод/ }).click();
    await page.fill('#msg', 'Привет, Клод');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="agent-message"][data-state="completed"]').length === 2, undefined, { timeout: 30_000 });
    const starts = [codexLog, claudeLog].flatMap((f) => fs.readFileSync(f, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l)).filter((l) => l.start));
    expect(starts.length).toBeGreaterThanOrEqual(2);
    for (const s of starts) {
      expect(path.resolve(s.cwd).toLowerCase()).not.toBe(detached.toLowerCase());
      expect(path.resolve(s.cwd).toLowerCase().startsWith(r.toLowerCase())).toBe(false);
      expect(JSON.stringify(s.args)).not.toContain('detached-проект');
    }
    fs.rmSync(codexLog, { force: true });
    fs.rmSync(claudeLog, { force: true });
    const convId = await page.getAttribute('[role="log"]', 'data-conv-id');

    // Смена проекта в покое: новый разговор, прежний остаётся со своей папкой.
    await page.click('[data-testid="project-button"]');
    await chooseVia(page, pick, plain, '[data-testid="project-choose-other"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="project-button"]')?.textContent === 'Папка без Git');
    expect(await page.textContent('[data-testid="project-git"]')).toBe('Git не настроен: папка не является Git-репозиторием.');
    expect(await page.textContent('[data-testid="project-branch"]')).toBe('—');
    expect(fs.existsSync(path.join(plain, '.git'))).toBe(false);
    await shot(page, 'project-nogit.png');
    expect(await page.$('[role="log"]')).toBeNull(); // открыт новый разговор
    expect(await page.$(`[data-conv-id="${convId}"]`)).toBeNull(); // прежний — не в списке этой папки

    await chooseVia(page, pick, detached, '[data-testid="project-choose-other"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="project-button"]')?.textContent === 'detached-проект');
    await page.click(`nav [data-conv-id="${convId}"]`);
    expect(await page.textContent('[data-testid="crumb-project"]')).toBe('detached-проект');
  });

  it('недоступная папка объясняется и не подменяется; повреждённые настройки не ломают запуск', async () => {
    const r = projRoot();
    const gone = path.join(r, 'Удалённый проект');
    const userData = tempDir('dashboard-e2e-userdata-');
    fs.writeFileSync(path.join(userData, 'settings.json'), JSON.stringify({ version: 1, projectPath: gone }));
    const pick = path.join(r, 'pick.txt');
    const first = await launch({ DASHBOARD_TEST_USER_DATA: userData, DASHBOARD_TEST_PICK_FILE: pick });
    await first.page.waitForSelector('[data-testid="project-button"][data-available="false"]');
    expect(await first.page.textContent('[data-testid="project-button"]')).toBe('Удалённый проект');
    await first.page.click('[data-testid="project-button"]');
    expect(await first.page.textContent('[data-testid="project-unavailable"]')).toContain('Папка не найдена');
    await shot(first.page, 'project-unavailable.png');
    // Выбор другой несуществующей папки отклоняется с объяснением; прежний выбор сохранён.
    await chooseVia(first.page, pick, path.join(r, 'тоже нет'), '[data-testid="project-choose-other"]');
    await first.page.waitForSelector('[data-testid="project-message"]');
    expect(await first.page.textContent('[data-testid="project-message"]')).toContain('Выберите другую папку');
    expect(JSON.parse(fs.readFileSync(path.join(userData, 'settings.json'), 'utf8')).projectPath).toBe(gone);
    await closeApp(first.app);

    const broken = tempDir('dashboard-e2e-userdata-');
    fs.writeFileSync(path.join(broken, 'settings.json'), '{"version":1,"projectPath":');
    const second = await launch({ DASHBOARD_TEST_USER_DATA: broken });
    await second.page.waitForSelector('[data-testid="project-choose"]');
    expect(await second.page.textContent('[data-testid="project-side-note"]')).toContain('повреждён');
    await shot(second.page, 'project-settings-corrupt.png');
    expect(fs.readdirSync(broken).some((f) => f.startsWith('settings.json.corrupt-'))).toBe(true);
  });

  it('смена проекта запрещена во время проверки управления и ответа агента', async () => {
    const r = projRoot();
    const one = path.join(r, 'Первый');
    fs.mkdirSync(one);
    const pick = path.join(r, 'pick.txt');
    fs.writeFileSync(pick, one);
    const { page } = await launch({ DASHBOARD_TEST_PICK_FILE: pick, FAKE_CLAUDE_MODE: 'slow' });

    const { executor, child } = await startCheck(page);
    expect(await page.isDisabled('[data-testid="project-choose"]')).toBe(true);
    // Главный процесс тоже отказывает, даже в обход интерфейса.
    const refused = await page.evaluate(() => window.dashboard.chooseProject());
    expect(refused).toEqual({ ok: false, canceled: false, reason: expect.stringContaining('Идёт проверка управления') });
    await page.click('[data-testid="stop-button"]');
    await page.waitForSelector('[data-testid="run-state"][data-state="stopped"]', { timeout: 30_000 });
    expect(alive(executor) || alive(child)).toBe(false);

    await page.click('[data-testid="new-conversation"]');
    await page.click('#pick');
    await page.getByRole('menuitemradio', { name: /^Клод/ }).click();
    await page.fill('#msg', 'Долгий ответ');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (document.querySelector('[data-testid="agent-text"]')?.textContent ?? '').length > 10, undefined, { timeout: 20_000 });
    expect(await page.isDisabled('[data-testid="project-choose"]')).toBe(true);
    const duringTurn = await page.evaluate(() => window.dashboard.chooseProject());
    expect(duringTurn).toEqual({ ok: false, canceled: false, reason: expect.stringContaining('Сейчас отвечает Клод') });
    await shot(page, 'project-blocked.png');
    await page.click('[data-testid="stop-button"]');
    await page.waitForSelector('[data-testid="agent-message"][data-state="stopped"]', { timeout: 20_000 });

    // В покое — можно.
    await page.click('[data-testid="project-choose"]');
    await page.waitForSelector('[data-testid="project-button"]');
    expect(await page.textContent('[data-testid="project-button"]')).toBe('Первый');
  });
});

describe('задача по проекту одним сценарием (задачи 8.4–8.5)', () => {
  const worktreeCount = (repoDir: string) => gitPrep(repoDir, 'worktree', 'list', '--porcelain').split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length;
  const fakeStarts = (log: string) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l)).filter((l) => l.start) : []);
  const execStarts = (log: string) => fakeStarts(log).filter((s) => s.args.includes('--restricted'));
  /** Все этапы задач, которые появлялись в окне (в том числе кратковременные). */
  const watchStages = (page: Page) => page.evaluate(() => {
    const w = window as unknown as { __stages: string[] };
    w.__stages = [];
    const grab = () => document.querySelectorAll('[data-testid="task-stage"]').forEach((e) => {
      const s = `${e.getAttribute('data-stage')}:${e.querySelector('.task-msg')?.textContent ?? ''}`;
      if (!w.__stages.includes(s)) w.__stages.push(s);
    });
    new MutationObserver(grab).observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
  });
  const stages = (page: Page) => page.evaluate(() => (window as unknown as { __stages: string[] }).__stages);
  const closePop = async (page: Page) => {
    if (await page.$('[data-testid="project-pop"]')) await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
  };
  const sendTaskText = async (page: Page, text: string) => {
    await page.fill('#msg', text);
    await page.keyboard.press('Enter');
  };

  it('первое задание: одно подтверждение, автоматическая подготовка, одна отправка; второе — без подготовки; после перезапуска — без подтверждения', async () => {
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект для задач');
    const head = gitPrep(repoDir, 'rev-parse', 'HEAD').trim();
    const pick = path.join(r, 'pick.txt');
    const userData = tempDir('dashboard-e2e-userdata-');
    const log = path.join(r, 'claude.log');
    const steps = [
      { tool: 'Edit', input: { file_path: 'a.txt' }, write: { file: 'a.txt', content: 'a\nпервое\n' }, onlyIf: 'первое' },
      { tool: 'Write', input: { file_path: 'b.txt' }, write: { file: 'b.txt', content: 'второе\n' }, onlyIf: 'второе' }
    ];
    // Третье задание ничего не меняет — итог «изменения не требовались» (задача 14.2).
    const env = { DASHBOARD_TEST_PICK_FILE: pick, DASHBOARD_TEST_USER_DATA: userData, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_EXEC: JSON.stringify(steps),
      FAKE_CLAUDE_EXEC_RESULT: JSON.stringify([{ match: 'третье', out: { status: 'no_changes_needed', summary: 'Всё уже так, как просили.' } }]) };
    const { app: a, page } = await launch(env);
    // Без проекта — предложение выбрать папку; поле ввода одно, без переключателя.
    await page.waitForSelector('[data-testid="start-choose-project"]');
    expect(await page.$('[data-testid="compose-task"]')).toBeNull();
    expect(await page.getAttribute('#msg', 'placeholder')).toBe('Напишите сообщение…');
    fs.writeFileSync(pick, repoDir);
    await page.click('[data-testid="start-choose-project"]');
    await page.waitForSelector('[data-testid="project-button"]');
    await closePop(page);

    await sendTaskText(page, 'Сделай первое задание');
    await page.waitForSelector('[data-testid="task-consent"]');
    expect(await page.textContent('[data-testid="task-consent"]')).toContain('Клод сможет читать и менять файлы в отдельной рабочей копии. Основная папка останется без переноса изменений.');
    await page.click('[data-testid="task-consent-details"] summary');
    expect(await page.textContent('[data-testid="task-consent-copy"]')).toContain(path.join(userData, 'wt'));
    await shot(page, 'task-consent.png');
    // До подтверждения — ни изменений Git, ни запроса к модели.
    expect(worktreeCount(repoDir)).toBe(1);
    expect(execStarts(log)).toHaveLength(0);

    await watchStages(page);
    await page.click('[data-testid="task-consent-accept"]');
    await page.waitForSelector('[data-testid="task-stage"][data-stage="done"]', { timeout: 60_000, state: 'attached' });
    await page.waitForSelector('[data-testid="changes"]', { timeout: 30_000, state: 'attached' });
    expect(await page.textContent('[data-testid="changes"]')).toContain('Изменения рабочей копии относительно исходной версии');
    expect(await stages(page)).toEqual(expect.arrayContaining(['preparing:Подготавливаю проект', 'running:Клод выполняет']));
    expect(worktreeCount(repoDir)).toBe(3);
    expect(execStarts(log)).toHaveLength(1);
    expect(execStarts(log)[0].prompt).toBe('Сделай первое задание'); // через stdin
    expect(JSON.stringify(execStarts(log)[0].args)).not.toContain('первое задание'); // не в аргументах
    await openResult(page);
    await page.click('[data-testid="changes-toggle"]'); // накопительный список — под раскрытием
    await page.click('[data-testid="change-file"][data-path="a.txt"]');
    await shot(page, 'task-first.png');

    // Второе задание: без подтверждения и без подготовки, в той же сессии выполнения.
    await watchStages(page);
    await sendTaskText(page, 'Сделай второе задание');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"]').length === 2, undefined, { timeout: 60_000 });
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="changes"]').length === 2, undefined, { timeout: 30_000 });
    expect(await page.$$('[data-testid="task-consent"]')).toHaveLength(0);
    expect((await stages(page)).some((s) => s.startsWith('preparing:Подготавливаю'))).toBe(false);
    expect(worktreeCount(repoDir)).toBe(3);
    expect(execStarts(log)).toHaveLength(2);
    expect(execStarts(log)[1].args).toContain('--resume');
    await openResult(page);
    await page.locator('[data-testid="changes-toggle"]').last().click();
    await page.click('[data-testid="change-file"][data-path="b.txt"] >> nth=-1');
    await shot(page, 'task-second.png');
    // Основная папка не изменилась, коммитов нет.
    expect(gitPrep(repoDir, 'status', '--porcelain').trim()).toBe('');
    expect(gitPrep(repoDir, 'rev-parse', 'HEAD').trim()).toBe(head);

    // После перезапуска разрешение для этого проекта сохранено; ничего не отправляется само.
    await closeApp(a);
    const again = await launch(env);
    await again.page.waitForSelector('[data-testid="project-button"]');
    await again.page.waitForTimeout(1000);
    expect(execStarts(log)).toHaveLength(2);
    // Разговор восстановлен из истории (задача 12) вместе с прежними итогами — ждём новый итог, а не старый.
    const doneBefore = await again.page.locator('[data-testid="task-stage"][data-stage="done"]').count();
    await sendTaskText(again.page, 'Сделай третье после перезапуска');
    await again.page.waitForFunction((k) => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"]').length === k + 1, doneBefore, { timeout: 60_000 });
    expect(await again.page.$$('[data-testid="task-consent"]')).toHaveLength(0);
    expect(execStarts(log)).toHaveLength(3);
  });

  it('отказ от подтверждения — без изменений Git и без модели; двойная отправка и двойное подтверждение — одна отправка', async () => {
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект без разрешения');
    const pick = path.join(r, 'pick.txt');
    const userData = tempDir('dashboard-e2e-userdata-');
    const log = path.join(r, 'claude.log');
    const { page } = await launch({ DASHBOARD_TEST_PICK_FILE: pick, DASHBOARD_TEST_USER_DATA: userData, FAKE_CLAUDE_LOG: log });
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    await closePop(page);
    await sendTaskText(page, 'Добавь задачу, от которой откажусь');
    await page.waitForSelector('[data-testid="task-consent"]');
    await page.click('[data-testid="task-consent-decline"]');
    await page.waitForSelector('[data-testid="task-stage"][data-stage="declined"]', { state: 'attached' });
    expect(worktreeCount(repoDir)).toBe(1);
    expect(gitPrep(repoDir, 'branch', '--format=%(refname:short)').trim()).toBe('main');
    expect(execStarts(log)).toHaveLength(0);
    expect(fs.existsSync(path.join(userData, 'project-consent.json'))).toBe(false);

    // Параллельные вызовы в обход окна: принимается только один.
    const res = await page.evaluate(async () => {
      const conv = 'conv-00000000-0000-4000-8000-0000000000c1';
      const o = { noChanges: false, discussWith: 'klod' as const };
      const [x, y] = await Promise.all([window.dashboard.submitMessage(conv, 'Добавь одну задачу', o), window.dashboard.submitMessage(conv, 'Добавь одну задачу', o)]);
      const id = x.ok ? x.taskId : y.ok ? y.taskId : '';
      // Дождаться запроса подтверждения (после анализа).
      for (let i = 0; i < 100 && !document.querySelector(`[data-task-id="${id}"][data-testid="task-consent"]`); i++) await new Promise((r) => setTimeout(r, 100));
      const [p, q] = await Promise.all([window.dashboard.respondTaskConsent(id, true), window.dashboard.respondTaskConsent(id, true)]);
      return { okCount: [x, y].filter((v) => v.ok).length, refused: [x, y].find((v) => !v.ok), answers: [p, q].filter((v) => v.ok).length };
    });
    expect(res.okCount).toBe(1);
    expect(res.refused).toMatchObject({ ok: false });
    expect(res.answers).toBe(1);
    await waitFor(() => execStarts(log).length === 1, 60_000, 'одна отправка');
    await page.waitForTimeout(2000);
    expect(execStarts(log)).toHaveLength(1);
    expect(execStarts(log)[0].prompt).toBe('Добавь одну задачу');
  });

  it('ошибка подготовки сохраняет текст — «Повторить» без повторного ввода; отмена подготовки и успешный запуск без перезапуска', async () => {
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект с изменениями');
    fs.writeFileSync(path.join(repoDir, 'a.txt'), 'незакоммиченное\n');
    const pick = path.join(r, 'pick.txt');
    const log = path.join(r, 'claude.log');
    const { page } = await launch({ DASHBOARD_TEST_PICK_FILE: pick, FAKE_CLAUDE_LOG: log, DASHBOARD_TEST_WORKTREE_DELAY_MS: '4000' });
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    await closePop(page);
    await sendTaskText(page, 'Добавь задачу с сохранённым текстом');
    await page.waitForSelector('[data-testid="task-consent"]');
    await page.click('[data-testid="task-consent-accept"]');
    await page.waitForSelector('[data-testid="task-stage"][data-stage="failed"]', { timeout: 60_000, state: 'attached' });
    const failed = (await page.textContent('[data-testid="task-stage"][data-stage="failed"]'))!;
    expect(failed).toContain('незакоммиченные изменения');
    expect(failed).toContain('Текст сообщения сохранён');
    expect(execStarts(log)).toHaveLength(0);
    await shot(page, 'task-error.png');

    // Пользователь убрал изменения — «Повторить» отправляет тот же текст; подготовку останавливаем «Стопом».
    gitPrep(repoDir, 'checkout', '--', 'a.txt');
    await page.click('[data-testid="task-retry"]');
    await page.waitForSelector('[data-testid="task-stage"][data-stage="preparing"]', { state: 'attached' });
    await waitFor(() => worktreeCount(repoDir) === 2, 30_000, 'создана копия выполнения');
    await page.click('[data-testid="stop-button"]');
    await page.waitForSelector('[data-testid="task-stage"][data-stage="stopped"]', { timeout: 30_000, state: 'attached' });
    expect(await page.textContent('[data-testid="task-stage"][data-stage="stopped"]')).toContain('Подготовка остановлена');
    expect(execStarts(log)).toHaveLength(0);

    // Без перезапуска: снова «Повторить» — подготовка продолжается, задание выполняется один раз.
    await page.click('[data-testid="task-result"]:has([data-stage="stopped"]) [data-testid="task-retry"]');
    await page.waitForSelector('[data-testid="task-stage"][data-stage="done"]', { timeout: 60_000, state: 'attached' });
    expect(worktreeCount(repoDir)).toBe(3);
    expect(execStarts(log)).toHaveLength(1);
    expect(execStarts(log)[0].prompt).toBe('Добавь задачу с сохранённым текстом');
  });

  it('«Стоп» во время выполнения; обсуждение остаётся текстовым; после аварии задание не возобновляется', async () => {
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект для остановки');
    const pick = path.join(r, 'pick.txt');
    const userData = tempDir('dashboard-e2e-userdata-');
    const log = path.join(r, 'claude.log');
    const steps = [
      { tool: 'Write', input: { file_path: 'long.txt' }, write: { file: 'long.txt', content: 'долгое\n' } },
      { sleep: 30_000 }
    ];
    const env = { DASHBOARD_TEST_PICK_FILE: pick, DASHBOARD_TEST_USER_DATA: userData, FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_EXEC: JSON.stringify(steps) };
    // Временные папки агентов, существовавшие до запуска: после аварии тест убирает только появившиеся в нём.
    const agentDirs = () => fs.readdirSync(os.tmpdir()).filter((n) => /^dashboard-(claude|codex)-/.test(n));
    const dirsBefore = new Set(agentDirs());
    const first = await launch(env);
    await chooseVia(first.page, pick, repoDir);
    await first.page.waitForSelector('[data-testid="project-button"]');
    await closePop(first.page);
    await sendTaskText(first.page, 'Добавь долгую задачу');
    await first.page.waitForSelector('[data-testid="task-consent"]');
    await first.page.click('[data-testid="task-consent-accept"]');
    await first.page.waitForSelector('[data-testid="task-stage"][data-stage="running"]', { timeout: 60_000, state: 'attached' });
    const execDir = JSON.parse(fs.readFileSync(path.join(userData, 'worktrees.json'), 'utf8'));
    const execPath = (Object.values(execDir.pairs)[0] as { copies: { execution: { path: string } } }).copies.execution.path;
    await waitFor(() => fs.existsSync(path.join(execPath, 'long.txt')), 30_000, 'Клод начал');
    // Во время выполнения смена проекта запрещена.
    expect(await first.page.evaluate(() => window.dashboard.chooseProject())).toMatchObject({ ok: false });
    await first.page.click('[data-testid="stop-button"]');
    await first.page.waitForSelector('[data-testid="task-stage"][data-stage="stopped"]', { timeout: 30_000, state: 'attached' });
    await first.page.waitForSelector('[data-testid="changes"]', { timeout: 30_000, state: 'attached' });
    expect(execStarts(log)).toHaveLength(1);

    // Обсуждение в том же поле — обычный текстовый Клод без инструментов; контекст выполнения передан.
    await first.page.click('#pick');
    await first.page.getByRole('menuitemradio', { name: /^Клод/ }).click();
    await sendTaskText(first.page, 'Просто обсудим');
    await first.page.waitForSelector('[data-testid="agent-message"][data-state="completed"]', { timeout: 30_000 });
    const discuss = fakeStarts(log).filter((s) => !s.args.includes('--restricted') && !s.args.includes('--json-schema'));
    expect(discuss.at(-1).prompt.endsWith('Просто обсудим')).toBe(true);
    expect(discuss.at(-1).prompt).toContain('long.txt');
    expect(discuss.at(-1).args[discuss.at(-1).args.indexOf('--tools') + 1]).toBe('');

    // Задача выполняется — Dashboard аварийно завершён; после запуска ничего не отправляется само.
    await sendTaskText(first.page, 'Добавь долгую задачу 2');
    await waitFor(() => execStarts(log).length === 2, 60_000, 'вторая отправка');
    const main = await first.app.evaluate(() => process.pid);
    process.kill(main, 'SIGKILL'); // только собственный тестовый экземпляр
    await waitFor(() => !alive(main), 15_000, 'гибель Dashboard');
    // После аварии приложение не убирает свои временные папки агентов — это делает тест.
    for (const d of agentDirs().filter((n) => !dirsBefore.has(n))) {
      await waitFor(() => {
        try {
          fs.rmSync(path.join(os.tmpdir(), d), { recursive: true, force: true });
          return true;
        } catch {
          return false;
        }
      }, 10_000, `удаление ${d}`);
    }
    app = null;
    const again = await launch(env);
    await again.page.waitForSelector('[data-testid="project-button"]');
    await again.page.waitForTimeout(1500);
    expect(execStarts(log)).toHaveLength(2);
    await again.page.click('[data-testid="project-button"]');
    await again.page.waitForSelector('[data-testid="exec-last-run"]');
    expect(await again.page.getAttribute('[data-testid="exec-last-run"]', 'data-state')).toBe('interrupted');
  });
});

describe('единое поле ввода (задача 8.5)', () => {
  const fakeStarts = (log: string) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l)).filter((l) => l.start) : []);
  const execStarts = (log: string) => fakeStarts(log).filter((s) => s.args.includes('--restricted'));
  // Выполнение тоже со схемой итога (задача 14.2) — анализ отличается отсутствием --restricted.
  const analyses = (log: string) => fakeStarts(log).filter((s) => s.args.includes('--json-schema') && !s.args.includes('--restricted'));
  const say = async (page: Page, text: string) => {
    await page.fill('#msg', text);
    await page.keyboard.press('Enter');
  };
  const doneCount = (page: Page, n: number) =>
    page.waitForFunction((k) => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"]').length === k, n, { timeout: 60_000 });

  it('без проекта, изменение, объяснение, уточнение и «Не менять файлы» — в одном поле', async () => {
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект единого поля');
    const pick = path.join(r, 'pick.txt');
    const log = path.join(r, 'claude.log');
    const steps = [{ tool: 'Write', input: { file_path: 'theme.css' }, write: { file: 'theme.css', content: 'body{background:#111}\n' } }];
    const { page } = await launch({ DASHBOARD_TEST_PICK_FILE: pick, DASHBOARD_TEST_USER_DATA: tempDir('dashboard-e2e-userdata-'), FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_EXEC: JSON.stringify(steps) });
    await page.waitForSelector('[data-testid="start-choose-project"]');
    expect(await page.getAttribute('#msg', 'placeholder')).toBe('Напишите сообщение…');
    expect(await page.$('[data-testid="compose-task"]')).toBeNull();
    expect(await page.$('[data-testid="compose-discuss"]')).toBeNull();
    expect(await page.$('[data-testid="no-changes-badge"]')).toBeNull();
    await shot(page, 'unified-field.png');

    // Без проекта: изменение предлагает выбрать папку, задание сохранено; разговор привязывается к папке.
    await say(page, 'Добавь тёмную тему');
    await page.waitForSelector('[data-testid="task-stage"][data-stage="needs_project"]', { timeout: 30_000, state: 'attached' });
    expect(execStarts(log)).toHaveLength(0);
    const conv = await page.getAttribute('[role="log"]', 'data-conv-id');
    fs.writeFileSync(pick, repoDir);
    await page.click('[data-testid="needs-project-choose"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="project-button"]')?.textContent === 'Проект единого поля');
    if (await page.$('[data-testid="project-pop"]')) await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    expect(await page.getAttribute('[role="log"]', 'data-conv-id')).toBe(conv);
    await page.click('[data-testid="needs-project-run"]');
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    await page.click('[data-testid="task-consent-accept"]');
    await doneCount(page, 1);
    await page.waitForSelector('[data-testid="changes"]', { timeout: 30_000, state: 'attached' });
    expect(execStarts(log)).toHaveLength(1);
    expect(execStarts(log)[0].prompt).toBe('Добавь тёмную тему');
    expect(analyses(log)).toHaveLength(1); // «Выполнить» — без нового анализа
    await shot(page, 'unified-result.png');

    // Вопрос «как сделать?» — объяснение без выполнения (анализ + ответ).
    await say(page, 'Как добавить тёмную тему?');
    await doneCount(page, 2);
    const last = page.locator('[data-testid="task-stage"][data-stage="done"]').last();
    expect(await last.getAttribute('data-intent')).toBe('discuss');
    expect(await last.getAttribute('data-requests')).toBe('2');
    expect(execStarts(log)).toHaveLength(1);
    expect(analyses(log)).toHaveLength(2);

    // Неоднозначно — короткий вопрос; в поле ввода можно ответить, «Стопа» нет.
    await say(page, 'А давай иначе');
    await page.waitForSelector('[data-testid="task-clarify"]', { timeout: 30_000 });
    expect(await page.textContent('[data-testid="task-question"]')).toContain('Обсудить');
    expect(await page.$('[data-testid="stop-button"]')).toBeNull();
    await shot(page, 'unified-clarify.png');
    await say(page, 'Обсудить');
    await doneCount(page, 3);
    expect(await page.$('[data-testid="task-clarify"]')).toBeNull();
    expect(await page.locator('[data-testid="task-stage"][data-stage="done"]').last().getAttribute('data-requests')).toBe('3');
    expect(execStarts(log)).toHaveLength(1);
    expect(analyses(log)).toHaveLength(4);
    expect(analyses(log)[3].prompt).toContain('Исходное сообщение: А давай иначе');

    // «Не менять файлы»: подпись над полем; явная просьба изменить — только обсуждение, без анализа.
    await page.click('[data-testid="conv-settings"]');
    await page.check('[data-testid="no-changes-toggle"]');
    await page.waitForSelector('[data-testid="no-changes-badge"]');
    await shot(page, 'unified-nochanges.png');
    await page.click('[data-testid="conv-settings"]');
    await say(page, 'Добавь ещё одну тему');
    await doneCount(page, 4);
    expect(await page.locator('[data-testid="task-stage"][data-stage="done"]').last().getAttribute('data-requests')).toBe('1');
    expect(analyses(log)).toHaveLength(4);
    expect(execStarts(log)).toHaveLength(1);
    // Анализ не получает папку проекта как рабочую.
    for (const s of analyses(log)) expect(path.resolve(s.cwd).toLowerCase().startsWith(r.toLowerCase())).toBe(false);
  });
});

describe('Markdown в ответах агентов (задача 8.6)', () => {
  const CODE = 'function f(x) {\n\tif (x) {\n    return "  два пробела";\n  }\n}';
  const LONG = 'const long = "' + 'очень-длинная-строка-'.repeat(30) + '";';
  const writeReply = (dir: string, name: string, text: string) => {
    const f = path.join(dir, name);
    fs.writeFileSync(f, text);
    return f;
  };
  const say = async (page: Page, text: string) => {
    await page.fill('#msg', text);
    await page.keyboard.press('Enter');
  };
  /** Сетевые запросы окна (кроме файлов собранного интерфейса). */
  const watchNet = (page: Page) => {
    const urls: string[] = [];
    page.on('request', (r) => { if (!r.url().startsWith('file:')) urls.push(r.url()); });
    return urls;
  };

  it('Коди: оформление ответа, незаконченный блок во время потока, копирование кода, ссылка и узкое окно', async () => {
    const r = tempDir('dashboard-e2e-md-');
    const reply = [
      '## План', '', 'Это **жирный**, *курсив* и `встроенный код`.', '', '- первый пункт', '- второй пункт', '', '1. шаг один', '2. шаг два', '',
      '> цитата', '', 'Ссылка: [документация](https://example.com/docs?a=1)', '', '```ts', CODE, '⏸' + LONG, '```', '', 'Конец.'
    ].join('\n');
    const linkLog = path.join(r, 'links.log');
    const { app: a, page } = await launch({ FAKE_CODEX_REPLY_FILE: writeReply(r, 'kodi.md', reply), DASHBOARD_TEST_LINK_LOG: linkLog });
    const net = watchNet(page);
    await say(page, 'Покажи пример оформления');
    // Пауза посреди блока кода: блок ещё не закрыт, окно не ломается.
    await page.waitForFunction(() => (document.querySelector('[data-testid="md-code"] pre')?.textContent ?? '').includes('два пробела') && document.querySelector('[data-testid="agent-message"]')?.getAttribute('data-state') === 'streaming', undefined, { timeout: 30_000 });
    expect(await page.textContent('[data-testid="md-code"] pre')).toContain('return "  два пробела";');
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await shot(page, 'md-streaming.png');
    await page.waitForSelector('[data-testid="agent-message"][data-state="completed"]', { timeout: 30_000 });
    const md = await page.evaluate(() => {
      const t = document.querySelector('[data-testid="agent-text"]')!;
      return {
        h2: t.querySelector('h2')?.textContent, strong: t.querySelector('strong')?.textContent, em: t.querySelector('em')?.textContent,
        inline: t.querySelector('p code')?.textContent, ul: t.querySelectorAll('ul > li').length, ol: t.querySelectorAll('ol > li').length,
        quote: t.querySelector('blockquote')?.textContent?.trim(), lang: t.querySelector('[data-testid="md-code"]')?.getAttribute('data-lang'),
        code: t.querySelector('[data-testid="md-code"] pre')?.textContent, link: t.querySelector('[data-testid="md-link"]')?.getAttribute('href'),
        stars: t.textContent?.includes('**'), ticks: t.textContent?.includes('`'), last: t.lastElementChild?.textContent
      };
    });
    expect(md).toEqual({
      h2: 'План', strong: 'жирный', em: 'курсив', inline: 'встроенный код', ul: 2, ol: 2, quote: 'цитата', lang: 'ts',
      code: CODE + '\n' + LONG, link: 'https://example.com/docs?a=1', stars: false, ticks: false, last: 'Конец.'
    });
    // Копирование — без потери отступов (табуляция и пробелы).
    await page.click('[data-testid="md-copy"]');
    await page.waitForFunction(() => document.querySelector('[data-testid="md-copy"]')?.textContent === 'Скопировано');
    expect(await a.evaluate(({ clipboard }) => clipboard.readText())).toBe(CODE + '\n' + LONG);
    // Ссылка — только по нажатию, через главный процесс; окно никуда не переходит.
    const before = page.url();
    expect(fs.existsSync(linkLog)).toBe(false);
    await page.click('[data-testid="md-link"]');
    await waitFor(() => fs.existsSync(linkLog), 10_000, 'ссылка передана главному процессу');
    expect(fs.readFileSync(linkLog, 'utf8').trim()).toBe('https://example.com/docs?a=1');
    expect(page.url()).toBe(before);
    await shot(page, 'md-kodi.png');
    // Длинная строка прокручивается внутри блока; узкое окно не получает горизонтальной прокрутки.
    for (const w of [1280, 600]) {
      await a.evaluate(({ BrowserWindow }, width) => BrowserWindow.getAllWindows()[0]!.setContentSize(width, 820), w);
      await page.waitForTimeout(300);
      const lay = await page.evaluate(() => {
        const pre = document.querySelector('[data-testid="md-code"] pre') as HTMLElement;
        const msg = document.querySelector('[data-testid="agent-message"]') as HTMLElement;
        return { page: document.documentElement.scrollWidth <= window.innerWidth, pre: pre.scrollWidth > pre.clientWidth, msg: msg.getBoundingClientRect().right <= window.innerWidth };
      });
      expect(lay).toEqual({ page: true, pre: true, msg: true });
      if (w === 600) await shot(page, 'md-narrow.png');
    }
    expect(net).toEqual([]);
  });

  it('Клод: HTML, скрипты, изображения и опасные ссылки не выполняются и не создают запросов', async () => {
    const r = tempDir('dashboard-e2e-md-');
    const reply = [
      '<script>window.__pwned = 1</script>', '', '<img src="https://example.com/x.png" onerror="window.__pwned = 2">', '',
      '**Итог:** создан `report.txt` со строкой ABC-123.', '', '![картинка](https://example.com/y.png)', '',
      '[опасно](javascript:window.__pwned=3) [файл](file:///C:/Windows/win.ini) [данные](data:text/html,hi) [с паролем](https://user:pw@example.com/)', '',
      'Текст с <b>тегом</b> и <a href="https://example.com/raw">сырой ссылкой</a>.', '', '<iframe src="https://example.com/"></iframe>'
    ].join('\n');
    const linkLog = path.join(r, 'links.log');
    const { page } = await launch({ FAKE_CLAUDE_REPLY_FILE: writeReply(r, 'klod.md', reply), DASHBOARD_TEST_LINK_LOG: linkLog });
    const net = watchNet(page);
    await page.click('#pick');
    await page.getByRole('menuitemradio', { name: /^Клод/ }).click();
    await say(page, 'Что получилось?');
    await page.waitForSelector('[data-testid="agent-message"][data-state="completed"]', { timeout: 30_000 });
    const res = await page.evaluate(() => {
      const t = document.querySelector('[data-testid="agent-text"]')!;
      return {
        pwned: (window as unknown as { __pwned?: number }).__pwned ?? null,
        tags: t.querySelectorAll('script, img, iframe, b, object, embed').length,
        rawLinks: [...t.querySelectorAll('a')].map((x) => x.getAttribute('href')),
        literal: ['<script>', '<img src=', '<b>', '<iframe'].every((s) => t.textContent!.includes(s)),
        strong: t.querySelector('strong')?.textContent, code: t.querySelector('p code')?.textContent,
        imgs: t.querySelectorAll('[data-testid="md-img"]').length, bad: t.querySelectorAll('[data-testid="md-badlink"]').length
      };
    });
    expect(res).toEqual({ pwned: null, tags: 0, rawLinks: [], literal: true, strong: 'Итог:', code: 'report.txt', imgs: 1, bad: 4 });
    for (const b of await page.$$('[data-testid="md-badlink"]')) await b.click();
    await shot(page, 'md-klod-safe.png');
    // В обход окна главный процесс тоже отказывает: только http/https без имени и пароля.
    const direct = await page.evaluate(async () => Promise.all(['javascript:alert(1)', 'file:///C:/Windows/win.ini', 'data:text/html,x', 'ms-settings:', 'https://u:p@example.com/', 'http://'].map((u) => window.dashboard.openLink(u))));
    expect(direct.every((x) => !x.ok)).toBe(true);
    await page.waitForTimeout(300);
    expect(fs.existsSync(linkLog)).toBe(false);
    expect(await page.evaluate(() => (window as unknown as { __pwned?: number }).__pwned ?? null)).toBeNull();
    expect(net).toEqual([]);
  });

  it('сообщения пользователя и просмотр различий остаются буквальным текстом', async () => {
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект Markdown');
    const pick = path.join(r, 'pick.txt');
    const steps = [{ tool: 'Write', input: { file_path: 'notes.md' }, write: { file: 'notes.md', content: '# Заголовок\n**не жирный** <b>тег</b> `код`\n' } }];
    const { page } = await launch({ DASHBOARD_TEST_PICK_FILE: pick, FAKE_CLAUDE_EXEC: JSON.stringify(steps) });
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    if (await page.$('[data-testid="project-pop"]')) await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    await say(page, 'Добавь **заметку** `notes.md`');
    expect(await page.textContent('.you-wrap')).toContain('Добавь **заметку** `notes.md`');
    expect(await page.$$('.you-wrap strong, .you-wrap code')).toHaveLength(0);
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    await page.click('[data-testid="task-consent-accept"]');
    await page.waitForSelector('[data-testid="changes"]', { timeout: 60_000, state: 'attached' });
    await openResult(page);
    await page.click('[data-testid="changes-toggle"]');
    await page.click('[data-testid="change-file"][data-path="notes.md"]');
    const diff = await page.$eval('[data-testid="change-diff"]', (d) => ({ text: d.textContent, tags: d.querySelectorAll('b, strong, code, h1').length }));
    expect(diff.text).toContain('+**не жирный** <b>тег</b> `код`');
    expect(diff.text).toContain('+# Заголовок');
    expect(diff.tags).toBe(0);
    await shot(page, 'md-diff-literal.png');
  });
});

describe('проверка Коди в окне (задача 9)', () => {
  const STEPS = [
    { tool: 'Edit', input: { file_path: 'a.txt' }, write: { file: 'a.txt', content: 'a\nисправлено\n' } },
    { tool: 'Write', input: { file_path: 'src/report.txt' }, write: { file: 'src/report.txt', content: 'ABC-123\n' } }
  ];
  const say = async (page: Page, text: string) => {
    await page.fill('#msg', text);
    await page.keyboard.press('Enter');
  };
  const open = async (env: Record<string, string>) => {
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект проверки');
    const pick = path.join(r, 'pick.txt');
    const res = await launch({ DASHBOARD_TEST_PICK_FILE: pick, FAKE_CLAUDE_EXEC: JSON.stringify(STEPS), ...env });
    await chooseVia(res.page, pick, repoDir);
    await res.page.waitForSelector('[data-testid="project-button"]');
    if (await res.page.$('[data-testid="project-pop"]')) await res.page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    return { ...res, repoDir };
  };

  it('«Клод выполняет» → «Коди проверяет» → замечания; «Попросить исправить» заполняет поле; подробности версии', async () => {
    const reply = JSON.stringify({
      verdict: 'changes_needed', summary: 'Файл отчёта создан, но в a.txt опечатка.',
      findings: [{ file: 'a.txt', line: 2, severity: 'major', problem: 'Слово «исправлено» не соответствует заданию.', suggestion: 'Заменить на «ABC-123».' }],
      limitations: ['Тесты не запускались.']
    });
    const { page } = await open({ FAKE_CODEX_REVIEW: reply });
    await page.evaluate(() => {
      const w = window as unknown as { __stages: string[] };
      w.__stages = [];
      new MutationObserver(() => document.querySelectorAll('[data-testid="task-stage"]').forEach((e) => {
        const s = e.querySelector('.task-msg')?.textContent ?? '';
        if (!w.__stages.includes(s)) w.__stages.push(s);
      })).observe(document.body, { subtree: true, childList: true, characterData: true });
    });
    await say(page, 'Добавь отчёт ABC-123');
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    await page.click('[data-testid="task-consent-accept"]');
    await page.waitForSelector('[data-testid="review-card"][data-state="changes_needed"]', { timeout: 60_000, state: 'attached' });
    await page.waitForSelector('[data-testid="task-stage"][data-stage="done"]', { state: 'attached' });
    const seen = await page.evaluate(() => (window as unknown as { __stages: string[] }).__stages);
    expect(seen).toEqual(expect.arrayContaining(['Клод выполняет', 'Коди проверяет']));
    expect(await page.textContent('[data-testid="task-stage"][data-stage="done"]')).toContain('нужны исправления');
    const card = '[data-testid="review-card"]';
    expect(await page.textContent(`${card} .rv-note`)).toBe('Проверка Коди — анализ изменений; команды и тесты не запускались.');
    expect(await page.textContent('[data-testid="review-finding"]')).toContain('a.txt:2');
    expect(await page.textContent('[data-testid="review-limitations"]')).toContain('Тесты не запускались.');
    expect(await page.isVisible('[data-testid="review-details"] .rv-files')).toBe(false); // подробности свёрнуты
    await shot(page, 'review-changes.png');
    await openResult(page);
    await page.click('[data-testid="review-details"] summary');
    const det = (await page.textContent('[data-testid="review-details"]'))!;
    expect(det).toMatch(/Исходный коммит: [0-9a-f]{40}/);
    expect(det).toContain('src/report.txt — добавлен');
    expect(det).toContain('a.txt — изменён');
    await shot(page, 'review-details.png');
    await page.click('[data-testid="review-fix"]');
    const draft = await page.inputValue('#msg');
    expect(draft).toContain('Исправь замечания Коди');
    // Связь с версией и исходными требованиями — отдельной пометкой; замечания добавит приложение.
    expect(await page.textContent('[data-testid="fix-chip"]')).toContain('исходные требования сохраняются');
    // Черновик не отправлен сам: новых заданий нет.
    expect(await page.$$('[data-testid="task-stage"]')).toHaveLength(1);
  });

  it('«Стоп» во время проверки — «Не проверены» и явный повтор той же версии', async () => {
    const { page } = await open({ FAKE_CODEX_MODE: 'review-slow' });
    await say(page, 'Добавь отчёт ABC-123');
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    await page.click('[data-testid="task-consent-accept"]');
    await page.waitForSelector('[data-testid="task-stage"][data-stage="reviewing"]', { timeout: 60_000, state: 'attached' });
    await shot(page, 'review-running.png');
    // Во время проверки проект не сменить и новое выполнение не начать.
    expect(await page.evaluate(() => window.dashboard.chooseProject())).toMatchObject({ ok: false });
    await page.waitForTimeout(1500);
    await page.click('[data-testid="stop-button"]');
    await page.waitForSelector('[data-testid="review-card"][data-state="not_reviewed"]', { timeout: 30_000, state: 'attached' });
    expect(await page.textContent('[data-testid="review-message"]')).toContain('остановлена');
    await shot(page, 'review-stopped.png');
    await page.click('[data-testid="review-retry"]');
    await page.waitForSelector('[data-testid="review-card"][data-state="reviewing"]', { timeout: 30_000, state: 'attached' });
    await page.waitForSelector('[data-testid="review-card"][data-state="no_issues"]', { timeout: 60_000, state: 'attached' });
    expect(await page.$$('[data-testid="review-card"]')).toHaveLength(1); // та же версия — та же карточка
    expect(await page.$$('[data-testid="task-stage"]')).toHaveLength(1);
    expect(await page.textContent('[data-testid="review-state"]')).toBe('Замечаний нет');
    await shot(page, 'review-ok.png');
  }, 120_000);
});

describe('границы задания в карточке проверки (задача 9.1)', () => {
  it('прежние файлы — «Ранее существовавшие изменения»; исправление сохраняет требования; «Изменения не требовались · замечания остаются»', async () => {
    const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
    const steps = [W('hello.txt', 'hello\n', 'первое'), W('report.txt', 'ABC-123\n', 'первое'), W('review-demo.txt', 'demo\n', 'демо')];
    const reply = JSON.stringify({
      verdict: 'changes_needed', summary: 'review-demo.txt создан, но без подписи.',
      findings: [{ file: 'review-demo.txt', line: 1, severity: 'minor', problem: 'Нет подписи в первой строке.', suggestion: 'Добавить «Demo».' }], limitations: []
    });
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект границ');
    const pick = path.join(r, 'pick.txt');
    // Исправление ничего не меняет — итог «изменения не требовались» (задача 14.2).
    const { page } = await launch({ DASHBOARD_TEST_PICK_FILE: pick, FAKE_CLAUDE_EXEC: JSON.stringify(steps), FAKE_CODEX_REVIEW: reply,
      FAKE_CLAUDE_EXEC_RESULT: JSON.stringify([{ match: 'Исправь замечания', out: { status: 'no_changes_needed', summary: 'Всё уже так, как просили.' } }]) });
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    if (await page.$('[data-testid="project-pop"]')) await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    const say = async (text: string) => {
      await page.fill('#msg', text);
      await page.keyboard.press('Enter');
    };
    await say('Создай первое: hello.txt и report.txt');
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    await page.click('[data-testid="task-consent-accept"]');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"]').length === 1, undefined, { timeout: 60_000 });
    await say('Создай файл демо review-demo.txt и больше ничего');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"]').length === 2, undefined, { timeout: 60_000 });
    const card = page.locator('[data-testid="review-card"]').last();
    expect(await card.locator('[data-testid="review-task"] li').allTextContents()).toEqual(['добавлен review-demo.txt']);
    expect(await card.locator('[data-testid="review-prior"]').textContent()).toContain('hello.txt, report.txt — сделаны до этого задания');
    expect(await page.locator('[data-testid="task-stage"][data-stage="done"]').last().textContent()).toBe('Задание завершено · нужны исправления.');
    await openResult(page);
    await card.scrollIntoViewIfNeeded();
    await shot(page, 'review91-scope.png');
    // «Попросить исправить» → пометка связи с версией; исправление, которое ничего не меняет, — не успех.
    await page.locator('[data-testid="review-fix"]').last().click();
    await page.waitForSelector('[data-testid="fix-chip"]');
    await shot(page, 'review91-fix-chip.png');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"]').length === 3, undefined, { timeout: 60_000 });
    expect(await page.locator('[data-testid="task-stage"][data-stage="done"]').last().textContent()).toBe('Изменения не требовались: Всё уже так, как просили · замечания остаются.');
    expect(await page.$('[data-testid="fix-chip"]')).toBeNull();
    expect(await page.$$('[data-testid="review-card"]')).toHaveLength(2); // новой проверки не было
    await shot(page, 'review91-unchanged-fix.png');
  });
});

describe('приёмка в окне (задача 10)', () => {
  const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
  const STEPS = [
    W('hello.txt', 'hello\n', 'первое'),
    W('review-demo.txt', 'demo\n', 'второе'),
    { tool: 'Edit', input: { file_path: 'a.txt' }, write: { file: 'a.txt', content: 'a\nновое\n' }, onlyIf: 'второе' }
  ];
  const prepare = async (env: Record<string, string> = {}) => {
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект приёмки');
    const pick = path.join(r, 'pick.txt');
    const res = await launch({ DASHBOARD_TEST_PICK_FILE: pick, FAKE_CLAUDE_EXEC: JSON.stringify(STEPS), ...env });
    const { page } = res;
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    if (await page.$('[data-testid="project-pop"]')) await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    const say = async (text: string) => {
      await page.fill('#msg', text);
      await page.keyboard.press('Enter');
    };
    await say('Создай первое: hello.txt');
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    await page.click('[data-testid="task-consent-accept"]');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"]').length === 1, undefined, { timeout: 60_000 });
    await say('Добавь второе: review-demo.txt и строку в a.txt');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="review-card"][data-state="no_issues"]').length === 2, undefined, { timeout: 60_000 });
    return { ...res, repoDir, say, card: page.locator('[data-testid="review-card"]').last() };
  };
  const status = (dir: string) => gitPrep(dir, 'status', '--porcelain=v1', '--untracked-files=all').split(/\r?\n/).filter(Boolean).sort();

  it('вопрос в чате → результат по желанию → «да» переносит: «Перенесено в основную папку · изменения не закоммичены»', async () => {
    const { page, repoDir, card, say } = await prepare();
    const head = gitPrep(repoDir, 'rev-parse', 'HEAD').trim();
    const q = page.locator('[data-testid="accept-question"]');
    await page.waitForSelector('[data-testid="accept-question"][data-state="pending"]');
    expect(await q.count()).toBe(1); // вопрос первого задания перестал действовать после нового сообщения
    expect(await q.textContent()).toBe('Перенести изменения в проект «Проект приёмки»? Ответьте «да» или «нет».');
    expect(await page.locator('[data-testid="task-result-line"]').last().textContent()).toBe('Сделано · проверено · ожидает переноса');
    expect(await page.locator('[data-testid="review-accept"]').count()).toBe(0);
    await openResult(page);
    await card.locator('[data-testid="review-open"]').click();
    await card.locator('[data-testid="review-result"]').waitFor();
    expect(await card.locator('[data-testid="result-file"]').evaluateAll((els) => els.map((e) => e.getAttribute('data-path')))).toEqual(['a.txt', 'review-demo.txt']);
    expect(await card.locator('[data-testid="review-result"]').textContent()).toContain('+новое');
    await card.scrollIntoViewIfNeeded();
    await shot(page, 'accept-result.png');
    expect(status(repoDir)).toEqual([]); // просмотр ничего не переносит
    await say('да');
    await card.locator('[data-testid="accept-done"]').waitFor({ timeout: 30_000, state: 'attached' });
    expect(await card.locator('[data-testid="accept-done"]').getAttribute('data-mode')).toBe('chat');
    expect(await q.count()).toBe(0);
    expect(await page.locator('[data-testid="task-stage"][data-stage="done"]').last().textContent()).toBe('Перенесено в основную папку · изменения не закоммичены.');
    expect(status(repoDir)).toEqual([' M a.txt', '?? review-demo.txt']);
    expect(fs.existsSync(path.join(repoDir, 'hello.txt'))).toBe(false);
    expect(gitPrep(repoDir, 'rev-parse', 'HEAD').trim()).toBe(head);
    expect(await page.locator('[data-testid="task-result-line"]').last().textContent()).toBe('Сделано · проверено · перенесено');
    await openResult(page);
    await card.locator('[data-testid="accept-done"]').scrollIntoViewIfNeeded();
    await shot(page, 'accept-done.png');
  }, 180_000);

  it('частичный сбой — не успех; «Восстановить основную папку» возвращает её', async () => {
    const { page, repoDir, card, say } = await prepare({ DASHBOARD_TEST_ACCEPT_FAIL_AT: '2' });
    await page.waitForSelector('[data-testid="accept-question"][data-state="pending"]');
    await say('да');
    await card.locator('[data-testid="accept-partial"]').waitFor({ timeout: 30_000, state: 'attached' });
    expect(await page.locator('[data-testid="task-stage"][data-stage="done"]').last().textContent()).toContain('Перенос не завершён · основная папка изменена частично');
    // В строке — не успех, и действие восстановления на виду.
    expect(await page.locator('[data-testid="task-result-line"]').last().textContent()).toContain('Перенос не завершён · основная папка изменена частично');
    expect(await page.locator('[data-testid="task-result"]').last().getAttribute('data-tone')).toBe('bad');
    expect(status(repoDir)).toHaveLength(1);
    await shot(page, 'accept-partial.png');
    await page.locator('[data-testid="accept-restore"]').click();
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="task-stage"][data-stage="done"]')].some((e) => e.textContent?.startsWith('Восстановлено')), undefined, { timeout: 30_000 });
    expect(status(repoDir)).toEqual([]);
  }, 180_000);
});

describe('автопилот в окне (задача 11)', () => {
  it('включение с одним подтверждением, отметка у проекта, два задания — два автоматических переноса', async () => {
    const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
    const steps = [W('notes.txt', 'первая строка\n', 'первое'), W('notes.txt', 'первая строка\nвторая строка\n', 'второе'), W('todo.txt', 'дела\n', 'второе')];
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект автопилота');
    const pick = path.join(r, 'pick.txt');
    const { page, stdout } = await launch({ DASHBOARD_TEST_PICK_FILE: pick, FAKE_CLAUDE_EXEC: JSON.stringify(steps) });
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="autopilot-section"]');
    expect(await page.$('[data-testid="autopilot-badge"]')).toBeNull();
    // Доработка 13.1: при сбое — что показало окно и что отвечает главный процесс (без изменения ожиданий).
    const before = await page.evaluate(() => document.querySelector('[data-testid="autopilot-section"]')?.textContent ?? null);
    await page.click('[data-testid="autopilot-toggle"]');
    try {
      await page.waitForSelector('[data-testid="autopilot-confirm"]');
    } catch (err) {
      const diag = await page.evaluate(async () => ({
        toast: document.querySelector('.toast')?.textContent ?? null,
        section: document.querySelector('[data-testid="autopilot-section"]')?.textContent ?? null,
        projectPop: !!document.querySelector('[data-testid="project-pop"]'),
        view: await window.dashboard.getAutopilot()
      }));
      const dump = JSON.stringify({ before, ...diag, stdout: stdout().slice(-2000) }, null, 1);
      if (process.env.DASHBOARD_SCREENSHOT_DIR) {
        fs.writeFileSync(path.join(process.env.DASHBOARD_SCREENSHOT_DIR, 'autopilot-diag.json'), dump);
        await page.screenshot({ path: path.join(process.env.DASHBOARD_SCREENSHOT_DIR, 'autopilot-diag.png') });
      }
      throw new Error(`${(err as Error).message}\nДиагностика: ${dump}`);
    }
    expect(await page.textContent('[data-testid="autopilot-confirm"]')).toContain('Коммиты, индекс и публикация не выполняются');
    await shot(page, 'autopilot-confirm.png');
    await page.click('[data-testid="autopilot-confirm-yes"]');
    await page.waitForSelector('[data-testid="autopilot-badge"]');
    expect(await page.textContent('[data-testid="autopilot-state"]')).toContain('Включён');
    await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    const say = async (text: string) => {
      await page.fill('#msg', text);
      await page.keyboard.press('Enter');
    };
    const done = (n: number) => page.waitForFunction((k) => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"]').length === k, n, { timeout: 90_000 });
    await say('Добавь первое: notes.txt');
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    await page.click('[data-testid="task-consent-accept"]');
    await done(1);
    expect(await page.locator('[data-testid="task-stage"][data-stage="done"]').last().textContent()).toBe('Сделано · проверено Коди · перенесено.');
    expect(fs.readFileSync(path.join(repoDir, 'notes.txt'), 'utf8')).toBe('первая строка\n');
    await openResult(page);
    expect(await page.locator('[data-testid="accept-done"]').last().getAttribute('data-mode')).toBe('auto');
    await shot(page, 'autopilot-first.png');
    await say('Добавь второе: строку в notes.txt и todo.txt');
    await done(2);
    expect(await page.locator('[data-testid="task-stage"][data-stage="done"]').last().textContent()).toBe('Сделано · проверено Коди · перенесено.');
    expect(fs.readFileSync(path.join(repoDir, 'notes.txt'), 'utf8')).toBe('первая строка\nвторая строка\n');
    expect(fs.readFileSync(path.join(repoDir, 'todo.txt'), 'utf8')).toBe('дела\n');
    expect(gitPrep(repoDir, 'status', '--porcelain=v1', '--untracked-files=all').split(/\r?\n/).filter(Boolean).sort()).toEqual(['?? notes.txt', '?? todo.txt']);
    expect(await page.$$('[data-testid="review-accept"]')).toHaveLength(0); // «Принять» не требуется
    expect(await page.$('[data-testid="autopilot-badge"]')).not.toBeNull();
    await openResult(page);
    await shot(page, 'autopilot-second.png');
  }, 240_000);
});

describe('компактные результаты в чате (задача 11, дополнение)', () => {
  it('итог и раскрытия; клавиатура; раскрытие не засчитывает просмотр; состояние раскрытия сохраняется; обсуждение не сокращается', async () => {
    const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
    const steps = [W('one.txt', '1\n', 'первое'), W('two.txt', '2\n', 'второе')];
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект компактный');
    const pick = path.join(r, 'pick.txt');
    const { page } = await launch({ DASHBOARD_TEST_PICK_FILE: pick, FAKE_CLAUDE_EXEC: JSON.stringify(steps) });
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    // Диагностика при сбое: этапы заданий, карточки проверки, сообщения пользователя, поле ввода,
    // «Стоп», уведомление — в вывод теста, а при DASHBOARD_SCREENSHOT_DIR ещё JSON и снимок.
    const diag = async (label: string) => {
      const d = await page.evaluate(() => ({
        stages: [...document.querySelectorAll('[data-testid="task-stage"]')].map((e) => `${e.getAttribute('data-stage')}: ${e.textContent}`),
        reviews: [...document.querySelectorAll('[data-testid="review-card"]')].map((e) => `${e.getAttribute('data-state')} ${e.getAttribute('data-version')}`),
        users: [...document.querySelectorAll('.you-wrap')].map((e) => `${e.getAttribute('data-delivery')}: ${e.textContent}`),
        input: (document.getElementById('msg') as HTMLTextAreaElement | null)?.value ?? null,
        stopButton: !!document.querySelector('[data-testid="stop-button"]'),
        toast: document.querySelector('.toast')?.textContent ?? null
      }));
      process.stderr.write(`[e2e-diag] ${label}: ${JSON.stringify(d, null, 2)}\n`);
      const dir = process.env.DASHBOARD_SCREENSHOT_DIR;
      if (dir) {
        fs.writeFileSync(path.join(dir, `diag-compact-${label}.json`), JSON.stringify(d, null, 2));
        await page.screenshot({ path: path.join(dir, `diag-compact-${label}.png`) });
      }
    };
    const step = async <T,>(label: string, fn: () => Promise<T>): Promise<T> => {
      try {
        return await fn();
      } catch (err) {
        await diag(label).catch(() => undefined);
        throw err;
      }
    };
    const TERMINAL = ['done', 'failed', 'stopped', 'declined', 'needs_project'];
    /**
     * Сообщение отправляется только когда предыдущее задание завершено (пока оно идёт, поле
     * принимает лишь «Стоп» и Enter ничего не отправляет), и проверяется, что оно принято.
     */
    const say = async (text: string) => {
      await step(`before-${text}`, () => page.waitForFunction((t) => !document.querySelector('[data-testid="stop-button"]')
        && [...document.querySelectorAll('[data-testid="task-stage"]')].every((e) => t.includes(e.getAttribute('data-stage') ?? '')), TERMINAL, { timeout: 90_000 }));
      const users = await page.locator('.you-wrap').count();
      await page.fill('#msg', text);
      await page.keyboard.press('Enter');
      await step(`accepted-${text}`, () => page.waitForFunction(({ n, t }) => (document.getElementById('msg') as HTMLTextAreaElement).value === ''
        && document.querySelectorAll('.you-wrap').length === n + 1 && (document.querySelectorAll('.you-wrap')[n]?.textContent ?? '').includes(t), { n: users, t: text }, { timeout: 15_000 }));
    };
    await say('Добавь первое');
    await step('consent', () => page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 }));
    await page.click('[data-testid="task-consent-accept"]');
    await step('first-review', () => page.waitForSelector('[data-testid="review-card"][data-state="no_issues"]', { timeout: 90_000, state: 'attached' }));
    // Карточка проверки обновляется чуть раньше, чем завершается само задание: итог задания — отдельно.
    await step('first-done', () => page.waitForFunction(() => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"]').length === 1, undefined, { timeout: 90_000 }));
    const card = page.locator('[data-testid="review-card"]').first(); // карточка первого задания (локатор вычисляется заново)
    const row = page.locator('[data-testid="task-result-details"]').first();
    // По умолчанию: одна строка; карточка, отчёт и изменения — внутри; текст не потерян.
    expect(await page.locator('[data-testid="task-result"]').count()).toBe(1);
    expect(await row.getAttribute('open')).toBeNull();
    expect(await page.locator('[data-testid="task-result-line"]').first().textContent()).toBe('Сделано · проверено · ожидает переноса');
    expect(await card.isVisible()).toBe(false);
    expect(await card.locator('[data-testid="review-changes-toggle"]').textContent()).toBe('Изменения · 1 файл');
    expect(await card.locator('.rv-summary').count()).toBe(0);
    const report = page.locator('[data-testid="agent-report"]').first();
    expect(await report.locator('[data-testid="agent-text"]').isVisible()).toBe(false);
    expect(await report.textContent()).toContain('Готово: задание выполнено в копии.');
    await shot(page, 'compact-collapsed.png');
    // Раскрытие с клавиатуры: строка, затем изменения задания.
    await page.locator('[data-testid="task-result-line"]').first().focus();
    await page.keyboard.press('Enter');
    await report.locator('[data-testid="agent-text"]').waitFor();
    expect(await card.locator('[data-testid="review-task"]').isVisible()).toBe(false);
    await card.locator('[data-testid="review-changes-toggle"]').focus();
    await page.keyboard.press('Enter');
    await card.locator('[data-testid="review-task"]').waitFor();
    // «Принять» и подсказка «сначала посмотрите» больше не нужны: перенос — по вопросу в чате.
    expect(await card.locator('[data-testid="review-accept"]').count()).toBe(0);
    expect(await card.locator('[data-testid="accept-hint"]').count()).toBe(0);
    expect(await page.locator('[data-testid="accept-question"][data-state="pending"]').count()).toBe(1);
    // Новые события (второе задание, обсуждение) не сбрасывают раскрытое.
    await say('Добавь второе');
    await step('second-review', () => page.waitForFunction(() => document.querySelectorAll('[data-testid="review-card"][data-state="no_issues"]').length === 2, undefined, { timeout: 90_000 }));
    await step('second-done', () => page.waitForFunction(() => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"]').length === 2, undefined, { timeout: 90_000 }));
    await page.click('#pick');
    await page.getByRole('menuitemradio', { name: /^Клод/ }).click();
    await say('Что думаешь о проекте?');
    await step('discussion-done', () => page.waitForFunction(() => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"]').length === 3, undefined, { timeout: 90_000 }));
    expect(await card.locator('[data-testid="review-changes"]').getAttribute('open')).not.toBeNull();
    expect(await row.getAttribute('open')).not.toBeNull();
    expect(await page.locator('[data-testid="task-result"]').count()).toBe(2); // обсуждение — не строка результата
    expect(await page.locator('[data-testid="accept-question"]').count()).toBe(0); // новое сообщение — не ответ
    // Обычный ответ в обсуждении — целиком, без раскрытия.
    const discussion = page.locator('[data-testid="agent-message"]').last();
    expect(await discussion.locator('[data-testid="agent-report"]').count()).toBe(0);
    expect(await discussion.locator('[data-testid="agent-text"]').isVisible()).toBe(true);
    await shot(page, 'compact-expanded.png');
  }, 300_000);
});

describe('история после перезапуска (задача 12)', () => {
  const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
  const fakeStarts = (log: string) => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l)).filter((l) => l.start) : []);
  const execStarts = (log: string) => fakeStarts(log).filter((x) => x.args.includes('--restricted'));
  const agentDirs = () => fs.readdirSync(os.tmpdir()).filter((x) => /^dashboard-(claude|codex)-/.test(x));
  /** Аварийное завершение только собственного тестового экземпляра и уборка его временных папок агентов. */
  const crash = async (a: ElectronApplication, before: Set<string>) => {
    const main = await a.evaluate(() => process.pid);
    process.kill(main, 'SIGKILL');
    await waitFor(() => !alive(main), 15_000, 'гибель Dashboard');
    for (const d of agentDirs().filter((x) => !before.has(x))) {
      await waitFor(() => {
        try {
          fs.rmSync(path.join(os.tmpdir(), d), { recursive: true, force: true });
          return true;
        } catch {
          return false;
        }
      }, 10_000, `удаление ${d}`);
    }
    app = null;
  };

  it('два разговора, обсуждение, выполнение, проверка и перенос — восстановлены; последний открытый; ничего не отправляется', async () => {
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект истории');
    const pick = path.join(r, 'pick.txt');
    const log = path.join(r, 'claude.log');
    const codexLog = path.join(r, 'codex.log');
    const env = { DASHBOARD_TEST_PICK_FILE: pick, DASHBOARD_TEST_USER_DATA: tempDir('dashboard-e2e-userdata-'), FAKE_CLAUDE_LOG: log, FAKE_CODEX_LOG: codexLog, FAKE_CLAUDE_EXEC: JSON.stringify([W('report.txt', 'ABC-123\n', 'отчёт')]) };
    const first = await launch(env);
    let page = first.page;
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    const say = async (text: string) => {
      await page.waitForFunction(() => !document.querySelector('[data-testid="stop-button"]'), undefined, { timeout: 60_000 });
      await page.fill('#msg', text);
      await page.keyboard.press('Enter');
    };
    const doneCount = (k: number) => page.waitForFunction((x) => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"]').length === x, k, { timeout: 90_000 });
    await say('Что думаешь о проекте?');
    await doneCount(1);
    await say('Добавь отчёт report.txt');
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    await page.click('[data-testid="task-consent-accept"]');
    await page.waitForSelector('[data-testid="review-card"][data-state="no_issues"]', { timeout: 90_000, state: 'attached' });
    await doneCount(2);
    await page.waitForSelector('[data-testid="accept-question"][data-state="pending"]');
    await say('да');
    await page.waitForSelector('[data-testid="accept-done"]', { timeout: 30_000, state: 'attached' });
    const conv1 = (await page.getAttribute('[role="log"]', 'data-conv-id'))!;
    // Второй разговор — «Не менять файлы».
    await page.click('[data-testid="new-conversation"]');
    await page.click('[data-testid="conv-settings"]');
    await page.check('[data-testid="no-changes-toggle"]');
    await page.click('[data-testid="conv-settings"]');
    await say('Вопрос во втором разговоре');
    // Итог обычного обсуждения скрыт (доработка 12.2) — ждём его в разметке.
    await page.waitForSelector('[data-testid="task-stage"][data-stage="done"]', { timeout: 90_000, state: 'attached' });
    const conv2 = (await page.getAttribute('[role="log"]', 'data-conv-id'))!;
    await page.waitForTimeout(500);
    const execBefore = execStarts(log).length;
    const repliesBefore = fakeStarts(log).length;
    await closeApp(first.app);

    const again = await launch(env);
    page = again.page;
    await page.waitForSelector('[role="log"]', { timeout: 20_000 });
    // Последний открытый — второй разговор; его настройка «Не менять файлы» восстановлена.
    expect(await page.getAttribute('[role="log"]', 'data-conv-id')).toBe(conv2);
    expect(await page.$('[data-testid="no-changes-badge"]')).not.toBeNull();
    expect(await page.textContent('[role="log"]')).toContain('Вопрос во втором разговоре');
    // Первый — из бокового списка; сообщения, Markdown, отчёт, проверка и перенос — по журналам.
    await page.click(`nav [data-conv-id="${conv1}"]`);
    await page.waitForFunction((id) => document.querySelector('[role="log"]')?.getAttribute('data-conv-id') === id, conv1);
    await page.waitForSelector('[data-testid="review-card"]', { state: 'attached' });
    const log1 = (await page.textContent('[role="log"]'))!;
    expect(log1).toContain('Что думаешь о проекте?');
    expect(log1).toContain('Добавь отчёт report.txt');
    expect(await page.getAttribute('[data-testid="review-card"]', 'data-state')).toBe('no_issues');
    expect(await page.getAttribute('[data-testid="accept-done"]', 'data-mode')).toBe('chat');
    expect(await page.$('[data-testid="agent-report"]')).not.toBeNull();
    expect(await page.$('[data-testid="no-changes-badge"]')).toBeNull();
    expect(await page.$('[data-testid="review-accept"]')).toBeNull(); // перенесённую версию повторно не принять
    await shot(page, 'history-restored.png');
    await page.waitForTimeout(2000);
    expect(execStarts(log)).toHaveLength(execBefore);
    expect(fakeStarts(log)).toHaveLength(repliesBefore);
    // История — в папке данных приложения, не в проекте.
    expect(fs.existsSync(path.join(env.DASHBOARD_TEST_USER_DATA, 'history', 'index.json'))).toBe(true);
    expect(gitPrep(repoDir, 'status', '--porcelain=v1', '--untracked-files=all').trim()).toBe('?? report.txt');
  }, 300_000);

  it('авария при подтверждении и посреди ответа: после запуска ничего не возобновляется; старое подтверждение не действует', async () => {
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект аварии');
    const pick = path.join(r, 'pick.txt');
    const log = path.join(r, 'claude.log');
    const env = { DASHBOARD_TEST_PICK_FILE: pick, DASHBOARD_TEST_USER_DATA: tempDir('dashboard-e2e-userdata-'), FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_MODE: 'slow' };
    const before = new Set(agentDirs());
    const first = await launch(env);
    let page = first.page;
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    // Посреди ответа: черновик сохраняется периодически.
    await page.click('#pick');
    await page.getByRole('menuitemradio', { name: /^Клод/ }).click();
    await page.fill('#msg', 'Расскажи подробно');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => (document.querySelector('[data-testid="agent-text"]')?.textContent ?? '').length > 40, undefined, { timeout: 60_000 });
    await page.waitForTimeout(3000);
    const conv = (await page.getAttribute('[role="log"]', 'data-conv-id'))!;
    await crash(first.app, before);
    let again = await launch(env);
    page = again.page;
    await page.waitForSelector('[role="log"]', { timeout: 20_000 });
    expect(await page.getAttribute('[role="log"]', 'data-conv-id')).toBe(conv);
    const msg = page.locator('[data-testid="agent-message"]').last();
    expect(await msg.getAttribute('data-state')).toBe('failed');
    expect(await msg.textContent()).toContain('Прервано закрытием — ответ неполный.');
    expect(((await msg.locator('[data-testid="agent-text"]').textContent()) ?? '').length).toBeGreaterThan(10); // черновик сохранён
    const startsAfter1 = fakeStarts(log).length;
    // Задание ждёт подтверждения — авария.
    await page.click('[data-testid="new-conversation"]');
    await page.fill('#msg', 'Добавь отчёт');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 60_000 });
    await page.waitForTimeout(1000);
    const before2 = new Set(agentDirs());
    await crash(again.app, before2);
    again = await launch(env);
    page = again.page;
    await page.waitForSelector('[data-testid="task-stage"]', { timeout: 20_000, state: 'attached' });
    expect(await page.$('[data-testid="task-consent"]')).toBeNull(); // старое подтверждение не показывается и не действует
    expect(await page.getAttribute('[data-testid="task-stage"]', 'data-stage')).toBe('failed');
    expect(await page.textContent('[data-testid="task-stage"]')).toContain('Прервано закрытием · результат требует проверки.');
    expect(await page.$('[data-testid="task-retry"]')).not.toBeNull(); // явное новое действие с исходным сообщением
    await shot(page, 'history-interrupted.png');
    await page.waitForTimeout(2000);
    expect(execStarts(log)).toHaveLength(0);
    expect(fakeStarts(log).length).toBeLessThanOrEqual(startsAfter1 + 1); // кроме анализа до аварии — ничего нового
    const sinceCrash = fakeStarts(log).length;
    await page.waitForTimeout(2000);
    expect(fakeStarts(log)).toHaveLength(sinceCrash);
  }, 300_000);
});

describe('обратная связка в окне (задача 13)', () => {
  it('схема в меню участников: «Коди делает · Клод проверяет» → подтверждение, выполнение, проверка; роли после перезапуска; прежняя схема', async () => {
    const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект обратной схемы');
    const pick = path.join(r, 'pick.txt');
    const userData = tempDir('dashboard-e2e-userdata-');
    const env = {
      DASHBOARD_TEST_PICK_FILE: pick, DASHBOARD_TEST_USER_DATA: userData,
      // Выполнение Коди в этой конфигурации не поддерживается (задача 14.2); здесь проверяется путь с заменителем.
      DASHBOARD_TEST_KODI_EXEC: 'supported',
      FAKE_CODEX_EXEC: JSON.stringify([{ patch: [{ path: 'kodi.txt', kind: 'add', content: 'от Коди\n' }], onlyIf: 'Коди' }]),
      FAKE_CODEX_EXEC_REPORT: 'Добавил kodi.txt.',
      FAKE_CLAUDE_EXEC: JSON.stringify([W('klod.txt', 'от Клода\n', 'Клод')])
    };
    const first = await launch(env);
    const { page } = first;
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    if (await page.$('[data-testid="project-pop"]')) await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    // Схема вручную — в дополнительных настройках разговора (задача 14).
    await pickTeam(page, 'kodi-klod');
    await page.waitForSelector('[data-testid="team-badge"]');
    const say = async (text: string) => {
      await page.fill('#msg', text);
      await page.keyboard.press('Enter');
    };
    const done = (n: number) => page.waitForFunction((k) => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"], [data-testid="task-stage"][data-stage="failed"]').length === k, n, { timeout: 90_000 });
    await say('Создай файл: пусть Коди добавит kodi.txt');
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    expect(await page.textContent('[data-testid="task-consent"]')).toContain('Коди сможет добавлять и менять файлы');
    await page.click('[data-testid="task-consent-accept"]');
    await done(1);
    const card = page.locator('[data-testid="review-card"]').last();
    expect(await page.locator('[data-testid="task-stage"]').last().textContent()).toBe('Задание завершено · замечаний нет.');
    expect(await card.getAttribute('data-executor')).toBe('kodi');
    expect(await card.getAttribute('data-reviewer')).toBe('klod');
    expect(await card.locator('[data-testid="review-roles"]').textContent()).toContain('Выполнил Коди · проверяющий Клод');
    expect(await card.locator('b').first().textContent()).toBe('Проверка Клода');
    // Отчёт исполнителя подписан настоящим исполнителем.
    expect(await page.locator('[data-testid="agent-report"]').last().getAttribute('data-agent')).toBe('kodi');
    // Ручной режим: основная папка не менялась.
    expect(fs.existsSync(path.join(repoDir, 'kodi.txt'))).toBe(false);
    await openResult(page);
    await card.scrollIntoViewIfNeeded();
    await shot(page, 'roles-reverse-card.png');
    // Прежняя схема — для следующего задания.
    await pickTeam(page, 'klod-kodi');
    expect(await page.textContent('[data-testid="team-badge"]')).toBe('Клод делает · Коди проверяет');
    await say('Создай файл: пусть Клод добавит klod.txt');
    await page.waitForSelector('[data-testid="task-consent"]:not([data-task-id="x"])', { timeout: 30_000 });
    // Разрешение Коди не распространяется на Клода: отдельное подтверждение.
    await page.locator('[data-testid="task-consent-accept"]').last().click();
    await done(2);
    const card2 = page.locator('[data-testid="review-card"]').last();
    expect(await card2.getAttribute('data-executor')).toBe('klod');
    expect(await card2.getAttribute('data-reviewer')).toBe('kodi');
    expect(await card2.locator('[data-testid="review-roles"]').textContent()).toContain('Выполнил Клод · проверяющий Коди');
    await closeApp(first.app);
    // После перезапуска роли восстановлены из истории и журнала версий.
    const again = await launch(env);
    await again.page.waitForFunction(() => document.querySelectorAll('[data-testid="review-card"]').length === 2, undefined, { timeout: 30_000 });
    const roles = await again.page.locator('[data-testid="review-card"]').evaluateAll((els) => els.map((e) => `${e.getAttribute('data-executor')}/${e.getAttribute('data-reviewer')}`));
    expect(roles).toEqual(['kodi/klod', 'klod/kodi']);
    await openResult(again.page, 'first');
    await again.page.locator('[data-testid="review-card"]').first().scrollIntoViewIfNeeded();
    await shot(again.page, 'roles-restored.png');
  }, 300_000);
});

describe('«Авто-команда» в окне (задача 14)', () => {
  it('по умолчанию «Команда: автоматически»; роли и основание в подробностях; ручное переопределение; «О приложении»; после перезапуска', async () => {
    const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект авто-команды');
    const pick = path.join(r, 'pick.txt');
    const env = {
      DASHBOARD_TEST_PICK_FILE: pick, DASHBOARD_TEST_USER_DATA: tempDir('dashboard-e2e-userdata-'),
      FAKE_CLAUDE_INTENT: JSON.stringify([{ match: 'опечатку', out: { intent: 'change', executor: 'kodi', reviewer: 'klod', reason: 'Небольшая правка в одном известном файле — содержимое поместится в задание.' } }]),
      DASHBOARD_TEST_KODI_EXEC: 'supported',
      FAKE_CODEX_EXEC: JSON.stringify([{ patch: [{ path: 'notes.txt', kind: 'add', content: 'без опечаток\n' }], onlyIf: 'опечатку' }]),
      FAKE_CLAUDE_EXEC: JSON.stringify([W('klod.txt', 'от Клода\n', 'klod.txt')])
    };
    const first = await launch(env);
    const { page } = first;
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    if (await page.$('[data-testid="project-pop"]')) await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    // Боковое меню без технической памятки; сведения — в «О приложении».
    expect(await page.$('.side-foot')).toBeNull();
    await page.click('[data-testid="conv-settings"]');
    expect(await page.textContent('[data-testid="team-summary"]')).toBe('Команда: автоматически');
    expect(await page.isVisible('[data-testid="team-auto"]')).toBe(false); // ручные схемы свёрнуты
    await page.click('[data-testid="about-open"]');
    expect(await page.textContent('[data-testid="about"]')).toContain('через ваши подписки');
    await page.click('[data-testid="conv-settings"]');
    const say = async (text: string) => {
      await page.fill('#msg', text);
      await page.keyboard.press('Enter');
    };
    const done = (n: number) => page.waitForFunction((k) => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"], [data-testid="task-stage"][data-stage="failed"]').length === k, n, { timeout: 90_000 });
    // Автоматически: анализ назначил Коди исполнителем — подтверждение для Коди.
    await say('Исправь опечатку в notes.txt');
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    expect(await page.textContent('[data-testid="task-consent"]')).toContain('Коди сможет добавлять и менять файлы');
    await page.click('[data-testid="task-consent-accept"]');
    await done(1);
    const roles1 = page.locator('[data-testid="task-roles"]').last();
    expect(await roles1.getAttribute('data-source')).toBe('auto');
    expect(await roles1.getAttribute('data-executor')).toBe('kodi');
    expect(await roles1.isVisible()).toBe(false); // команда и основание — в раскрытой строке результата
    await openResult(page);
    expect(await roles1.textContent()).toContain('Команда: Коди делает · Клод проверяет — назначено автоматически: Небольшая правка');
    await roles1.scrollIntoViewIfNeeded();
    await shot(page, 'team-auto.png');
    // Вручную — для следующего задания.
    await page.click('[data-testid="conv-settings"]');
    await page.click('[data-testid="team-summary"]');
    await page.click('[data-testid="team-klod-kodi"]');
    await shot(page, 'team-manual-menu.png');
    await page.click('[data-testid="conv-settings"]');
    expect(await page.textContent('[data-testid="team-badge"]')).toBe('Клод делает · Коди проверяет');
    await say('Добавь файл klod.txt');
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    await page.locator('[data-testid="task-consent-accept"]').last().click();
    await done(2);
    const roles2 = page.locator('[data-testid="task-roles"]').last();
    expect(await roles2.getAttribute('data-source')).toBe('manual');
    expect(await roles2.getAttribute('data-executor')).toBe('klod');
    await openResult(page);
    await roles2.scrollIntoViewIfNeeded();
    await shot(page, 'team-manual.png');
    await closeApp(first.app);
    // После перезапуска роли, способ назначения и основание восстановлены.
    const again = await launch(env);
    await again.page.waitForFunction(() => document.querySelectorAll('[data-testid="task-roles"]').length === 2, undefined, { timeout: 30_000 });
    const restored = await again.page.locator('[data-testid="task-roles"]').evaluateAll((els) => els.map((e) => `${e.getAttribute('data-executor')}/${e.getAttribute('data-source')}`));
    expect(restored).toEqual(['kodi/auto', 'klod/manual']);
  }, 300_000);
});

describe('отказ по недоступному заданию в окне (доработка 14.1)', () => {
  it('ручная команда — отказ анализа; «Повторить» сохраняет причину, в том числе после перезапуска', async () => {
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект отказа');
    const pick = path.join(r, 'pick.txt');
    const NOPE = 'нужно удалить старые файлы и запустить тесты';
    const env = {
      DASHBOARD_TEST_PICK_FILE: pick, DASHBOARD_TEST_USER_DATA: tempDir('dashboard-e2e-userdata-'),
      FAKE_CLAUDE_INTENT: JSON.stringify([{ match: 'удали', out: { intent: 'change', unsupported: NOPE } }])
    };
    const first = await launch(env);
    const { page } = first;
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    if (await page.$('[data-testid="project-pop"]')) await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    // Ручная команда (Клод делает): отказ анализа действует и при ней. «Коди делает» сейчас недоступно (задача 14.2).
    await pickTeam(page, 'klod-kodi');
    await page.fill('#msg', 'Удали старое и прогони тесты');
    await page.keyboard.press('Enter');
    const failed = (n: number) => page.waitForFunction((k) => document.querySelectorAll('[data-testid="task-stage"][data-stage="failed"]').length === k, n, { timeout: 60_000 });
    await failed(1);
    expect(await page.locator('[data-testid="task-stage"]').last().textContent()).toContain(`Задание не запущено: ${NOPE}`);
    await page.locator('[data-testid="task-retry"]').last().click();
    await failed(2);
    expect(await page.locator('[data-testid="task-stage"]').last().textContent()).toContain(`Задание не запущено: ${NOPE}`);
    expect(await page.$('[data-testid="task-consent"]')).toBeNull();
    await page.locator('[data-testid="task-stage"]').last().scrollIntoViewIfNeeded();
    await shot(page, 'refusal-retry.png');
    await closeApp(first.app);
    // После перезапуска причина сохранена: «Повторить» снова отказывает, без подтверждения и выполнения.
    const again = await launch(env);
    await again.page.waitForFunction(() => document.querySelectorAll('[data-testid="task-stage"][data-stage="failed"]').length === 2, undefined, { timeout: 30_000 });
    await again.page.locator('[data-testid="task-retry"]').last().click();
    await again.page.waitForFunction(() => document.querySelectorAll('[data-testid="task-stage"][data-stage="failed"]').length === 3, undefined, { timeout: 30_000 });
    expect(await again.page.locator('[data-testid="task-stage"]').last().textContent()).toContain(`Задание не запущено: ${NOPE}`);
    expect(await again.page.$('[data-testid="task-consent"]')).toBeNull();
  }, 240_000);
});

describe('возможности исполнителей и итог задания в окне (задача 14.2)', () => {
  it('по умолчанию «Коди делает» недоступно с причиной; невыполненное задание — не «проверять нечего»', async () => {
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект итога');
    const pick = path.join(r, 'pick.txt');
    const { page } = await launch({
      DASHBOARD_TEST_PICK_FILE: pick,
      FAKE_CLAUDE_EXEC_RESULT: JSON.stringify([{ match: 'auto-team', out: { status: 'not_done', summary: 'Не удалось создать файл' } }])
    });
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    if (await page.$('[data-testid="project-pop"]')) await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    await page.click('[data-testid="conv-settings"]');
    await page.click('[data-testid="team-summary"]');
    expect(await page.getAttribute('[data-testid="team-kodi-klod"]', 'aria-disabled')).toBe('true');
    expect(await page.textContent('[data-testid="team-kodi-klod-why"]')).toBe('Сейчас недоступно');
    expect(await page.getAttribute('[data-testid="team-kodi-klod"]', 'title')).toContain('code mode');
    await page.click('[data-testid="team-kodi-klod"]', { force: true });
    expect(await page.getAttribute('[data-testid="team-kodi-klod"]', 'aria-checked')).toBe('false'); // не выбирается
    await shot(page, 'team-kodi-unavailable.png');
    await page.click('[data-testid="conv-settings"]');
    await page.fill('#msg', 'Создай auto-team.txt со строкой «Команда выбрана автоматически»');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    await page.click('[data-testid="task-consent-accept"]');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="task-stage"][data-stage="failed"]').length === 1, undefined, { timeout: 60_000 });
    const msg = (await page.locator('[data-testid="task-stage"]').last().textContent())!;
    expect(msg).toContain('Задача не выполнена: Не удалось создать файл');
    expect(msg).not.toContain('проверять нечего');
    expect(await page.$('[data-testid="review-card"]')).toBeNull();
  }, 180_000);
});

describe('компактный отчёт и карточка результата (задача 14.3)', () => {
  it('«Отчёт Клода» свёрнут без JSON; Markdown при раскрытии; сохранённый отчёт-итог; обсуждение с JSON не сворачивается; карточка — кратко', async () => {
    const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект отчёта');
    const pick = path.join(r, 'pick.txt');
    const userData = tempDir('dashboard-e2e-userdata-');
    const reply = path.join(r, 'reply.md');
    const code = '{"status":"done","summary":"это пример, а не итог"}';
    fs.writeFileSync(reply, 'Пример ответа:\n\n\`\`\`json\n' + code + '\n\`\`\`\n');
    const env = {
      DASHBOARD_TEST_PICK_FILE: pick, DASHBOARD_TEST_USER_DATA: userData,
      FAKE_CLAUDE_EXEC: JSON.stringify([W('auto-team.txt', 'Команда выбрана автоматически\n', 'auto-team')]),
      FAKE_CLAUDE_EXEC_RESULT: JSON.stringify([{ match: 'auto-team', out: { status: 'done', summary: 'Создал **auto-team.txt** со строкой «Команда выбрана автоматически».' } }]),
      FAKE_CLAUDE_REPLY_FILE: reply
    };
    const first = await launch(env);
    const { page } = first;
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    if (await page.$('[data-testid="project-pop"]')) await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    await page.fill('#msg', 'Создай auto-team.txt со строкой «Команда выбрана автоматически»');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    await page.click('[data-testid="task-consent-accept"]');
    await page.waitForFunction(() => document.querySelectorAll('[data-testid="task-stage"][data-stage="done"]').length === 1, undefined, { timeout: 60_000 });
    const report = page.locator('[data-testid="agent-report"]').first();
    expect(await report.locator('h4').textContent()).toBe('Отчёт Клода');
    expect(await report.locator('[data-testid="agent-text"]').isVisible()).toBe(false);
    expect(await page.locator('.chat, main, body').first().innerText()).not.toContain('"status"');
    const card = page.locator('[data-testid="review-card"]').first();
    expect(await card.isVisible()).toBe(false); // всё — в одной строке результата
    await shot(page, 'result-compact.png');
    await openResult(page, 'first');
    await report.locator('[data-testid="agent-text"] strong').waitFor();
    // Карточка проверки: кратко — состояние, «Изменения задания», подробности; пояснение и роли — внутри.
    expect(await card.locator('[data-testid="review-state"]').isVisible()).toBe(true);
    expect(await card.locator('[data-testid="review-open"]').isVisible()).toBe(true);
    expect(await card.locator('[data-testid="review-roles"]').isVisible()).toBe(false);
    expect(await card.locator('.rv-note').first().isVisible()).toBe(false);
    expect(await report.locator('[data-testid="agent-text"]').innerText()).toContain('Создал auto-team.txt со строкой');
    expect(await report.locator('[data-testid="agent-text"]').innerText()).not.toContain('"status"');
    await card.locator('[data-testid="review-details"] > summary').click();
    expect(await card.locator('[data-testid="review-roles"]').isVisible()).toBe(true);
    expect(await card.locator('.rv-note').first().innerText()).toContain('команды и тесты не запускались');
    await card.scrollIntoViewIfNeeded();
    await shot(page, 'result-expanded.png');
    // Обычное обсуждение: не сворачивается, JSON в примере кода — без изменений.
    await page.click('#pick');
    await page.getByRole('menuitemradio', { name: /^Клод/ }).click();
    await page.fill('#msg', 'Покажи пример итога?');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="agent-message"]')].some((e) => e.getAttribute('data-state') === 'completed' && !e.querySelector('[data-testid="agent-report"]')), undefined, { timeout: 30_000 });
    const discussion = page.locator('[data-testid="agent-message"]').last();
    expect(await discussion.locator('[data-testid="agent-report"]').count()).toBe(0);
    expect(await discussion.locator('pre').innerText()).toContain(code);
    await closeApp(first.app);
    // Сохранённый до 14.3 отчёт в виде итога по схеме: файл истории не переписывается, показ — пояснением.
    const store = new HistoryStore(userData);
    const conv = 'conv-00000000-0000-4000-8000-0000000014a3';
    store.saveMeta(conv, { title: 'Старый отчёт', projectPath: repoDir });
    store.saveItem(conv, { type: 'task', id: 1, taskId: 'task-old', text: 'Создай old.txt', at: '10:00', view: { taskId: 'task-old', conversationId: conv, state: 'done', message: 'Задание завершено · замечаний нет.', turnKey: 'turn-old', consent: null, intent: 'change', question: null, choices: false, requests: 3 } });
    store.saveItem(conv, { type: 'agent', id: 2, agent: 'klod', turnKey: 'turn-old', deltas: '', finals: ['{"status":"done","summary":"Создал old.txt."}'], state: 'completed', delivered: true, at: '10:01' });
    store.setLastOpened(repoDir, conv);
    store.flush();
    const file = store.fileOf(conv);
    const before = fs.readFileSync(file, 'utf8');
    const again = await launch(env);
    await again.page.click(`nav [data-conv-id="${conv}"]`);
    const old = again.page.locator('[data-testid="agent-report"]').first();
    await old.waitFor({ state: 'attached' });
    expect(await old.locator('h4').textContent()).toBe('Отчёт Клода');
    await openResult(again.page, 'first');
    expect(await old.locator('[data-testid="agent-text"]').innerText()).toBe('Создал old.txt.');
    expect(fs.readFileSync(file, 'utf8')).toBe(before);
  }, 240_000);
});

describe('одна строка результата и перенос по вопросу в чате (задача 14.4)', () => {
  it('строка вместо карточек; вопрос; непонятный ответ; «да» переносит; раскрытие; обсуждение не сворачивается; перезапуск', async () => {
    const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект строки');
    const pick = path.join(r, 'pick.txt');
    const userData = tempDir('dashboard-e2e-userdata-');
    const env = {
      DASHBOARD_TEST_PICK_FILE: pick, DASHBOARD_TEST_USER_DATA: userData,
      FAKE_CLAUDE_EXEC: JSON.stringify([W('auto-team.txt', 'Команда выбрана автоматически\n', 'auto-team')]),
      FAKE_CLAUDE_EXEC_RESULT: JSON.stringify([{ match: 'auto-team', out: { status: 'done', summary: 'Создал **auto-team.txt** со строкой «Команда выбрана автоматически».' } }])
    };
    const first = await launch(env);
    const { page } = first;
    await chooseVia(page, pick, repoDir);
    await page.waitForSelector('[data-testid="project-button"]');
    if (await page.$('[data-testid="project-pop"]')) await page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    const say = async (text: string) => {
      await page.fill('#msg', text);
      await page.keyboard.press('Enter');
    };
    await say('Создай auto-team.txt со строкой «Команда выбрана автоматически»');
    await page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    await page.click('[data-testid="task-consent-accept"]');
    const line = page.locator('[data-testid="task-result-line"]').first();
    await page.waitForSelector('[data-testid="accept-question"][data-state="pending"]', { timeout: 60_000 });
    // Закрытый вид: одна строка и вопрос, без карточек этапа, команды, отчёта, изменений и проверки.
    expect(await page.locator('[data-testid="task-result"]').count()).toBe(1);
    expect(await line.innerText()).toBe('Сделано · проверено · ожидает переноса');
    for (const t of ['task-stage', 'task-roles', 'agent-report', 'changes', 'review-card', 'review-open', 'review-accept']) {
      expect(await page.locator(`[data-testid="${t}"]:visible`).count(), t).toBe(0);
    }
    expect(await page.textContent('[data-testid="accept-question"]')).toBe('Перенести изменения в проект «Проект строки»? Ответьте «да» или «нет».');
    expect(await page.locator('main, body').first().innerText()).not.toContain('"status"');
    await shot(page, 'result-question.png');
    // Неоднозначный ответ — уточнение; согласие — перенос этой версии.
    await say('может быть');
    await page.waitForSelector('[data-testid="accept-question"][data-state="unclear"]');
    expect(fs.existsSync(path.join(repoDir, 'auto-team.txt'))).toBe(false);
    await say('да');
    await page.waitForFunction(() => document.querySelector('[data-testid="task-result-line"]')?.textContent === 'Сделано · проверено · перенесено', undefined, { timeout: 30_000 });
    expect(await page.locator('[data-testid="accept-question"]').count()).toBe(0);
    expect(fs.readFileSync(path.join(repoDir, 'auto-team.txt'), 'utf8')).toBe('Команда выбрана автоматически\n');
    expect(await page.locator('[data-testid="task-result"]').count()).toBe(1);
    await shot(page, 'result-closed.png');
    // Раскрытие: отчёт текстом с Markdown, изменения задания, роли, накопительные изменения отдельно.
    await line.click();
    const body = page.locator('[data-testid="task-result-details"]').first();
    await body.locator('[data-testid="agent-text"] strong').waitFor();
    expect(await body.locator('[data-testid="agent-text"]').innerText()).toContain('Создал auto-team.txt со строкой');
    expect(await body.innerText()).not.toContain('"status"');
    expect(await body.locator('[data-testid="task-roles"]').innerText()).toContain('Клод делает · Коди проверяет — назначено автоматически');
    expect(await body.locator('[data-testid="accept-done"]').getAttribute('data-mode')).toBe('chat');
    expect(await body.textContent()).toContain('Накопительные изменения рабочей копии');
    await body.locator('[data-testid="review-open"]').click();
    await body.locator('[data-testid="result-file"][data-path="auto-team.txt"]').waitFor();
    await line.scrollIntoViewIfNeeded();
    await shot(page, 'result-open.png');
    // Повторный ответ ничего не переносит.
    await say('да');
    await page.waitForSelector('[data-testid="not-delivered"], .you-wrap[data-delivery="refused"]');
    // Обычное обсуждение — не сворачивается.
    await page.click('#pick');
    await page.getByRole('menuitemradio', { name: /^Клод/ }).click();
    await say('Что думаешь о проекте?');
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="agent-message"]')].some((e) => e.getAttribute('data-state') === 'completed'), undefined, { timeout: 30_000 });
    expect(await page.locator('[data-testid="agent-message"]:visible').count()).toBe(1);
    expect(await page.locator('[data-testid="task-result"]').count()).toBe(1);
    await closeApp(first.app);
    // После перезапуска: строка та же, вопроса нет, ничего не переносится заново.
    const again = await launch(env);
    await again.page.waitForSelector('[data-testid="task-result-line"]', { timeout: 30_000 });
    expect(await again.page.locator('[data-testid="task-result-line"]').first().innerText()).toBe('Сделано · проверено · перенесено');
    expect(await again.page.locator('[data-testid="accept-question"]').count()).toBe(0);
  }, 300_000);
});

describe('возобновление переноса после перезапуска (доработка 14.4.1)', () => {
  it('старое «да» ничего не переносит; «Перенеси результат» — новый вопрос; «пожалуйста» уточняет; «да, пожалуйста» переносит', async () => {
    const W = (file: string, content: string, onlyIf: string) => ({ tool: 'Write', input: { file_path: file }, write: { file, content }, onlyIf });
    const r = projRoot();
    const repoDir = makeRepo(r, 'Проект возобновления');
    const pick = path.join(r, 'pick.txt');
    const userData = tempDir('dashboard-e2e-userdata-');
    const log = path.join(r, 'fake.log');
    const clog = path.join(r, 'codex.log');
    const env = {
      DASHBOARD_TEST_PICK_FILE: pick, DASHBOARD_TEST_USER_DATA: userData, FAKE_CLAUDE_LOG: log, FAKE_CODEX_LOG: clog,
      FAKE_CLAUDE_EXEC: JSON.stringify([W('resume.txt', 'возобновление\n', 'resume')])
    };
    const count = (f: string, m: string) => (fs.existsSync(f) ? fs.readFileSync(f, 'utf8').split(/\r?\n/).filter((l) => l.includes(m)).length : 0);
    const starts = () => count(log, '"start"') + count(clog, 'turn/start');
    const first = await launch(env);
    await chooseVia(first.page, pick, repoDir);
    await first.page.waitForSelector('[data-testid="project-button"]');
    if (await first.page.$('[data-testid="project-pop"]')) await first.page.click('[data-testid="project-pop"] button[aria-label="Закрыть"]');
    await first.page.fill('#msg', 'Создай resume.txt');
    await first.page.keyboard.press('Enter');
    await first.page.waitForSelector('[data-testid="task-consent"]', { timeout: 30_000 });
    await first.page.click('[data-testid="task-consent-accept"]');
    await first.page.waitForSelector('[data-testid="accept-question"][data-state="pending"]', { timeout: 60_000 });
    await closeApp(first.app);

    const again = await launch(env);
    const page = again.page;
    const say = async (text: string) => {
      await page.fill('#msg', text);
      await page.keyboard.press('Enter');
    };
    const line = page.locator('[data-testid="task-result-line"]');
    await line.first().waitFor({ timeout: 30_000 });
    expect(await line.first().textContent()).toBe('Сделано · проверено · ожидает переноса');
    expect(await page.locator('[data-testid="accept-question"]').count()).toBe(0); // старый вопрос не действует
    const startsBefore = starts();
    // Старое «да» без нового вопроса ничего не переносит.
    await say('да');
    await page.waitForFunction(() => [...document.querySelectorAll('.you-wrap')].some((e) => e.textContent?.includes('да') && e.getAttribute('data-delivery') === 'refused') || !!document.querySelector('[data-testid="not-delivered"]'), undefined, { timeout: 15_000 });
    expect(fs.existsSync(path.join(repoDir, 'resume.txt'))).toBe(false);
    // Явный запрос — новый вопрос в той же строке, без новых карточек и кнопок.
    await say('Перенеси результат');
    await page.waitForSelector('[data-testid="accept-question"][data-state="pending"]', { timeout: 15_000 });
    expect(await page.locator('[data-testid="task-result"]').count()).toBe(1);
    expect(await page.locator('[data-testid="review-card"]:visible, [data-testid="review-accept"]').count()).toBe(0);
    expect(fs.existsSync(path.join(repoDir, 'resume.txt'))).toBe(false);
    await shot(page, 'resume-question.png');
    await say('пожалуйста');
    await page.waitForSelector('[data-testid="accept-question"][data-state="unclear"]', { timeout: 15_000 });
    expect(fs.existsSync(path.join(repoDir, 'resume.txt'))).toBe(false);
    await say('да, пожалуйста');
    await page.waitForFunction(() => document.querySelector('[data-testid="task-result-line"]')?.textContent === 'Сделано · проверено · перенесено', undefined, { timeout: 30_000 });
    expect(fs.readFileSync(path.join(repoDir, 'resume.txt'), 'utf8')).toBe('возобновление\n');
    expect(await page.locator('[data-testid="task-result"]').count()).toBe(1);
    await shot(page, 'resume-done.png');
    expect(starts()).toBe(startsBefore); // ни запросов к модели, ни повторного выполнения
  }, 300_000);
});
