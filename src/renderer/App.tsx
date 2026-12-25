import { Fragment, useEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode } from 'react';
import type { AgentConnection, AgentId, AgentStatus, ExecSupportMap, AutopilotResult, AutopilotView, ChangeSet, ResultView, ReviewState, ReviewView, ExecutorChoice, FileChange, GitInfo, LastRunView, ProjectView, RoleScheme, Roles, RolesSource, TaskState, TaskView, WorktreeCopyView, WorktreesView } from '../shared/types';
import { ACTIVE_TASK_STATES, rolesOf, SCHEMES } from '../shared/types';
import { execReportSummary } from '../shared/execReport';
import { agentText, applyAgentEvent, hm, isActiveTurn, newConversationId, newItemId, notDelivered, type ChatItem, type Conversation } from './chat';
import { IconChev, IconClip, IconClose, IconGauge, IconMenu, IconMic, IconPlus, IconSquare, IconUp, IconWarn } from './icons';
import { MarkdownView } from './markdown';
import { RouteGuardControl } from './RouteGuardControl';
import { HistorySync } from './history';
import { applyRunEvent, isActive, type RunView } from './runs';
import { AGENT_LOOK, AgentBadge, RingsChain, RingsMark } from './visuals';

interface Mode { id: ExecutorChoice; label: string; tip: string; unavailable?: string }

// Коди и Клод выбираются по отдельности; «Вместе» пока честно недоступен.
const MODES: Mode[] = [
  { id: 'kodi', label: 'Коди', tip: 'Отвечает Коди (Codex): только текст, без инструментов' },
  { id: 'klod', label: 'Клод', tip: 'Отвечает Клод (Claude Code): только текст, без инструментов' },
  { id: 'together', label: 'Вместе', tip: 'Коди планирует и проверяет, Клод выполняет', unavailable: 'Недоступно: совместная работа Коди и Клода появится позже' }
];
const AGENT_NAME: Record<AgentId, string> = { kodi: 'Коди', klod: 'Клод' };
/** Родительный падеж: «проверка Клода», «замечания Коди». */
const AGENT_OF: Record<AgentId, string> = { kodi: 'Коди', klod: 'Клода' };
/** Команда файловых заданий (задачи 13–14): автоматически или вручную; применяется к следующему заданию. */
type Team = 'auto' | RoleScheme;
const TEAM_ITEMS: { id: Team; label: string }[] = [
  { id: 'auto', label: 'Автоматически' },
  { id: 'klod-kodi', label: 'Клод делает · Коди проверяет' },
  { id: 'kodi-klod', label: 'Коди делает · Клод проверяет' }
];
const schemeOf = (r: Roles): RoleScheme => (r.executor === 'kodi' ? 'kodi-klod' : 'klod-kodi');
const SOURCE_TEXT: Record<RolesSource, string> = {
  auto: 'назначено автоматически', manual: 'выбрано вручную', previous: 'как в прошлой попытке', default: 'по умолчанию', version: 'как у проверенной версии'
};
const AGENT_TOOL: Record<AgentId, string> = { kodi: 'Codex', klod: 'Claude Code' };

const LAMP: Record<AgentConnection, string> = {
  connected: 'ok', checking: 'warn busy', unavailable: 'bad', not_checked: 'off', not_connected: 'off'
};

