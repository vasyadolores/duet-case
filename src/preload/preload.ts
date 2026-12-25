// Узкий мост между интерфейсом и главным процессом. Песочница preload
// разрешает только модуль electron, поэтому имена каналов записаны здесь.
// Интерфейс не может передать команду, путь или параметры запуска процесса.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { AgentEvent, AgentId, DashboardApi, RouteGuardView, RunEvent, SubmitMessageOptions } from '../shared/types';

const noArgs = () => Promise.reject(new Error('Параметры не принимаются'));
const bad = (what: string) => Promise.reject(new Error(what));
const isAgent = (a: unknown): a is AgentId => a === 'kodi' || a === 'klod';
const isConv = (c: unknown): c is string => typeof c === 'string' && c.length <= 64;

function subscribe<T>(channel: string, listener: (event: T) => void): () => void {
  if (typeof listener !== 'function') throw new Error('Нужна функция');
  const handler = (_e: IpcRendererEvent, ev: T) => listener(ev);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

const api: DashboardApi = {
  getRouteGuard: (...args: unknown[]) => (args.length ? noArgs() : ipcRenderer.invoke('dashboard:get-route-guard')),
  configureRouteGuard: (expectedIp: string | null, ...rest: unknown[]) => {
    if (rest.length || (expectedIp !== null && (typeof expectedIp !== 'string' || expectedIp.length > 15))) {
      return bad('Недопустимый IPv4');
    }
    return ipcRenderer.invoke('dashboard:configure-route-guard', expectedIp);
  },
  checkRouteGuard: (...args: unknown[]) => (args.length ? noArgs() : ipcRenderer.invoke('dashboard:check-route-guard')),
  onRouteGuard: (listener: (view: RouteGuardView) => void) => subscribe('dashboard:route-guard', listener),
  getAgents: (...args: unknown[]) => (args.length ? noArgs() : ipcRenderer.invoke('dashboard:get-agents')),
  getExecSupport: (...args: unknown[]) => (args.length ? noArgs() : ipcRenderer.invoke('dashboard:get-exec-support')),
  startControlCheck: (...args: unknown[]) => (args.length ? noArgs() : ipcRenderer.invoke('dashboard:start-control-check')),
  stopRun: (runId: string) => {
    if (typeof runId !== 'string' || runId.length > 64) return bad('Недопустимый идентификатор запуска');
    return ipcRenderer.invoke('dashboard:stop-run', runId);
  },
  onRunEvent: (listener: (event: RunEvent) => void) => subscribe('dashboard:run-event', listener),
  checkAgent: (agent: AgentId, ...rest: unknown[]) => {
    if (rest.length || !isAgent(agent)) return bad('Недопустимый агент');
    return ipcRenderer.invoke('dashboard:check-agent', agent);
  },
  stopAgentTurn: (conversationId: string, ...rest: unknown[]) => {
    if (rest.length || !isConv(conversationId)) return bad('Недопустимый разговор');
    return ipcRenderer.invoke('dashboard:stop-agent-turn', conversationId);
  },
  onAgentEvent: (listener: (event: AgentEvent) => void) => subscribe('dashboard:agent-event', listener),
  getProject: (...args: unknown[]) => (args.length ? noArgs() : ipcRenderer.invoke('dashboard:get-project')),
  chooseProject: (...args: unknown[]) => (args.length ? noArgs() : ipcRenderer.invoke('dashboard:choose-project')),
  submitMessage: (conversationId: string, text: string, options: SubmitMessageOptions, ...rest: unknown[]) => {
    if (rest.length || !isConv(conversationId) || typeof text !== 'string' || typeof options !== 'object' || options === null) return bad('Недопустимые параметры');
    const { noChanges, discussWith, intent, fixOf, scheme, schemeFrom, autoTeam, refusal } = options;
    if (typeof noChanges !== 'boolean' || !isAgent(discussWith) || (intent !== undefined && intent !== 'discuss' && intent !== 'change')) return bad('Недопустимые настройки');
    if (fixOf !== undefined && (typeof fixOf !== 'string' || fixOf.length > 64)) return bad('Недопустимые настройки');
    if (scheme !== undefined && scheme !== 'klod-kodi' && scheme !== 'kodi-klod') return bad('Недопустимые настройки');
    if ((schemeFrom !== undefined && schemeFrom !== 'previous') || (autoTeam !== undefined && typeof autoTeam !== 'boolean')) return bad('Недопустимые настройки');
    if (refusal !== undefined && (typeof refusal !== 'string' || refusal.length > 200)) return bad('Недопустимые настройки');
    // Передаются только известные поля: окно не может добавить своё.
    return ipcRenderer.invoke('dashboard:submit-message', conversationId, text, { noChanges, discussWith, ...(intent ? { intent } : {}), ...(fixOf ? { fixOf } : {}), ...(scheme ? { scheme } : {}), ...(scheme && schemeFrom ? { schemeFrom } : {}), ...(autoTeam ? { autoTeam: true } : {}), ...(refusal ? { refusal } : {}) });
  },
  respondClarification: (taskId: string, choice: 'discuss' | 'change', noChanges: boolean, ...rest: unknown[]) => {
    if (rest.length || typeof taskId !== 'string' || taskId.length > 64 || (choice !== 'discuss' && choice !== 'change') || typeof noChanges !== 'boolean') return bad('Недопустимые параметры');
    return ipcRenderer.invoke('dashboard:respond-clarification', taskId, choice, noChanges);
  },
  respondTaskConsent: (taskId: string, accept: boolean, ...rest: unknown[]) => {
    if (rest.length || typeof taskId !== 'string' || taskId.length > 64 || typeof accept !== 'boolean') return bad('Недопустимые параметры');
    return ipcRenderer.invoke('dashboard:respond-task-consent', taskId, accept);
  },
  historyList: (...rest: unknown[]) => {
    if (rest.length) return bad('Лишние параметры');
    return ipcRenderer.invoke('dashboard:history-list');
  },
  historyLoad: (conversationId: string, ...rest: unknown[]) => {
    if (rest.length || !isConv(conversationId)) return bad('Недопустимые параметры');
    return ipcRenderer.invoke('dashboard:history-load', conversationId);
  },
  historySaveMeta: (conversationId: string, patch: { title?: string; noChanges?: boolean; bindProject?: boolean }, ...rest: unknown[]) => {
    if (rest.length || !isConv(conversationId) || typeof patch !== 'object' || patch === null) return bad('Недопустимые параметры');
    const { title, noChanges, bindProject } = patch;
    return ipcRenderer.invoke('dashboard:history-save-meta', conversationId, {
      ...(title !== undefined ? { title } : {}), ...(noChanges !== undefined ? { noChanges } : {}), ...(bindProject !== undefined ? { bindProject } : {})
    });
  },
  historySaveItem: (conversationId: string, item: unknown, ...rest: unknown[]) => {
    if (rest.length || !isConv(conversationId) || typeof item !== 'object' || item === null) return bad('Недопустимые параметры');
    return ipcRenderer.invoke('dashboard:history-save-item', conversationId, item);
  },
  historyOpen: (conversationId: string, ...rest: unknown[]) => {
    if (rest.length || !isConv(conversationId)) return bad('Недопустимые параметры');
    return ipcRenderer.invoke('dashboard:history-open', conversationId);
  },
  getAutopilot: (...rest: unknown[]) => {
    if (rest.length) return bad('Лишние параметры');
    return ipcRenderer.invoke('dashboard:get-autopilot');
  },
  setAutopilot: (enabled: boolean, confirmed: boolean, ...rest: unknown[]) => {
    if (rest.length || typeof enabled !== 'boolean' || typeof confirmed !== 'boolean') return bad('Недопустимые параметры');
    return ipcRenderer.invoke('dashboard:set-autopilot', enabled, confirmed);
  },
  getResult: (conversationId: string, versionId: string, ...rest: unknown[]) => {
    if (rest.length || !isConv(conversationId) || typeof versionId !== 'string' || versionId.length > 64) return bad('Недопустимые параметры');
    return ipcRenderer.invoke('dashboard:get-result', conversationId, versionId);
  },
  acceptVersion: (conversationId: string, versionId: string, ...rest: unknown[]) => {
    if (rest.length || !isConv(conversationId) || typeof versionId !== 'string' || versionId.length > 64) return bad('Недопустимые параметры');
    return ipcRenderer.invoke('dashboard:accept-version', conversationId, versionId);
  },
  restoreAcceptance: (conversationId: string, versionId: string, ...rest: unknown[]) => {
    if (rest.length || !isConv(conversationId) || typeof versionId !== 'string' || versionId.length > 64) return bad('Недопустимые параметры');
    return ipcRenderer.invoke('dashboard:restore-acceptance', conversationId, versionId);
  },
  retryReview: (conversationId: string, versionId: string, ...rest: unknown[]) => {
    if (rest.length || !isConv(conversationId) || typeof versionId !== 'string' || versionId.length > 64) return bad('Недопустимые параметры');
    return ipcRenderer.invoke('dashboard:retry-review', conversationId, versionId);
  },
  openLink: (url: string, ...rest: unknown[]) => {
    if (rest.length || typeof url !== 'string' || url.length > 2048) return bad('Недопустимая ссылка');
    return ipcRenderer.invoke('dashboard:open-link', url);
  },
  copyText: (text: string, ...rest: unknown[]) => {
    if (rest.length || typeof text !== 'string' || text.length > 1_000_000) return bad('Недопустимые параметры');
    return ipcRenderer.invoke('dashboard:copy-text', text);
  }
};

contextBridge.exposeInMainWorld('dashboard', api);
