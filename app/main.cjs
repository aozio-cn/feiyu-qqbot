/**
 * Electron 主进程（CommonJS 入口）。
 *
 * Electron 的 ESM 主进程加载器在解析部分纯 ESM 包时会出错，
 * 因此入口用 CJS，业务模块通过动态 import() 载入。
 */

const { app, BrowserWindow, dialog, ipcMain, shell, Tray, Menu, nativeImage } = require('electron')
const { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } = require('node:fs')
const { join } = require('node:path')
const { pathToFileURL } = require('node:url')

// __dirname 在打包版是 <程序目录>\resources\app\app，在开发版是 <项目>\app。
// 打包版的数据放在 <程序目录>\data（用户可见、随文件夹迁移）；
// 开发版放在项目根目录 data/。
const codeRoot = join(__dirname, '..')                    // resources/app 或 项目根
const packaged = existsSync(join(codeRoot, '..', '..', 'electron.exe'))
const appRoot = packaged ? join(codeRoot, '..', '..') : codeRoot
// 核心模块始终相对代码根解析（打包版是 resources/app，开发版是项目根）
const coreRoot = codeRoot
const dataDir = join(appRoot, 'data')

let win = null
let tray = null
let engine = null
let configStore = null
let plugins = null
let mods = null
/** 用户按了「退出」，此时关闭窗口不再拦截 */
let quitting = false

/**
 * 动态载入核心模块。
 * @returns {Promise<object>}
 */
async function loadCore() {
  if (mods !== null) return mods
  const coreUrl = (name) => pathToFileURL(join(coreRoot, 'core', name)).href
  const [configMod, llmMod, pluginMod, engineMod] = await Promise.all([
    import(coreUrl('config.js')),
    import(coreUrl('llm.js')),
    import(coreUrl('plugins.js')),
    import(coreUrl('engine.js')),
  ])
  mods = { configMod, llmMod, pluginMod, engineMod }
  return mods
}

/** 简单日志 */
const log = {
  info: (m) => console.log('[info]', m),
  warn: (m) => console.warn('[warn]', m),
  error: (m) => console.error('[error]', m),
}

/**
 * 目录体积。
 * @param {string} dir
 */
function dirUsage(dir) {
  let bytes = 0
  let files = 0
  const walk = (p) => {
    if (!existsSync(p)) return
    for (const entry of readdirSync(p, { withFileTypes: true })) {
      const full = join(p, entry.name)
      if (entry.isDirectory()) walk(full)
      else {
        try {
          bytes += statSync(full).size
          files += 1
        } catch {}
      }
    }
  }
  walk(dir)
  return { bytes, files }
}

function ensureEngine() {
  if (engine !== null) return engine
  const { engineMod } = mods
  engine = new engineMod.BotEngine({
    config: configStore.read(),
    dataDir,
    plugins,
  })
  engine.on('log', (entry) => win?.webContents.send('bot:log', entry))
  engine.on('status', (payload) => win?.webContents.send('bot:status', payload))
  engine.on('stats', (payload) => win?.webContents.send('bot:stats', payload))
  engine.on('session-updated', (payload) => win?.webContents.send('session:updated', payload))
  return engine
}

