// Ограничения первого подключения Codex: только текстовый разговор.
// Ограничение задаётся поддерживаемыми настройками app-server (флаги -c для
// собственного процесса, без изменения config.toml пользователя) и затем
// проверяется через config/read и mcpServerStatus/list до начала разговора.

/** Возможности, которые дают модели инструменты или запускают процессы. Все выключаются. */
export const DISABLED_FEATURES = [
  'shell_tool', 'unified_exec', 'view_image', 'image_generation', 'browser_use', 'browser_use_external', 'computer_use',
  'multi_agent', 'multi_agent_v2', 'apps', 'plugins', 'remote_plugin', 'hooks', 'goals', 'sleep_tool', 'tool_suggest',
  'skill_search', 'skill_mcp_dependency_install', 'code_mode_host', 'memories', 'daemon_auto_start',
  'realtime_conversation', 'tool_call_mcp_elicitation'
] as const;

/** Имена MCP-серверов, которые безопасно передать в ключ настройки. */
export const MCP_NAME = /^[A-Za-z0-9_-]{1,64}$/;

export function appServerArgs(mcpToDisable: string[]): string[] {
  for (const n of mcpToDisable) if (!MCP_NAME.test(n)) throw new Error(`Недопустимое имя MCP-сервера: ${n}`);
  return [
    'app-server', '--listen', 'stdio://',
    ...DISABLED_FEATURES.flatMap((f) => ['--disable', f]),
    '-c', 'web_search="disabled"',
    '-c', 'sandbox_mode="read-only"',
    '-c', 'approval_policy="on-request"',
    // Одобрения — только клиенту (Dashboard), а не автоматическому проверяющему Codex (задача 13).
    '-c', 'approvals_reviewer="user"',
    ...mcpToDisable.flatMap((n) => ['-c', `mcp_servers.${n}.enabled=false`])
  ];
}

export interface EffectiveConfig {
  features?: Record<string, unknown> | null;
  web_search?: unknown;
  sandbox_mode?: unknown;
  approval_policy?: unknown;
  approvals_reviewer?: unknown;
  mcp_servers?: Record<string, { enabled?: unknown } | null> | null;
}

/** Имена MCP-серверов, которые после запуска остаются включёнными. */
export function enabledMcpServers(cfg: EffectiveConfig): string[] {
  return Object.entries(cfg.mcp_servers ?? {}).filter(([, v]) => v?.enabled !== false).map(([k]) => k);
}

/**
 * Проверка действующих настроек. Возвращает список нарушений; пустой список —
 * ограничения подтверждены настройками процесса.
 */
export function verifyTextOnly(cfg: EffectiveConfig, mcpTools: { name: string; tools: number }[]): string[] {
  const problems: string[] = [];
  const feats = cfg.features ?? {};
  for (const f of DISABLED_FEATURES) if (feats[f] !== false) problems.push(`возможность ${f} не выключена`);
  if (cfg.web_search !== 'disabled') problems.push('веб-поиск не выключен');
  if (cfg.sandbox_mode !== 'read-only') problems.push('песочница не «только чтение»');
  if (cfg.approvals_reviewer !== 'user') problems.push('одобрения направляются не приложению');
  for (const n of enabledMcpServers(cfg)) problems.push(`MCP-сервер ${n} включён`);
  for (const s of mcpTools) if (s.tools > 0) problems.push(`MCP-сервер ${s.name} предоставляет инструменты`);
  return problems;
}

/** Элементы разговора, означающие попытку использовать инструмент. */
export const TOOL_ITEM_TYPES = new Set([
  'commandExecution', 'fileChange', 'mcpToolCall', 'dynamicToolCall', 'webSearch', 'imageGeneration', 'imageView',
  'collabAgentToolCall', 'subAgentActivity', 'sleep'
]);

/** Короткая инструкция — только дополнение; ограничение обеспечивают настройки выше. */
export const DEVELOPER_INSTRUCTIONS =
  'Ты отвечаешь в текстовом чате приложения «Дашборд». Инструменты, файлы и команды в этом разговоре недоступны. Отвечай текстом по-русски.';
