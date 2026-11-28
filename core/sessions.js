/**
 * 会话存储。
 *
 * 每个 QQ 私聊用户 / 群聊一个 JSON 文件，放在 data/sessions/ 下，
 * 文件名由 scope + peerId 的哈希决定，避免 openid 里的特殊字符出问题。
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/**
 * @typedef {{ role: 'user' | 'assistant', content: string, at: number, kind?: string }} Turn
 * @typedef {{
 *   key: string,
 *   scope: 'c2c' | 'group',
 *   peerId: string,
 *   displayName?: string,
 *   createdAt: number,
 *   updatedAt: number,
 *   turns: Turn[],
 * }} Session
 */

/** 会话 key */
export function sessionKey(scope, peerId) {
  return `${scope}:${peerId}`
}

/** 由 key 派生稳定的文件名 */
function fileNameForKey(key) {
  const hash = createHash('sha1').update(key).digest('hex').slice(0, 16)
  return `${hash}.json`
}

export class SessionStore {
  #dir
  /** @type {Map<string, Session>} */
  #cache = new Map()

  constructor(dataDir) {
    this.#dir = join(dataDir, 'sessions')
    mkdirSync(this.#dir, { recursive: true })
  }

  get dir() {
    return this.#dir
  }

  #pathOf(key) {
    return join(this.#dir, fileNameForKey(key))
  }

  /**
   * 读取一个会话，不存在则创建空的。
   * @param {'c2c'|'group'} scope
   * @param {string} peerId
   * @param {string} [displayName]
   * @returns {Session}
   */
  get(scope, peerId, displayName) {
    const key = sessionKey(scope, peerId)
    if (this.#cache.has(key)) {
      const cached = this.#cache.get(key)
      if (displayName && !cached.displayName) cached.displayName = displayName
      return cached
    }
    const path = this.#pathOf(key)
    let session
    if (existsSync(path)) {
      try {
        session = JSON.parse(readFileSync(path, 'utf8'))
      } catch {
        session = undefined
      }
    }
    if (session === undefined) {
      const now = Date.now()
      session = {
        key,
        scope,
        peerId,
        ...displayName ? { displayName } : {},
        createdAt: now,
        updatedAt: now,
        turns: [],
      }
    }
    session.turns = Array.isArray(session.turns) ? session.turns : []
    this.#cache.set(key, session)
    return session
  }

  /**
   * 追加一轮对话并落盘。
   * @param {Session} session
   * @param {Turn} turn
   */
  append(session, turn) {
    session.turns.push(turn)
    session.updatedAt = Date.now()
    this.save(session)
  }

  /**
   * 写入磁盘。
   * @param {Session} session
   */
  save(session) {
    const path = this.#pathOf(session.key)
    const tmp = `${path}.tmp`
    writeFileSync(tmp, JSON.stringify(session, null, 2), 'utf8')
    renameSync(tmp, path)
  }

  /**
   * 取出用于模型的历史（最后 N 轮，成对保留）。
   * @param {Session} session
   * @param {number} turns
   * @param {number} maxCharsPerMessage
   * @returns {Array<{role: string, content: string}>}
   */
  historyFor(session, turns, maxCharsPerMessage) {
    const limit = Math.max(Math.trunc(turns) || 0, 0)
    if (limit === 0) return []
    const slice = session.turns.slice(-limit * 2)
    const cap = Math.max(Math.trunc(maxCharsPerMessage) || 4000, 100)
    return slice
      .filter((turn) => turn.content.trim().length > 0)
      .map((turn) => ({
        role: turn.role,
        content: turn.content.length > cap ? `${turn.content.slice(0, cap)}…` : turn.content,
      }))
  }

  /**
   * 清空一个会话的对话内容，但保留会话本身。
   * @param {Session} session
   */
  clear(session) {
    session.turns = []
    session.updatedAt = Date.now()
    this.save(session)
  }

  /** 列出所有会话摘要（按最近活跃排序） */
  list() {
    const out = []
    if (!existsSync(this.#dir)) return out
    for (const name of readdirSync(this.#dir)) {
      if (!name.endsWith('.json')) continue
      const path = join(this.#dir, name)
      try {
        const data = JSON.parse(readFileSync(path, 'utf8'))
        const size = statSync(path).size
        out.push({
          key: data.key,
          scope: data.scope,
          peerId: data.peerId,
          displayName: data.displayName,
          turns: Array.isArray(data.turns) ? data.turns.length : 0,
          updatedAt: data.updatedAt ?? 0,
          createdAt: data.createdAt ?? 0,
          bytes: size,
        })
      } catch {}
    }
    return out.sort((a, b) => b.updatedAt - a.updatedAt)
  }

  /**
   * 删除一个会话文件。
   * @param {string} key
   */
  remove(key) {
    this.#cache.delete(key)
    const path = this.#pathOf(key)
    if (existsSync(path)) rmSync(path, { force: true })
  }

  /** 存储占用 */
  usage() {
    let bytes = 0
    let files = 0
    if (existsSync(this.#dir)) {
      for (const name of readdirSync(this.#dir)) {
        try {
          bytes += statSync(join(this.#dir, name)).size
          files += 1
        } catch {}
      }
    }
    return { bytes, files }
  }
}
