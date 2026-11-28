/**
 * 界面逻辑。
 *
 * 负责表单与主进程之间的同步：改动即保存，运行状态实时刷新。
 */

const $ = (id) => document.getElementById(id)

/** 当前配置（内存副本） */
let config = null
/** 机器人是否在运行 */
let running = false
/** 日志缓冲 */
let logs = []
/** 本次运行的开始时间戳，用于本地计算时长 */
let runningSince = 0

const STATUS_TEXT = {
  stopped: '未启动',
  starting: '正在连接',
  running: '运行中',
  reconnecting: '重连中',
  error: '启动失败',
}

// ── 工具函数 ─────────────────────────────────────────────────────

function fmtBytes(bytes) {
  if (!bytes) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

function fmtTime(ts) {
  const d = new Date(ts)
  return d.toLocaleString('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit' })
}

function fmtUptime(ms) {
  if (!ms) return '—'
  const s = Math.floor(ms / 1000)
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  if (h > 0) return `${h}时${m}分`
  if (m > 0) return `${m}分${s % 60}秒`
  return `${s}秒`
}

function splitLines(text) {
  return String(text ?? '')
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean)
}

/** 保存配置并提示 */
let toastTimer = null
async function save(partial, { silent = false } = {}) {
  config = await window.api.saveConfig(partial)
  if (!silent) {
    const toast = $('saveToast')
    toast.classList.add('show')
    clearTimeout(toastTimer)
    toastTimer = setTimeout(() => toast.classList.remove('show'), 1400)
  }
}

// ── 导航 ─────────────────────────────────────────────────────────

document.querySelectorAll('.nav-item').forEach((button) => {
  button.addEventListener('click', () => {
    document.querySelectorAll('.nav-item').forEach((b) => b.classList.remove('active'))
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'))
    button.classList.add('active')
    $(`tab-${button.dataset.tab}`).classList.add('active')
    if (button.dataset.tab === 'sessions') void refreshSessions()
    if (button.dataset.tab === 'plugins') void refreshPlugins()
  })
})

// ── 窗口按钮 ─────────────────────────────────────────────────────

$('btnMin').addEventListener('click', () => window.api.minimize())
$('btnMax').addEventListener('click', () => window.api.maximize())
$('btnClose').addEventListener('click', () => window.api.close())

// ── 开机自启 ─────────────────────────────────────────────────────

async function syncAutoStart() {
  const state = await window.api.getAutoStart()
  $('autoStart').checked = state.enabled === true
}

$('autoStart').addEventListener('change', async () => {
  const wanted = $('autoStart').checked
  const outcome = await window.api.setAutoStart(wanted)
  $('autoStart').checked = outcome.enabled === true
  if (!outcome.ok && outcome.message) alert(`没能设置开机自启：\n${outcome.message}`)
})

// ── 状态 ─────────────────────────────────────────────────────────

function applyStatus(payload) {
  const { status, detail } = payload
  const pill = $('statusPill')
  pill.classList.remove('running', 'error')
  if (status === 'running' || status === 'starting' || status === 'reconnecting') pill.classList.add('running')
  if (status === 'error') pill.classList.add('error')
  $('statusText').textContent = STATUS_TEXT[status] ?? status

  running = status === 'running' || status === 'starting' || status === 'reconnecting'
  const button = $('btnToggle')
  button.textContent = running ? '停止运行' : '开始运行'
  button.classList.toggle('danger', running)

  const heroEmoji = $('heroEmoji')
  const heroTitle = $('heroTitle')
  const heroSub = $('heroSub')

  if (status === 'running') {
    heroEmoji.textContent = '😊'
    heroTitle.textContent = '在线中'
    heroSub.textContent = '去 QQ 里找机器人聊天吧，私聊或者群里 @ 它都行。'
  } else if (status === 'starting' || status === 'reconnecting') {
    heroEmoji.textContent = '⏳'
    heroTitle.textContent = status === 'reconnecting' ? '正在重连' : '正在连接'
    heroSub.textContent = detail ?? '正在和 QQ 建立连接…'
  } else if (status === 'error') {
    heroEmoji.textContent = '😵'
    heroTitle.textContent = '启动失败'
    heroSub.textContent = detail ?? '看看下面的日志里写了什么原因。'
  } else {
    heroEmoji.textContent = '🐟'
    heroTitle.textContent = '准备就绪'
    heroSub.textContent = '填好接口和机器人信息，点下面的按钮开始。'
  }
}

