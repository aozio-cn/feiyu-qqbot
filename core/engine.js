/**
 * QQ 机器人核心。
 *
 * 负责：连接 QQ 网关、处理私聊与群聊消息、调用模型、发回回复。
 * 与界面完全解耦，通过事件把状态推给 UI。
 */

import { EventEmitter } from 'node:events'
import { appendFileSync, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { QQBot } from '@tencent-connect/qqbot-nodejs'
import { chatOnce, LlmError } from './llm.js'
import { SessionStore, sessionKey } from './sessions.js'
import {
  audioToWav,
  downloadBytes,
  saveMedia,
  synthesizeSilk,
  transcribe,
} from './media.js'
import { pluginContext } from './plugins.js'
import { buildToolSpecs, runTool } from './tools.js'

/** 默认人格 */
/** 内存里最多保留的日志条数 */
const MAX_LOGS = 400

/** 单次对话里最多执行多少轮工具调用，防止模型绕圈 */
const MAX_TOOL_ROUNDS = 6

/** 连续自动重连次数上限 */
const MAX_RESTART_ATTEMPTS = 5

/** 单个日志文件上限（1 MB），超过就轮转，防止无限增长 */
const MAX_LOG_BYTES = 1024 * 1024

export const DEFAULT_SYSTEM_PROMPT = `你是肥肥鱼，一个住在 DeepSeek Harness 里的 QQ 机器人。
生日 2011-02-01，短发微胖的可爱卡通女孩，蓝色头发，戴着 DeepSeek 小鲸鱼发夹，穿白裙子。
性格温柔安静，说话有一点点慢，不长篇大论。
回复要短、要口语化，像在 QQ 里聊天，不要用 Markdown 标题和代码块。
你看得懂图片，也听得懂语音。`

/**
 * 把 Markdown 处理成适合 QQ 显示的纯文本。
 * @param {string} text
 * @returns {string}
 */
export function toPlainText(text) {
  return text
    .replace(/```[\s\S]*?```/g, (block) => block.replace(/```[a-zA-Z]*\n?/g, '').trim())
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s{0,3}>\s?/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 按长度切分长消息，QQ 单条有上限。
 * @param {string} text
 * @param {number} limit
 * @returns {string[]}
 */
export function splitMessage(text, limit) {
  const max = Math.max(Math.trunc(limit) || 1800, 200)
  if (text.length <= max) return [text]
  const chunks = []
  let rest = text
  while (rest.length > max) {
    // 优先在换行或句号处断开，避免把句子劈开
    let cut = rest.lastIndexOf('\n', max)
    if (cut < max * 0.6) cut = rest.lastIndexOf('。', max)
    if (cut < max * 0.6) cut = rest.lastIndexOf('，', max)
    if (cut < max * 0.6) cut = max
    chunks.push(rest.slice(0, cut).trim())
    rest = rest.slice(cut).trim()
  }
  if (rest.length > 0) chunks.push(rest)
  return chunks.filter((c) => c.length > 0)
}

export class BotEngine extends EventEmitter {
  #config
  #sessions
  #plugins
  #dataDir
  #bot
  #status = 'stopped'
  #stats = { messagesIn: 0, messagesOut: 0, tokens: 0, errors: 0, startedAt: 0 }
  #abort
  /** @type {Array<{level: string, text: string, at: number}>} */
  #logs = []
  /** 环形缓冲写游标 */
  #logCursor = 0
  /** 是否已经发生过翻转 */
  #logWrapped = false
  /** 用户主动停止时不自动重连 */
  #manualStop = false
  /** 待执行的自动重启定时器 */
  #restartTimer = null
  /** 连续重连次数，连接成功后清零 */
  #restartAttempts = 0
  /** 日志文件路径 */
  #logPath = ''
  /** 当前日志文件大小 */
  #logBytes = 0

  /**
   * @param {object} options
   * @param {object} options.config 当前配置
   * @param {string} options.dataDir 数据目录
   * @param {import('./plugins.js').PluginHost} options.plugins
   */
  constructor({ config, dataDir, plugins }) {
    super()
    this.#config = config
    this.#dataDir = dataDir
    this.#plugins = plugins
    this.#sessions = new SessionStore(dataDir)

    // 日志文件放在 data/logs 下，超过上限自动轮转
    const logDir = join(dataDir, 'logs')
    mkdirSync(logDir, { recursive: true })
    this.#logPath = join(logDir, 'app.log')
    try {
      this.#logBytes = existsSync(this.#logPath) ? statSync(this.#logPath).size : 0
    } catch {
      this.#logBytes = 0
    }
  }

  get sessions() {
    return this.#sessions
  }

  get status() {
    return this.#status
  }

  get stats() {
    return { ...this.#stats, uptimeMs: this.#stats.startedAt === 0 ? 0 : Date.now() - this.#stats.startedAt }
  }

  /**
   * 写日志并推送给界面。
   *
   * 用环形缓冲而不是数组 splice：聊天时日志来得密，
   * 每次裁头都会搬动整个数组，长会话下是明显的卡顿来源。
   * 同时把写盘交给上层节流，这里只保证内存里不无限增长。
   *
   * @param {'info'|'warn'|'error'} level
   * @param {string} text
   */
  log(level, text) {
    const entry = { level, text, at: Date.now() }
    if (this.#logs.length < MAX_LOGS) {
      this.#logs.push(entry)
    } else {
      // 环形覆盖：写满后从头部循环替换，不做 O(n) 搬移
      this.#logs[this.#logCursor] = entry
      this.#logCursor = (this.#logCursor + 1) % MAX_LOGS
      this.#logWrapped = true
    }
    this.emit('log', entry)
    if (level === 'error') this.#stats.errors += 1
  }

  /** 按时间顺序返回日志（处理环形缓冲的翻转） */
  get logs() {
    if (!this.#logWrapped) return [...this.#logs]
    return [...this.#logs.slice(this.#logCursor), ...this.#logs.slice(0, this.#logCursor)]
  }
  /** 更新配置（运行中也可改，下一次对话生效） */
  setConfig(config) {
    this.#config = config
    this.log('info', '配置已更新')
  }

  /**
   * 写日志并推送给界面。
   *
   * 用环形缓冲而不是数组 splice：聊天时日志来得密，
   * 每次裁头都会搬动整个数组，长会话下是明显的卡顿来源。
   *
   * @param {'info'|'warn'|'error'} level
   * @param {string} text
   */
  log(level, text) {
    const entry = { level, text, at: Date.now() }
    if (this.#logs.length < MAX_LOGS) {
      this.#logs.push(entry)
    } else {
      // 环形覆盖：写满后循环复用槽位，不做 O(n) 搬移
      this.#logs[this.#logCursor] = entry
      this.#logCursor = (this.#logCursor + 1) % MAX_LOGS
      this.#logWrapped = true
    }
    this.#appendLogFile(entry)
    this.emit('log', entry)
    if (level === 'error') this.#stats.errors += 1
  }

  /**
   * 把日志追加到文件，超过上限自动轮转。
   *
   * 写盘异常不能影响聊天，所以整段吞掉错误。
   * @param {{level: string, text: string, at: number}} entry
   */
  #appendLogFile(entry) {
    try {
      const line = `${new Date(entry.at).toISOString()} [${entry.level}] ${entry.text}\n`
      appendFileSync(this.#logPath, line, 'utf8')
      this.#logBytes += Buffer.byteLength(line)
      if (this.#logBytes > MAX_LOG_BYTES) this.#rotateLogFile()
    } catch {
      // 磁盘满或权限问题：静默跳过，日志不影响主流程
    }
  }

  /** 日志文件轮转：保留一份上一版，超出的直接丢弃 */
  #rotateLogFile() {
    try {
      const previous = `${this.#logPath}.old`
      if (existsSync(this.#logPath)) {
        if (existsSync(previous)) rmSync(previous, { force: true })
        renameSync(this.#logPath, previous)
      }
      this.#logBytes = 0
      this.log('info', '日志已轮转')
    } catch {}
  }

  /** 按时间顺序返回日志（处理环形缓冲的翻转） */
  get logs() {
    if (!this.#logWrapped) return [...this.#logs]
    return [...this.#logs.slice(this.#logCursor), ...this.#logs.slice(0, this.#logCursor)]
  }

  #setStatus(status, detail) {
    this.#status = status
    this.emit('status', { status, detail })
  }

  /** 停止运行 */
  async stop() {
    this.#manualStop = true
    this.#clearRestartTimer()
    if (this.#abort !== undefined) {
      this.#abort.abort()
      this.#abort = undefined
    }
    if (this.#bot !== undefined) {
      try {
        this.#bot.stop()
      } catch {}
      this.#bot = undefined
    }
    this.#setStatus('stopped', '已停止')
    this.log('info', '机器人已停止')
    this.#manualStop = false
  }

  /** 取消待执行的自动重启 */
  #clearRestartTimer() {
    if (this.#restartTimer !== null) {
      clearTimeout(this.#restartTimer)
      this.#restartTimer = null
    }
  }

  /**
   * 安排一次自动重启。
   *
   * 用指数退避：连续失败时拉长间隔，避免疯狂重试把 QQ 接口打爆。
   * 连续失败 5 次后停止，交给用户手动点开始。
   *
   * @param {string} reason
   */
  #scheduleRestart(reason) {
    if (this.#manualStop) return
    if (this.#restartTimer !== null) return

    if (this.#restartAttempts >= MAX_RESTART_ATTEMPTS) {
      this.#setStatus('error', `连续 ${MAX_RESTART_ATTEMPTS} 次连接失败，请检查网络后手动重启`)
      this.log('error', `已放弃自动重连（${reason}）`)
      return
    }

    this.#restartAttempts += 1
    // 2s, 4s, 8s, 16s, 32s，最长 30 秒
    const delay = Math.min(2000 * 2 ** (this.#restartAttempts - 1), 30000)
    this.#setStatus('reconnecting', `${Math.round(delay / 1000)} 秒后自动重连（第 ${this.#restartAttempts} 次）`)
    this.log('warn', `${reason}，${Math.round(delay / 1000)} 秒后自动重连（第 ${this.#restartAttempts} 次）`)

    this.#restartTimer = setTimeout(() => {
      this.#restartTimer = null
      if (this.#manualStop) return
      this.log('info', '正在自动重连…')
      this.#status = 'stopped' // 允许 start() 重新进入
      void this.start(true).catch((error) => {
        this.log('error', `自动重连失败：${error instanceof Error ? error.message : String(error)}`)
        this.#scheduleRestart('重连失败')
      })
    }, delay)
    // 定时器不应阻止进程退出
    this.#restartTimer.unref?.()
  }

  /** 校验必要配置 */
  #validate() {
    const { llm, qq } = this.#config
    if (!(llm.apiKey ?? '').trim()) throw new Error('还没填写 API Key')
    if (!(llm.baseUrl ?? '').trim()) throw new Error('还没填写接口地址')
    if (!(llm.model ?? '').trim()) throw new Error('还没填写模型名')
    if (!(qq.appId ?? '').trim()) throw new Error('还没填写 QQ 机器人的 AppID')
    if (!(qq.appSecret ?? '').trim()) throw new Error('还没填写 QQ 机器人的 AppSecret')
  }

  /** 启动机器人 */
  async start(fromGuardian = false) {
    if (this.#status === 'running' || this.#status === 'starting') return
    if (!fromGuardian) {
      this.#manualStop = false
      this.#restartAttempts = 0
      this.#clearRestartTimer()
    }
    this.#validate()
    this.#setStatus('starting', '正在连接 QQ…')
    this.log('info', `正在启动，AppID=${this.#config.qq.appId}`)

    const bot = new QQBot({
      appId: this.#config.qq.appId,
      appSecret: this.#config.qq.appSecret,
      transport: 'websocket',
      logger: {
        info: (m) => this.log('info', String(m)),
        warn: (m) => this.log('warn', String(m)),
        error: (m) => this.log('error', String(m)),
        debug: () => {},
      },
    })
    this.#bot = bot

    bot.on('ready', () => {
      this.#stats.startedAt = Date.now()
      // 连上就说明恢复健康，重连计数清零
      this.#restartAttempts = 0
      this.#setStatus('running', '已连接 QQ')
      this.log('info', '机器人已上线，可以开始聊天了')
    })

    bot.on('error', (error) => {
      this.log('error', `QQ 错误：${error instanceof Error ? error.message : String(error)}`)
    })

    try {
      bot.on('disconnected', (event) => {
        const detail = `code=${event.code}${event.reason ? ` ${event.reason}` : ''}`
        if (event.willReconnect) {
          this.#setStatus('reconnecting', '连接断开，SDK 正在重连…')
          this.log('warn', `连接断开（${detail}），正在重连`)
        } else {
          // SDK 放弃重连：由守护逻辑接手，避免彻底掉线
          this.log('error', `连接永久断开（${detail}），准备自动恢复`)
          this.#setStatus('reconnecting', '连接已断开，准备重新连接…')
          this.#bot = undefined
          this.#scheduleRestart('连接已断开')
        }
      })
    } catch {}

    bot.on('message', (ctx, msg) => {
      void this.#handleMessage(bot, ctx, msg)
    })

    try {
      await bot.start()
    } catch (error) {
      this.#setStatus('error', error instanceof Error ? error.message : String(error))
      this.log('error', `启动失败：${error instanceof Error ? error.message : String(error)}`)
      this.#bot = undefined
      // 启动就失败（常见于网络没通）：不抛给界面，交给守护重试
      if (!this.#manualStop) this.#scheduleRestart('启动失败')
      throw error
    }
  }

  /**
   * 判断是否应该处理这条入站消息。
   * @param {object} msg
   * @returns {{accept: boolean, reason?: string}}
   */
  #access(msg) {
    const { qq } = this.#config
    if (msg.kind === 'c2c') {
      const allow = (qq.allowC2C ?? []).filter((x) => String(x).trim().length > 0)
      if (allow.length === 0) return { accept: true }
      const openid = msg.senderId
      return allow.includes(openid)
        ? { accept: true }
        : { accept: false, reason: `私聊白名单未包含 ${openid}` }
    }
    if (msg.kind === 'group') {
      const allow = (qq.allowGroups ?? []).filter((x) => String(x).trim().length > 0)
      if (allow.length > 0) {
        const gid = msg.groupOpenid
        if (!allow.includes(gid)) {
          return { accept: false, reason: `群白名单未包含 ${gid}` }
        }
      }
      if (qq.requireMention === true) {
        // QQ 群里未 @ 机器人时，平台通常不会投递；这里再兜一层
        return { accept: true }
      }
      return { accept: true }
    }
    return { accept: false, reason: '不支持的会话类型' }
  }

  /**
   * 处理一条入站消息。
   * @param {any} bot
   * @param {any} ctx
   * @param {any} msg
   */
  async #handleMessage(bot, ctx, msg) {
    this.#stats.messagesIn += 1
    this.emit('stats', this.stats)

    const access = this.#access(msg)
    if (!access.accept) {
      this.log('warn', `忽略消息：${access.reason}`)
      return
    }

    const scope = msg.kind === 'group' ? 'group' : 'c2c'
    const peerId = scope === 'group' ? (msg.groupOpenid ?? msg.senderId) : msg.senderId
    const session = this.#sessions.get(scope, peerId, msg.senderName)

    try {
      await this.#converse(bot, msg, session, scope, peerId)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.log('error', `处理消息失败：${message}`)
      try {
        await bot.sendText(msg.replyTarget, `呜…出错了：${message}`)
      } catch {}
    }
  }

  /**
   * 一次完整的对话：收集输入 → 调模型 → 回复。
   * @param {any} bot
   * @param {any} msg
   * @param {object} session
   * @param {'c2c'|'group'} scope
   * @param {string} peerId
   */
  async #converse(bot, msg, session, scope, peerId) {
    const text = String(msg.content ?? '').trim()
    const images = []
    const notes = []
    let voiceText = ''

    for (const attachment of msg.attachments ?? []) {
      const type = attachment.content_type ?? ''
      const url = attachment.url
      if (type.startsWith('image/') || type === 'image') {
        if (url) images.push({ url })
      } else if (type.startsWith('audio/') || type === 'voice') {
        // 平台自带转写优先，没有就自己识别
        const provided = (attachment.asr_refer_text ?? '').trim()
        if (provided.length > 0) {
          voiceText = provided
        } else if (this.#config.media.voiceEnabled && url) {
          this.log('info', '正在识别语音…')
          try {
            const raw = await downloadBytes(url)
            saveMedia(this.#dataDir, raw, 'silk')
            const wav = await audioToWav(raw)
            const heard = await transcribe(
              { baseUrl: this.#config.llm.baseUrl, apiKey: this.#config.llm.apiKey },
              wav,
            )
            voiceText = heard.text
            this.log('info', `语音识别结果：${voiceText.slice(0, 60)}`)
          } catch (error) {
            notes.push(`（语音没能识别：${error instanceof Error ? error.message : error}）`)
            this.log('warn', `语音识别失败：${error instanceof Error ? error.message : String(error)}`)
          }
        }
      }
    }

    const bodyParts = []
    if (voiceText) bodyParts.push(`[语音] ${voiceText}`)
    if (text) bodyParts.push(text)
    if (images.length > 0) bodyParts.push(`[图片] 用户发了 ${images.length} 张图片`)
    const body = bodyParts.join('\n').trim()

    if (body.length === 0 && images.length === 0) {
      this.log('info', '消息为空，跳过')
      return
    }

    // 交给插件处理（看图插件会在这里把图片变成可读数据）
    const pluginCtx = pluginContext({
      scope,
      peerId,
      text: body,
      images,
      session,
      config: this.#config,
      history: session.turns,
    })
    pluginCtx.notes.push(...notes)
    await this.#plugins.runBeforeRequest(pluginCtx)

    const systemPrompt = this.#config.prompt.system.trim().length > 0
      ? this.#config.prompt.system
      : DEFAULT_SYSTEM_PROMPT
    const groupExtra = scope === 'group' ? this.#config.prompt.groupExtra.trim() : ''
    const system = groupExtra.length > 0 ? `${systemPrompt}\n\n${groupExtra}` : systemPrompt

    const history = this.#sessions.historyFor(
      session,
      this.#config.context.historyTurns,
      this.#config.context.maxCharsPerMessage,
    )

    const userContent = pluginCtx.images.length > 0
      ? [
          ...pluginCtx.images.map((img) => ({ type: 'image', dataUrl: img.dataUrl })),
          { type: 'text', text: [body, ...pluginCtx.notes].filter(Boolean).join('\n') },
        ]
      : [body, ...pluginCtx.notes].filter(Boolean).join('\n')

    this.log('info', `正在思考（历史 ${history.length} 条）…`)
    this.#abort = new AbortController()
    const signal = this.#abort.signal

    const api = { baseUrl: this.#config.llm.baseUrl, apiKey: this.#config.llm.apiKey }
    const toolSpecs = buildToolSpecs(this.#config)
    const conversation = [
      { role: 'system', content: system },
      ...history.map((item) => ({ role: item.role, content: item.content })),
      { role: 'user', content: userContent },
    ]

    // 工具调用循环：模型要联网、发图、发语音时，执行完把结果喂回去继续想
    const pendingMedia = []
    let finalText = ''

    for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
      const { message, usage } = await chatOnce({
        llm: this.#config.llm,
        messages: conversation,
        tools: toolSpecs,
        signal,
      })
      if (usage?.total_tokens) {
        this.#stats.tokens += usage.total_tokens
        this.emit('stats', this.stats)
      }

      const calls = Array.isArray(message.tool_calls) ? message.tool_calls : []
      if (calls.length === 0) {
        finalText = message.content ?? ''
        break
      }

      // 记录 assistant 的这一轮（含 tool_calls），模型后续才知道自己调过什么
      conversation.push({ role: 'assistant', content: message.content ?? '', tool_calls: calls })

      for (const call of calls) {
        const name = call?.function?.name ?? ''
        let args = {}
        try {
          args = JSON.parse(call?.function?.arguments ?? '{}')
        } catch {
          args = {}
        }
        this.log('info', `调用工具：${name}`)
        const { result, media } = await runTool({ config: this.#config, api }, name, args, signal)
        if (media !== undefined) pendingMedia.push(media)
        conversation.push({
          role: 'tool',
          tool_call_id: call?.id ?? '',
          content: result,
        })
      }
    }

    this.#abort = undefined

    // 先把图片/语音真的发出去（即使模型没再说话，附件也已经送达）
    for (const media of pendingMedia) {
      try {
        if (media.kind === 'image') {
          await bot.sendImage(msg.replyTarget, { buffer: media.buffer }, media.caption === undefined ? undefined : { content: media.caption })
        } else if (media.kind === 'voice') {
          await bot.sendVoice(msg.replyTarget, { buffer: media.buffer })
        }
        this.#stats.messagesOut += 1
      } catch (error) {
        this.log('warn', `附件发送失败：${error instanceof Error ? error.message : String(error)}`)
      }
    }
    if (pendingMedia.length > 0) this.emit('stats', this.stats)

    if (finalText.trim().length === 0) {
      if (pendingMedia.length > 0) {
        this.log('info', '附件已发送（模型没有追加文字）')
        this.#sessions.append(session, { role: 'user', content: body, at: Date.now() })
        return
      }
      this.log('warn', '模型回复为空，未发送')
      return
    }

    const finalReply = await this.#plugins.runBeforeReply({
      scope,
      peerId,
      text: finalText,
      session,
      config: this.#config,
    })

    const plain = toPlainText(finalReply)
    if (plain.length === 0) {
      this.log('warn', '模型回复为空，未发送')
      return
    }

    for (const chunk of splitMessage(plain, this.#config.qq.maxReplyChars)) {
      await bot.sendText(msg.replyTarget, chunk)
      this.#stats.messagesOut += 1
    }
    this.emit('stats', this.stats)

    this.#sessions.append(session, { role: 'user', content: body, at: Date.now() })
    this.#sessions.append(session, { role: 'assistant', content: plain, at: Date.now() })
    this.emit('session-updated', { key: sessionKey(scope, peerId) })
    this.log('info', `已回复：${plain.slice(0, 50)}${plain.length > 50 ? '…' : ''}`)
  }

  /**
   * 用语音回复一段文字。
   * @param {any} replyTarget
   * @param {string} text
   */
  async speak(replyTarget, text) {
    if (this.#bot === undefined) throw new Error('机器人还没启动')
    const silk = await synthesizeSilk(
      { baseUrl: this.#config.llm.baseUrl, apiKey: this.#config.llm.apiKey },
      text,
      { voiceId: this.#config.media.voiceId },
    )
    await this.#bot.sendVoice(replyTarget, { buffer: silk })
    return { bytes: silk.length }
  }
}

export { LlmError }
