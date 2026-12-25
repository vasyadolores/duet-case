// Тестовый заменитель `codex app-server` (JSON-RPC по stdio). Не обращается к сети
// и к моделям. Режимы — переменная FAKE_CODEX_MODE (через запятую):
//   slow             — медленный поток (для «Стопа» и переключения разговоров)
//   unauth           — account/read без учётной записи
//   apikey           — авторизация API-ключом
//   ignore-flags     — config/read не отражает отключение инструментов
//   tool-attempt     — во время ответа пытается выполнить команду
//   ignore-interrupt — не подтверждает прерывание
//   crash-on-start   — сразу завершается с ошибкой
//   grandchild       — запускает отделённый «внук»-процесс; PID пишет в FAKE_CODEX_PIDFILE
// Проверка (turn/start с outputSchema, задача 9): ответ — FAKE_CODEX_REVIEW (текст как есть, обычно JSON),
// по умолчанию — «замечаний нет». Режимы: review-slow — ответ через 25 с (дольше ожидания подтверждения остановки, для «Стопа»);
// review-fail — ход завершается ошибкой; review-ignore-interrupt — не подтверждает прерывание проверки.
// FAKE_CODEX_REPLY_FILE — текст ответа из файла (Markdown); знак ⏸ в нём — пауза потока на 3 с.
//   late-duplicate   — после подтверждённого прерывания позже присылает ещё одно
//                      turn/completed и дельту для того же (старого) ответа
//   no-turn-start-reply — не отвечает на turn/start (ответ при этом идёт)
//   never-start-events  — после turn/start не присылает событий вообще
// FAKE_CODEX_INIT_DELAY_MS — задержка ответа на initialize;
// FAKE_START_EVENTS_DELAY_MS — задержка начала событий ответа;
// FAKE_LATE_MS — через сколько прислать запоздалые события (late-duplicate).
// Журнал запросов — в FAKE_CODEX_LOG (JSON по строке), если задан.
// Выполнение (задача 13): сессия с политикой одобрений-объектом. Сценарий — FAKE_CODEX_EXEC (JSON-массив):
//   { patch: [{ path, kind: add|update|delete, content, move_path }], grantRoot, updateAfter } — элемент
//      fileChange и запрос item/fileChange/requestApproval; запись файла — только после accept (как у Codex);
//   { command: 'dir' } — запрос выполнения команды;  { autoReview: true } — одобрение в обход клиента;
//   { sleep: мс };  { onlyIf: подстрока задания } — шаг только для такого задания.
// Итоговый отчёт — FAKE_CODEX_EXEC_REPORT. Режим exec-ignore-config — config/read не отражает политику одобрений.
// Итог по схеме (задача 14.2): при outputSchema ответ — JSON { status, summary } (были записи — done, иначе
// no_changes_needed), FAKE_CODEX_EXEC_RESULT — свой. Режим code-mode-only — как настоящий Codex 0.163 с
// выключенным code-mode host: инструментов нет, файлы не меняются, итог not_done (с free-text — свободный текст).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createInterface } from 'node:readline';
import path from 'node:path';

const modes = new Set((process.env.FAKE_CODEX_MODE ?? '').split(',').filter(Boolean));
const args = process.argv.slice(2);
const log = (o) => { if (process.env.FAKE_CODEX_LOG) fs.appendFileSync(process.env.FAKE_CODEX_LOG, JSON.stringify(o) + '\n'); };
log({ start: true, pid: process.pid, args, cwd: process.cwd() });

if (modes.has('crash-on-start')) {
  process.stderr.write('fake: crash on start\n');
  process.exit(3);
}
if (modes.has('grandchild')) {
  const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 300000)'], { detached: true, stdio: 'ignore', windowsHide: true });
  if (process.env.FAKE_CODEX_PIDFILE) fs.appendFileSync(process.env.FAKE_CODEX_PIDFILE, g.pid + String.fromCharCode(10));
}