function applyStats(stats) {
  $('statIn').textContent = stats.messagesIn ?? 0
  $('statOut').textContent = stats.messagesOut ?? 0
  $('statTokens').textContent = (stats.tokens ?? 0).toLocaleString()
  $('statUptime').textContent = fmtUptime(stats.uptimeMs)
}

/** 待渲染的日志，攒一帧再统一插入，避免逐条触发重排 */
let pendingLogs = []
let logFrame = 0

/**
 * 把日志加入队列，用 requestAnimationFrame 合并渲染。
 *
 * 聊天时日志来得又快又碎，每来一条就 append + 读 scrollHeight，
 * 会反复触发强制重排，是界面发卡的主要原因。
 *
 * @param {{level: string, text: string, at: number}} entry
 */
function appendLog(entry) {
  logs.push(entry)
  if (logs.length > 400) logs = logs.slice(-400)
  pendingLogs.push(entry)
  if (pendingLogs.length > 200) pendingLogs = pendingLogs.slice(-200)

  if (logFrame !== 0) return
  logFrame = requestAnimationFrame(() => {
    logFrame = 0
    const body = $('logBody')
    const batch = pendingLogs
    pendingLogs = []

    // 一次性拼好再插入，只触发一次重排
    const fragment = document.createDocumentFragment()
    for (const item of batch) {
      const line = document.createElement('div')
      line.className = `log-line log-${item.level}`
      const time = document.createElement('span')
      time.className = 'log-time'
      time.textContent = new Date(item.at).toLocaleTimeString('zh-CN', { hour12: false })
      const text = document.createElement('span')
      text.className = 'log-text'
      text.textContent = item.text
      line.append(time, text)
      fragment.appendChild(line)
    }

    const nearBottom = body.scrollHeight - body.scrollTop - body.clientHeight < 80
    body.appendChild(fragment)

    // 节点太多会拖慢渲染，只保留最后 300 条
    while (body.childElementCount > 300) body.removeChild(body.firstElementChild)
    if (nearBottom) body.scrollTop = body.scrollHeight
  })
}

// ── 开始 / 停止 ──────────────────────────────────────────────────

$('btnToggle').addEventListener('click', async () => {
  const button = $('btnToggle')
  button.disabled = true
  try {
    if (running) {
      await window.api.stop()
      applyStatus({ status: 'stopped' })
    } else {
      applyStatus({ status: 'starting', detail: '正在连接 QQ…' })
      const state = await window.api.start()
      applyStatus({ status: state.status })
      applyStats(state.stats)
    }
  } catch (error) {
    applyStatus({ status: 'error', detail: error?.message ?? String(error) })
    appendLog({ level: 'error', text: error?.message ?? String(error), at: Date.now() })
  } finally {
    button.disabled = false
  }
})

$('btnClearLog').addEventListener('click', () => {
  logs = []
  $('logBody').innerHTML = ''
})

// ── 接口页 ───────────────────────────────────────────────────────

let presets = []

function renderPresets() {
  const grid = $('presetGrid')
  grid.innerHTML = ''
  for (const preset of presets) {
    const button = document.createElement('button')
    button.className = 'preset'
    button.dataset.id = preset.id
    button.innerHTML = `<strong></strong><span></span>`
    button.querySelector('strong').textContent = preset.label
    button.querySelector('span').textContent = preset.note
    if (config.llm.presetId === preset.id) button.classList.add('active')
    button.addEventListener('click', async () => {
      document.querySelectorAll('.preset').forEach((p) => p.classList.remove('active'))
      button.classList.add('active')
      const patch = { llm: { ...config.llm, presetId: preset.id } }
      if (preset.baseUrl) patch.llm.baseUrl = preset.baseUrl
      if (preset.model) patch.llm.model = preset.model
      await save(patch)
      syncApiForm()
    })
    grid.appendChild(button)
  }
}