export function App() {
  const [agents, setAgents] = useState<AgentStatus[]>([]);
  const [convs, setConvs] = useState<Conversation[]>([]);
  const convsRef = useRef<Conversation[]>([]);
  convsRef.current = convs;
  const [currentId, setCurrentId] = useState<string | null>(null);
  const [mode, setMode] = useState<ExecutorChoice>('kodi');
  /** Команда следующего файлового задания; идущее задание её не получает. */
  const [team, setTeam] = useState<Team>('auto');
  /** Кто может выполнять файловые задания (задача 14.2); null — ещё не известно. */
  const [execSupport, setExecSupport] = useState<ExecSupportMap | null>(null);
  const [text, setText] = useState('');
  const [runs, setRuns] = useState<Record<string, RunView>>({});
  const [pop, setPop] = useState<AgentId | 'project' | 'route' | null>(null);
  const [project, setProject] = useState<ProjectView | null>(null);
  /** Автопилот выбранного проекта (задача 11). */
  const [autopilot, setAutopilot] = useState<AutopilotView | null>(null);
  const [projectMsg, setProjectMsg] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  // «Не менять файлы» — настройка разговора; для нового разговора — черновик до первой отправки.
  const [noChangesMap, setNoChangesMap] = useState<Record<string, boolean>>({});
  const [draftNoChanges, setDraftNoChanges] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  /** «Попросить исправить»: версия, замечания к которой исправляются (по разговору). */
  const [fixMap, setFixMap] = useState<Record<string, string>>({});
  const [pickerOpen, setPickerOpen] = useState(false);
  const [sideOpen, setSideOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [stopRequested, setStopRequested] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  /** Уведомления хранилища истории и его папка (задача 12). */
  const [historyNotices, setHistoryNotices] = useState<{ notices: string[]; dir: string } | null>(null);
  const currentRef = useRef<string | null>(null);
  currentRef.current = currentId;
  const syncRef = useRef<HistorySync | null>(null);
  if (!syncRef.current) syncRef.current = new HistorySync((id) => currentRef.current === id);

  useEffect(() => {
    void window.dashboard.getAgents().then(setAgents);
    void window.dashboard.getExecSupport().then(setExecSupport, () => undefined);
    void window.dashboard.getProject().then(setProject);
    const offRun = window.dashboard.onRunEvent((ev) => setRuns((r) => applyRunEvent(r, ev)));
    const offAgent = window.dashboard.onAgentEvent((ev) => {
      if (ev.kind === 'status') setAgents((as) => as.map((a) => (a.id === ev.agent.id ? ev.agent : a)));
      else setConvs((cs) => applyAgentEvent(cs, ev));
    });
    return () => { offRun(); offAgent(); };
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2600);
    return () => clearTimeout(t);
  }, [toast]);

  useEffect(() => {
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      setPop(null); setPickerOpen(false); setSideOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  const current = convs.find((c) => c.id === currentId) ?? null;
  const activeRun = useMemo(() => Object.values(runs).find(isActive) ?? null, [runs]);
  const activeTurn = current?.items.find(isActiveTurn) ?? null;
  const projectPath = project?.selected ? project.path : null;
  const projectName = project?.selected ? project.name : 'Проект не выбран';
  // В списке — разговоры выбранной папки; разговоры других папок к ней не перепривязываются.
  const visibleConvs = convs.filter((c) => c.projectPath === projectPath);
  const anyTurn = convs.some((c) => c.items.some(isActiveTurn));
  const projectReady = !!(project?.selected && project.available);
  const projectKey = project?.selected ? project.path : null;
  // История (задача 12): разговоры выбранного проекта — без сообщений; последний открытый — сразу.
  useEffect(() => {
    if (project === null) return;
    let live = true;
    void window.dashboard.historyList().then((h) => {
      if (!live) return;
      setHistoryNotices(h.notices.length ? { notices: h.notices, dir: h.storeDir } : null);
      for (const m of h.conversations) syncRef.current!.knownMeta(m.id, m.title, m.noChanges);
      setNoChangesMap((nm) => ({ ...Object.fromEntries(h.conversations.map((m) => [m.id, m.noChanges])), ...nm }));
      setConvs((cs) => [...cs, ...h.conversations.filter((m) => !cs.some((c) => c.id === m.id))
        .map((m): Conversation => ({ id: m.id, title: m.title, items: [], projectPath: m.projectPath, loaded: false }))]);
      if (h.lastOpened && currentRef.current === null) void openConversation(h.lastOpened);
    }, () => undefined);
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectKey, project === null]);
  // Изменения разговоров — в историю (принятые сообщения, этапы, черновик потока не чаще раза в 2 с).
  useEffect(() => {
    syncRef.current!.sync(convs, (id) => noChangesMap[id] ?? false);
  }, [convs, noChangesMap]);
  /** Открыть разговор: сообщения из истории загружаются только сейчас (сверены с журналами). */
  const openConversation = async (id: string) => {
    setCurrentId(id);
    void window.dashboard.historyOpen(id);
    const c = convsRef.current.find((x) => x.id === id);
    if (c && c.loaded !== false) return;
    const h = await window.dashboard.historyLoad(id);
    if (!h) {
      setConvs((cs) => cs.map((x) => (x.id === id ? { ...x, loaded: true, notices: ['Разговор не найден в истории.'] } : x)));
      return;
    }
    const items = h.items as ChatItem[];
    syncRef.current!.markLoaded(id, items);
    setConvs((cs) => cs.map((x) => (x.id === id ? { ...x, items, loaded: true, notices: h.notices, historyFile: h.file } : x)));
  };
  useEffect(() => {
    let live = true;
    if (!projectKey) setAutopilot(null);
    else void window.dashboard.getAutopilot().then((v) => { if (live) setAutopilot(v); }, () => undefined);
    return () => { live = false; };
  }, [projectKey]);
  const changeAutopilot = async (enabled: boolean, confirmed: boolean): Promise<AutopilotResult> => {
    const r = await window.dashboard.setAutopilot(enabled, confirmed);
    if (r.ok) setAutopilot(r.view);
    else if (!r.needsConfirm) setToast(r.reason);
    return r;
  };
  const noChanges = current ? noChangesMap[current.id] ?? false : draftNoChanges;
  const setNoChanges = (v: boolean) => {
    if (current) setNoChangesMap((m) => ({ ...m, [current.id]: v }));
    else setDraftNoChanges(v);
  };
  const activeTask = current?.items.find((it): it is Extract<ChatItem, { type: 'task' }> => it.type === 'task' && ACTIVE_TASK_STATES.includes(it.view.state)) ?? null;
  const taskBusy = convs.some((c) => c.items.some((it) => it.type === 'task' && ['analyzing', 'discussing', 'preparing', 'running', 'review_preparing', 'reviewing', 'accepting', 'restoring', 'stop_unconfirmed'].includes(it.view.state)));
  const switchBlocked = taskBusy
    ? 'Идёт обработка сообщения. Дождитесь окончания или нажмите «Стоп».'
    : anyTurn
    ? 'Сейчас отвечает агент. Дождитесь ответа или остановите его — тогда можно сменить проект.'
    : activeRun ? 'Идёт проверка управления. Дождитесь её окончания или остановите её — тогда можно сменить проект.' : null;

  const openProject = () => {
    setPickerOpen(false);
    setProjectMsg(null);
    setPop(pop === 'project' ? null : 'project');
    if (pop !== 'project') void window.dashboard.getProject().then(setProject);
  };
  const chooseProject = async () => {
    setProjectMsg(null);
    setChoosing(true);
    try {
      const res = await window.dashboard.chooseProject();
      if (res.ok) {
        const changed = !res.project.selected || res.project.path !== projectPath;
        setProject(res.project);
        // Разговор без проекта получает выбранную папку — сообщение для изменений не теряется.
        // Иначе смена проекта в покое — новый разговор; прежние остаются со своей папкой.
        const bind = current && current.projectPath === null && res.project.selected ? res.project.path : null;
        if (bind) {
          setConvs((cs) => cs.map((c) => (c.id === current!.id ? { ...c, projectPath: bind } : c)));
          void window.dashboard.historySaveMeta(current!.id, { bindProject: true });
        }
        else if (changed) setCurrentId(null);
        setPop('project');
      } else if (!res.canceled) {
        setProjectMsg(res.reason);
        setPop('project');
      }
    } catch (err) {
      setProjectMsg(`Не удалось выбрать папку: ${String(err)}`);
    } finally {
      setChoosing(false);
    }
  };

  useEffect(() => {
    if (!activeRun || activeRun.state !== 'stopping') setStopRequested(false);
  }, [activeRun?.state]);

  // Разговор открывается на последних сообщениях и следует за потоком ответа.
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastLen = current ? current.items.reduce((n, it) => n + (it.type === 'agent' ? agentText(it).length : 1), 0) : 0;
  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [lastLen, currentId]);

  /** Добавить элементы в разговор; без открытого разговора — создать новый. */
  const addItems = (items: ChatItem[], title: string, convId?: string): string => {
    const id = convId ?? currentId ?? newConversationId();
    setConvs((cs) => (cs.some((c) => c.id === id)
      ? cs.map((c) => (c.id === id ? { ...c, items: [...c.items, ...items] } : c))
      : [{ id, title, items, projectPath }, ...cs]));
    setCurrentId(id);
    return id;
  };
  const patchUser = (convId: string, itemId: number, patch: Partial<Extract<ChatItem, { type: 'user' }>>) =>
    setConvs((cs) => cs.map((c) => (c.id !== convId ? c : {
      ...c, items: c.items.map((it) => (it.type === 'user' && it.id === itemId ? { ...it, ...patch } : it))
    })));

  /**
   * Сообщение из единого поля. Что делать — обсудить или изменить файлы — решает
   * главный процесс (анализ, уточнение, разрешение, подготовка, выполнение) одним
   * заданием. intent — явный выбор пользователя (кнопки), тогда анализа нет.
   * Текст остаётся в чате — для «Повторить».
   */
  const sendMessage = async (t: string, convIdArg?: string, intent?: 'discuss' | 'change', fixOf?: string, prevRoles?: Roles, refusal?: string) => {
    if (submitting) return;
    setSubmitting(true);
    const itemId = newItemId();
    const isNew = !convIdArg && !currentId;
    const noCh = convIdArg ? noChangesMap[convIdArg] ?? false : noChanges;
    const convId = addItems([{ type: 'user', id: itemId, text: t, mode, at: hm(), delivery: 'pending' }], t.length > 48 ? t.slice(0, 47) + '…' : t, convIdArg);
    if (isNew) {
      setNoChangesMap((m) => ({ ...m, [convId]: draftNoChanges }));
      setDraftNoChanges(false);
    }
    try {
      // Ручная команда важнее ролей прошлой попытки; без них — «автоматически» (задача 14).
      const teamOpts = team !== 'auto' ? { scheme: team } : prevRoles ? { scheme: schemeOf(prevRoles), schemeFrom: 'previous' as const } : { autoTeam: true };
      const res = await window.dashboard.submitMessage(convId, t, { noChanges: noCh, discussWith: mode === 'kodi' ? 'kodi' : 'klod', ...teamOpts, ...(intent ? { intent } : {}), ...(fixOf ? { fixOf } : {}), ...(refusal ? { refusal } : {}) });
      if (res.ok) {
        if (fixOf) setFixMap((m) => {
          const n = { ...m };
          delete n[convId];
          return n;
        });
        patchUser(convId, itemId, { delivery: 'sent', taskId: res.taskId });
        const first = intent === 'change' ? 'preparing' : intent === 'discuss' || noCh ? 'discussing' : 'analyzing';
        // Событие задания могло прийти раньше ответа — тогда у карточки ещё нет текста для «Повторить».
        setConvs((cs) => cs.map((c) => (c.id !== convId ? c : c.items.some((it) => it.type === 'task' && it.taskId === res.taskId)
          ? { ...c, items: c.items.map((it) => (it.type === 'task' && it.taskId === res.taskId && !it.text ? { ...it, text: t } : it)) } : {
          ...c, items: [...c.items, { type: 'task', id: newItemId(), taskId: res.taskId, text: t, at: hm(), view: {
            taskId: res.taskId, conversationId: convId, state: first, message: null, turnKey: null, consent: null,
            intent: intent ?? null, question: null, choices: false, requests: 0
          } }]
        })));
      } else {
        patchUser(convId, itemId, { delivery: 'refused', note: res.reason });
      }
    } catch (err) {
      patchUser(convId, itemId, { delivery: 'refused', note: String(err) });
    } finally {
      setSubmitting(false);
    }
  };
  const respondClarification = (taskId: string, choice: 'discuss' | 'change') => {
    window.dashboard.respondClarification(taskId, choice, noChanges).then((r) => { if (!r.ok) setToast(r.reason); }, (err: unknown) => setToast(String(err)));
  };
  /** Приёмка (задача 10): результат, перенос по подтверждению, восстановление. */
  const getResult = (versionId: string): Promise<ResultView | null> => (current ? window.dashboard.getResult(current.id, versionId) : Promise.resolve(null));
  const acceptVersion = (versionId: string) => {
    if (!current) return;
    window.dashboard.acceptVersion(current.id, versionId).then((r) => { if (!r.ok) setToast(r.reason); }, (err: unknown) => setToast(String(err)));
  };
  const restoreAcceptance = (versionId: string) => {
    if (!current) return;
    window.dashboard.restoreAcceptance(current.id, versionId).then((r) => { if (!r.ok) setToast(r.reason); }, (err: unknown) => setToast(String(err)));
  };
  /** Явный повтор проверки Коди: та же версия, без повторного выполнения. */
  const retryReview = (versionId: string) => {
    if (!current) return;
    window.dashboard.retryReview(current.id, versionId).then((r) => { if (!r.ok) setToast(r.reason); }, (err: unknown) => setToast(String(err)));
  };
  /**
   * «Попросить исправить»: просьба — в поле ввода, связь с версией — отдельно. Отправляет
   * пользователь; приложение добавит исходные требования и замечания (они не заменяются просьбой).
   */
  const askFix = (draft: string, versionId: string) => {
    if (!current) return;
    setFixMap((m) => ({ ...m, [current.id]: versionId }));
    setText(draft);
    setTimeout(() => document.getElementById('msg')?.focus(), 0);
  };
  const fixOf = current ? fixMap[current.id] ?? null : null;
  const cancelFix = () => {
    if (!current) return;
    setFixMap((m) => {
      const n = { ...m };
      delete n[current.id];
      return n;
    });
  };
  const respondConsent = (taskId: string, accept: boolean) => {
    window.dashboard.respondTaskConsent(taskId, accept).then((r) => { if (!r.ok) setToast(r.reason); }, (err: unknown) => setToast(String(err)));
  };

  const send = async () => {
    const t = text.trim();
    if (!t) return;
    setText('');
    // Исправление замечаний — явное изменение, связанное с проверенной версией.
    await sendMessage(t, undefined, fixOf ? 'change' : undefined, fixOf ?? undefined);
  };

  const startCheck = async () => {
    setStarting(true);
    try {
      const res = await window.dashboard.startControlCheck();
      if (res.ok) addItems([{ type: 'check', id: newItemId(), runId: res.runId, at: hm() }], 'Проверка управления');
      else addItems([{ type: 'error', id: newItemId(), text: res.reason }], 'Проверка управления');
    } catch (err) {
      addItems([{ type: 'error', id: newItemId(), text: `Не удалось начать проверку: ${String(err)}` }], 'Проверка управления');
    } finally {
      setStarting(false);
    }
  };

  const stopRun = (runId: string) => {
    setStopRequested(true);
    window.dashboard.stopRun(runId).catch((err: unknown) => {
      setStopRequested(false);
      addItems([{ type: 'error', id: newItemId(), text: `Команда «Стоп» не принята: ${String(err)}` }], 'Проверка управления');
    });
  };
  const stopTurn = (convId: string) => {
    window.dashboard.stopAgentTurn(convId).catch((err: unknown) => setToast(`Команда «Стоп» не принята: ${String(err)}`));
  };
  // «Стоп» в поле ввода: задача по проекту или ответ агента в открытом разговоре, иначе техническая проверка.
  const onStop = () => {
    if ((activeTask || activeTurn) && current) stopTurn(current.id);
    else if (activeRun) stopRun(activeRun.runId);
  };
  const stopping = activeTurn ? activeTurn.state === 'stopping' : stopRequested || activeRun?.state === 'stopping';

  const composer = (
    <Composer
      text={text}
      setText={setText}
      mode={mode}
      setMode={setMode}
      team={team}
      setTeam={setTeam}
      execSupport={execSupport}
      pickerOpen={pickerOpen}
      setPickerOpen={(v) => { setPop(null); setPickerOpen(v); }}
      onSend={() => void send()}
      // Пока ждёт уточнение, поле ввода принимает ответ; отменить — кнопкой на карточке.
      canStop={!!activeTurn || !!activeRun || (!!activeTask && activeTask.view.state !== 'awaiting_clarification')}
      stopping={!!stopping}
      onStop={onStop}
      onUnavailable={setToast}
      noChanges={noChanges}
      setNoChanges={setNoChanges}
      busy={submitting}
      fixOf={fixOf}
      onCancelFix={cancelFix}
    />
  );

  const popAgent = pop && pop !== 'project' ? agents.find((a) => a.id === pop) : undefined;

  return (
    <div className={'app' + (sideOpen ? ' side-open' : '')} onClick={() => { setPop(null); setPickerOpen(false); }}>
      <aside className="side" aria-label="Навигация">
        <div className="brand"><RingsMark />Дашборд</div>
        <nav className="nav">
          <button type="button" className={'nb' + (currentId === null ? ' on' : '')} data-testid="new-conversation"
            onClick={() => { setCurrentId(null); setSideOpen(false); }}>
            <IconPlus /><span>Новый разговор</span>
          </button>
        </nav>
        <nav className="nav" aria-label="Проекты">
          <div className="nav-l">Проект</div>
          {project?.selected ? (
            <button type="button" className="nb on" aria-current="true" data-testid="project-button" data-available={project.available}
              aria-expanded={pop === 'project'} title={project.path}
              onClick={(e) => { e.stopPropagation(); openProject(); setSideOpen(false); }}>
              <span className="tx">{project.name}</span>
              {autopilot?.enabled && <span className="ap-badge" data-testid="autopilot-badge" title="После проверки без замечаний изменения переносятся в основную папку автоматически (без коммита)">Автопилот</span>}
              {!project.available && <span className="proj-warn" aria-label="папка недоступна"><IconWarn /></span>}
            </button>
          ) : (
            <button type="button" className="nb" data-testid="project-choose" disabled={choosing || project === null || switchBlocked !== null}
              title={switchBlocked ?? 'Выбрать существующую папку проекта'}
              onClick={(e) => { e.stopPropagation(); void chooseProject(); }}>
              <IconPlus /><span>Выбрать папку проекта</span>
            </button>
          )}
          {project && !project.selected && (projectMsg ?? project.notice) && (
            <div className="nav-empty" role="status" data-testid="project-side-note">{projectMsg ?? project.notice}</div>
          )}
        </nav>
        <nav className="nav" aria-label="Разговоры">
          <div className="nav-l">Разговоры</div>
          {visibleConvs.length === 0 && <div className="nav-empty">Пока нет разговоров</div>}
          {visibleConvs.map((c) => (
            <button key={c.id} type="button" className={'nb' + (c.id === currentId ? ' on' : '')} data-conv-id={c.id}
              onClick={() => { void openConversation(c.id); setSideOpen(false); }}>
              <span className="tx">{c.title}</span>
              {c.items.some(isActiveTurn) && <span className="pulse sm" aria-label="идёт ответ" />}
            </button>
          ))}
          {historyNotices && (
            <details className="history-note" data-testid="history-notice">
              <summary>Часть истории не прочитана</summary>
              {historyNotices.notices.map((n, i) => <p key={i}>{n}</p>)}
              <p>Хранилище: <span className="path">{historyNotices.dir}</span></p>
            </details>
          )}
        </nav>
      </aside>
      <button type="button" className="scrim" aria-label="Скрыть меню" onClick={() => setSideOpen(false)} />

      <div className="main">
        <header className="top">
          <button type="button" className="ib menu-btn" aria-label="Показать меню" onClick={(e) => { e.stopPropagation(); setSideOpen(true); }}>
            <IconMenu />
          </button>
          <div className="crumb">
            <span className="d" data-testid="crumb-project">{current ? (current.projectPath ? folderOf(current.projectPath) : 'Проект не выбран') : projectName}</span>
            {current && (<><span className="d sep" aria-hidden="true">/</span><span className="c">{current.title}</span></>)}
          </div>
          <div className="roster" aria-label="Участники">
            {agents.map((a) => (
              <button key={a.id} type="button" className="who" data-testid={`agent-${a.id}`} data-connection={a.connection}
                aria-expanded={pop === a.id} aria-label={`${a.name}: ${a.label}`}
                onClick={(e) => { e.stopPropagation(); setPickerOpen(false); setPop(pop === a.id ? null : a.id); }}>
                <AgentBadge id={a.id} size={20} />
                <span className="nm">{a.name}</span>
                <span className={'lamp ' + LAMP[a.connection]} aria-hidden="true" />
                <span className="sr">{a.label}</span>
              </button>
            ))}
          </div>
          <RouteGuardControl open={pop === 'route'} onToggle={() => {
            setPickerOpen(false);
            setPop(pop === 'route' ? null : 'route');
          }} />
          <button type="button" className="btn gh sm check-btn" data-testid="control-check"
            disabled={starting || activeRun !== null || taskBusy}
            title="Технический тест управления процессами. Не задание агенту."
            onClick={(e) => { e.stopPropagation(); void startCheck(); }}>
            <IconGauge /><span className="lbl">Проверить управление</span>
          </button>
        </header>
        {pop === 'project' && project && <ProjectPop project={project} message={projectMsg} blocked={switchBlocked} choosing={choosing} autopilot={autopilot} onAutopilot={changeAutopilot}
          onChoose={() => void chooseProject()} onRefresh={() => { setProjectMsg(null); void window.dashboard.getProject().then(setProject); }}
          onClose={() => setPop(null)} />}
        {popAgent && <AgentPop agent={popAgent} onClose={() => setPop(null)}
          onCheck={() => { window.dashboard.checkAgent(popAgent.id).catch((err: unknown) => setToast(String(err))); }} />}

        {current === null ? (
          <section className="start" aria-label="Новый разговор">
            <RingsMark width={64} />
            <h1>С чего начнём?</h1>
            {!project?.selected && project !== null && (
              <div className="start-hint" data-testid="start-hint">
                <span>Чтобы агенты могли менять файлы, выберите папку проекта. Без проекта можно обсуждать.</span>
                <button type="button" className="btn gh sm" data-testid="start-choose-project" disabled={choosing || switchBlocked !== null}
                  onClick={(e) => { e.stopPropagation(); void chooseProject(); }}>Выбрать папку проекта</button>
              </div>
            )}
            <div className="start-box">{composer}</div>
          </section>
        ) : (
          <>
            <div className="scroll" ref={scrollRef}>
              <div className="log" role="log" aria-live="polite" data-conv-id={current.id}>
                {current.notices && current.notices.length > 0 && (
                  <details className="history-note" data-testid="conv-notice">
                    <summary>История разговора прочитана не полностью</summary>
                    {current.notices.map((n, i) => <p key={i}>{n}</p>)}
                    {current.historyFile && <p>Файл: <span className="path">{current.historyFile}</span></p>}
                  </details>
                )}
                {current.items.map((it) => (
                  <ChatEntry key={it.id} item={it} items={current.items} runs={runs} onStopRun={stopRun} onStopTurn={() => stopTurn(current.id)} stopping={stopRequested}
                    onConsent={respondConsent} onClarify={respondClarification} onReviewRetry={retryReview} onAskFix={askFix} onGetResult={getResult} onAccept={acceptVersion} onRestore={restoreAcceptance}
                    onRetry={(t, intent, roles, refusal) => void sendMessage(t, current.id, intent ?? undefined, undefined, roles, refusal)}
                    onChooseProject={() => void chooseProject()} projectReady={projectReady}
                    retryDisabled={submitting || activeTask !== null} noChanges={noChanges} />
                ))}
              </div>
            </div>
            <LiveLine run={activeRun} turn={activeTurn} />
            <div className="compose">{composer}</div>
          </>
        )}
      </div>
      {toast && <div className="toast" role="status">{toast}</div>}
    </div>
  );
}

/** Название папки по пути (как в главном процессе; для корня диска — сам путь). */
function folderOf(p: string): string {
  const parts = p.split(/[\\/]/).filter(Boolean);
  return parts.length > 1 ? parts[parts.length - 1]! : p;
}

function gitLines(git: GitInfo): { git: string; branch: string; changes: string } {
  if (git.state !== 'repo') return { git: git.message, branch: '—', changes: '—' };
  const branch = git.branch !== null
    ? (git.unborn ? `${git.branch} (коммитов ещё нет)` : git.branch)
    : `Отсоединённый HEAD (detached): не на ветке, коммит ${git.detachedAt}`;
  return {
    git: 'Git-репозиторий',
    branch,
    // Если что-то не проверено (например, файлы с фильтрами Git), «чисто» не показывается.
    changes: git.unverified
      ? (git.changes === 0 ? `Не определено: ${git.unverified}.` : `Есть незакоммиченные изменения (${git.changes}); ${git.unverified}.`)
      : git.changes === 0 ? 'Нет незакоммиченных изменений' : `Есть незакоммиченные изменения (${git.changes})`
  };
}

const ROLE_TEXT: Record<WorktreeCopyView['role'], string> = { execution: 'Выполнение — для исполнителя', review: 'Проверка — снимок для проверяющего' };
const COPY_STATE: Record<WorktreeCopyView['state'], string> = {
  ok: 'создана', not_created: 'не создана', branch_only: 'есть только ветка', missing: 'нет папки',
  not_registered: 'папка не связана с репозиторием', wrong_branch: 'другая ветка', error: 'не проверена'
};

const RUN_TEXT: Record<LastRunView['state'], string> = {
  running: 'идёт', completed: 'завершено', failed: 'завершено с ошибкой', stopped: 'остановлено', interrupted: 'прервано'
};

/** Сведения о рабочих копиях. Готовить и включать их вручную не нужно: это делает задача по проекту. */
function Worktrees({ wt }: { wt: WorktreesView }) {
  if (wt.kind === 'unavailable') {
    return <p className="pop-note" data-testid="worktrees-reason">Задачи по проекту пока невозможны: {wt.reason}</p>;
  }
  if (wt.kind === 'ready_to_prepare') {
    return <p className="pop-note" data-testid="worktrees-none">Рабочих копий ещё нет. Они будут созданы автоматически при первой задаче по проекту — от коммита {wt.baseCommit.slice(0, 7)}.</p>;
  }
  return (
    <>
      <dl className="kv wt" data-testid="worktrees-pair" data-complete={wt.complete}>
        <dt>Исходный коммит</dt><dd data-testid="worktrees-base">{wt.baseCommit.slice(0, 7)} ({wt.baseBranch})</dd>
        {wt.copies.map((c) => (
          <Fragment key={c.role}>
            <dt>{ROLE_TEXT[c.role]}</dt>
            <dd data-testid={`wt-${c.role}`} data-state={c.state}>
              <span className="path" data-testid={`wt-path-${c.role}`}>{c.path}</span>
              <span className="sub-l">Ветка {c.branch} · {COPY_STATE[c.state]}. {c.detail}</span>
            </dd>
          </Fragment>
        ))}
      </dl>
      {wt.note && <p className="pop-note warn" data-testid="worktrees-note">{wt.note}{wt.canContinue ? ' Следующая задача по проекту продолжит подготовку.' : ''}</p>}
      {wt.continueBlocked && <p className="pop-note" data-testid="worktrees-blocked">{wt.continueBlocked}</p>}
      {wt.lastRun && (
        <p className="pop-note" data-testid="exec-last-run" data-state={wt.lastRun.state}>
          Последнее задание: {RUN_TEXT[wt.lastRun.state]}{wt.lastRun.changes !== null ? `, изменено файлов: ${wt.lastRun.changes}` : ''}.{wt.lastRun.note ? ` ${wt.lastRun.note}` : ''}
        </p>
      )}
      <p className="pop-note dim">Это отдельные папки Git, а не изоляция файлов: любая программа может их изменить. Задачи по проекту исполнитель выполняет только в копии execution.</p>
    </>
  );
}

/** Автопилот проекта: включение с одним подтверждением, выключение — сразу. */
function AutopilotSection({ view, onChange }: { view: AutopilotView; onChange: (enabled: boolean, confirmed: boolean) => Promise<AutopilotResult> }) {
  const [confirming, setConfirming] = useState(false);
  const toggle = async () => {
    const r = await onChange(!view.enabled, false);
    if (!r.ok && r.needsConfirm) setConfirming(true);
  };
  return (
    <section className="pop-sec" aria-label="Автопилот" data-testid="autopilot-section">
      <h4>Автопилот</h4>
      <p className="ap-state" data-testid="autopilot-state">{view.enabled ? 'Включён: после проверки без замечаний изменения задания переносятся в основную папку автоматически.' : 'Выключен: перенос — после просмотра результата и «Принять».'}</p>
      {view.problem && <p className="pop-note warn" data-testid="autopilot-problem">{view.problem}</p>}
      {confirming ? (
        <div className="rv-confirm" data-testid="autopilot-confirm" role="dialog" aria-label="Включение автопилота">
          <p><b>Включить автопилот для «{view.project}»?</b></p>
          <p>После проверки без замечаний (Коди или Клода — по схеме задания) Dashboard будет сам переносить изменения каждого нового задания в рабочие файлы основной папки. Коммиты, индекс и публикация не выполняются; команды и тесты не запускаются.</p>
          <p className="fine">Разрешение действует только для этого проекта и этих прав и только для новых заданий. При замечаниях, конфликте или посторонних изменениях перенос останавливается с причиной.</p>
          <div className="pop-acts">
            <button type="button" className="btn pri sm" data-testid="autopilot-confirm-yes" onClick={() => { setConfirming(false); void onChange(true, true); }}>Включить автопилот</button>
            <button type="button" className="btn gh sm" data-testid="autopilot-confirm-no" onClick={() => setConfirming(false)}>Отмена</button>
          </div>
        </div>
      ) : (
        <div className="pop-acts">
          <button type="button" className="btn gh sm" data-testid="autopilot-toggle" disabled={!!view.problem && !view.enabled} onClick={() => void toggle()}>
            {view.enabled ? 'Выключить автопилот' : 'Включить автопилот'}
          </button>
        </div>
      )}
    </section>
  );
}

function ProjectPop({ project, message, blocked, choosing, autopilot, onAutopilot, onChoose, onRefresh, onClose }: {
  project: ProjectView; message: string | null; blocked: string | null; choosing: boolean;
  autopilot: AutopilotView | null; onAutopilot: (enabled: boolean, confirmed: boolean) => Promise<AutopilotResult>;
  onChoose: () => void; onRefresh: () => void; onClose: () => void;
}) {
  const lines = project.selected && project.available ? gitLines(project.git) : null;
  const top = project.selected && project.available && project.git.state === 'repo' && project.git.toplevel.replace(/\//g, '\\').toLowerCase() !== project.path.toLowerCase()
    ? project.git.toplevel.replace(/\//g, '\\') : null;
  return (
    <div className="pop" role="dialog" aria-label="Проект: подробности" data-testid="project-pop" onClick={(e) => e.stopPropagation()}>
      <h3>
        <span>{project.selected ? project.name : 'Проект не выбран'}</span>
        <button type="button" className="ib x" aria-label="Закрыть" onClick={onClose}><IconClose w={14} /></button>
      </h3>
      {project.selected && (
        <dl className="kv">
          <dt>Папка</dt><dd className="path" data-testid="project-path">{project.path}</dd>
          {project.available ? (
            <>
              <dt>Git</dt><dd data-testid="project-git">{lines!.git}{top && <span className="sub-l">Корень репозитория: {top}</span>}</dd>
              <dt>Ветка</dt><dd data-testid="project-branch">{lines!.branch}</dd>
              <dt>Изменения</dt><dd data-testid="project-changes">{lines!.changes}</dd>
            </>
          ) : (
            <><dt>Состояние</dt><dd data-testid="project-unavailable"><span className="lamp inl bad" aria-hidden="true" />{project.reason} Выберите другую папку или верните эту на место.</dd></>
          )}
        </dl>
      )}
      {project.selected && project.available && project.worktrees && (
        <section className="pop-sec" aria-label="Рабочие копии">
          <h4>Рабочие копии</h4>
          <Worktrees wt={project.worktrees} />
        </section>
      )}
      {project.selected && project.available && autopilot && <AutopilotSection view={autopilot} onChange={onAutopilot} />}
      {project.notice && <p className="pop-note" data-testid="project-notice">{project.notice}</p>}
      {message && <p className="pop-note warn" role="alert" data-testid="project-message">{message}</p>}
      {blocked && <p className="pop-note" data-testid="project-blocked">{blocked}</p>}
      <div className="pop-acts">
        <button type="button" className="btn gh sm" data-testid="project-choose-other" disabled={choosing || blocked !== null} onClick={onChoose}>
          {project.selected ? 'Выбрать другую папку' : 'Выбрать папку'}
        </button>
        {project.selected && <button type="button" className="btn gh sm" data-testid="project-refresh" onClick={onRefresh}>Обновить</button>}
      </div>
      <p className="fine">Агенты в этой папке не работают. Dashboard меняет в репозитории только одно — при подготовке рабочих копий добавляет две ветки и служебные записи worktree. Выбор хранится в настройках приложения на этом компьютере.</p>
    </div>
  );
}

function AgentPop({ agent, onClose, onCheck }: { agent: AgentStatus; onClose: () => void; onCheck: () => void }) {
  return (
    <div className="pop" role="dialog" aria-label={`${agent.name}: подробности`} onClick={(e) => e.stopPropagation()}>
      <h3>
        <AgentBadge id={agent.id} size={24} />
        <span style={{ color: AGENT_LOOK[agent.id].color }}>{agent.name}</span>
        <button type="button" className="ib x" aria-label="Закрыть" onClick={onClose}><IconClose w={14} /></button>
      </h3>
      <dl className="kv">
        <dt>Роль</dt><dd>{agent.role}</dd>
        <dt>Модель</dt><dd>{agent.model ?? (agent.checkable ? `по умолчанию ${AGENT_TOOL[agent.id]}` : 'выбирается после подключения')}</dd>
        <dt>Подключение</dt><dd data-testid="agent-connection"><span className={'lamp inl ' + LAMP[agent.connection]} aria-hidden="true" />{agent.label}</dd>
        {agent.detail && (<><dt>Доступ</dt><dd>{agent.detail}</dd></>)}
        <dt>Пояснение</dt><dd data-testid="agent-reason">{agent.reason}</dd>
        <dt>Проверка</dt><dd>{agent.checkedAt ?? 'ещё не выполнялась'}</dd>
      </dl>
      {agent.checkable && (
        <button type="button" className="btn gh sm pop-act" data-testid="agent-check" disabled={agent.connection === 'checking'} onClick={onCheck}>
          {agent.connection === 'checking' ? 'Проверяется…' : 'Проверить подключение'}
        </button>
      )}
      <p className="fine">Зелёный — подключение и ограничения подтверждены, а не гарантия безопасности. Серый — не подключён или не проверялся.</p>
    </div>
  );
}

interface ComposerProps {
  text: string;
  setText: (t: string) => void;
  mode: ExecutorChoice;
  setMode: (m: ExecutorChoice) => void;
  /** Команда файловых заданий (задачи 13–14). */
  team: Team;
  setTeam: (t: Team) => void;
  execSupport: ExecSupportMap | null;
  pickerOpen: boolean;
  setPickerOpen: (v: boolean) => void;
  onSend: () => void;
  canStop: boolean;
  stopping: boolean;
  onStop: () => void;
  onUnavailable: (msg: string) => void;
  /** «Не менять файлы» для этого разговора. */
  noChanges: boolean;
  setNoChanges: (v: boolean) => void;
  /** Сообщение отправляется — повторная отправка недоступна. */
  busy: boolean;
  /** Сообщение будет исправлением замечаний этой версии. */
  fixOf: string | null;
  onCancelFix: () => void;
}

function ModeIcon({ id }: { id: ExecutorChoice }) {
  return id === 'together' ? <RingsChain ids={['kodi', 'klod']} /> : <AgentBadge id={id} size={18} />;
}

function Composer({ text, setText, mode, setMode, team, setTeam, execSupport, pickerOpen, setPickerOpen, onSend, canStop, stopping, onStop, onUnavailable, noChanges, setNoChanges, busy, fixOf, onCancelFix }: ComposerProps) {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [aboutOpen, setAboutOpen] = useState(false);
  const teamLabel = TEAM_ITEMS.find((x) => x.id === team)!.label;
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = Math.min(el.scrollHeight, 180) + 'px';
  }, [text]);

  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (!canStop && !busy) onSend();
    }
  };
  const current = MODES.find((m) => m.id === mode)!;

  return (
    <div className="box" onClick={(e) => e.stopPropagation()}>
      {fixOf && (
        <div className="fixchip" data-testid="fix-chip" title={`Версия ${fixOf}`}>
          <span>Исправление замечаний проверки · исходные требования сохраняются</span>
          <button type="button" className="fixchip-x" data-testid="fix-cancel" aria-label="Не связывать с замечаниями" onClick={onCancelFix}>×</button>
        </div>
      )}
      {noChanges && (
        <div className="nochg" data-testid="no-changes-badge" title="В этом разговоре никакой ответ не запускает изменение файлов">Не менять файлы</div>
      )}
      <label className="sr" htmlFor="msg">Сообщение</label>
      <textarea id="msg" ref={ref} rows={1} placeholder="Напишите сообщение…" value={text}
        onChange={(e) => setText(e.target.value)} onKeyDown={onKey} />
      <div className="cbar">
        <button type="button" className="ib na" aria-disabled="true" aria-label="Прикрепить файлы — не подключено"
          title="Вложения в этой версии не подключены" onClick={() => onUnavailable('Вложения в этой версии не подключены')}>
          <IconClip />
        </button>
        <button type="button" className="ib na" aria-disabled="true" aria-label="Диктовка — не подключена"
          title="Диктовка в этой версии не подключена" onClick={() => onUnavailable('Диктовка в этой версии не подключена')}>
          <IconMic />
        </button>
        <button type="button" className="pick" id="pick" aria-haspopup="menu" aria-expanded={pickerOpen}
          title="Кто отвечает в обсуждении"
          aria-label={`Кто отвечает в обсуждении: ${current.label}`} onClick={() => { setSettingsOpen(false); setPickerOpen(!pickerOpen); }}>
          <ModeIcon id={mode} /><span>{current.label}</span><IconChev />
        </button>
        <button type="button" className="ib more" data-testid="conv-settings" aria-haspopup="menu" aria-expanded={settingsOpen}
          aria-label="Настройки разговора" title="Настройки разговора" onClick={() => { setPickerOpen(false); setAboutOpen(false); setSettingsOpen(!settingsOpen); }}>⋯</button>
        {team !== 'auto' && (
          <button type="button" className="pick-scheme" data-testid="team-badge" title="Команда выбрана вручную — для следующего задания"
            onClick={() => { setPickerOpen(false); setSettingsOpen(true); }}>{teamLabel}</button>
        )}
        <div className="right">
          {canStop ? (
            <button type="button" className={'stop' + (stopping ? ' waiting' : '')} disabled={stopping} data-testid="stop-button"
              aria-label={stopping ? 'Ждём подтверждения остановки' : 'Стоп'} title={stopping ? 'Ждём подтверждения остановки' : 'Стоп'} onClick={onStop}>
              <IconSquare w={10} />
            </button>
          ) : (
            <button type="button" className="send" data-testid="send-button" aria-label="Отправить" title="Отправить"
              disabled={!text.trim() || busy} onClick={onSend}>
              <IconUp />
            </button>
          )}
        </div>
      </div>
      {settingsOpen && (
        <div className="menu settings" role="menu" aria-label="Настройки разговора">
          <label className="mi chk">
            <input type="checkbox" data-testid="no-changes-toggle" checked={noChanges} onChange={(e) => setNoChanges(e.target.checked)} />
            <span className="t">Не менять файлы<small>Только обсуждение</small></span>
          </label>
          <details className="mi-more" data-testid="team-settings">
            <summary data-testid="team-summary">Команда: {team === 'auto' ? 'автоматически' : teamLabel}</summary>
            <div role="group" aria-label="Команда файловых заданий">
              {TEAM_ITEMS.map((x) => {
                // Ручная схема с исполнителем, который сейчас не может выполнять, недоступна (задача 14.2).
                const ex = x.id === 'auto' ? null : SCHEMES[x.id].executor;
                const s = ex && execSupport ? execSupport[ex] : null;
                const off = !!s && s.state !== 'supported';
                return (
                  <button key={x.id} type="button" className="mi" role="menuitemradio" aria-checked={team === x.id} data-testid={`team-${x.id}`}
                    aria-disabled={off ? 'true' : undefined} title={off ? `${AGENT_NAME[ex!]} сейчас не может выполнять: ${s!.reason ?? ''}` : undefined}
                    onClick={() => { if (!off) setTeam(x.id); }}>
                    <span className="t">{x.label}{off && <small data-testid={`team-${x.id}-why`}>{s!.state === 'unknown' ? 'Не удалось проверить' : 'Сейчас недоступно'}</small>}</span>
                    <span className="ck" aria-hidden="true">✓</span>
                  </button>
                );
              })}
              <p className="fine">Для следующего задания; идущее не меняется.</p>
            </div>
          </details>
          <button type="button" className="mi" data-testid="about-open" onClick={() => setAboutOpen(!aboutOpen)} aria-expanded={aboutOpen}>
            <span className="t">О приложении</span>
          </button>
          {aboutOpen && (
            <div className="about" data-testid="about">
              <p>Коди — Codex, Клод — Claude Code; оба работают через ваши подписки, Дашборд вход не выполняет.</p>
              <p>Разговоры и журналы хранятся только на этом компьютере. После перезапуска ничего не отправляется само.</p>
              <p>Сообщение без «Не менять файлы» сначала разбирает Клод: обсудить или изменить файлы и кому выполнять. Это отдельный запрос к модели.</p>
            </div>
          )}
        </div>
      )}
      {pickerOpen && (
        <div className="menu" role="menu" aria-label="Кто выполняет">
          {MODES.map((m) => (
            <button key={m.id} type="button" className="mi" role="menuitemradio" aria-checked={mode === m.id}
              aria-disabled={m.unavailable ? 'true' : undefined} title={m.unavailable ?? m.tip}
              onClick={() => { if (m.unavailable) { onUnavailable(m.unavailable); return; } setMode(m.id); setPickerOpen(false); }}>
              <ModeIcon id={m.id} />
              <span className="t">{m.label}{m.unavailable && <small>{m.unavailable}</small>}</span>
              <span className="ck" aria-hidden="true">✓</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

const MODE_LABEL: Record<ExecutorChoice, string> = { together: 'Вместе', kodi: 'Коди', klod: 'Клод' };

interface EntryProps {
  item: ChatItem;
  items: ChatItem[];
  runs: Record<string, RunView>;
  onStopRun: (id: string) => void;
  onStopTurn: () => void;
  stopping: boolean;
  onConsent: (taskId: string, accept: boolean) => void;
  onClarify: (taskId: string, choice: 'discuss' | 'change') => void;
  onRetry: (text: string, intent: 'discuss' | 'change' | null, roles?: Roles, refusal?: string) => void;
  onReviewRetry: (versionId: string) => void;
  onAskFix: (draft: string, versionId: string) => void;
  onGetResult: (versionId: string) => Promise<ResultView | null>;
  onAccept: (versionId: string) => void;
  onRestore: (versionId: string) => void;
  onChooseProject: () => void;
  projectReady: boolean;
  retryDisabled: boolean;
  noChanges: boolean;
}

function ChatEntry({ item, items, runs, onStopRun, onStopTurn, stopping, onConsent, onClarify, onRetry, onReviewRetry, onAskFix, onGetResult, onRestore, onChooseProject, projectReady, retryDisabled, noChanges }: EntryProps) {
  // Завершённое файловое задание — одна строка результата; его части показываются только в ней (задача 14.4).
  const owner = resultOwner(item, items);
  if (owner && owner !== item) return null;
  if (owner) {
    return <TaskResult item={owner} items={items} onRetry={onRetry} onReviewRetry={onReviewRetry} onAskFix={onAskFix} onGetResult={onGetResult}
      onRestore={onRestore} onChooseProject={onChooseProject} projectReady={projectReady} retryDisabled={retryDisabled} noChanges={noChanges} />;
  }
  switch (item.type) {
    case 'user': {
      // «Передано» — только когда агент подтвердил приём сообщения.
      const turn = items.find((x): x is Extract<ChatItem, { type: 'agent' }> => x.type === 'agent' && x.turnKey === item.turnKey);
      // Сообщение задания без ответа агента (анализ, уточнение, отмена): состояние берётся из задания.
      const task = !item.turnKey && item.taskId ? items.find((x): x is Extract<ChatItem, { type: 'task' }> => x.type === 'task' && x.taskId === item.taskId) : undefined;
      const failed = item.delivery === 'refused' || !!(turn && notDelivered(turn));
      const delivered = !!turn?.delivered;
      const accepted = !failed && !!task;
      const status = failed ? 'Не доставлено' : delivered ? 'Доставлено' : accepted ? 'Принято приложением' : 'Отправляется';
      const detail = failed ? (item.note || turn?.message || 'Агент не подтвердил приём сообщения')
        : delivered ? 'Агент подтвердил приём сообщения; это не отметка прочтения' : accepted ? 'Ожидает передачи агенту' : 'Отправка сообщения';
      const mark = failed ? 'failed' : delivered ? 'delivered' : accepted ? 'accepted' : 'pending';
      return (
        <div className="you-wrap" data-delivery={item.delivery}>
          <div className="you"><div className="bub">{item.text}</div></div>
          <div className="ml delivery-meta"><time>{item.at}</time>
            <span className="delivery-mark" data-state={mark} role="img" tabIndex={0}
              aria-label={status + ': ' + MODE_LABEL[item.mode]} title={MODE_LABEL[item.mode] + ' · ' + detail}>
              <svg width="19" height="14" viewBox="0 0 22 16" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                {mark === 'pending' ? <><circle cx="11" cy="8" r="5.5"/><path d="M11 4.5V8l2.5 1.5"/></>
                  : mark === 'failed' ? <><circle cx="11" cy="8" r="5.5"/><path d="M11 4.5v4M11 11h.01"/></>
                    : <><path d="m2 8 3.5 3.5L14 3"/>{delivered && <path d="m10 10 1.5 1.5L20 3"/>}</>}
              </svg>
            </span>
          </div>
          {item.delivery === 'refused' && (
            <div className="notice" role="status"><b>Не передано.</b> {item.note}</div>
          )}
        </div>
      );
    }
    case 'agent': {
      // Отчёт исполнителя файловой задачи — компактно (полный текст раскрывается); обсуждение — целиком.
      const report = items.some((x) => x.type === 'task' && x.view.turnKey === item.turnKey && x.view.intent === 'change');
      return <AgentMessage item={item} onStop={onStopTurn} compact={report} />;
    }
    case 'error':
      return <div className="err" role="alert"><IconWarn /><span>{item.text}</span></div>;
    case 'check':
      return <CheckCard run={runs[item.runId]} at={item.at} onStop={onStopRun} stopping={stopping} />;
    case 'changes':
      return <ChangesView changes={item.changes} />;
    case 'review':
      return <ReviewCard view={item.view} onRetry={onReviewRetry} onAskFix={onAskFix} onGetResult={onGetResult} onRestore={onRestore} retryDisabled={retryDisabled} />;
    case 'task':
      return <TaskCard item={item} onConsent={onConsent} onClarify={onClarify} onCancel={onStopTurn} onRetry={onRetry} onChooseProject={onChooseProject}
        projectReady={projectReady} retryDisabled={retryDisabled} noChanges={noChanges} />;
  }
}

/** Подпись этапа без сообщения: исполнитель и проверяющий — из ролей задания. */
const taskText = (v: TaskView): string => {
  const r = rolesOf(v.roles);
  if (v.state === 'running') return `${AGENT_NAME[r.executor]} выполняет`;
  if (v.state === 'reviewing') return `${AGENT_NAME[r.reviewer]} проверяет`;
  return TASK_TEXT[v.state];
};

/* ---------------- одна строка результата (задача 14.4) ---------------- */

const RESULT_STATES: TaskState[] = ['done', 'failed', 'stopped', 'declined', 'needs_project'];
type TaskItem = Extract<ChatItem, { type: 'task' }>;
const isResultTask = (it: ChatItem): it is TaskItem => it.type === 'task' && it.view.intent === 'change' && RESULT_STATES.includes(it.view.state);

/** Задание, в строку результата которого входит элемент; null — элемент показывается сам. */
function resultOwner(item: ChatItem, items: ChatItem[]): TaskItem | null {
  if (isResultTask(item)) return item;
  if (item.type === 'agent') return items.find((x): x is TaskItem => isResultTask(x) && !!x.view.turnKey && x.view.turnKey === item.turnKey) ?? null;
  if (item.type === 'changes') return items.find((x): x is TaskItem => isResultTask(x) && !!x.view.turnKey && x.view.turnKey === item.turnKey) ?? null;
  if (item.type === 'review') return items.find((x): x is TaskItem => isResultTask(x) && x.taskId === item.view.taskId) ?? null;
  return null;
}

const plural = (n: number, one: string, few: string, many: string) => {
  const m10 = n % 10, m100 = n % 100;
  return m10 === 1 && m100 !== 11 ? one : m10 >= 2 && m10 <= 4 && (m100 < 12 || m100 > 14) ? few : many;
};
/** Короткая причина из сообщения задания: без служебного начала, первая фраза. */
function shortReason(msg: string | null): string {
  const s = (msg ?? '').replace(/^(Задача не выполнена|Задание не запущено|Изменения не запущены|Выполнение не подтверждено|Не удалось назначить команду|Не удалось определить, что сделать|Перенос не выполнен):\s*/, '');
  const first = s.split(/(?<=[.!?])\s/)[0] ?? s;
  return first.replace(/[.\s]+$/, '').slice(0, 120);
}

/** Строка результата: кратко, без выдачи предупреждений и незавершённого переноса за успех. */
function resultLine(v: TaskView, r: ReviewView | null, changes: ChangeSet | null): { text: string; tone: 'ok' | 'wait' | 'warn' | 'bad' } {
  const unconfirmed = (v.message ?? '').startsWith('Выполнение не подтверждено');
  if (v.state === 'failed') return { text: `${unconfirmed ? 'Выполнение не подтверждено' : 'Не выполнено'} · ${shortReason(v.message)}`, tone: 'bad' };
  if (v.state === 'stopped') return { text: `Остановлено · ${shortReason(v.message)}`, tone: 'warn' };
  if (v.state === 'declined') return { text: `Не выполнялось · ${shortReason(v.message)}`, tone: 'warn' };
  if (v.state === 'needs_project') return { text: 'Нужна папка проекта', tone: 'warn' };
  if (!r) return { text: shortReason(v.message) || 'Готово', tone: 'ok' };
  const a = r.accept;
  const pre = unconfirmed ? 'Выполнение не подтверждено · ' : '';
  const tail = [changes?.warning ? 'есть предупреждение' : '', r.stale && a.status !== 'accepted' ? 'есть более новые изменения' : ''].filter(Boolean).map((x) => ' · ' + x).join('');
  let text: string;
  let tone: 'ok' | 'wait' | 'warn' | 'bad' = 'ok';
  if (a.status === 'partial') { text = 'Перенос не завершён · основная папка изменена частично'; tone = 'bad'; }
  else if (a.status === 'restore_stopped') { text = 'Восстановление остановлено'; tone = 'bad'; }
  else if (a.status === 'accepting') { text = 'Переношу в проект…'; tone = 'wait'; }
  else if (r.state === 'no_issues') {
    if (a.status === 'accepted') text = 'Сделано · проверено · перенесено';
    else if (v.acceptQuestion?.state === 'declined') { text = 'Сделано · проверено · не перенесено'; tone = 'wait'; }
    else if (a.status === 'available') { text = 'Сделано · проверено · ожидает переноса'; tone = 'wait'; }
    else { text = `Сделано · проверено · перенос недоступен${a.reason ? ': ' + a.reason : ''}`; tone = 'warn'; }
  } else if (r.state === 'changes_needed') {
    const n = r.findings.length;
    text = `Нужны исправления · ${n} ${plural(n, 'замечание', 'замечания', 'замечаний')}`; tone = 'warn';
  } else if (r.state === 'incomplete') { text = `Проверка не завершена${r.limitations[0] ? ' · ' + r.limitations[0].replace(/[.\s]+$/, '') : ''}`; tone = 'warn'; }
  else { text = `Сделано · не проверено${r.message ? ' · ' + shortReason(r.message.replace(/^Изменения не проверены:\s*/, '')) : ''}`; tone = 'warn'; }
  if (pre || tail) tone = tone === 'bad' ? 'bad' : 'warn';
  return { text: pre + text + tail, tone };
}

function TaskResult({ item, items, onRetry, onReviewRetry, onAskFix, onGetResult, onRestore, onChooseProject, projectReady, retryDisabled, noChanges }: {
  item: TaskItem; items: ChatItem[]; onRetry: (text: string, intent: 'discuss' | 'change' | null, roles?: Roles, refusal?: string) => void;
  onReviewRetry: (versionId: string) => void; onAskFix: (draft: string, versionId: string) => void; onGetResult: (versionId: string) => Promise<ResultView | null>;
  onRestore: (versionId: string) => void; onChooseProject: () => void; projectReady: boolean; retryDisabled: boolean; noChanges: boolean;
}) {
  const v = item.view;
  const report = items.find((x): x is Extract<ChatItem, { type: 'agent' }> => x.type === 'agent' && !!v.turnKey && x.turnKey === v.turnKey) ?? null;
  const changes = [...items].reverse().find((x): x is Extract<ChatItem, { type: 'changes' }> => x.type === 'changes' && !!v.turnKey && x.turnKey === v.turnKey) ?? null;
  const r = [...items].reverse().find((x): x is Extract<ChatItem, { type: 'review' }> => x.type === 'review' && x.view.taskId === v.taskId)?.view ?? null;
  const line = resultLine(v, r, changes?.changes ?? null);
  const a = r?.accept;
  const q = v.acceptQuestion;
  const retry = (v.state === 'failed' || v.state === 'stopped') && !v.choices && !!item.text;
  const choose = (v.state === 'failed' || v.state === 'stopped') && v.choices;
  const roles = r ? rolesOf(r.roles) : null;
  return (
    <div className={'task-result ' + line.tone} data-testid="task-result" data-task-id={v.taskId} data-tone={line.tone}>
      <details className="tr-d" data-testid="task-result-details">
        <summary data-testid="task-result-line">{line.text}</summary>
        <div className="tr-body">
          <div className={'task-card ' + v.state} data-testid="task-stage" data-stage={v.state} data-intent={v.intent ?? ''} data-task-id={v.taskId} data-requests={v.requests}>
            <span className="task-msg">{v.message ?? taskText(v)}</span>
          </div>
          {v.roles && v.rolesSource && (
            <p className="tr-roles" data-testid="task-roles" data-task-id={v.taskId} data-executor={v.roles.executor} data-reviewer={v.roles.reviewer} data-source={v.rolesSource}>
              Команда: {AGENT_NAME[v.roles.executor]} делает · {AGENT_NAME[v.roles.reviewer]} проверяет — {SOURCE_TEXT[v.rolesSource]}{v.rolesReason ? `: ${v.rolesReason}` : ''}
            </p>
          )}
          {report && agentText(report) && (
            <section className="tr-sec" data-testid="agent-report" data-agent={report.agent}>
              <h4>Отчёт {AGENT_OF[report.agent]}</h4>
              <div className="agent-text md" data-testid="agent-text"><MarkdownView text={reportText(report)} /></div>
            </section>
          )}
          {r && <ReviewCard view={r} inRow onRetry={onReviewRetry} onAskFix={onAskFix} onGetResult={onGetResult} onRestore={onRestore} retryDisabled={retryDisabled} />}
          {changes && (
            <section className="tr-sec">
              <h4>Накопительные изменения рабочей копии</h4>
              <p className="fine">Все изменения копии относительно исходной версии, включая прежние задания. В перенос входят только изменения этого задания.</p>
              <ChangesView changes={changes.changes} />
            </section>
          )}
          {roles && <p className="fine">Выполнил {AGENT_NAME[roles.executor]} · проверял {AGENT_NAME[roles.reviewer]}.</p>}
        </div>
      </details>
      {/* Нужные действия — на виду, без раскрытия. */}
      <span className="pop-acts tr-acts">
        {choose && <>
          <button type="button" className="btn gh sm" data-testid="choice-discuss" disabled={retryDisabled} onClick={() => onRetry(item.text, 'discuss')}>Обсудить</button>
          <button type="button" className="btn gh sm" data-testid="choice-change" disabled={retryDisabled || noChanges} onClick={() => onRetry(item.text, 'change')}>Внести изменения</button>
        </>}
        {retry && <button type="button" className="btn gh sm" data-testid="task-retry" disabled={retryDisabled || (v.intent === 'change' && noChanges)} onClick={() => onRetry(item.text, v.intent, v.intent === 'change' ? v.roles : undefined, v.unsupported)}>Повторить</button>}
        {v.state === 'needs_project' && <>
          {!projectReady && <button type="button" className="btn gh sm" data-testid="needs-project-choose" onClick={onChooseProject}>Выбрать папку проекта</button>}
          <button type="button" className="btn gh sm" data-testid="needs-project-run" disabled={!projectReady || retryDisabled || noChanges} onClick={() => onRetry(item.text, 'change', v.roles)}>Выполнить</button>
        </>}
        {r && (a?.status === 'partial' || a?.status === 'restore_stopped') && <button type="button" className="btn gh sm" data-testid="accept-restore" disabled={retryDisabled} onClick={() => onRestore(r.versionId)}>Восстановить основную папку</button>}
        {r && r.canRetry && <button type="button" className="btn gh sm" data-testid="review-retry" disabled={retryDisabled} onClick={() => onReviewRetry(r.versionId)}>Повторить проверку</button>}
        {r && r.state === 'changes_needed' && !r.stale && <button type="button" className="btn gh sm" data-testid="review-fix" onClick={() => onAskFix(`Исправь замечания ${AGENT_OF[rolesOf(r.roles).reviewer]} к проверенной версии.`, r.versionId)}>Попросить исправить</button>}
      </span>
      {q && (q.state === 'pending' || q.state === 'unclear') && (
        <p className="accept-q" data-testid="accept-question" data-state={q.state} data-version={q.versionId}>
          {q.state === 'unclear' ? 'Не понял ответ. ' : ''}Перенести изменения в проект «{q.project}»? Ответьте «да» или «нет».
        </p>
      )}
    </div>
  );
}

const TASK_TEXT: Record<TaskState, string> = {
  analyzing: 'Воркаю…', review_preparing: 'Готовлю версию для проверки', reviewing: 'Коди проверяет',
  accepting: 'Переношу в основную папку', restoring: 'Восстанавливаю основную папку',
  awaiting_clarification: 'Обсудить вариант или внести изменения?', discussing: 'Отвечает агент — без изменения файлов',
  awaiting_consent: 'Ждёт разрешения', preparing: 'Подготавливаю проект', running: 'Клод выполняет', needs_project: 'Нужна папка проекта',
  done: 'Готово', failed: 'Не выполнено', stopped: 'Остановлено', stop_unconfirmed: 'Остановка не подтверждена', declined: 'Не выполнялось'
};

/** Этап задачи по проекту; при первом запуске — одно короткое подтверждение. */
function TaskCard({ item, onConsent, onClarify, onCancel, onRetry, onChooseProject, projectReady, retryDisabled, noChanges }: {
  item: Extract<ChatItem, { type: 'task' }>; onConsent: (taskId: string, accept: boolean) => void; onClarify: (taskId: string, choice: 'discuss' | 'change') => void; onCancel: () => void;
  onRetry: (text: string, intent: 'discuss' | 'change' | null, roles?: Roles, refusal?: string) => void; onChooseProject: () => void; projectReady: boolean; retryDisabled: boolean; noChanges: boolean;
}) {
  const [answered, setAnswered] = useState(false);
  const v = item.view;
  // Уточнение: короткий вопрос; ответ — кнопкой или сообщением в поле ввода.
  if (v.state === 'awaiting_clarification') {
    const pick = (choice: 'discuss' | 'change') => {
      if (answered) return;
      setAnswered(true);
      onClarify(v.taskId, choice);
    };
    return (
      <div className="task-card clarify" data-testid="task-clarify" data-task-id={v.taskId} data-requests={v.requests}>
        <p className="task-q" data-testid="task-question">{v.question ?? TASK_TEXT.awaiting_clarification}</p>
        <div className="pop-acts">
          <button type="button" className="btn gh sm" data-testid="clarify-discuss" disabled={answered} onClick={() => pick('discuss')}>Обсудить</button>
          <button type="button" className="btn gh sm" data-testid="clarify-change" disabled={answered || noChanges}
            title={noChanges ? 'Включено «Не менять файлы»' : undefined} onClick={() => pick('change')}>Внести изменения</button>
          <button type="button" className="btn gh sm" data-testid="clarify-cancel" disabled={answered} onClick={() => { setAnswered(true); onCancel(); }}>Отменить</button>
        </div>
        <p className="fine">Можно ответить и сообщением в поле ввода. Исходное сообщение сохранено.</p>
      </div>
    );
  }
  if (v.state === 'awaiting_consent' && v.consent) {
    const answer = (accept: boolean) => {
      if (answered) return;
      setAnswered(true);
      onConsent(v.taskId, accept);
    };
    return (
      <div className="task-card consent" data-testid="task-consent" data-task-id={v.taskId}>
        <p className="task-q">{v.consent.executor === 'kodi'
          ? 'Коди сможет добавлять и менять файлы в отдельной рабочей копии; каждое изменение до записи проверяет Дашборд. Основная папка останется без переноса изменений.'
          : 'Клод сможет читать и менять файлы в отдельной рабочей копии. Основная папка останется без переноса изменений.'}</p>
        <details data-testid="task-consent-details">
          <summary>Подробнее</summary>
          <p>Проект: <span className="path">{v.consent.project}</span></p>
          <p>Рабочая копия: <span className="path" data-testid="task-consent-copy">{v.consent.copyDir}</span></p>
          <p>{v.consent.executor === 'kodi' ? 'Действия' : 'Инструменты'}: {v.consent.tools.join(', ')}. Без команд, сети, MCP и подагентов; запись — только в рабочей копии, кроме .git, .claude и файлов инструкций.{v.consent.executor === 'kodi' ? ' Без удаления и переименования файлов; содержимое файлов Коди получает в тексте задания.' : ''} Ничего не коммитится и не переносится.</p>
          <p>Разрешение запомнится для этого проекта. Если проект подменят или права изменятся — спрошу снова.</p>
        </details>
        <div className="pop-acts">
          <button type="button" className="btn gh sm" data-testid="task-consent-accept" disabled={answered} onClick={() => answer(true)}>Разрешить и выполнить</button>
          <button type="button" className="btn gh sm" data-testid="task-consent-decline" disabled={answered} onClick={() => answer(false)}>Отмена</button>
        </div>
      </div>
    );
  }
  const active = v.state === 'analyzing' || v.state === 'discussing' || v.state === 'preparing' || v.state === 'running' || v.state === 'review_preparing' || v.state === 'reviewing' || v.state === 'accepting' || v.state === 'restoring';
  // Сбой анализа — выбор пользователя; другие сбои — «Повторить» с тем же решением (без нового анализа).
  const choose = (v.state === 'failed' || v.state === 'stopped') && v.choices;
  const retry = (v.state === 'failed' || v.state === 'stopped') && !v.choices && !!item.text;
  return (
    <>
    <div className={'task-card ' + v.state} data-testid="task-stage" data-stage={v.state} data-intent={v.intent ?? ''} data-task-id={v.taskId} data-requests={v.requests} role="status">
      {active && <span className="pulse sm" aria-hidden="true" />}
      <span className="task-msg">{v.message ?? taskText(v)}</span>
      {choose && (
        <span className="pop-acts">
          <button type="button" className="btn gh sm" data-testid="choice-discuss" disabled={retryDisabled} onClick={() => onRetry(item.text, 'discuss')}>Обсудить</button>
          <button type="button" className="btn gh sm" data-testid="choice-change" disabled={retryDisabled || noChanges} onClick={() => onRetry(item.text, 'change')}>Внести изменения</button>
        </span>
      )}
      {retry && (
        <button type="button" className="btn gh sm" data-testid="task-retry" disabled={retryDisabled || (v.intent === 'change' && noChanges)} onClick={() => onRetry(item.text, v.intent, v.intent === 'change' ? v.roles : undefined, v.unsupported)}>Повторить</button>
      )}
      {v.state === 'needs_project' && (
        <span className="pop-acts">
          {!projectReady && <button type="button" className="btn gh sm" data-testid="needs-project-choose" onClick={onChooseProject}>Выбрать папку проекта</button>}
          <button type="button" className="btn gh sm" data-testid="needs-project-run" disabled={!projectReady || retryDisabled || noChanges} onClick={() => onRetry(item.text, 'change', v.roles)}>Выполнить</button>
        </span>
      )}
    </div>
    {/* Назначенная команда и основание — в раскрывающихся подробностях, рядом с этапом (задача 14). */}
    {v.intent === 'change' && v.roles && v.rolesSource && (
      <details className="task-roles" data-testid="task-roles" data-task-id={v.taskId} data-executor={v.roles.executor} data-reviewer={v.roles.reviewer} data-source={v.rolesSource}>
        <summary>Команда: {AGENT_NAME[v.roles.executor]} делает · {AGENT_NAME[v.roles.reviewer]} проверяет</summary>
        <p>{SOURCE_TEXT[v.rolesSource]}{v.rolesReason ? `: ${v.rolesReason}` : ''}</p>
      </details>
    )}
    </>
  );
}

const CHANGE_TEXT: Record<FileChange['status'], string> = { modified: 'изменён', added: 'добавлен', deleted: 'удалён' };
const KIND_TEXT: Record<FileChange['kind'], string> = {
  text: '', binary: 'двоичный — содержимое не показывается', too_large: 'слишком большой для просмотра',
  unreadable: 'не прочитан (ссылка или нет доступа)', not_shown: 'без просмотра — слишком много файлов'
};

/** Изменения в копии execution. Содержимое — только текстовые узлы React: HTML и скрипты не выполняются. */
function ChangesView({ changes }: { changes: ChangeSet }) {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <details className="changes" data-testid="changes" aria-label="Изменения рабочей копии относительно исходной версии">
      <summary data-testid="changes-toggle">
        Изменения рабочей копии относительно исходной версии · {changes.files.length} {changes.files.length === 1 ? 'файл' : 'файлов'}
        {changes.warning && <span className="pop-note warn" role="alert" data-testid="changes-warning">{changes.warning}</span>}
        {changes.error && <span className="pop-note warn" data-testid="changes-error">{changes.error}</span>}
      </summary>
      <p className="sub-l">Копия execution: <span className="path">{changes.dir}</span> · от коммита {changes.baseCommit.slice(0, 7)}. Состояние переноса каждого задания — в его карточке проверки.</p>
      {!changes.error && changes.files.length === 0 && <p className="pop-note" data-testid="changes-none">Файлы не изменены.</p>}
      <ul className="chg-list">
        {changes.files.map((f) => (
          <li key={f.path}>
            <button type="button" className="chg" data-testid="change-file" data-path={f.path} data-status={f.status} data-kind={f.kind}
              aria-expanded={open === f.path} disabled={!f.diff} onClick={() => setOpen(open === f.path ? null : f.path)}>
              <span className={'chg-st ' + f.status}>{CHANGE_TEXT[f.status]}</span>
              <span className="path">{f.path}</span>
              {f.kind !== 'text' && <span className="chg-kind">{KIND_TEXT[f.kind]}</span>}
            </button>
            {open === f.path && f.diff !== null && (
              <pre className="diff" data-testid="change-diff">
                {f.diff.split('\n').map((l, i) => (
                  <span key={i} className={l.startsWith('+') ? 'add' : l.startsWith('-') ? 'del' : l.startsWith('@@') ? 'hunk' : undefined}>{l + '\n'}</span>
                ))}
              </pre>
            )}
          </li>
        ))}
      </ul>
      {changes.truncated && <p className="pop-note">Показаны первые 200 файлов.</p>}
    </details>
  );
}

const REVIEW_TEXT: Record<ReviewState, string> = {
  preparing: 'Готовлю версию для проверки', reviewing: 'Коди проверяет', no_issues: 'Замечаний нет', changes_needed: 'Нужны исправления',
  incomplete: 'Проверка не завершена', not_reviewed: 'Не проверены', interrupted: 'Не проверены — проверка прервана'
};
const SEVERITY_TEXT = { blocker: 'блокирует', major: 'важно', minor: 'мелочь' } as const;
const FILE_STATUS_TEXT = { added: 'добавлен', modified: 'изменён', deleted: 'удалён' } as const;
const kb = (n: number) => (n < 1024 ? `${n} Б` : `${(n / 1024).toFixed(n < 10_240 ? 1 : 0)} КБ`);

/** Результат проверки Коди: короткий итог и замечания; технические сведения — в подробностях. */
const OP_TEXT = { add: 'добавить', modify: 'изменить', delete: 'удалить' } as const;

/** Изменения «до → после» — буквальным текстом, как просмотр различий. */
function DiffText({ diff }: { diff: string }) {
  return (
    <pre className="diff" data-testid="result-diff">
      {diff.split('\n').map((l, i) => (
        <span key={i} className={l.startsWith('+') && !l.startsWith('+++') ? 'add' : l.startsWith('-') && !l.startsWith('---') ? 'del' : l.startsWith('@@') ? 'hunk' : undefined}>{l + '\n'}</span>
      ))}
    </pre>
  );
}

function ReviewCard({ view: v, onRetry, onAskFix, onGetResult, onRestore, retryDisabled, inRow = false }: {
  view: ReviewView; onRetry: (versionId: string) => void; onAskFix: (draft: string, versionId: string) => void;
  onGetResult: (versionId: string) => Promise<ResultView | null>; onRestore: (versionId: string) => void; retryDisabled: boolean;
  /** Внутри строки результата (задача 14.4): нужные действия показывает сама строка. */
  inRow?: boolean;
}) {
  const busy = v.state === 'preparing' || v.state === 'reviewing';
  const [result, setResult] = useState<ResultView | null>(null);
  const [showResult, setShowResult] = useState(false);
  const a = v.accept;
  const final = v.state === 'no_issues' || v.state === 'changes_needed' || v.state === 'incomplete';
  const openResult = () => {
    if (showResult) {
      setShowResult(false);
      return;
    }
    void onGetResult(v.versionId).then((r) => {
      setResult(r);
      setShowResult(true);
    });
  };
  // Просьба короткая: исходные требования и замечания приложение добавит само по версии.
  // Роли версии; у записей до задачи 13 — прежняя схема.
  const roles = rolesOf(v.roles);
  const who = AGENT_OF[roles.reviewer];
  const draft = () => `Исправь замечания ${who} к проверенной версии.`;
  const prior = v.scope.prior.filter((p) => !p.changedInTask);
  return (
    <section className={'review-card ' + v.state} data-testid="review-card" data-state={v.state} data-version={v.versionId} data-stale={v.stale ? 'true' : 'false'}
      data-executor={roles.executor} data-reviewer={roles.reviewer} aria-label={`Проверка ${who}`}>
      <div className="rv-hd">
        {busy && <span className="pulse sm" aria-hidden="true" />}
        <b>Проверка {who}</b>
        <span className="rv-state">
          <span data-testid="review-state">{v.state === 'reviewing' ? `${AGENT_NAME[roles.reviewer]} проверяет` : REVIEW_TEXT[v.state]}</span>
          {a.status === 'accepted' && (
            <span className="rv-moved" data-testid="accept-done" data-mode={a.mode ?? ''}>{a.mode === 'auto' ? ' · перенесено автопилотом' : a.mode === 'chat' ? ' · перенесено по согласию в чате' : ' · перенесено'} · не закоммичено</span>
          )}
        </span>
      </div>
      {v.stale && a.status !== 'accepted' && (
        <p className="rv-stale" data-testid="review-stale">В execution есть более новые изменения. Этот результат относится только к сохранённой версии; новые изменения не проверены.</p>
      )}
      {(v.state === 'not_reviewed' || v.state === 'interrupted') && v.message && <p className="rv-msg" data-testid="review-message">{v.message}</p>}
      {!v.scope.known && (
        <p className="rv-stale" data-testid="review-unscoped">Границы задания неизвестны (запись до учёта состояния перед заданием) — это не проверка по заданию.</p>
      )}
      {/* «Замечаний нет» уже сказано в состоянии — краткое заключение показывается, когда добавляет смысл. */}
      {v.summary && v.state !== 'no_issues' && <p className="rv-summary" data-testid="review-summary">{v.summary}</p>}
      {v.findings.length > 0 && (
        <ol className="rv-findings">
          {v.findings.map((f, i) => (
            <li key={i} data-testid="review-finding" data-severity={f.severity}>
              <span className={'rv-sev ' + f.severity}>{SEVERITY_TEXT[f.severity]}</span>
              <span className="path">{f.file || 'общее'}{f.line ? `:${f.line}` : ''}</span>
              <span className="rv-problem">{f.problem}</span>
              {f.suggestion && <span className="rv-fix">{f.suggestion}</span>}
            </li>
          ))}
        </ol>
      )}
      {v.limitations.length > 0 && (
        <ul className="rv-limits" data-testid="review-limitations">{v.limitations.map((l, i) => <li key={i}>{l}</li>)}</ul>
      )}
      {(a.status === 'partial' || a.status === 'restore_stopped') && (
        <div className="rv-stale" data-testid="accept-partial">
          <b>{a.status === 'partial' ? 'Перенос не завершён · основная папка изменена частично' : 'Восстановление остановлено'}</b>
          {a.message && <details className="rv-why"><summary>Причина</summary><p>{a.message}</p></details>}
        </div>
      )}
      {a.status === 'accepting' && <p className="rv-sub" data-testid="accept-running">Переношу в основную папку…</p>}
      {a.status === 'restoring' && <p className="rv-sub">Восстанавливаю основную папку…</p>}
      {showResult && result && (
        <div className="rv-result" data-testid="review-result">
          <p className="rv-sub">Изменения этого задания (до → после). Изменения других заданий в перенос не входят.</p>
          {result.files.map((f) => (
            <div key={f.path} className="rv-rfile" data-testid="result-file" data-path={f.path} data-change={f.change}>
              <p><span className={'chg-st ' + f.change}>{FILE_STATUS_TEXT[f.change]}</span> <span className="path">{f.path}</span></p>
              {f.diff !== null ? <DiffText diff={f.diff} /> : <p className="fine">{f.skipped}</p>}
            </div>
          ))}
          {result.limitations.length > 0 && <ul className="rv-limits">{result.limitations.map((l, i) => <li key={i}>{l}</li>)}</ul>}
        </div>
      )}
      {(final || v.canRetry || a.status === 'partial' || a.status === 'restore_stopped') && (
        <div className="pop-acts">
          {final && v.scope.known && (
            <button type="button" className="btn gh sm" data-testid="review-open" onClick={openResult}>{showResult ? 'Скрыть изменения задания' : 'Изменения задания до → после'}</button>
          )}
          {!inRow && v.state === 'changes_needed' && !v.stale && (
            <button type="button" className="btn gh sm" data-testid="review-fix" onClick={() => onAskFix(draft(), v.versionId)}>Попросить исправить</button>
          )}
          {!inRow && v.canRetry && (
            <button type="button" className="btn gh sm" data-testid="review-retry" disabled={retryDisabled} onClick={() => onRetry(v.versionId)}>Повторить проверку</button>
          )}
          {!inRow && (a.status === 'partial' || a.status === 'restore_stopped') && (
            <button type="button" className="btn gh sm" data-testid="accept-restore" disabled={retryDisabled} onClick={() => onRestore(v.versionId)}>Восстановить основную папку</button>
          )}
        </div>
      )}
      {a.status === 'unavailable' && a.reason && final && <p className="fine" data-testid="accept-hint">Перенос недоступен: {a.reason}.</p>}
      {v.scope.known && (
        <details className="rv-changes" data-testid="review-changes">
          <summary data-testid="review-changes-toggle">Изменения · {v.scope.task.length} {v.scope.task.length === 1 ? 'файл' : 'файлов'}</summary>
          <ul className="rv-task" data-testid="review-task">
            {v.scope.task.map((t) => (
              <li key={t.path} data-path={t.path} data-change={t.change}>
                <span className={'chg-st ' + t.change}>{FILE_STATUS_TEXT[t.change]}</span> <span className="path">{t.path}</span>
                {t.prior && <span className="rv-prior-note"> · был изменён до задания</span>}
              </li>
            ))}
          </ul>
          {prior.length > 0 && (
            <>
              <p className="rv-sub">Ранее существовавшие изменения</p>
              <p className="rv-prior" data-testid="review-prior">{prior.map((p) => p.path).join(', ')} — сделаны до этого задания и не входят в его проверку.</p>
            </>
          )}
        </details>
      )}
      <details className="rv-details" data-testid="review-details">
        <summary>Подробности</summary>
        <p className="rv-note">Проверка {who} — анализ изменений; команды и тесты не запускались.</p>
        <p className="rv-note" data-testid="review-roles">Выполнил {AGENT_NAME[roles.executor]} · {busy ? 'проверяет' : 'проверяющий'} {AGENT_NAME[roles.reviewer]}</p>
        {v.summary && v.state === 'no_issues' && <p data-testid="review-summary">Заключение {who}: {v.summary}</p>}
        <p>Версия: <span className="path">{v.versionId}</span>; попыток проверки: {v.attempts}</p>
        <p>Исходный коммит: <span className="path">{v.details.baseCommit}</span></p>
        <p>Отпечаток содержимого (sha256): <span className="path">{v.details.fingerprint}</span></p>
        {v.details.reviewDir && <p>Копия review: <span className="path">{v.details.reviewDir}</span></p>}
        <p>Хранилище снимков: <span className="path">{v.details.snapshotDir}</span></p>
        <p>Снимок: {new Date(v.details.createdAt).toLocaleString('ru-RU')}{v.details.checkedAt ? `; проверено: ${new Date(v.details.checkedAt).toLocaleString('ru-RU')}` : ''}</p>
        <p>Накопительные изменения execution относительно исходного коммита:</p>
        <ul className="rv-files">
          {v.details.files.map((f) => (
            <li key={f.path}><span className="path">{f.path}</span> — {FILE_STATUS_TEXT[f.status]}{f.sha256 ? `, ${kb(f.size)}, sha256 ${f.sha256.slice(0, 16)}…` : ''}</li>
          ))}
        </ul>
        {v.details.omitted.length > 0 && <p>Не переданы на проверку: {v.details.omitted.join(', ')}</p>}
        {a.journalId && (
          <>
            <p>Журнал переноса: <span className="path">{a.journalId}</span>{a.restored ? ' (восстановлено)' : ''}</p>
            <p>Резервные копии: <span className="path">{a.backupsDir}</span></p>
            <ul className="rv-files" data-testid="accept-files">
              {a.files.map((f) => (
                <li key={f.path}><span className="path">{f.path}</span> — {OP_TEXT[f.op]}{f.done ? ', записано' : ''}{f.restored ? ', восстановлено' : ''}{f.backup ? `; копия sha256 ${f.backup.slice(0, 16)}…` : ''}</li>
              ))}
            </ul>
          </>
        )}
      </details>
    </section>
  );
}

const TURN_TEXT: Partial<Record<Extract<ChatItem, { type: 'agent' }>['state'], string>> = {
  stopped: 'Остановлено',
  stop_unconfirmed: 'Остановка не подтверждена',
  failed: 'Ошибка',
  blocked: 'Заблокировано'
};

/**
 * Текст отчёта файлового задания: ответ, который целиком является итогом по схеме
 * (в том числе сохранённый в истории до 14.3), показывается его пояснением.
 */
function reportText(item: Extract<ChatItem, { type: 'agent' }>): string {
  return item.finals.length ? item.finals.map((f) => execReportSummary(f) ?? f).join('\n\n') : item.deltas;
}

function AgentMessage({ item, onStop, compact = false }: { item: Extract<ChatItem, { type: 'agent' }>; onStop: () => void; compact?: boolean }) {
  if (notDelivered(item)) {
    // Сообщение не дошло до агента — это не ответ, а пояснение под сообщением пользователя.
    return <div className="notice" role="status" data-testid="not-delivered"><b>Не передано.</b> {(item.message ?? '').replace(/^Не передано:\s*/, '')}</div>;
  }
  const body = compact ? reportText(item) : agentText(item);
  const label = TURN_TEXT[item.state];
  const warn = item.state === 'failed' || item.state === 'stop_unconfirmed';
  return (
    <div className="m" data-testid="agent-message" data-turn-key={item.turnKey} data-state={item.state} data-agent={item.agent}>
      <div className="av"><AgentBadge id={item.agent} size={28} /></div>
      <div className="hd"><b style={{ color: AGENT_LOOK[item.agent].color }}>{AGENT_NAME[item.agent]}</b><span>{item.at}</span></div>
      <div className="tx">
        {body && compact ? (
          // Состояние раскрытия — у самого элемента: потоковые обновления его не сбрасывают.
          <details className="agent-report" data-testid="agent-report">
            <summary data-testid="agent-report-toggle"><span className="rp-l">Отчёт {AGENT_OF[item.agent]}</span></summary>
            <div className="agent-text md" data-testid="agent-text"><MarkdownView text={body} /></div>
          </details>
        ) : body ? <div className="agent-text md" data-testid="agent-text"><MarkdownView text={body} /></div>
          : item.state === 'connecting' || item.state === 'streaming' ? <p className="sub">…</p> : null}
        {label && (
          <div className={'state' + (warn ? ' warn' : '')}>
            <b>{label}</b>
            {item.message && <span>{item.message}</span>}
            {item.state === 'stop_unconfirmed' && <button type="button" className="btn gh sm retry" onClick={onStop}>Повторить остановку</button>}
          </div>
        )}
      </div>
    </div>
  );
}

const STATE_TEXT: Record<RunView['state'], string> = {
  starting: 'Запускается',
  running: 'Выполняется',
  stopping: 'Останавливается…',
  stopped: 'Остановлено',
  stop_unconfirmed: 'Остановка не подтверждена',
  completed: 'Завершено',
  failed: 'Ошибка'
};

function Fact({ label, children, testId }: { label: string; children: ReactNode; testId: string }) {
  return (
    <div className="fact"><span className="fl">{label}</span><span className="fv tech" data-testid={testId}>{children}</span></div>
  );
}

/** Сообщение управляющего модуля о технической проверке. Ход работы — в строке над полем ввода. */
function CheckCard({ run, at, onStop, stopping }: { run: RunView | undefined; at: string; onStop: (id: string) => void; stopping: boolean }) {
  if (!run) return null;
  const warn = run.state === 'stop_unconfirmed' || run.state === 'failed';
  return (
    <div className="m sys" data-testid="check-card" data-run-id={run.runId}>
      <div className="av sys-av" aria-hidden="true"><IconGauge /></div>
      <div className="hd"><b>Проверка управления</b><span>{at}</span></div>
      <div className="tx">
        <p className="sub">Технический тест управления процессами — не задание агенту. Локальный процесс во временной папке, без сети.</p>
        <div className="facts">
          <Fact label="Исполнитель" testId="pid-executor">{run.executorPid ?? '—'}</Fact>
          <Fact label="Дочерний процесс" testId="pid-child">{run.childPid ?? '—'}</Fact>
          <Fact label="Папка" testId="work-dir">{run.workDir ?? '—'}</Fact>
        </div>
        <div className={'state' + (warn ? ' warn' : '')}>
          <b data-testid="run-state" data-state={run.state}>{STATE_TEXT[run.state]}</b>
          {/* Пока идёт работа, подробности — в строке хода над полем ввода. */}
          {run.state !== 'running' && run.state !== 'starting' && <span>{run.message}</span>}
          {run.note && <span data-testid="run-note" className="run-note">{run.note}</span>}
          {run.state === 'stop_unconfirmed' && (
            <button type="button" className="btn gh sm retry" disabled={stopping} onClick={() => onStop(run.runId)}>Повторить остановку</button>
          )}
        </div>
      </div>
    </div>
  );
}

/** Ход работы — только здесь, над полем ввода. */
function LiveLine({ run, turn }: { run: RunView | null; turn: Extract<ChatItem, { type: 'agent' }> | null }) {
  if (turn && turn.state !== 'stop_unconfirmed') {
    return (
      <div className="live" role="status">
        <div className="live-in" data-testid="turn-progress">
          {turn.state === 'stopping'
            ? <span><b>Останавливается…</b> ждём подтверждения завершения ({AGENT_TOOL[turn.agent]})</span>
            : (<><span className="pulse" aria-hidden="true" /><AgentBadge id={turn.agent} size={16} />
              <span><b>{AGENT_NAME[turn.agent]}</b> {turn.state === 'connecting' ? `подключается к ${AGENT_TOOL[turn.agent]}…` : 'отвечает…'}</span></>)}
        </div>
      </div>
    );
  }
  if (!run || !['starting', 'running', 'stopping'].includes(run.state)) return <div className="live" />;
  const pct = run.total ? Math.round((run.step / run.total) * 100) : 0;
  return (
    <div className="live" role="status">
      <div className="live-in" data-testid="run-progress">
        {run.state === 'stopping' ? (
          <span><b>Останавливается…</b> ждём подтверждения управляющего модуля</span>
        ) : (
          <>
            <span className="pulse" aria-hidden="true" />
            <span><b>Проверка управления</b> {run.total ? `· Шаг ${run.step} из ${run.total}${run.progressText ? ' · ' + run.progressText : ''}` : '· запуск исполнителя'}</span>
            {run.total > 0 && <span className="meter" aria-hidden="true"><i style={{ width: pct + '%' }} /></span>}
          </>
        )}
      </div>
    </div>
  );
}