function createWindow() {
  // 记住上次的窗口大小和位置，下次打开还原
  const bounds = loadWindowBounds()
  win = new BrowserWindow({
    width: bounds.width,
    height: bounds.height,
    ...bounds.x === undefined ? {} : { x: bounds.x, y: bounds.y },
    minWidth: 900,
    minHeight: 620,
    frame: false,
    resizable: true,
    maximizable: true,
    backgroundColor: '#0a0e1a',
    show: false,
    icon: join(coreRoot, 'ui', 'icon.png'),
    webPreferences: {
      preload: join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      // 后台时降低渲染节奏，减少常驻 CPU
      backgroundThrottling: true,
    },
  })

  if (bounds.maximized) win.maximize()

  void win.loadFile(join(coreRoot, 'ui', 'index.html'))
  win.once('ready-to-show', () => win.show())

  // 记录窗口几何，关闭/改变时保存（节流，避免拖拽时频繁写盘）
  let saveTimer = null
  const rememberBounds = () => {
    if (win === null || win.isDestroyed()) return
    if (saveTimer !== null) return
    saveTimer = setTimeout(() => {
      saveTimer = null
      if (win === null || win.isDestroyed()) return
      const isMax = win.isMaximized()
      const current = isMax ? win.getNormalBounds() : win.getBounds()
      saveWindowBounds({ ...current, maximized: isMax })
    }, 600)
  }
  win.on('resize', rememberBounds)
  win.on('move', rememberBounds)
  win.on('maximize', rememberBounds)
  win.on('unmaximize', rememberBounds)

  // 关闭按钮：收进托盘继续运行，而不是退出
  win.on('close', (event) => {
    if (quitting) return
    event.preventDefault()
    hideToTray()
  })

  win.on('closed', () => {
    win = null
  })
}

/** 窗口几何配置路径 */
function windowStatePath() {
  return join(dataDir, 'window.json')
}

/**
 * 读取上次的窗口位置和大小。
 * @returns {{width: number, height: number, x?: number, y?: number, maximized?: boolean}}
 */
function loadWindowBounds() {
  const fallback = { width: 1180, height: 800, maximized: false }
  try {
    const file = windowStatePath()
    if (!existsSync(file)) return fallback
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    const width = Number(saved.width)
    const height = Number(saved.height)
    if (!Number.isFinite(width) || !Number.isFinite(height)) return fallback
    // 夹在合理范围内，避免上次在副屏最大化后主屏看不到窗口
    return {
      width: Math.min(Math.max(Math.round(width), 900), 3840),
      height: Math.min(Math.max(Math.round(height), 620), 2160),
      ...Number.isFinite(Number(saved.x)) ? { x: Math.round(Number(saved.x)) } : {},
      ...Number.isFinite(Number(saved.y)) ? { y: Math.round(Number(saved.y)) } : {},
      maximized: saved.maximized === true,
    }
  } catch {
    return fallback
  }
}

/**
 * 保存窗口几何。
 * @param {object} bounds
 */
function saveWindowBounds(bounds) {
  try {
    mkdirSync(dataDir, { recursive: true })
    writeFileSync(windowStatePath(), JSON.stringify(bounds), 'utf8')
  } catch {}
}

/** 收到托盘，提示一次 */
function hideToTray() {
  win?.hide()
  if (tray !== null) {
    tray.displayBalloon?.({
      title: '肥肥鱼还在运行',
      content: '点托盘图标可以打开窗口，右键可以退出。',
      iconType: 'info',
      noSound: true,
    })
  }
}