function syncApiForm() {
  $('apiBaseUrl').value = config.llm.baseUrl
  $('apiKey').value = config.llm.apiKey
  $('apiModel').value = config.llm.model
  $('apiTemp').value = config.llm.temperature
  $('apiMaxTokens').value = config.llm.maxTokens
}

/** 收集接口表单 */
function readApiForm() {
  return {
    ...config.llm,
    baseUrl: $('apiBaseUrl').value.trim(),
    apiKey: $('apiKey').value.trim(),
    model: $('apiModel').value.trim(),
    temperature: Number($('apiTemp').value) || 0,
    maxTokens: Number($('apiMaxTokens').value) || 2048,
  }
}

for (const id of ['apiBaseUrl', 'apiModel', 'apiTemp', 'apiMaxTokens']) {
  $(id).addEventListener('change', () => save({ llm: readApiForm() }))
}
$('apiKey').addEventListener('change', () => save({ llm: readApiForm() }))

$('btnRevealKey').addEventListener('click', () => {
  const input = $('apiKey')
  const show = input.type === 'password'
  input.type = show ? 'text' : 'password'
  $('btnRevealKey').textContent = show ? '隐藏' : '显示'
})

$('btnTestApi').addEventListener('click', async () => {
  const button = $('btnTestApi')
  const result = $('apiResult')
  button.disabled = true
  result.className = 'result'
  result.textContent = '正在测试…'
  try {
    const outcome = await window.api.testLlm(readApiForm())
    result.className = `result ${outcome.ok ? 'ok' : 'err'}`
    result.textContent = (outcome.ok ? '✓ ' : '✗ ') + outcome.message
    if (Array.isArray(outcome.models) && outcome.models.length > 0) {
      const list = $('modelList')
      list.innerHTML = ''
      for (const model of outcome.models.slice(0, 200)) {
        const option = document.createElement('option')
        option.value = model
        list.appendChild(option)
      }
    }
  } catch (error) {
    result.className = 'result err'
    result.textContent = `✗ ${error?.message ?? error}`
  } finally {
    button.disabled = false
  }
})

// ── 机器人页 ─────────────────────────────────────────────────────

function syncQqForm() {
  $('qqAppId').value = config.qq.appId
  $('qqAppSecret').value = config.qq.appSecret
  $('qqRequireMention').checked = config.qq.requireMention === true
  $('qqMaxReplyChars').value = config.qq.maxReplyChars
  $('qqAllowC2C').value = (config.qq.allowC2C ?? []).join('\n')
  $('qqAllowGroups').value = (config.qq.allowGroups ?? []).join('\n')
}

function readQqForm() {
  return {
    ...config.qq,
    appId: $('qqAppId').value.trim(),
    appSecret: $('qqAppSecret').value.trim(),
    requireMention: $('qqRequireMention').checked,
    maxReplyChars: Number($('qqMaxReplyChars').value) || 1800,
    allowC2C: splitLines($('qqAllowC2C').value),
    allowGroups: splitLines($('qqAllowGroups').value),
  }
}

for (const id of ['qqAppId', 'qqAppSecret', 'qqMaxReplyChars', 'qqAllowC2C', 'qqAllowGroups']) {
  $(id).addEventListener('change', () => save({ qq: readQqForm() }))
}
$('qqRequireMention').addEventListener('change', () => save({ qq: readQqForm() }))

$('btnRevealSecret').addEventListener('click', () => {
  const input = $('qqAppSecret')
  const show = input.type === 'password'
  input.type = show ? 'text' : 'password'
  $('btnRevealSecret').textContent = show ? '隐藏' : '显示'
})

// ── 人格页 ───────────────────────────────────────────────────────

