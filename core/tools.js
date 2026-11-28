/**
 * 工具集：让模型能联网、发图、发语音。
 *
 * 模型通过标准的 OpenAI function calling 调用这些工具，
 * engine 里用一个循环把工具结果喂回去，直到模型不再调用工具。
 *
 * @module core/tools
 */

/** 图片大小上限 */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
/** 联网抓取超时 */
const FETCH_TIMEOUT_MS = 20000
/** 搜索返回条数上限 */
const MAX_SEARCH_RESULTS = 8

/**
 * 把 Markdown 转成适合朗读的纯文本。
 * @param {string} text
 * @returns {string}
 */
export function toSpeechText(text) {
  return text
    .replace(/```[\s\S]*?```/g, '（代码省略）')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/(\*\*|__)(.*?)\1/g, '$2')
    .replace(/(\*|_)(.*?)\1/g, '$2')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/^\s{0,3}[-*+]\s+/gm, '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 把 HTML 压成纯文本，保留标题和段落结构。
 * @param {string} html
 * @returns {string}
 */
export function htmlToText(html) {
  return html
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/(p|div|section|article|h[1-6]|li|tr)>/gi, '\n')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

/**
 * 抓取一个网页并提取正文。
 * @param {string} url
 * @param {AbortSignal} [signal]
 * @returns {Promise<{title: string, text: string, url: string}>}
 */
export async function fetchPage(url, signal) {
  const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS)
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  const response = await fetch(url, {
    signal: combined,
    redirect: 'follow',
    headers: {
      // 部分站点会拒绝没有 UA 的请求
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
      Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
    },
  })
  if (!response.ok) throw new Error(`网页返回 ${response.status}`)
  const contentType = response.headers.get('content-type') ?? ''
  const raw = await response.text()

  if (!contentType.includes('html')) {
    return { title: '', text: raw.slice(0, 8000), url }
  }
  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  const title = titleMatch ? htmlToText(titleMatch[1]) : ''
  // 去掉 head，只留可见正文，避免把大量 meta 当成内容
  const body = raw.replace(/<head[\s\S]*?<\/head>/i, ' ')
  const text = htmlToText(body).slice(0, 8000)
  return { title, text, url }
}

/**
 * 搜索网页。优先用 DeepSeek 官方搜索接口，失败则退回抓取引擎结果页。
 * @param {{baseUrl: string, apiKey: string}} api
 * @param {string} query
 * @param {AbortSignal} [signal]
 * @returns {Promise<Array<{title: string, url: string, snippet: string}>>}
 */
export async function searchWeb(api, query, signal) {
  const base = (api.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '')

  // 官方搜索接口（DeepSeek 平台提供）
  try {
    const response = await fetch(`${base}/v1/tools/search`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${api.apiKey}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ query, count: MAX_SEARCH_RESULTS, need_content: false }),
      signal: signal === undefined ? AbortSignal.timeout(FETCH_TIMEOUT_MS) : signal,
    })
    if (response.ok) {
      const data = await response.json()
      const results = Array.isArray(data?.results) ? data.results : []
      const mapped = results
        .map((item) => ({
          title: String(item?.title ?? '').trim(),
          url: String(item?.url ?? '').trim(),
          snippet: String(item?.summary ?? item?.snippet ?? '').trim(),
        }))
        .filter((item) => item.url.length > 0)
      if (mapped.length > 0) return mapped.slice(0, MAX_SEARCH_RESULTS)
    }
  } catch {
    // 落到下面的备用方案
  }

  // 备用：抓 Bing 结果页
  const endpoint = `https://www.bing.com/search?q=${encodeURIComponent(query)}&setlang=zh-CN`
  const page = await fetchPage(endpoint, signal)
  const results = []
  // Bing 结果块里都是 <li class="b_algo"><h2><a href="...">标题</a></h2>
  const pattern = /<a[^>]+href="(https?:\/\/[^"]+)"[^>]*>([\s\S]*?)<\/a>/gi
  let match
  while ((match = pattern.exec(page.text)) !== null && results.length < MAX_SEARCH_RESULTS) {
    const url = match[1]
    if (url.includes('bing.com') || url.includes('microsoft.com/…')) continue
    const title = htmlToText(match[2])
    if (title.length < 3) continue
    results.push({ title, url, snippet: '' })
  }
  return results
}

