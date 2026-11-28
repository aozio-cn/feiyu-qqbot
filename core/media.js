/**
 * 图片与语音处理。
 *
 * 图片：下载后转成 base64 data URL，交给支持看图的模型。
 * 语音：QQ 用 SILK 编码，DeepSeek 的 ASR 只认 WAV，这里做双向转换，
 *       让机器人既能听懂语音，也能语音回复。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

/** 图片大小上限 */
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
/** 语音大小上限（ASR 单次 8 MiB / 120 秒） */
const MAX_AUDIO_BYTES = 8 * 1024 * 1024
/** download 超时 */
const DOWNLOAD_TIMEOUT_MS = 60_000

/**
 * 根据魔数判断图片 MIME。
 * @param {Buffer} bytes
 * @returns {string|undefined}
 */
export function sniffImageMime(bytes) {
  if (bytes.length < 12) return undefined
  if (bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return 'image/png'
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.toString('ascii', 0, 4) === 'GIF8') return 'image/gif'
  if (bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return undefined
}

/**
 * 下载二进制资源。
 * @param {string} url
 * @param {AbortSignal} [signal]
 * @returns {Promise<Buffer>}
 */
export async function downloadBytes(url, signal) {
  const timeout = AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS)
  const combined = signal === undefined ? timeout : AbortSignal.any([signal, timeout])
  const response = await fetch(url, { signal: combined })
  if (!response.ok) throw new Error(`下载失败（HTTP ${response.status}）`)
  return Buffer.from(await response.arrayBuffer())
}

/**
 * 把一张图片变成模型可读的 data URL。
 * @param {string} url
 * @param {AbortSignal} [signal]
 * @returns {Promise<{dataUrl: string, bytes: number, mime: string}>}
 */
export async function imageToDataUrl(url, signal) {
  const bytes = await downloadBytes(url, signal)
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new Error(`图片过大（${(bytes.length / 1024 / 1024).toFixed(1)}MB）`)
  }
  const mime = sniffImageMime(bytes) ?? 'image/png'
  return {
    dataUrl: `data:${mime};base64,${bytes.toString('base64')}`,
    bytes: bytes.length,
    mime,
  }
}

/**
 * 判断是否为 SILK 语音（标记前有一个 0x02 分隔字节）。
 * @param {Buffer} bytes
 * @returns {boolean}
 */
export function looksLikeSilk(bytes) {
  const limit = Math.min(bytes.length, 16)
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] !== 0x23) continue // '#'
    if (bytes.toString('latin1', i, Math.min(i + 6, bytes.length)).startsWith('#!SILK')) return true
  }
  return false
}

/**
 * 把 PCM 包成 WAV。
 * @param {Buffer} pcm 16bit 小端
 * @param {number} sampleRate
 * @param {number} [channels]
 * @returns {Buffer}
 */