function syncPromptForm() {
  $('promptSystem').value = config.prompt.system
  $('promptGroup').value = config.prompt.groupExtra
  $('mediaVoice').checked = config.media.voiceEnabled === true
  $('mediaVision').checked = config.media.visionEnabled === true
  $('mediaVoiceId').value = config.media.voiceId
}

$('promptSystem').addEventListener('change', () =>
  save({ prompt: { ...config.prompt, system: $('promptSystem').value } }))
$('promptGroup').addEventListener('change', () =>
  save({ prompt: { ...config.prompt, groupExtra: $('promptGroup').value } }))

$('btnResetPrompt').addEventListener('click', async () => {
  const defaults = await window.api.getDefaults()
  $('promptSystem').value = defaults.prompt.system
  await save({ prompt: { ...config.prompt, system: defaults.prompt.system } })
  syncPromptForm()
})

$('mediaVoice').addEventListener('change', () =>
  save({ media: { ...config.media, voiceEnabled: $('mediaVoice').checked } }))
$('mediaVision').addEventListener('change', () =>
  save({ media: { ...config.media, visionEnabled: $('mediaVision').checked } }))
$('mediaVoiceId').addEventListener('change', () =>
  save({ media: { ...config.media, voiceId: $('mediaVoiceId').value } }))

// ── 上下文页 ─────────────────────────────────────────────────────

const turnsSlider = $('contextTurns')

turnsSlider.addEventListener('input', () => {
  $('turnsValue').textContent = turnsSlider.value
})
turnsSlider.addEventListener('change', () =>
  save({ context: { ...config.context, historyTurns: Number(turnsSlider.value) } }))

$('contextMaxChars').addEventListener('change', () =>
  save({ context: { ...config.context, maxCharsPerMessage: Number($('contextMaxChars').value) || 4000 } }))

function syncContextForm() {
  turnsSlider.value = config.context.historyTurns
  $('turnsValue').textContent = config.context.historyTurns
  $('contextMaxChars').value = config.context.maxCharsPerMessage
}

// ── 插件页 ───────────────────────────────────────────────────────

async function refreshPlugins() {
  const { loaded, errors } = await window.api.listPlugins()
  const list = $('pluginList')
  list.innerHTML = ''

  if (loaded.length === 0) {
    list.innerHTML = '<div class="empty">还没有插件</div>'
  }

  for (const plugin of loaded) {
    const item = document.createElement('div')
    item.className = 'plugin-item'
    item.innerHTML = `
      <div class="plugin-main">
        <div class="plugin-icon">🧩</div>
        <div class="plugin-text">
          <strong></strong>
          <span></span>
        </div>
      </div>
      <div class="plugin-actions">
        <span class="badge"></span>
        <label class="switch">
          <input type="checkbox" />
          <span class="slider"></span>
        </label>
      </div>`

    item.querySelector('strong').textContent = plugin.name
    item.querySelector('.plugin-text span').textContent = plugin.description || '（没有说明）'
    const badge = item.querySelector('.badge')
    badge.textContent = plugin.source === 'builtin' ? '内置' : '已导入'
    if (plugin.source === 'builtin') badge.classList.add('builtin')

    const toggle = item.querySelector('input')
    toggle.checked = plugin.enabled !== false
    toggle.addEventListener('change', async () => {
      await window.api.togglePlugin(plugin.key, toggle.checked)
      await refreshPlugins()
    })

    if (plugin.source !== 'builtin') {
      const remove = document.createElement('button')
      remove.className = 'btn btn-ghost btn-sm'
      remove.textContent = '删除'
      remove.addEventListener('click', async () => {
        await window.api.removePlugin(plugin.key)
        await refreshPlugins()
      })
      item.querySelector('.plugin-actions').appendChild(remove)
    }

    list.appendChild(item)
  }

  if (errors.length > 0) {
    const warn = document.createElement('div')
    warn.className = 'empty'
    warn.style.color = 'var(--err)'
    warn.textContent = `${errors.length} 个插件加载失败：${errors.map((e) => e.message).join('；')}`
    list.appendChild(warn)
  }
}

