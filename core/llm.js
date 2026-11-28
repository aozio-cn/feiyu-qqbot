/**
 * LLM 客户端：OpenAI 兼容协议的 Chat Completions。
 *
 * DeepSeek、Kimi、智谱、通义、硅基流动、OpenRouter、Ollama 都提供这套接口，
 * 所以一个实现能覆盖「快速填入」里的所有预设。
 */

/** 一次对话中可用的消息块 */
export class LlmError extends Error {
  constructor(message, status) {
    super(message)
    this.name = 'LlmError'
    this.status = status
  }
}

/**
 * 规范化接口地址：允许用户只填域名，自动补全路径。
 * @param {string} baseUrl
 * @returns {string} 可直接接 /chat/completions 的前缀
 */
export function normalizeBaseUrl(baseUrl) {
  let url = (baseUrl ?? '').trim()
  if (url.length === 0) throw new LlmError('接口地址为空，请先在设置里填写')
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`
  url = url.replace(/\/+$/, '')
  // 用户可能直接贴了完整端点，去掉重复的尾巴
  url = url.replace(/\/chat\/completions$/i, '')
  return url
}

/**
 * 拼接完整端点。
 * @param {string} baseUrl
 * @returns {string}
 */
function chatEndpoint(baseUrl) {
  return `${normalizeBaseUrl(baseUrl)}/chat/completions`
}

/**
 * 把一条内部消息转成接口需要的形状。
 * @param {{role: string, content: string | Array<object>, tool_calls?: Array<object>, tool_call_id?: string, name?: string}} message
 * @returns {object}
 */
function toWireMessage(message) {
  // tool 结果消息必须原样透传 id 和 name
  if (message.role === 'tool') {
    return {
      role: 'tool',
      tool_call_id: message.tool_call_id,
      content: typeof message.content === 'string' ? message.content : JSON.stringify(message.content),
    }
  }
  // assistant 的 tool_calls 必须原样回传，模型才知道自己调用过什么
  if (message.role === 'assistant' && Array.isArray(message.tool_calls)) {
    return {
      role: 'assistant',
      content: typeof message.content === 'string' ? message.content : '',
      tool_calls: message.tool_calls,
    }
  }
  if (typeof message.content === 'string') {
    return { role: message.role, content: message.content }
  }
  const parts = []
  for (const block of message.content) {
    if (block.type === 'text') {
      parts.push({ type: 'text', text: block.text })
    } else if (block.type === 'image') {
      parts.push({ type: 'image_url', image_url: { url: block.dataUrl } })
    }
  }
  return { role: message.role, content: parts }
}

/**
 * 发一次请求，返回完整消息（含可能的 tool_calls）。
 * @param {object} options
 * @param {object} options.llm
 * @param {Array<object>} options.messages
 * @param {Array<object>} [options.tools]
 * @param {AbortSignal} [options.signal]
 * @returns {Promise<{ message: object, usage?: object }>}
 */
export async function chatOnce({ llm, messages, tools, signal }) {
  const apiKey = (llm.apiKey ?? '').trim()
  if (apiKey.length === 0) throw new LlmError('还没有填写 API Key，请先在设置里填好')

  const body = {
    model: (llm.model ?? '').trim() || 'deepseek-chat',
    messages: messages.map(toWireMessage),
    stream: false,
  }
  if (typeof llm.temperature === 'number') body.temperature = llm.temperature
  if (typeof llm.maxTokens === 'number' && llm.maxTokens > 0) body.max_tokens = llm.maxTokens
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools
    body.tool_choice = 'auto'
  }

  const timeout = AbortSignal.timeout(Math.max(Number(llm.timeoutMs) || 120000, 10000))
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])

  let response
  try {
    response = await fetch(chatEndpoint(llm.baseUrl), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(body),
      signal: combined,
    })
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new LlmError('接口超时，请检查网络或调大超时时间')
    throw new LlmError(`连接接口失败：${error instanceof Error ? error.message : String(error)}`)
  }

  if (!response.ok) {
    let detail = ''
    try {
      const text = await response.text()
      try {
        const parsed = JSON.parse(text)
        detail = parsed?.error?.message ?? text
      } catch {
        detail = text
      }
    } catch {}
    const suffix = detail ? `：${String(detail).slice(0, 300)}` : ''
    throw new LlmError(`接口返回 ${response.status}${suffix}`, response.status)
  }

  const data = await response.json()
  const message = data?.choices?.[0]?.message
  if (message === undefined || message === null) {
    throw new LlmError('接口没有返回内容（可能是模型名填错了）')
  }
  // 只要带 tool_calls 就交给上层处理，即使 content 为空
  const hasToolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0
  const text = typeof message.content === 'string' ? message.content.trim() : ''
  if (!hasToolCalls && text.length === 0) {
    throw new LlmError('接口没有返回内容（可能是模型名填错了，或该模型不支持 tools 参数）')
  }
  return {
    message: { role: 'assistant', content: text, ...hasToolCalls ? { tool_calls: message.tool_calls } : {} },
    usage: data.usage,
  }
}

/**
 * 兼容旧调用：只要纯文本。
 * @param {{llm: object, messages: Array<object>, signal?: AbortSignal}} options
 * @returns {Promise<{text: string, usage?: object}>}
 */
export async function chat({ llm, messages, signal }) {
  const { message, usage } = await chatOnce({ llm, messages, signal })
  return { text: message.content ?? '', usage }
}

/**
 * 测试接口连通性并列出可用模型。
 * @param {object} llm 配置里的 llm 段
 * @returns {Promise<{ ok: boolean, models?: string[], message: string }>}
 */
export async function testConnection(llm) {
  const apiKey = (llm.apiKey ?? '').trim()
  if (apiKey.length === 0) return { ok: false, message: '请先填写 API Key' }
  const base = normalizeBaseUrl(llm.baseUrl)

  // 优先请求模型列表，顺便帮用户确认模型名
  try {
    const response = await fetch(`${base}/models`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(20000),
    })
    if (response.ok) {
      const data = await response.json()
      const models = Array.isArray(data?.data) ? data.data.map((m) => m.id).filter(Boolean) : []
      if (models.length > 0) {
        const wanted = (llm.model ?? '').trim()
        const hasWanted = wanted.length === 0 || models.includes(wanted)
        return {
          ok: true,
          models,
          message: hasWanted
            ? `连接成功，可用模型 ${models.length} 个`
            : `连接成功，但模型列表里没有 "${wanted}"，请从下拉里选一个`,
        }
      }
    } else if (response.status === 401) {
      return { ok: false, message: 'API Key 无效（401），请检查是否填错' }
    }
  } catch {}

  // 模型列表不可用时，直接发一次最小对话验证
  try {
    await chat({
      llm: { ...llm, maxTokens: 8, temperature: 0 },
      messages: [{ role: 'user', content: 'hi' }],
    })
    return { ok: true, message: '连接成功' }
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) }
  }
}