// Действующие настройки — из реально переданных аргументов.
const features = {};
for (const f of ['shell_tool', 'unified_exec', 'view_image', 'apps', 'plugins', 'multi_agent', 'browser_use', 'computer_use']) features[f] = true;
const cfg = { web_search: 'live', sandbox_mode: 'workspace-write', approval_policy: 'on-request', approvals_reviewer: null, mcp_servers: { fake_mcp: { enabled: true } } };
const GRANULAR = { granular: { sandbox_approval: true, rules: false, skill_approval: false, request_permissions: false, mcp_elicitations: false } };
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--disable') features[args[++i]] = false;
  if (args[i] === '-c') {
    const kv = args[++i];
    const k = kv.slice(0, kv.indexOf('='));
    const v = kv.slice(kv.indexOf('=') + 1);
    const val = v.replace(/^"|"$/g, '');
    if (k === 'web_search') cfg.web_search = val;
    if (k === 'sandbox_mode') cfg.sandbox_mode = val;
    if (k === 'approvals_reviewer') cfg.approvals_reviewer = val;
    if (k === 'approval_policy') cfg.approval_policy = val.startsWith('{granular=') ? (modes.has('exec-ignore-config') ? 'on-request' : GRANULAR) : val;
    const m = /^mcp_servers\.([^.]+)\.enabled$/.exec(k);
    if (m && cfg.mcp_servers[m[1]]) cfg.mcp_servers[m[1]].enabled = val === 'true';
  }
}
if (modes.has('ignore-flags')) features.shell_tool = true;

const send = (o) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...o }) + '\n');
let experimentalApi = false;
let threadN = 0, turnN = 0, reqN = 1000;
const active = new Map(); // turnId -> { threadId, timer, interrupted }
const threads = new Map(); // threadId -> { cwd, exec }
const waiting = new Map(); // id нашего запроса -> resolve(ответ клиента)
const ask = (method, params) => new Promise((resolve) => { const id = ++reqN; waiting.set(id, resolve); send({ id, method, params }); });

/** Задание выполнения: изменения файлов — только через одобрение клиента (как у Codex с песочницей «только чтение»). */
async function execTurn(threadId, turnId, text, schema) {
  const { cwd } = threads.get(threadId);
  const st = { threadId, timer: null, interrupted: false, review: false };
  active.set(turnId, st);
  send({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
  const steps = modes.has('code-mode-only') ? [] : JSON.parse(process.env.FAKE_CODEX_EXEC || '[]');
  let n = 0;
  let wrote = false;
  // Шаги выбираются по тексту самого задания, без переданного контекста разговора.
  const own = text.includes('[Конец контекста]') ? text.slice(text.lastIndexOf('[Конец контекста]') + 17) : text;
  for (const s of steps) {
    if (st.interrupted) return;
    if (s.onlyIf && !own.includes(s.onlyIf)) continue;
    if (s.sleep) await new Promise((r) => setTimeout(r, s.sleep));
    if (st.interrupted) return;
    if (s.command) {
      send({ method: 'item/started', params: { threadId, turnId, item: { type: 'commandExecution', id: `cmd-${++n}`, command: s.command } } });
      const r = await ask('item/commandExecution/requestApproval', { threadId, turnId, itemId: `cmd-${n}` });
      log({ commandDecision: r?.result?.decision });
      continue;
    }
    if (s.autoReview) {
      send({ method: 'item/autoApprovalReview/started', params: { threadId, turnId } });
      continue;
    }
    if (!s.patch) continue;
    const itemId = `patch-${++n}`;
    const abs = (p) => (path.isAbsolute(p) ? p : path.join(cwd, p));
    const changes = s.patch.map((c) => ({ path: abs(c.path), kind: c.kind === 'update' ? { type: 'update', move_path: c.move_path ?? null } : { type: c.kind }, diff: '' }));
    send({ method: 'item/started', params: { threadId, turnId, item: { type: 'fileChange', id: itemId, changes, status: 'inProgress' } } });
    const r = await ask('item/fileChange/requestApproval', { threadId, turnId, itemId, startedAtMs: Date.now(), reason: null, grantRoot: s.grantRoot ?? null });
    const decision = r?.result?.decision;
    log({ patchDecision: decision, itemId });
    if (decision === 'accept' && !st.interrupted) {
      wrote = true;
      for (const c of s.patch) {
        if (c.kind === 'delete') fs.rmSync(abs(c.path), { force: true });
        else {
          fs.mkdirSync(path.dirname(abs(c.path)), { recursive: true });
          fs.writeFileSync(abs(c.path), c.content ?? '');
        }
      }
      if (s.updateAfter) send({ method: 'item/fileChange/patchUpdated', params: { threadId, turnId, itemId, changes } });
    }
    send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'fileChange', id: itemId, changes, status: decision === 'accept' ? 'completed' : 'declined' } } });
  }
  if (st.interrupted) return;
  const free = modes.has('code-mode-only')
    ? 'Не могу изменить файлы: инструмент недоступен — code-mode host is disabled.'
    : process.env.FAKE_CODEX_EXEC_REPORT ?? 'Готово: задание выполнено Коди.';
  const result = process.env.FAKE_CODEX_EXEC_RESULT ? JSON.parse(process.env.FAKE_CODEX_EXEC_RESULT)
    : modes.has('code-mode-only') ? { status: 'not_done', summary: free }
      : { status: wrote ? 'done' : 'no_changes_needed', summary: free };
  const report = schema && !modes.has('free-text') ? JSON.stringify(result) : free;
  send({ method: 'item/started', params: { threadId, turnId, item: { type: 'agentMessage', id: `item-${turnId}`, text: '' } } });
  send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: `item-${turnId}`, delta: report } });
  send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: `item-${turnId}`, text: report } } });
  send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', error: null } } });
  active.delete(turnId);
}

