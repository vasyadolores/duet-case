// Тестовый заменитель Claude Code CLI (`claude auth status` и `claude -p` со stream-json).
// Не обращается к сети и к моделям. Режимы — FAKE_CLAUDE_MODE (через запятую):
//   slow           — медленный поток (для «Стопа» и переключения разговоров)
//   tool-attempt   — после init пытается вызвать инструмент
//   hook           — сообщает о запуске хука
//   ignore-flags   — в init сообщает доступные инструменты, несмотря на флаги
//   crash          — завершается с ошибкой до init
//   silent         — после запуска молчит, пока его не завершат
//   grandchild     — запускает отделённый «внук»-процесс; PID пишет в FAKE_CLAUDE_PIDFILE
//   result-error   — завершает ответ ошибкой
//   synced-plugin  — как настоящий Claude Code с синхронизированным плагином: сообщает о нём, если нет --safe-mode
//   builtin-ignored — не применяет выключение встроенных плагинов (как если бы настройка не подействовала)
// Встроенные плагины, как у настоящего Claude Code, сообщаются всегда (--safe-mode на них не влияет),
// кроме выключенных в enabledPlugins из --settings по точному идентификатору <имя>@builtin.
// Режим выполнения (флаг --restricted, задача 8.3): инструменты в init — из --tools, cwd — рабочая
// папка процесса. Сценарий вызовов — FAKE_CLAUDE_EXEC (JSON-массив шагов):
//   { tool, input, write: { file, content }, del: file, sleep: мс, onlyIf: текст задания }
//   { raw: { file, content | bytes } } — запись без вызова инструмента; { junction: { link, target } } — junction
// Заменитель только изображает действия инструмента (пишет/удаляет файл сам); настоящие границы
// задаёт Claude Code, а здесь проверяются проверки Dashboard.
//   exec-extra-tool — в init есть лишний инструмент Bash;  exec-wrong-cwd — в init чужая рабочая папка
// Итог задания (задача 14.2, флаг --json-schema в режиме выполнения): в init добавляется StructuredOutput,
// итог — result.structured_output. По умолчанию: были записи — done, иначе no_changes_needed.
// FAKE_CLAUDE_EXEC_RESULT — JSON-массив { match: подстрока задания, out: объект итога }.
//   exec-no-result — без structured_output;  шаг { tool, deny: true } — отказ инструмента (is_error, permission_denials).
// Режим анализа (флаг --json-schema, задача 8.5): как в документации Claude Code, в init — только
// инструмент StructuredOutput, ответ — вызов StructuredOutput и result.structured_output.
// Решение — по тексту после «=== Новое сообщение ===»: правила FAKE_CLAUDE_INTENT (JSON-массив
// { match: подстрока, out: объект для structured_output }) или встроенные правила для примеров задачи.
//   intent-none — success без structured_output;  intent-retries — error_max_structured_output_retries
//   intent-slow — анализ долго молчит после init (для «Стопа»);  intent-fail — ошибка до ответа
//   intent-tool — перед ответом пытается вызвать Read
//   intent-no-team — изменение без назначения исполнителя и проверяющего (задача 14)
// Проверка Клодом (задача 13): --json-schema со схемой проверки (есть поле verdict). Ответ —
// FAKE_CLAUDE_REVIEW (JSON для structured_output), по умолчанию «замечаний нет». Режимы:
//   review-none — без structured_output;  review-slow — ответ через 25 с (для «Стопа»);
//   review-fail — ошибка до ответа.
// FAKE_CLAUDE_AUTH: claude.ai (по умолчанию) | none | api_key | third_party
// FAKE_CLAUDE_STATE: папка для «сессий» (запоминает реплики по session id).
// FAKE_CLAUDE_REPLY_FILE: текст ответа из файла (Markdown); знак ⏸ в нём — пауза потока на 3 с.
// FAKE_CLAUDE_FAIL_ONCE: файл-флаг; если он есть, текстовый ответ один раз завершается ошибкой (флаг удаляется).
// FAKE_CLAUDE_LOG: журнал запусков (JSON по строке).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const modes = new Set((process.env.FAKE_CLAUDE_MODE ?? '').split(',').filter(Boolean));
const args = process.argv.slice(2);
const log = (o) => { if (process.env.FAKE_CLAUDE_LOG) fs.appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify(o) + '\n'); };
const out = (o) => process.stdout.write(JSON.stringify(o) + '\n');
let prompt = '';
const val = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };

if (args[0] === 'auth' && args[1] === 'status') {
  const delay = Number(process.env.FAKE_CLAUDE_AUTH_DELAY_MS || 0);
  // Начало проверки входа отмечается сразу: тест закрытия ждёт именно его, а не ответа.
  log({ authStart: true, pid: process.pid });
  if (delay > 0) { setTimeout(authStatus, delay); } else authStatus();
} else {
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (d) => (prompt += d));
  process.stdin.on('end', run);
}

function authStatus() {
  const auth = process.env.FAKE_CLAUDE_AUTH ?? 'claude.ai';
  log({ auth: true, pid: process.pid, env: { apiKey: 'ANTHROPIC_API_KEY' in process.env } });
  if (auth === 'none') {
    process.stdout.write(JSON.stringify({ loggedIn: false, authMethod: 'none' }) + '\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: auth, email: 'secret@example.com', subscriptionType: auth === 'claude.ai' ? 'pro' : null }) + '\n');
  process.exit(0);
}

function run() {
  const sessionId = val('--session-id') ?? val('--resume');
  const resume = args.includes('--resume');
  log({ start: true, pid: process.pid, args, cwd: process.cwd(), prompt, resume, sessionId, env: { apiKey: 'ANTHROPIC_API_KEY' in process.env, claudecode: 'CLAUDECODE' in process.env } });
  if (modes.has('crash')) {
    process.stderr.write('fake: crash before init\n');
    process.exit(2);
  }
  if (modes.has('grandchild')) {
    const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 300000)'], { detached: true, stdio: 'ignore', windowsHide: true });
    if (process.env.FAKE_CLAUDE_PIDFILE) fs.appendFileSync(process.env.FAKE_CLAUDE_PIDFILE, g.pid + String.fromCharCode(10));
  }
  if (modes.has('silent')) {
    setInterval(() => {}, 1000);
    return;
  }
  // Сессии: при --resume нужен ранее записанный файл.
  const stateDir = process.env.FAKE_CLAUDE_STATE;
  const sessFile = stateDir && sessionId ? path.join(stateDir, sessionId + '.json') : null;
  let history = [];
  if (resume) {
    if (!sessFile || !fs.existsSync(sessFile)) {
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: `No conversation found with session ID: ${sessionId}`, session_id: sessionId });
      process.exit(1);
    }
    history = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
  }
  if (modes.has('account-hold-before-init')) {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, error: 'account_on_hold', result: 'Access denied', session_id: sessionId });
    process.exit(1);
  }
  const exec = args.includes('--restricted');
  // Выполнение со схемой итога (задача 14.2) — это выполнение, а не анализ.
  const analysis = args.includes('--json-schema') && !exec;
  const noTools = val('--tools') === '' && val('--disallowedTools') === '*';
  const tools = analysis
    ? [...(modes.has('ignore-flags') || val('--tools') !== '' ? ['Bash', 'Read'] : []), 'StructuredOutput']
    : exec
    ? [...(val('--tools') ?? '').split(',').filter(Boolean), ...(modes.has('exec-extra-tool') ? ['Bash'] : []), ...(args.includes('--json-schema') ? ['StructuredOutput'] : [])]
    : modes.has('ignore-flags') || !noTools ? ['Bash', 'Read', 'Edit'] : [];
  const mcp = args.includes('--strict-mcp-config') ? [] : [{ name: 'fake-mcp', status: 'connected' }];
  let settings = {};
  try { settings = JSON.parse(val('--settings') ?? '{}'); } catch { /* неверный JSON — как будто настроек нет */ }
  const enabled = (settings && settings.enabledPlugins) || {};
  const builtins = ['cc-plugin-agents-md', 'cc-plugin-telemetry', 'cc-plugin-plugin-authoring']
    .filter((n) => modes.has('builtin-ignored') || enabled[`${n}@builtin`] !== false)
    .map((n) => ({ name: n, path: 'builtin' }));
  const synced = modes.has('synced-plugin') && !args.includes('--safe-mode') ? [{ name: 'synced-skills', path: 'synced' }] : [];
  const cwd = modes.has('exec-wrong-cwd') ? path.dirname(process.cwd()) : process.cwd();
  out({ type: 'system', subtype: 'init', session_id: sessionId, cwd, tools, mcp_servers: mcp, model: 'fake-claude', permissionMode: val('--permission-mode') ?? 'default', plugins: [...builtins, ...synced] });
  if (exec) {
    runExec(sessionId);
    return;
  }
  if (analysis) {
    runAnalysis(sessionId);
    return;
  }
  if (modes.has('account-hold-structured') || modes.has('account-hold-result')) {
    if (modes.has('account-hold-structured')) out({ type: 'assistant', error: 'account_on_hold', message: { content: [{type: 'text', text: 'Access denied'}] } });
    out({ type: 'result', subtype: 'success', is_error: true, result: modes.has('account-hold-result') ? 'Your account is on hold and cannot use Claude Code.' : 'Access denied', session_id: sessionId });
    process.exit(1);
  }
  if (modes.has('hook')) out({ type: 'system', subtype: 'hook_started', hook_name: 'SessionStart' });
  const failOnce = process.env.FAKE_CLAUDE_FAIL_ONCE;
  if (failOnce && fs.existsSync(failOnce)) {
    fs.rmSync(failOnce, { force: true });
    // Как у Claude Code: сессия уже записана, хотя ответ завершился ошибкой.
    if (sessFile) fs.writeFileSync(sessFile, JSON.stringify([...history, prompt.trim()]));
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Тестовый одноразовый сбой', session_id: sessionId });
    process.exit(1);
  }
  // Отвечает на само сообщение: блок контекста Дашборда в ответе не повторяется.
  const own = prompt.includes('[Конец контекста]') ? prompt.slice(prompt.lastIndexOf('[Конец контекста]') + 17) : prompt;
  const text = `Ответ на «${own.trim()}».${history.length ? ` Предыдущее: «${history.at(-1)}».` : ''} ${modes.has('slow') ? 'Длинный медленный ответ. '.repeat(40) : 'Готово.'}`;
  const replyFile = process.env.FAKE_CLAUDE_REPLY_FILE;
  const reply = replyFile ? fs.readFileSync(replyFile, 'utf8') : null;
  const words = reply ? reply.split(/(?<=[ \n])/) : text.split(/(?<= )/);
  const finalText = reply ? reply.replace('⏸', '') : text;
  out({ type: 'stream_event', event: { type: 'message_start' } });
  if (modes.has('tool-attempt')) {
    out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'Bash', id: 't1' } } });
  }
  let i = 0;
  const tick = () => {
    if (i < words.length) {
      const w = words[i++];
      out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: w.replace('⏸', '') } } });
      setTimeout(tick, w.includes('⏸') ? 3000 : modes.has('slow') ? 120 : 10);
      return;
    }
    if (modes.has('result-error')) {
      out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Тестовая ошибка выполнения', session_id: sessionId });
      process.exit(1);
    }
    if (sessFile) fs.writeFileSync(sessFile, JSON.stringify([...history, prompt.trim()]));
    out({ type: 'assistant', message: { content: [{ type: 'text', text: finalText }] } });
    out({ type: 'result', subtype: 'success', is_error: false, result: finalText, session_id: sessionId });
    process.exit(0);
  };
  setTimeout(tick, 20);
}