/**
 * 找图：先用外部图源拿真实图片直链，失败再退回 DeepSeek 图片搜索。
 *
 * DeepSeek 的图片搜索只有在传参考图时才会返回 image_url，
 * 纯文字查询只给网页，所以文字搜图必须走别的图源。
 *
 * @param {{baseUrl: string, apiKey: string}} api
 * @param {string} query
 * @returns {Promise<Array<{title: string, imageUrl: string, pageUrl: string}>>}
 */
export async function searchImages(api, query) {
  // 1. 必应图片：结果里带 murl（原图地址），最稳定
  try {
    const endpoint = `https://cn.bing.com/images/search?q=${encodeURIComponent(query)}&form=HDRSC2&first=1`
    const timeout = AbortSignal.timeout(FETCH_TIMEOUT_MS)
    const response = await fetch(endpoint, {
      signal: timeout,
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0 Safari/537.36',
        Accept: 'text/html,application/xhtml+xml',
        'Accept-Language': 'zh-CN,zh;q=0.9',
      },
    })
    if (response.ok) {
      const html = await response.text()
      const found = []
      const seen = new Set()
      // 每条结果是一个 m="{...}" 属性，里面是转义过的 JSON，含 murl（原图）和 purl（来源页）
      const pattern = /m="(\{[^"]*?\})"/g
      let match
      while ((match = pattern.exec(html)) !== null && found.length < MAX_SEARCH_RESULTS) {
        const raw = match[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&')
        try {
          const item = JSON.parse(raw)
          const imageUrl = typeof item.murl === 'string' ? item.murl : ''
          const pageUrl = typeof item.purl === 'string' ? item.purl : ''
          const title = typeof item.t === 'string' ? item.t : ''
          if (!/^https?:\/\//i.test(imageUrl) || seen.has(imageUrl)) continue
          seen.add(imageUrl)
          found.push({ title, imageUrl, pageUrl })
        } catch {
          // 单条解析失败跳过
        }
      }
      if (found.length > 0) return found
    }
  } catch {
    // 继续尝试下面的方案
  }

  return []
}

/**
 * 工具清单（OpenAI function calling 格式）。
 * @param {object} config 当前配置
 * @returns {Array<object>}
 */
export function buildToolSpecs(config) {
  const tools = []

  tools.push({
    type: 'function',
    function: {
      name: 'web_search',
      description: 'Search the web for current information. Use this when the user asks about news, facts you are unsure of, or anything that may have changed.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'What to search for.' },
        },
        required: ['query'],
      },
    },
  })

  tools.push({
    type: 'function',
    function: {
      name: 'read_url',
      description: 'Open one web page and read its text. Use this when you have a URL the user mentions, or after web_search to read a promising result.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'The http(s) URL to read.' },
        },
        required: ['url'],
      },
    },
  })

  if (config.media?.visionEnabled !== false) {
    tools.push({
      type: 'function',
      function: {
        name: 'qqbot_send_image',
        description: 'Send an image to the current QQ chat. Pass a direct image URL (jpg/png/webp/gif). Use this when the user asks for a picture. Call qqbot_search_image first to get URLs.',
        parameters: {
          type: 'object',
          properties: {
            url: { type: 'string', description: 'Direct image URL.' },
            caption: { type: 'string', description: 'Optional text to send with the image.' },
          },
          required: ['url'],
        },
      },
    })

    tools.push({
      type: 'function',
      function: {
        name: 'qqbot_search_image',
        description: 'Find real images on the web and return their direct URLs. Then call qqbot_send_image with a URL you like.',
        parameters: {
          type: 'object',
          properties: {
            query: { type: 'string', description: 'What the image should show.' },
          },
          required: ['query'],
        },
      },
    })
  }

  if (config.media?.voiceEnabled !== false) {
    tools.push({
      type: 'function',
      function: {
        name: 'qqbot_speak',
        description: 'Send a voice message to the current QQ chat by speaking the text aloud. Use this when the user asks to hear a reply.',
        parameters: {
          type: 'object',
          properties: {
            text: { type: 'string', description: 'The words to speak, written as natural speech.' },
            voice: { type: 'string', enum: ['stella', 'tide'], description: 'stella (female, default) or tide (male).' },
          },
          required: ['text'],
        },
      },
    })
  }

  return tools
}

/**
 * 主循环用的一步结果。
 * @typedef {{
 *   sendImage?: {url: string, caption?: string},
 * }} PendingMedia
 */