/** 显示窗口 */
function showWindow() {
  if (win === null) {
    createWindow()
    return
  }
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

/** 创建系统托盘 */
function createTray() {
  const iconPath = join(coreRoot, 'ui', 'icon.png')
  let icon = existsSync(iconPath) ? nativeImage.createFromPath(iconPath) : nativeImage.createEmpty()
  if (!icon.isEmpty()) icon = icon.resize({ width: 16, height: 16 })

  tray = new Tray(icon)
  tray.setToolTip('肥肥鱼 QQ 机器人')

  const refreshMenu = () => {
    const status = engine?.status ?? 'stopped'
    const running = status === 'running' || status === 'starting' || status === 'reconnecting'
    const label = {
      stopped: '未启动',
      starting: '正在连接',
      running: '运行中',
      reconnecting: '重连中',
      error: '启动失败',
    }[status] ?? status

    tray.setContextMenu(Menu.buildFromTemplate([
      { label: `状态：${label}`, enabled: false },
      { type: 'separator' },
      { label: '打开窗口', click: showWindow },
      {
        label: running ? '停止运行' : '开始运行',
        click: async () => {
          try {
            if (running) await engine?.stop()
            else {
              const bot = ensureEngine()
              bot.setConfig(configStore.read())
              await bot.start()
            }
          } catch (error) {
            dialog.showErrorBox('操作失败', error instanceof Error ? error.message : String(error))
          }
          refreshMenu()
        },
      },
      { type: 'separator' },
      {
        label: '退出',
        click: async () => {
          quitting = true
          if (engine !== null) await engine.stop()
          app.quit()
        },
      },
    ]))
  }

  refreshMenu()
  tray.on('click', showWindow)
  tray.on('double-click', showWindow)
  // 状态变化时刷新菜单上的文案
  engine?.on('status', refreshMenu)
  tray._refreshMenu = refreshMenu
}

// ── 开机自启 ──────────────────────────────────────────────────────

/** 当前是否已设置开机自启 */
function isAutoStartEnabled() {
  const execPath = packaged ? join(appRoot, 'electron.exe') : process.execPath
  const target = packaged ? [] : [appRoot]
  const settings = app.getLoginItemSettings({ path: execPath, args: target })
  return settings.openAtLogin === true
}

/**
 * 设置开机自启。
 * @param {boolean} enabled
 * @returns {{ok: boolean, enabled: boolean, message?: string}}
 */
function setAutoStart(enabled) {
  try {
    // 绿色版没有安装程序，用注册表项写启动命令最稳
    if (packaged) {
      const execPath = join(appRoot, 'electron.exe')
      app.setLoginItemSettings({ openAtLogin: Boolean(enabled), path: execPath, args: [] })
    } else {
      app.setLoginItemSettings({ openAtLogin: Boolean(enabled), path: process.execPath, args: [appRoot] })
    }
    const now = isAutoStartEnabled()
    if (now !== Boolean(enabled)) {
      return {
        ok: false,
        enabled: now,
        message: '系统没有接受自启设置。请把整个程序文件夹放在固定位置再试。',
      }
    }
    return { ok: true, enabled: now }
  } catch (error) {
    return { ok: false, enabled: false, message: error instanceof Error ? error.message : String(error) }
  }
}

// ── IPC ──────────────────────────────────────────────────────────

function registerIpc() {
  ipcMain.handle('config:get', () => configStore.read())
  ipcMain.handle('config:presets', () => mods.configMod.PROVIDER_PRESETS)
  ipcMain.handle('config:defaults', () => mods.configMod.defaultConfig())

  ipcMain.handle('config:save', (_e, partial) => {
    const next = configStore.patch(partial)
    ensureEngine().setConfig(next)
    return next
  })

  ipcMain.handle('llm:test', async (_e, llm) => {
    try {
      mods.llmMod.normalizeBaseUrl(llm.baseUrl)
    } catch (error) {
      return { ok: false, message: error instanceof Error ? error.message : String(error) }
    }
    return mods.llmMod.testConnection(llm)
  })

  ipcMain.handle('bot:start', async () => {
    const bot = ensureEngine()
    bot.setConfig(configStore.read())
    await bot.start()
    return { status: bot.status, stats: bot.stats }
  })

  ipcMain.handle('bot:stop', async () => {
    if (engine !== null) await engine.stop()
    return { status: engine?.status ?? 'stopped' }
  })

  ipcMain.handle('bot:state', () => {
    const bot = ensureEngine()
    return { status: bot.status, stats: bot.stats, logs: bot.logs }
  })

  ipcMain.handle('sessions:list', () => {
    const store = ensureEngine().sessions
    return { sessions: store.list(), usage: store.usage() }
  })

  ipcMain.handle('sessions:clear', (_e, key) => {
    const store = ensureEngine().sessions
    const idx = String(key).indexOf(':')
    const scope = String(key).slice(0, idx)
    const peerId = String(key).slice(idx + 1)
    store.clear(store.get(scope, peerId))
    return { ok: true }
  })

  ipcMain.handle('sessions:remove', (_e, key) => {
    ensureEngine().sessions.remove(String(key))
    return { ok: true }
  })

  ipcMain.handle('sessions:turns', (_e, key) => {
    const store = ensureEngine().sessions
    const idx = String(key).indexOf(':')
    return store.get(String(key).slice(0, idx), String(key).slice(idx + 1)).turns
  })

  ipcMain.handle('storage:usage', () => {
    const sessions = ensureEngine().sessions.usage()
    const media = dirUsage(join(dataDir, 'media'))
    return { sessions, media, dataDir, total: sessions.bytes + media.bytes }
  })

  ipcMain.handle('storage:clean-media', () => {
    const before = dirUsage(join(dataDir, 'media'))
    rmSync(join(dataDir, 'media'), { recursive: true, force: true })
    mkdirSync(join(dataDir, 'media'), { recursive: true })
    return { freed: before.bytes, files: before.files }
  })

  ipcMain.handle('storage:open-folder', () => {
    void shell.openPath(dataDir)
    return dataDir
  })

  ipcMain.handle('plugins:list', () => plugins.loadAll())

  ipcMain.handle('plugins:import', async () => {
    const picked = await dialog.showOpenDialog(win, {
      title: '选择插件文件',
      filters: [{ name: '插件', extensions: ['js', 'mjs'] }],
      properties: ['openFile'],
    })
    if (picked.canceled || picked.filePaths.length === 0) return { canceled: true }
    const manifest = await plugins.importFile(picked.filePaths[0])
    return { canceled: false, manifest }
  })

  ipcMain.handle('plugins:remove', async (_e, key) => {
    await plugins.remove(String(key))
    return { ok: true }
  })

  ipcMain.handle('plugins:toggle', async (_e, key, enabled) => {
    plugins.setEnabled(String(key), Boolean(enabled))
    await plugins.loadAll()
    return { ok: true }
  })

  ipcMain.handle('win:minimize', () => win?.minimize())
  ipcMain.handle('win:maximize', () => {
    if (win === null) return
    if (win.isMaximized()) win.unmaximize()
    else win.maximize()
  })
  // 关闭按钮改为收进托盘：机器人继续在线
  ipcMain.handle('win:close', () => {
    hideToTray()
    return { minimizedToTray: true }
  })
  ipcMain.handle('win:quit', async () => {
    quitting = true
    if (engine !== null) await engine.stop()
    app.quit()
  })

  ipcMain.handle('autostart:get', () => ({ enabled: isAutoStartEnabled() }))
  ipcMain.handle('autostart:set', (_e, enabled) => setAutoStart(enabled))
}

// ── 生命周期 ─────────────────────────────────────────────────────

app.whenReady().then(async () => {
  try {
    mkdirSync(dataDir, { recursive: true })
    mkdirSync(join(dataDir, 'sessions'), { recursive: true })
    mkdirSync(join(dataDir, 'plugins'), { recursive: true })
    mkdirSync(join(dataDir, 'media'), { recursive: true })

    const { configMod, pluginMod } = await loadCore()
    configStore = new configMod.ConfigStore(dataDir)

    plugins = new pluginMod.PluginHost(
      join(coreRoot, 'core', 'plugins'),
      join(dataDir, 'plugins'),
      log,
    )
    await plugins.loadAll()

    ensureEngine()
    registerIpc()
    createWindow()
    createTray()

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow()
      else showWindow()
    })
  } catch (error) {
    const detail = error instanceof Error ? (error.stack ?? error.message) : String(error)
    console.error('启动失败:', detail)
    // 同时落盘：绿色版可能没有控制台，错误对话框也抓不到内容
    try {
      writeFileSync(join(dataDir, 'startup-error.log'), `${new Date().toISOString()}\n${detail}\n`, 'utf8')
    } catch {}
    dialog.showErrorBox('启动失败', detail)
    app.quit()
  }
})

// 窗口全部关闭时不退出：留在托盘里继续在线
app.on('window-all-closed', () => {
  // 由托盘菜单的「退出」负责真正结束进程
})

app.on('before-quit', async () => {
  quitting = true
  if (engine !== null) await engine.stop()
})