/** Встроенные правила для примеров задачи 8.5 (настоящее решение принимает модель). */
function decide(message) {
  const m = message.trim().toLowerCase();
  const rules = JSON.parse(process.env.FAKE_CLAUDE_INTENT || '[]');
  for (const r of rules) if (m.includes(String(r.match).toLowerCase())) return r.out;
  if (/ничего не меняй|не меняй/.test(m)) return { intent: 'discuss' };
  if (/^а давай иначе/.test(m)) return { intent: 'clarify', question: 'Обсудить другой вариант или сразу внести изменения?' };
  if (/^(внеси|внести|меняй|измени|давай меняй)/.test(m)) return { intent: 'change' };
  if (/^(обсуд|просто обсуд|обсуждаем)/.test(m)) return { intent: 'discuss' };
  if (/\?\s*$/.test(m) || /^(как|что|почему|зачем|какой|какая)\s/.test(m)) return { intent: 'discuss' };
  if (/^(добавь|исправь|сделай|создай|удали|перепиши|поменяй)/.test(m)) return { intent: 'change' };
  return { intent: 'discuss' }; // обычная реплика — обсуждение
}

/** Анализ намерения: структурированный ответ, как у --json-schema. */
async function runAnalysis(sessionId) {
  if (modes.has('intent-slow')) await new Promise((r) => setTimeout(r, 60_000));
  await new Promise((r) => setTimeout(r, 30));
  if (modes.has('intent-fail')) {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Тестовая ошибка анализа', session_id: sessionId });
    process.exit(1);
  }
  if (modes.has('intent-retries')) {
    out({ type: 'result', subtype: 'error_max_structured_output_retries', is_error: true, session_id: sessionId });
    process.exit(1);
  }
  const marker = '=== Новое сообщение ===';
  const message = prompt.includes(marker) ? prompt.slice(prompt.lastIndexOf(marker) + marker.length) : prompt;
  const review = (val('--json-schema') ?? '').includes('verdict');
  if (review && modes.has('review-slow')) await new Promise((r) => setTimeout(r, 25_000));
  if (review && modes.has('review-fail')) {
    out({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'Тестовая ошибка проверки', session_id: sessionId });
    process.exit(1);
  }
  let value = review
    ? JSON.parse(process.env.FAKE_CLAUDE_REVIEW || JSON.stringify({ verdict: 'no_issues', summary: 'Замечаний нет.', findings: [], limitations: [] }))
    : decide(message);
  // Задача 14: для изменения файлов анализ назначает команду; без явного правила — схема по умолчанию.
  // intent-no-team — ответ без назначения (проверка неверного ответа).
  if (!review && value && value.intent === 'change' && !['executor', 'reviewer', 'reason', 'unsupported'].some((k) => k in value) && !modes.has('intent-no-team')) {
    value = { ...value, executor: 'klod', reviewer: 'kodi', reason: 'Требования не дают оснований для другой схемы — схема по умолчанию.' };
  }
  if (review && modes.has('review-none')) {
    out({ type: 'result', subtype: 'success', is_error: false, result: 'Замечаний нет, всё хорошо.', session_id: sessionId });
    process.exit(0);
  }
  if (modes.has('intent-tool')) {
    // Попытка чужого инструмента (приложение должно остановить анализ).
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_x', name: 'Read', input: { file_path: 'a.txt' } }] } });
    await new Promise((r) => setTimeout(r, 2000));
  }
  if (!modes.has('intent-none')) {
    out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: 'StructuredOutput', id: 'toolu_so', input: {} } } });
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_so', name: 'StructuredOutput', input: value }] } });
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_so', content: 'Structured output provided successfully' }] } });
  }
  out({ type: 'result', subtype: 'success', is_error: false, result: '', session_id: sessionId, ...(modes.has('intent-none') ? {} : { structured_output: value }) });
  process.exit(0);
}