/**
 * 执行一个工具调用。
 *
 * 返回 { result, media }：result 是喂回模型的文本，media 是真正要发给 QQ 的附件。
 * 媒体类工具既要告诉模型「发出去了」，也需要 engine 真的把文件发出去。
 *
 * @param {object} deps
 * @param {string} name
 * @param {object} args
 * @param {AbortSignal} [signal]
 * @returns {Promise<{ result: string, media?: PendingMedia }>}
 */
export async function runTool(deps, name, args, signal) {
  const { config, api } = deps

  switch (name) {
    case 'web_search': {
      const query = String(args?.query ?? '').trim()
      if (!query) return { result: '错误：query 不能为空' }
      try {
        const results = await searchWeb(api, query, signal)
        if (results.length === 0) return { result: `没有搜到「${query}」的相关结果。` }
        const text = results
          .map((item, index) => `${index + 1}. ${item.title}\n   ${item.url}${item.snippet ? `\n   ${item.snippet.slice(0, 300)}` : ''}`)
          .join('\n')
        return { result: `搜索「${query}」的结果：\n${text}` }
      } catch (error) {
        return { result: `搜索失败：${error instanceof Error ? error.message : String(error)}` }
      }
    }

    case 'read_url': {
      const url = String(args?.url ?? '').trim()
      if (!/^https?:\/\//i.test(url)) return { result: '错误：url 必须是 http(s) 开头' }
      try {
        const page = await fetchPage(url, signal)
        if (page.text.length === 0) return { result: `这个页面没有可读的正文：${url}` }
        return { result: `页面标题：${page.title || '(无)'}\n\n${page.text}` }
      } catch (error) {
        return { result: `读取失败：${error instanceof Error ? error.message : String(error)}` }
      }
    }

    case 'qqbot_search_image': {
      const query = String(args?.query ?? '').trim()
      if (!query) return { result: '错误：query 不能为空' }
      try {
        const found = await searchImages(api, query)
        const withImage = found.filter((item) => item.imageUrl.length > 0)
        if (withImage.length === 0) {
          return { result: `没找到「${query}」的可用图片直链。可以换个说法再试。` }
        }
        const text = withImage
          .map((item, index) => `${index + 1}. ${item.title || '(无标题)'}\n   图片：${item.imageUrl}`)
          .join('\n')
        return { result: `找到这些图片，挑一个用 qqbot_send_image 发出去：\n${text}` }
      } catch (error) {
        return { result: `找图失败：${error instanceof Error ? error.message : String(error)}` }
      }
    }

    case 'qqbot_send_image': {
      const url = String(args?.url ?? '').trim()
      if (!/^https?:\/\//i.test(url)) return { result: '错误：url 必须是 http(s) 图片链接' }
      const caption = typeof args?.caption === 'string' && args.caption.trim().length > 0
        ? args.caption.trim()
        : undefined
      // 先确认这个链接确实是图片，避免发出裂图
      try {
        const head = await fetch(url, {
          method: 'GET',
          signal: AbortSignal.timeout(15000),
          headers: { 'User-Agent': 'Mozilla/5.0' },
        })
        if (!head.ok) return { result: `图片下载失败（HTTP ${head.status}），换一个链接试试。` }
        const buffer = Buffer.from(await head.arrayBuffer())
        if (buffer.length > MAX_IMAGE_BYTES) return { result: '图片太大了，换一个小一点的。' }
        return {
          result: '图片已经发到聊天里了，可以简短说一句话。',
          media: { kind: 'image', buffer, url, ...caption ? { caption } : {} },
        }
      } catch (error) {
        return { result: `图片下载失败：${error instanceof Error ? error.message : String(error)}` }
      }
    }

    case 'qqbot_speak': {
      const text = toSpeechText(String(args?.text ?? ''))
      if (text.length === 0) return { result: '错误：没有可朗读的文字' }
      const voice = args?.voice === 'tide' ? 'tide' : (config.media?.voiceId ?? 'stella')
      try {
        const { synthesizeSilk } = await import('./media.js')
        const silk = await synthesizeSilk(api, text, { voiceId: voice })
        return {
          result: '语音已经发到聊天里了，可以简短说一句话。',
          media: { kind: 'voice', buffer: silk },
        }
      } catch (error) {
        return { result: `语音合成失败：${error instanceof Error ? error.message : String(error)}` }
      }
    }

    default:
      return { result: `未知工具：${name}` }
  }
}
