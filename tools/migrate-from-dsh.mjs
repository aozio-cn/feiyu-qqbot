/**
 * 从 DSH 迁移 QQ 聊天记录到本程序。
 *
 * DSH 的会话文件是「多帧拼接的 zstd」，普通解压只读到第一帧。
 * 这里用解压流读完所有帧，再提取对话轮次。
 */

import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'

const DSH_SESSIONS = join(homedir(), '.dsh', 'sessions')
const DSH_QQ_PREFS = join(homedir(), '.dsh-qqbot', 'model-prefs.json')
const APP_DATA = join(process.argv[2] ?? 'data', 'sessions')
const APP_ID = process.argv[3] ?? ''

mkdirSync(APP_DATA, { recursive: true })

if (!existsSync(DSH_QQ_PREFS)) {
  console.error('找不到 DSH 的 QQ 会话映射:', DSH_QQ_PREFS)
  process.exit(1)
}

/**
 * DSH 的会话文件是多个独立 zstd 帧首尾相接（逐条追加），
 * 因此需要按帧魔数切开后逐帧解压。
 * @param {Buffer} bytes
 * @returns {string}
 */
function decompressAll(bytes) {
  const starts = []
  for (let i = 0; i + 4 <= bytes.length; i += 1) {
    if (bytes[i] === 0x28 && bytes[i + 1] === 0xb5 && bytes[i + 2] === 0x2f && bytes[i + 3] === 0xfd) {
      starts.push(i)
    }
  }
  if (starts.length === 0) return zstdDecompressSync(bytes).toString('utf8')
  let text = ''
  for (let index = 0; index < starts.length; index += 1) {
    const start = starts[index]
    const end = index + 1 < starts.length ? starts[index + 1] : bytes.length
    try {
      text += zstdDecompressSync(bytes.subarray(start, end)).toString('utf8')
    } catch {
      // 单帧损坏不影响其余帧
    }
  }
  return text
}

const prefs = JSON.parse(readFileSync(DSH_QQ_PREFS, 'utf8'))
const sessionsById = new Map()
for (const [key, sessionId] of Object.entries(prefs.sessionIds ?? {})) {
  const parts = key.split(':')
  if (parts.length < 4 || parts[0] !== 'qqbot') continue
  if (APP_ID && parts[1] !== APP_ID) continue
  const scope = parts[2]
  if (scope !== 'c2c' && scope !== 'group') continue
  sessionsById.set(sessionId, { scope, peerId: parts.slice(3).join(':') })
}

if (sessionsById.size === 0) {
  console.log(`没有找到 AppID=${APP_ID} 的 QQ 会话`)
  process.exit(0)
}

/** 迁移时要去掉的系统注入内容（不是真人说的话） */
const NOISE_PATTERNS = [
  /^<system-reminder>/,
  /^Time sampled while preparing turn/,
  /^A skill is a reusable set of task-specific instructions/,
  /^you have access to a set of tools/i,
]

/**
 * 判断这段文本是否只是系统注入，不属于真实对话。
 * @param {string} text
 * @returns {boolean}
 */
function isNoise(text) {
  const head = text.trimStart()
  return NOISE_PATTERNS.some((pattern) => pattern.test(head))
}

/**
 * 清洗用户消息：去掉群聊前缀、@ 标记等。
 * @param {string} text
 * @returns {string}
 */
function cleanUserText(text) {
  return text
    .replace(/^\[[^\]]*\([0-9A-F]{16,}\)\]\s*/, '') // [昵称 (openid)]
    .replace(/\[@[^\]]+\]\s*/g, '')
    .replace(/\s*\(@you\)\s*$/g, '')
    .trim()
}

/**
 * 提取文本轮次。
 * @param {string} text
 */
function extractTurns(text) {
  const turns = []
  for (const line of text.split('\n')) {
    if (line.trim().length === 0) continue
    let event
    try {
      event = JSON.parse(line)
    } catch {
      continue
    }
    const isUser = event.type === 'user/message'
    const isAssistant = event.type === 'assistant/message'
    if (!isUser && !isAssistant) continue

    // 事件结构：{ type, seq, time, data: { content: [...], role, id } }
    const content = event.data?.content ?? event.content ?? event.message?.content
    const at = event.time ?? event.at ?? Date.now()

    let plain = ''
    if (typeof content === 'string') {
      plain = content
    } else if (Array.isArray(content)) {
      plain = content
        .filter((block) => block && block.type === 'text' && typeof block.text === 'string')
        .map((block) => block.text)
        .join('\n')
    }
    let clean = plain.trim()
    if (clean.length === 0) continue
    if (isNoise(clean)) continue
    if (isUser) clean = cleanUserText(clean)
    if (clean.length === 0 || isNoise(clean)) continue
    turns.push({ role: isUser ? 'user' : 'assistant', content: clean, at })
  }
  return turns
}

const digest = (key) => createHash('sha1').update(key).digest('hex').slice(0, 16)

let migrated = 0
let totalTurns = 0

for (const [sessionId, { scope, peerId }] of sessionsById) {
  let file = null
  if (existsSync(DSH_SESSIONS)) {
    for (const projectDir of readdirSync(DSH_SESSIONS)) {
      const candidate = join(DSH_SESSIONS, projectDir, sessionId, 'session.v4.jsonl.zstd')
      if (existsSync(candidate)) {
        file = candidate
        break
      }
    }
  }
  if (file === null) {
    console.log(`跳过 ${sessionId.slice(0, 12)}…（文件不存在）`)
    continue
  }

  let text = ''
  try {
    text = decompressAll(readFileSync(file))
  } catch (error) {
    console.warn(`跳过 ${sessionId.slice(0, 12)}…（解压失败: ${error.message}）`)
    continue
  }

  const turns = extractTurns(text)
  if (turns.length === 0) {
    console.log(`跳过 ${sessionId.slice(0, 12)}…（没有可迁移的文本对话）`)
    continue
  }

  const key = `${scope}:${peerId}`
  const session = {
    key,
    scope,
    peerId,
    createdAt: turns[0]?.at ?? Date.now(),
    updatedAt: turns.at(-1)?.at ?? Date.now(),
    turns,
  }
  const target = join(APP_DATA, `${digest(key)}.json`)
  writeFileSync(target, JSON.stringify(session, null, 2), 'utf8')
  console.log(`✓ ${scope} ${peerId.slice(0, 16)}…  迁移 ${turns.length} 条消息`)
  migrated += 1
  totalTurns += turns.length
}

console.log(`\n完成：${migrated} 个会话，共 ${totalTurns} 条消息`)