function streamTurn(threadId, turnId, text, review = null) {
  const replyFile = process.env.FAKE_CODEX_REPLY_FILE;
  const words = review !== null ? [review] : replyFile
    ? fs.readFileSync(replyFile, 'utf8').split(/(?<=[ \n])/)
    : `Ответ на «${text}». ${modes.has('slow') ? 'Длинный медленный ответ. '.repeat(40) : 'Готово.'}`.split(/(?<= )/);
  let i = 0;
  const st = { threadId, timer: null, interrupted: false, review: review !== null };
  active.set(turnId, st);
  send({ method: 'turn/started', params: { threadId, turn: { id: turnId, status: 'inProgress' } } });
  send({ method: 'item/started', params: { threadId, turnId, item: { type: 'agentMessage', id: `item-${turnId}`, text: '' } } });
  if (modes.has('tool-attempt')) {
    send({ method: 'item/started', params: { threadId, turnId, item: { type: 'commandExecution', id: 'cmd-1', command: 'dir' } } });
    send({ id: ++reqN, method: 'item/commandExecution/requestApproval', params: { threadId, turnId, itemId: 'cmd-1' } });
  }
  const tick = () => {
    if (st.interrupted) return;
    if (i < words.length) {
      const w = words[i++];
      send({ method: 'item/agentMessage/delta', params: { threadId, turnId, itemId: `item-${turnId}`, delta: w.replace('⏸', '') } });
      st.timer = setTimeout(tick, w.includes('⏸') ? 3000 : modes.has('slow') ? 120 : 15);
      return;
    }
    if (review !== null && modes.has('review-fail')) {
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'failed', error: { message: 'тестовый сбой проверки' } } } });
      active.delete(turnId);
      return;
    }
    send({ method: 'item/completed', params: { threadId, turnId, item: { type: 'agentMessage', id: `item-${turnId}`, text: words.join('').replace('⏸', '') } } });
    send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed', error: null } } });
    active.delete(turnId);
  };
  st.timer = setTimeout(tick, review !== null && modes.has('review-slow') ? 25_000 : 20);
}