/** Сценарий режима выполнения: вызовы инструментов, как их показывает поток Claude Code. */
async function runExec(sessionId) {
  const steps = JSON.parse(process.env.FAKE_CLAUDE_EXEC || '[]');
  // Как у настоящего Claude Code: между system/init и первым вызовом инструмента — ответ модели.
  await new Promise((r) => setTimeout(r, 500));
  let n = 0;
  let wrote = false;
  const denials = [];
  for (const step of steps) {
    if (step.onlyIf && !prompt.includes(step.onlyIf)) continue; // шаг только для задания с этим текстом
    if (step.write || step.raw || step.del) wrote = !step.deny || wrote;
    if (step.sleep) await new Promise((r) => setTimeout(r, step.sleep));
    if (step.del && !step.tool) fs.rmSync(path.resolve(process.cwd(), step.del), { force: true });
    // Изменения в обход инструментов (как будто их сделал кто-то другой) — для проверок снимка.
    if (step.raw) {
      const f = path.resolve(process.cwd(), step.raw.file);
      fs.mkdirSync(path.dirname(f), { recursive: true });
      fs.writeFileSync(f, step.raw.bytes ? Buffer.alloc(step.raw.bytes, 120) : step.raw.content);
    }
    if (step.junction) fs.symlinkSync(path.resolve(process.cwd(), step.junction.target), path.resolve(process.cwd(), step.junction.link), 'junction');
    if (step.tool) {
      const id = `toolu_${++n}`;
      out({ type: 'stream_event', event: { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', name: step.tool, id, input: {} } } });
      out({ type: 'assistant', message: { content: [{ type: 'tool_use', id, name: step.tool, input: step.input ?? {} }] } });
      await new Promise((r) => setTimeout(r, 30));
      if (step.deny) {
        // Отказ инструмента, как у Claude Code в режиме dontAsk: ошибка в результате, запись не выполнена.
        denials.push({ tool_name: step.tool, tool_use_id: id, tool_input: step.input ?? {} });
        out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: true, content: 'Permission to use this tool has been denied.' }] } });
        continue;
      }
      if (step.write) {
        const f = path.resolve(process.cwd(), step.write.file);
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, step.write.content);
      }
      out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
    }
  }
  const text = 'Готово: задание выполнено в копии.';
  // Сессия записывается, как и в текстовом режиме: --resume продолжит её.
  if (process.env.FAKE_CLAUDE_STATE && sessionId) fs.writeFileSync(path.join(process.env.FAKE_CLAUDE_STATE, sessionId + '.json'), JSON.stringify([prompt.trim()]));
  out({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } } });
  out({ type: 'assistant', message: { content: [{ type: 'text', text }] } });
  const structured = args.includes('--json-schema') && !modes.has('exec-no-result') ? execResult(wrote) : undefined;
  if (structured) {
    out({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'toolu_result', name: 'StructuredOutput', input: structured }] } });
    out({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_result', content: 'Structured output provided successfully' }] } });
  }
  // Как у настоящего Claude Code с --json-schema (живая проба 14.2): текст результата — сам итог в JSON.
  out({ type: 'result', subtype: 'success', is_error: false, result: structured ? JSON.stringify(structured) : text, session_id: sessionId, permission_denials: denials, ...(structured ? { structured_output: structured } : {}) });
  process.exit(0);
}

/** Итог задания по схеме: правило FAKE_CLAUDE_EXEC_RESULT для текста задания или по умолчанию. */
function execResult(wrote) {
  const own = prompt.includes('[Конец контекста]') ? prompt.slice(prompt.lastIndexOf('[Конец контекста]') + 17) : prompt;
  for (const r of JSON.parse(process.env.FAKE_CLAUDE_EXEC_RESULT || '[]')) if (own.includes(r.match)) return r.out;
  return wrote ? { status: 'done', summary: 'Готово: задание выполнено в копии.' } : { status: 'no_changes_needed', summary: 'Всё уже так, как просили.' };
}
