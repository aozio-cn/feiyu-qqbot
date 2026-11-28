/**
 * 预加载脚本：把有限的安全 API 暴露给界面。
 */
const { contextBridge, ipcRenderer } = require('electron')

const listeners = new Map()

/**
 * 订阅主进程推送。
 * @param {string} channel
 * @param {Function} handler
 */
function subscribe(channel, handler) {
  const wrapped = (_event, payload) => handler(payload)
  ipcRenderer.on(channel, wrapped)
  listeners.set(handler, { channel, wrapped })
}

contextBridge.exposeInMainWorld('api', {
  // 配置
  getConfig: () => ipcRenderer.invoke('config:get'),
  getPresets: () => ipcRenderer.invoke('config:presets'),
  getDefaults: () => ipcRenderer.invoke('config:defaults'),
  saveConfig: (partial) => ipcRenderer.invoke('config:save', partial),

  // 接口
  testLlm: (llm) => ipcRenderer.invoke('llm:test', llm),

  // 机器人
  start: () => ipcRenderer.invoke('bot:start'),
  stop: () => ipcRenderer.invoke('bot:stop'),
  botState: () => ipcRenderer.invoke('bot:state'),

  // 会话
  listSessions: () => ipcRenderer.invoke('sessions:list'),
  clearSession: (key) => ipcRenderer.invoke('sessions:clear', key),
  removeSession: (key) => ipcRenderer.invoke('sessions:remove', key),
  sessionTurns: (key) => ipcRenderer.invoke('sessions:turns', key),

  // 存储
  storageUsage: () => ipcRenderer.invoke('storage:usage'),
  cleanMedia: () => ipcRenderer.invoke('storage:clean-media'),
  openDataFolder: () => ipcRenderer.invoke('storage:open-folder'),

  // 插件
  listPlugins: () => ipcRenderer.invoke('plugins:list'),
  importPlugin: () => ipcRenderer.invoke('plugins:import'),
  removePlugin: (key) => ipcRenderer.invoke('plugins:remove', key),
  togglePlugin: (key, enabled) => ipcRenderer.invoke('plugins:toggle', key, enabled),

  // 窗口
  minimize: () => ipcRenderer.invoke('win:minimize'),
  maximize: () => ipcRenderer.invoke('win:maximize'),
  close: () => ipcRenderer.invoke('win:close'),
  quit: () => ipcRenderer.invoke('win:quit'),

  // 开机自启
  getAutoStart: () => ipcRenderer.invoke('autostart:get'),
  setAutoStart: (enabled) => ipcRenderer.invoke('autostart:set', enabled),

  // 事件
  onLog: (handler) => subscribe('bot:log', handler),
  onStatus: (handler) => subscribe('bot:status', handler),
  onStats: (handler) => subscribe('bot:stats', handler),
  onSessionUpdated: (handler) => subscribe('session:updated', handler),
})