$('btnImportPlugin').addEventListener('click', async () => {
  try {
    const outcome = await window.api.importPlugin()
    if (!outcome.canceled) await refreshPlugins()
  } catch (error) {
    alert(`导入失败：${error?.message ?? error}`)
  }
})

// ── 记录页 ───────────────────────────────────────────────────────

async function refreshSessions() {
  const [{ sessions, usage }, storage] = await Promise.all([
    window.api.listSessions(),
    window.api.storageUsage(),
  ])

  $('usageSessions').textContent = fmtBytes(storage.sessions.bytes)
  $('usageMedia').textContent = fmtBytes(storage.media.bytes)
  $('usageTotal').textContent = fmtBytes(storage.total)

  const list = $('sessionList')
  list.innerHTML = ''

  if (sessions.length === 0) {
    list.innerHTML = '<div class="empty">还没有聊天记录</div>'
    return
  }

  for (const session of sessions) {
    const item = document.createElement('div')
    item.className = 'session-item'
    const label = session.displayName || session.peerId.slice(0, 14) + '…'
    const scopeText = session.scope === 'group' ? '群聊' : '私聊'
    item.innerHTML = `
      <div class="session-main">
        <strong></strong>
        <div class="session-meta">
          <span></span>
          <span></span>
          <span></span>
        </div>
      </div>
      <div class="session-actions">
        <button class="btn btn-ghost btn-sm" data-act="clear">清空对话</button>
        <button class="btn btn-ghost btn-sm" data-act="delete">删除</button>
      </div>`

    item.querySelector('strong').textContent = `${scopeText} · ${label}`
    const meta = item.querySelectorAll('.session-meta span')
    meta[0].textContent = `${session.turns} 条消息`
    meta[1].textContent = fmtBytes(session.bytes)
    meta[2].textContent = fmtTime(session.updatedAt)

    item.querySelector('[data-act="clear"]').addEventListener('click', async () => {
      if (!confirm(`清空「${label}」的所有对话内容？\n机器人会忘记和这个人的聊天记录。`)) return
      await window.api.clearSession(session.key)
      await refreshSessions()
    })

    item.querySelector('[data-act="delete"]').addEventListener('click', async () => {
      if (!confirm(`彻底删除「${label}」的会话？\n记录文件会被删除，无法恢复。`)) return
      await window.api.removeSession(session.key)
      await refreshSessions()
    })

    list.appendChild(item)
  }
}

$('btnRefreshSessions').addEventListener('click', () => refreshSessions())

$('btnCleanMedia').addEventListener('click', async () => {
  const outcome = await window.api.cleanMedia()
  alert(`已清理 ${fmtBytes(outcome.freed)}（${outcome.files} 个文件）\n聊天记录不受影响。`)
  await refreshSessions()
})

$('btnOpenData').addEventListener('click', () => window.api.openDataFolder())

// ── 启动 ─────────────────────────────────────────────────────────

async function boot() {
  config = await window.api.getConfig()
  presets = await window.api.getPresets()

  renderPresets()
  syncApiForm()
  syncQqForm()
  syncPromptForm()
  syncContextForm()
  await syncAutoStart()

  const state = await window.api.botState()
  applyStatus({ status: state.status })
  applyStats(state.stats)
  for (const entry of state.logs ?? []) appendLog(entry)

  window.api.onLog(appendLog)
  window.api.onStatus(applyStatus)
  window.api.onStats((stats) => {
    applyStats(stats)
    if (stats.startedAt) runningSince = stats.startedAt
  })
  window.api.onSessionUpdated(() => {
    if ($('tab-sessions').classList.contains('active')) void refreshSessions()
  })

  // 运行时长在本地算，不再每秒向主进程要一次状态
  // （原来每秒一次 IPC + JSON 序列化，是界面发卡的另一个来源）
  setInterval(() => {
    if (!running || runningSince === 0) return
    $('statUptime').textContent = fmtUptime(Date.now() - runningSince)
  }, 1000)
}

void boot()
