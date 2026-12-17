import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import type { BatonApi } from './api';

function listen<A extends unknown[]>(channel: string, cb: (...args: A) => void): () => void {
  const fn = (_e: IpcRendererEvent, ...args: unknown[]) => cb(...(args as A));
  ipcRenderer.on(channel, fn);
  return () => {
    ipcRenderer.removeListener(channel, fn);
  };
}

const api: BatonApi = {
  init: () => ipcRenderer.invoke('init'),
  listProjects: () => ipcRenderer.invoke('projects:list'),
  listSessions: (q) => ipcRenderer.invoke('sessions:list', q),
  pinProject: (p) => ipcRenderer.invoke('projects:pin', p),
  unpinProject: (p) => ipcRenderer.invoke('projects:unpin', p),
  hideProject: (p) => ipcRenderer.invoke('projects:hide', p),
  openFolder: () => ipcRenderer.invoke('projects:openFolder'),

  spawn: (req) => ipcRenderer.invoke('pty:spawn', req),
  restart: (tabId, cols, rows) => ipcRenderer.invoke('pty:restart', tabId, cols, rows),
  write: (tabId, data) => ipcRenderer.send('pty:write', tabId, data),
  resize: (tabId, cols, rows) => ipcRenderer.send('pty:resize', tabId, cols, rows),
  ack: (tabId, chars) => ipcRenderer.send('pty:ack', tabId, chars),
  kill: (tabId) => ipcRenderer.invoke('pty:kill', tabId),
  tabSession: (tabId) => ipcRenderer.invoke('pty:session', tabId),

  handoff: (tabId, reason) => ipcRenderer.invoke('handoff', tabId, reason),
  usage: () => ipcRenderer.invoke('usage'),
  usageHistory: (opts) => ipcRenderer.invoke('usage:history', opts),

  worktreeCreate: (repo, name) => ipcRenderer.invoke('worktree:create', { repo, name }),
  worktreeList: (repo) => ipcRenderer.invoke('worktree:list', repo),
  worktreeRemove: (path, force) => ipcRenderer.invoke('worktree:remove', { path, force: !!force }),
  subagents: (req) => ipcRenderer.invoke('subagents:list', req),
  inbox: () => ipcRenderer.invoke('inbox:list'),
  inboxDone: (id) => ipcRenderer.invoke('inbox:done', id),

  memory: (project) => ipcRenderer.invoke('memory:get', project),
  memoryAdd: (scope, text, project) => ipcRenderer.invoke('memory:add', scope, text, project),
  memoryRemove: (scope, id, project) => ipcRenderer.invoke('memory:remove', scope, id, project),
  memoryLink: (project) => ipcRenderer.invoke('memory:link', project),
  memoryUnlink: (project) => ipcRenderer.invoke('memory:unlink', project),
  memoryStatus: (projects) => ipcRenderer.invoke('memory:status', projects),
  memoryConnect: (project) => ipcRenderer.invoke('memory:connect', project),

  setupScan: () => ipcRenderer.invoke('setup:scan'),
  setupFinish: (choice) => ipcRenderer.invoke('setup:finish', choice),

  getSettings: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),
  openSettingsFile: () => ipcRenderer.invoke('settings:open'),
  openPath: (p) => ipcRenderer.invoke('open:path', p),

  saveTabs: (tabs) => ipcRenderer.send('state:tabs', tabs),
  clipboardRead: () => ipcRenderer.invoke('clipboard:read'),
  clipboardWrite: (text) => ipcRenderer.invoke('clipboard:write', text),
  setProgress: (value, mode) => ipcRenderer.send('win:progress', value, mode),
  reload: () => ipcRenderer.send('window:reload'),

  onData: (cb) => listen('pty:data', cb),
  onExit: (cb) => listen('pty:exit', cb),
  onLimit: (cb) => listen('limit', cb),
  onUsage: (cb) => listen('usage', cb),
  onSession: (cb) => listen('session', cb),
  onAgent: (cb) => listen('agent', cb),
  onTabState: (cb) => listen('tab:state', cb),
  onFocusTab: (cb) => listen('tab:focus', cb),
  setActiveTab: (tabId) => ipcRenderer.send('tab:active', tabId),
  onInbox: (cb) => listen('inbox', cb),
};

contextBridge.exposeInMainWorld('baton', api);
