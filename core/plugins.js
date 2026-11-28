/**
 * 插件系统。
 *
 * 插件是一个 .js 文件，导出一个对象：
 *   export default {
 *     name: '插件名',
 *     description: '说明',
 *     version: '1.0.0',
 *     // 可选：修改发给模型的消息
 *     beforeRequest?(context) { ... },
 *     // 可选：在回复发出前处理文本
 *     beforeReply?(context) { ... },
 *   }
 *
 * 内置插件放在 core/plugins 下，用户导入的放在 data/plugins 下。
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, copyFileSync, rmSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { pathToFileURL } from 'node:url'

/** 插件将要收到的上下文 */
export function pluginContext({ scope, peerId, text, images, session, config, history }) {
  return {
    scope,
    peerId,
    text,
    images,
    session,
    config,
    history,
    // 插件可写入的附加信息
    notes: [],
  }
}

export class PluginHost {
  #builtinDir
  #userDir
  #logger
  /** @type {Map<string, {manifest: object, entry: object, source: string, file: string}>} */
  #plugins = new Map()

  /**
   * @param {string} builtinDir 内置插件目录
   * @param {string} userDir 用户插件目录
   * @param {{info: Function, warn: Function, error: Function}} logger
   */
  constructor(builtinDir, userDir, logger) {
    this.#builtinDir = builtinDir
    this.#userDir = userDir
    mkdirSync(this.#userDir, { recursive: true })
    this.#logger = logger
  }

  /** 扫描并加载全部插件，返回加载结果 */
  async loadAll() {
    this.#plugins.clear()
    const errors = []
    for (const [dir, source] of [[this.#builtinDir, 'builtin'], [this.#userDir, 'user']]) {
      if (!existsSync(dir)) continue
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.js') && !name.endsWith('.mjs')) continue
        const file = join(dir, name)
        try {
          const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}`)
          const entry = mod.default ?? mod.plugin ?? mod
          if (entry === null || typeof entry !== 'object' || typeof entry.name !== 'string') {
            throw new Error('插件需要导出 default 对象，并带有 name 字段')
          }
          const key = `${source}:${entry.name}`
          this.#plugins.set(key, {
            manifest: {
              key,
              name: entry.name,
              description: entry.description ?? '',
              version: entry.version ?? '1.0.0',
              source,
              file,
            },
            entry,
            source,
            file,
          })
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          errors.push({ file, message })
          this.#logger.warn(`插件加载失败 ${basename(file)}: ${message}`)
        }
      }
    }
    return { loaded: this.list(), errors }
  }

  /** 列出已加载插件（不含内部实现） */
  list() {
    return [...this.#plugins.values()].map((p) => ({ ...p.manifest, enabled: this.#enabled(p) }))
  }

  #enabled(plugin) {
    return plugin.entry.enabled !== false
  }

  /**
   * 导入一个本地插件文件。
   * @param {string} filePath
   * @returns {Promise<object>}
   */
  async importFile(filePath) {
    const ext = extname(filePath).toLowerCase()
    if (ext !== '.js' && ext !== '.mjs') throw new Error('只支持 .js 或 .mjs 插件文件')
    const target = join(this.#userDir, basename(filePath))
    copyFileSync(filePath, target)
    await this.loadAll()
    const found = [...this.#plugins.values()].find((p) => p.file === target)
    if (found === undefined) throw new Error('插件已复制，但加载失败，请检查文件内容')
    return found.manifest
  }

  /**
   * 删除一个用户插件。
   * @param {string} key
   */
  async remove(key) {
    const plugin = this.#plugins.get(key)
    if (plugin === undefined) throw new Error('插件不存在')
    if (plugin.source === 'builtin') throw new Error('内置插件不能删除，可以停用')
    rmSync(plugin.file, { force: true })
    await this.loadAll()
  }

  /**
   * 启用/停用插件（写入 data/plugins/state.json 由 UI 保存）。
   * @param {string} key
   * @param {boolean} enabled
   */
  setEnabled(key, enabled) {
    const plugin = this.#plugins.get(key)
    if (plugin === undefined) throw new Error('插件不存在')
    plugin.entry.enabled = enabled
  }

  /**
   * 运行 beforeRequest 钩子，允许插件改写消息或追加图片。
   * @param {object} context
   */
  async runBeforeRequest(context) {
    for (const plugin of this.#plugins.values()) {
      if (!this.#enabled(plugin)) continue
      const hook = plugin.entry.beforeRequest
      if (typeof hook !== 'function') continue
      try {
        await hook(context)
      } catch (error) {
        this.#logger.warn(`插件 ${plugin.manifest.name} 的 beforeRequest 出错: ${error instanceof Error ? error.message : error}`)
      }
    }
    return context
  }

  /**
   * 运行 beforeReply 钩子，允许插件改写即将发出的文本。
   * @param {object} context
   * @returns {Promise<string>}
   */
  async runBeforeReply(context) {
    let text = context.text
    for (const plugin of this.#plugins.values()) {
      if (!this.#enabled(plugin)) continue
      const hook = plugin.entry.beforeReply
      if (typeof hook !== 'function') continue
      try {
        const next = await hook({ ...context, text })
        if (typeof next === 'string') text = next
      } catch (error) {
        this.#logger.warn(`插件 ${plugin.manifest.name} 的 beforeReply 出错: ${error instanceof Error ? error.message : error}`)
      }
    }
    return text
  }
}

/** 读取插件文件的源码，供 UI 预览 */
export function readPluginSource(file) {
  try {
    return readFileSync(file, 'utf8')
  } catch {
    return ''
  }
}