export function pcmToWav(pcm, sampleRate, channels = 1) {
  const header = Buffer.alloc(44)
  header.write('RIFF', 0)
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVE', 8)
  header.write('fmt ', 12)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(channels, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * channels * 2, 28)
  header.writeUInt16LE(channels * 2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

/**
 * 解析 WAV 里的 PCM。
 * @param {Buffer} wav
 * @returns {{sampleRate: number, channels: number, pcm: Buffer}}
 */
export function parseWav(wav) {
  let offset = 12
  let sampleRate = 0
  let channels = 0
  while (offset + 8 <= wav.length) {
    const id = wav.toString('ascii', offset, offset + 4)
    const size = wav.readUInt32LE(offset + 4)
    if (id === 'fmt ') {
      channels = wav.readUInt16LE(offset + 10)
      sampleRate = wav.readUInt32LE(offset + 12)
    } else if (id === 'data') {
      const available = wav.length - (offset + 8)
      const length = size === 0xffffffff || size > available ? available : size
      return { sampleRate, channels, pcm: wav.subarray(offset + 8, offset + 8 + length) }
    }
    if (size === 0xffffffff || size > wav.length) break
    offset += 8 + size + (size % 2)
  }
  throw new Error('WAV 文件里没有找到音频数据')
}

/**
 * 多声道混成单声道。
 * @param {Buffer} pcm
 * @param {number} channels
 * @returns {Buffer}
 */
export function downmix(pcm, channels) {
  if (channels <= 1) return pcm
  const frames = Math.floor(pcm.length / (channels * 2))
  const mono = Buffer.alloc(frames * 2)
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0
    for (let channel = 0; channel < channels; channel += 1) {
      sum += pcm.readInt16LE((frame * channels + channel) * 2)
    }
    mono.writeInt16LE(Math.round(sum / channels), frame * 2)
  }
  return mono
}

/**
 * SILK 解码成 WAV。
 * @param {Buffer} bytes
 * @returns {Promise<Buffer>}
 */
export async function silkToWav(bytes) {
  const silk = await import('silk-wasm')
  const payload = new Uint8Array(bytes)
  if (!silk.isSilk(payload)) throw new Error('不是有效的 SILK 语音')
  const decoded = await silk.decode(payload, 24000)
  const pcm = Buffer.from(decoded.data.buffer, decoded.data.byteOffset, decoded.data.byteLength)
  return pcmToWav(pcm, 24000)
}

/**
 * PCM 编码成 SILK（QQ 只认这个）。
 * @param {Buffer} pcm
 * @param {number} sampleRate
 * @returns {Promise<Buffer>}
 */
export async function pcmToSilk(pcm, sampleRate) {
  const silk = await import('silk-wasm')
  const encoded = await silk.encode(new Uint8Array(pcm), sampleRate)
  return Buffer.from(encoded.data.buffer, encoded.data.byteOffset, encoded.data.byteLength)
}

/**
 * 把下载到的语音转成 ASR 能吃的 WAV。
 * @param {Buffer} bytes
 * @returns {Promise<Buffer>}
 */
export async function audioToWav(bytes) {
  const isWav = bytes.length >= 12
    && bytes.toString('ascii', 0, 4) === 'RIFF'
    && bytes.toString('ascii', 8, 12) === 'WAVE'
  if (isWav) return bytes
  if (looksLikeSilk(bytes)) return silkToWav(bytes)
  throw new Error('不支持的语音格式')
}

/**
 * 调用 DeepSeek 的语音识别。
 * @param {{baseUrl: string, apiKey: string}} api
 * @param {Buffer} wav
 * @param {AbortSignal} [signal]
 * @returns {Promise<{text: string, durationMs?: number}>}
 */
export async function transcribe(api, wav, signal) {
  const base = (api.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '')
  const form = new FormData()
  form.append('file', new Blob([wav], { type: 'audio/wav' }), 'voice.wav')
  const response = await fetch(`${base}/v1/tools/asr`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${api.apiKey}` },
    body: form,
    ...signal === undefined ? {} : { signal },
  })
  if (!response.ok) {
    let detail = ''
    try {
      detail = (await response.text()).slice(0, 200)
    } catch {}
    throw new Error(`语音识别失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`)
  }
  const data = await response.json()
  return {
    text: String(data?.text ?? '').trim(),
    ...data?.duration_ms === undefined ? {} : { durationMs: data.duration_ms },
  }
}

/**
 * 调用 DeepSeek 的语音合成，返回可直接作为语音消息发送的 SILK。
 * @param {{baseUrl: string, apiKey: string}} api
 * @param {string} text
 * @param {{voiceId?: string, signal?: AbortSignal}} [options]
 * @returns {Promise<Buffer>}
 */
export async function synthesizeSilk(api, text, options = {}) {
  const base = (api.baseUrl || 'https://api.deepseek.com').replace(/\/+$/, '')
  const response = await fetch(`${base}/v1/tools/tts`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${api.apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      text,
      voice_id: options.voiceId || 'stella',
      format: 'wav',
      filter_markdown: true,
    }),
    ...options.signal === undefined ? {} : { signal: options.signal },
  })
  if (!response.ok) {
    let detail = ''
    try {
      detail = (await response.text()).slice(0, 200)
    } catch {}
    throw new Error(`语音合成失败（HTTP ${response.status}）${detail ? `：${detail}` : ''}`)
  }
  const wav = Buffer.from(await response.arrayBuffer())
  const parsed = parseWav(wav)
  const mono = downmix(parsed.pcm, parsed.channels)
  return pcmToSilk(mono, parsed.sampleRate || 24000)
}

/**
 * 把语音原始字节落盘留档，便于排查。
 * @param {string} dataDir
 * @param {Buffer} bytes
 * @param {string} ext
 * @returns {string}
 */
export function saveMedia(dataDir, bytes, ext) {
  const dir = join(dataDir, 'media')
  mkdirSync(dir, { recursive: true })
  const path = join(dir, `voice_${Date.now()}_${Math.random().toString(16).slice(2, 8)}.${ext}`)
  writeFileSync(path, bytes)
  return path
}

export { MAX_AUDIO_BYTES, MAX_IMAGE_BYTES }
