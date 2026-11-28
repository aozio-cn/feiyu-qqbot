/**
 * 配置存储。
 *
 * 所有用户数据都放在程序目录的 data/ 下，整个文件夹拷走即可迁移。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync, copyFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** 接口预设：一键填入常见服务商 */
export const PROVIDER_PRESETS = [
  {
    id: 'deepseek',
    label: 'DeepSeek 官方',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-flash',
    note: '支持图片理解，上下文 100 万 token',
  },
  {
    id: 'deepseek-v4pro',
    label: 'DeepSeek V4 Pro',
    baseUrl: 'https://api.deepseek.com',
    model: 'deepseek-v4-pro',
    note: '纯文本模型，不支持看图',
  },
  {
    id: 'moonshot',
    label: '月之暗面 Kimi',
    baseUrl: 'https://api.moonshot.cn/v1',
    model: 'moonshot-v1-8k',
    note: 'OpenAI 兼容接口',
  },
  {
    id: 'zhipu',
    label: '智谱 GLM',
    baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    model: 'glm-4-flash',
    note: 'OpenAI 兼容接口',
  },
  {
    id: 'dashscope',
    label: '阿里通义千问',
    baseUrl: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
    model: 'qwen-plus',
    note: 'OpenAI 兼容接口',
  },
  {
    id: 'siliconflow',
    label: '硅基流动',
    baseUrl: 'https://api.siliconflow.cn/v1',
    model: 'deepseek-ai/DeepSeek-V3',
    note: 'OpenAI 兼容接口',
  },
  {
    id: 'openrouter',
    label: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    model: 'deepseek/deepseek-chat',
    note: '聚合多个模型',
  },
  {
    id: 'ollama',
    label: '本地 Ollama',
    baseUrl: 'http://127.0.0.1:11434/v1',
    model: 'qwen2.5',
    note: '本机运行，需先启动 Ollama',
  },
  {
    id: 'custom',
    label: '自定义',
    baseUrl: '',
    model: '',
    note: '任意 OpenAI 兼容接口',
  },
]

/** 默认配置 */
export function defaultConfig() {
  return {
    version: 1,

    // ── 接口 ──
    llm: {
      presetId: 'deepseek',
      baseUrl: 'https://api.deepseek.com',
      apiKey: '',
      model: 'deepseek-flash',
      temperature: 0.7,
      maxTokens: 2048,
      timeoutMs: 120000,
    },

    // ── QQ 机器人 ──
    qq: {
      appId: '',
      appSecret: '',
      allowC2C: [],
      allowGroups: [],
      requireMention: true,
      maxReplyChars: 1800,
    },

    // ── 人格与对话 ──
    prompt: {
      system: '',
      groupExtra: '',
    },

    context: {
      // 带进上下文的历史轮数（一问一答算一轮）
      historyTurns: 12,
      // 超过多少轮开始丢弃最早的
      maxCharsPerMessage: 4000,
    },

    media: {
      // 看图
      visionEnabled: true,
      // 语音识别 + 语音合成
      voiceEnabled: true,
      voiceId: 'stella',
    },

    ui: {
      theme: 'dark',
    },
  }
}

/** 深度合并默认值，保证旧配置缺少新字段时也能用 */
function withDefaults(saved, fallback) {
  if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return fallback
  const out = Array.isArray(fallback) ? [...fallback] : { ...fallback }
  for (const [key, value] of Object.entries(saved)) {
    if (key === 'version') continue
    const base = fallback[key]
    if (base !== null && typeof base === 'object' && !Array.isArray(base)
      && value !== null && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = withDefaults(value, base)
    } else if (value !== undefined) {
      out[key] = value
    }
  }
  return out
}

export class ConfigStore {
  #path
  #config

  /**
   * @param {string} dataDir 数据目录
   */
  constructor(dataDir) {
    mkdirSync(dataDir, { recursive: true })
    this.#path = join(dataDir, 'config.json')
    this.#config = this.#load()
  }

  #load() {
    if (!existsSync(this.#path)) return defaultConfig()
    try {
      const raw = readFileSync(this.#path, 'utf8')
      return withDefaults(JSON.parse(raw), defaultConfig())
    } catch {
      // 损坏时留一份备份，避免用户配置彻底丢失
      try {
        copyFileSync(this.#path, `${this.#path}.broken-${Date.now()}`)
      } catch {}
      return defaultConfig()
    }
  }

  get path() {
    return this.#path
  }

  /** 读取完整配置（深拷贝，防止外部误改） */
  read() {
    return structuredClone(this.#config)
  }

  /** 局部更新配置并落盘 */
  patch(partial) {
    this.#config = withDefaults({ ...this.#config, ...partial }, defaultConfig())
    this.#save()
    return this.read()
  }

  #save() {
    mkdirSync(dirname(this.#path), { recursive: true })
    const tmp = `${this.#path}.tmp`
    writeFileSync(tmp, JSON.stringify(this.#config, null, 2), 'utf8')
    renameSync(tmp, this.#path)
  }
}
