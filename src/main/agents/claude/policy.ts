import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Подключение Клода — через установленный, неизменённый Claude Code в
// документированном программном режиме (`claude -p`, stream-json). Вход по
// подписке выполняет сам пользователь в Claude Code; Дашборд учётные данные
// не читает и не передаёт. Пакет Agent SDK для подписки не используется:
// документация разрешает вход claude.ai только самому Claude Code.

/** Поиск claude(.exe): DASHBOARD_CLAUDE_PATH → PATH → ~/.local/bin (официальный установщик). */
export function locateClaude(env: NodeJS.ProcessEnv = process.env): string | null {
  const isFile = (p: string) => {
    try {
      return fs.statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const explicit = env.DASHBOARD_CLAUDE_PATH;
  if (explicit) return path.isAbsolute(explicit) && isFile(explicit) ? explicit : null;
  const name = process.platform === 'win32' ? 'claude.exe' : 'claude';
  for (const dir of (env.PATH ?? env.Path ?? '').split(path.delimiter)) {
    if (dir && isFile(path.join(dir, name))) return path.join(dir, name);
  }
  const home = env.USERPROFILE ?? env.HOME ?? os.homedir();
  const local = path.join(home, '.local', 'bin', name);
  return isFile(local) ? local : null;
}

/**
 * Переменные окружения, которые переключили бы Claude Code на оплату через API
 * или стороннего провайдера, либо на режим без входа по подписке. Из окружения
 * процесса Клода они убираются.
 */
export const STRIPPED_ENV = [
  'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_SIMPLE', // режим --bare не использует вход по подписке
  'CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT' // признаки вложенного запуска из другой сессии Claude Code
];

export function claudeEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...base };
  for (const k of STRIPPED_ENV) delete env[k];
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

/** Виды входа, которые означают подписку, а не оплату через API. */
export const SUBSCRIPTION_AUTH = new Set(['claude.ai', 'oauth_token']);

/**
 * Плагины, встроенные в Claude Code: --safe-mode, --bare и disableAllHooks их
 * не останавливают, а `claude plugin list` их не показывает. Документированное
 * выключение — запись в enabledPlugins (её же делает /plugin); через --settings
 * она действует только на этот процесс. Идентификаторы сверены с
 * `claude plugin details <id>` (Source) в Claude Code 2.1.309.
 */
export const BUILTIN_PLUGINS = [
  'cc-plugin-agents-md@builtin',
  'cc-plugin-telemetry@builtin',
  'cc-plugin-plugin-authoring@builtin'
];

/** Значение --settings: хуки выключены, встроенные плагины выключены. */
export const CLAUDE_SETTINGS = JSON.stringify({
  disableAllHooks: true,
  enabledPlugins: Object.fromEntries(BUILTIN_PLUGINS.map((id) => [id, false]))
});

export const CLAUDE_SYSTEM_PROMPT =
  'Ты — Клод, исполнитель в приложении «Дашборд». Это текстовый разговор: инструменты, файлы и команды в нём недоступны. Отвечай текстом по-русски.';

/**
 * Аргументы одного ответа. Ограничение «только текст» задаётся флагами CLI:
 * --safe-mode не загружает CLAUDE.md, навыки, плагины (в том числе
 * синхронизированные с учётной записью), хуки, MCP, команды и агентов, но
 * сохраняет вход по подписке (в отличие от --bare). Дополнительно:
 * все встроенные инструменты убраны (--tools ""), все инструменты запрещены
 * (--disallowedTools "*"), MCP — только из пустого списка, настройки
 * пользователя и проекта не загружаются, хуки и встроенные плагины выключены,
 * навыки и команды выключены, всё, что требует разрешения, отклоняется.
 */
export function claudeArgs(session: { id: string; resume: boolean }): string[] {
  return [
    '-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages',
    '--safe-mode',
    '--tools', '', '--disallowedTools', '*',
    '--strict-mcp-config', '--mcp-config', '{"mcpServers":{}}',
    '--setting-sources', '', '--settings', CLAUDE_SETTINGS,
    '--disable-slash-commands',
    '--permission-mode', 'dontAsk', '--permission-prompts', 'none',
    '--system-prompt', CLAUDE_SYSTEM_PROMPT,
    ...(session.resume ? ['--resume', session.id] : ['--session-id', session.id])
  ];
}

export interface ClaudeInit {
  tools?: unknown;
  mcp_servers?: unknown;
  permissionMode?: unknown;
  model?: unknown;
  plugins?: unknown;
}

/** Проверка события system/init: нарушения ограничений; пустой список — подтверждено. */
export function verifyInit(init: ClaudeInit): string[] {
  const problems: string[] = [];
  const tools = Array.isArray(init.tools) ? init.tools : null;
  if (!tools) problems.push('список инструментов не сообщён');
  else if (tools.length > 0) problems.push(`доступны инструменты: ${tools.slice(0, 8).join(', ')}`);
  const mcp = Array.isArray(init.mcp_servers) ? init.mcp_servers : null;
  if (!mcp) problems.push('список MCP-серверов не сообщён');
  else if (mcp.length > 0) problems.push('подключены MCP-серверы');
  if (init.permissionMode !== 'dontAsk') problems.push(`режим разрешений «${String(init.permissionMode)}», а не dontAsk`);
  if (Array.isArray(init.plugins) && init.plugins.length > 0) {
    const names = init.plugins.map((x) => (typeof x === 'object' && x && 'name' in x ? String((x as { name: unknown }).name) : String(x)));
    problems.push(`загружены плагины: ${names.slice(0, 5).join(', ')}`);
  }
  return problems;
}