createInterface({ input: process.stdin }).on('line', (line) => {
  let m;
  try { m = JSON.parse(line); } catch { return; }
  if (m.method === undefined) { // ответ клиента на наш запрос
    log({ response: m });
    const w = waiting.get(m.id);
    if (w) { waiting.delete(m.id); w(m); }
    return;
  }
  log({ method: m.method, params: m.params });
  const reply = (result) => send({ id: m.id, result });
  switch (m.method) {
    case 'initialize': {
      experimentalApi = m.params?.capabilities?.experimentalApi === true;
      const r = () => reply({ userAgent: 'fake/0.0.0', codexHome: 'C:\\fake', platformFamily: 'windows', platformOs: 'windows' });
      const d = Number(process.env.FAKE_CODEX_INIT_DELAY_MS || 0);
      return d > 0 ? setTimeout(r, d) : r();
    }
    case 'initialized': return;
    case 'account/read':
      if (modes.has('unauth')) return reply({ account: null, requiresOpenaiAuth: true });
      if (modes.has('apikey')) return reply({ account: { type: 'apiKey' }, requiresOpenaiAuth: true });
      return reply({ account: { type: 'chatgpt', email: 'secret@example.com', planType: 'plus' }, requiresOpenaiAuth: true });
    case 'config/read': return reply({ config: { ...cfg, features }, origins: {}, layers: null });
    case 'mcpServerStatus/list':
      return reply({ data: Object.entries(cfg.mcp_servers).map(([name, v]) => ({ name, tools: v.enabled ? { a: {}, b: {} } : {} })), nextCursor: null });
    case 'thread/start': {
      if (m.params?.approvalPolicy?.granular && !experimentalApi) return send({ id: m.id, error: { code: -32600, message: 'askForApproval.granular requires experimentalApi capability' } });
      const id = `thread-${++threadN}`;
      threads.set(id, { cwd: m.params.cwd, exec: typeof m.params.approvalPolicy === 'object' && m.params.approvalPolicy !== null });
      return reply({ thread: { id }, model: 'fake-model', cwd: m.params.cwd, sandbox: { type: m.params.sandbox === 'read-only' ? 'readOnly' : 'workspaceWrite', networkAccess: false }, approvalPolicy: m.params.approvalPolicy, approvalsReviewer: m.params.approvalsReviewer ?? 'user' });
    }
    case 'turn/start': {
      const turnId = `turn-${process.pid}-${++turnN}`; // уникально, как у Codex: не совпадает между процессами
      if (!modes.has('no-turn-start-reply')) reply({ turn: { id: turnId, status: 'inProgress', items: [] } });
      if (modes.has('never-start-events')) return;
      const d = Number(process.env.FAKE_START_EVENTS_DELAY_MS || 0);
      const review = m.params.outputSchema
        ? process.env.FAKE_CODEX_REVIEW ?? JSON.stringify({ verdict: 'no_issues', summary: 'Замечаний нет.', findings: [], limitations: [] })
        : null;
      if (threads.get(m.params.threadId)?.exec) return void execTurn(m.params.threadId, turnId, m.params.input?.[0]?.text ?? '', !!m.params.outputSchema);
      const go = () => streamTurn(m.params.threadId, turnId, m.params.input?.[0]?.text ?? '', review);
      return d > 0 ? setTimeout(go, d) : go();
    }
    case 'turn/interrupt': {
      reply({});
      if (modes.has('ignore-interrupt')) return;
      if (modes.has('review-ignore-interrupt') && active.get(m.params.turnId)?.review) return;
      const st = active.get(m.params.turnId);
      if (st) {
        st.interrupted = true;
        clearTimeout(st.timer);
        active.delete(m.params.turnId);
        send({ method: 'turn/completed', params: { threadId: st.threadId, turn: { id: m.params.turnId, status: 'interrupted', error: null } } });
        if (modes.has('late-duplicate')) {
          const old = m.params.turnId, th = st.threadId;
          setTimeout(() => {
            send({ method: 'item/agentMessage/delta', params: { threadId: th, turnId: old, itemId: `item-${old}`, delta: 'ПОЗДНО' } });
            send({ method: 'turn/completed', params: { threadId: th, turn: { id: old, status: 'failed', error: { message: 'запоздалое событие' } } } });
          }, Number(process.env.FAKE_LATE_MS || 1500));
        }
      }
      return;
    }
    default:
      return send({ id: m.id, error: { code: -32601, message: 'fake: method not found' } });
  }
});
process.stdin.on('end', () => process.exit(0));
