/**
 * 内置插件：图片理解
 *
 * 让机器人能看懂用户发来的图片。QQ 的图片本身就是一个可下载的链接，
 * 这里把链接转成模型能读的 data URL 并附到消息上。
 *
 * 移植自 DSH 的 qqbot_look 能力，改成在对话里自动生效。
 */

import { imageToDataUrl } from '../media.js'

/**
 * 把图片链接变成模型可读的 data URL。
 * @param {object} context
 */
async function attachImages(context) {
  if (!Array.isArray(context.images) || context.images.length === 0) return
  const converted = []
  for (const image of context.images) {
    if (!image || typeof image.url !== 'string') continue
    if (image.dataUrl) {
      converted.push(image)
      continue
    }
    try {
      const { dataUrl } = await imageToDataUrl(image.url)
      converted.push({ ...image, dataUrl })
    } catch (error) {
      context.notes.push(`（有一张图片没能读取：${error instanceof Error ? error.message : error}）`)
    }
  }
  context.images = converted
}

export default {
  name: '图片理解',
  description: '自动把你发的图片交给模型看懂，支持照片、截图、图表和识字。',
  version: '1.0.0',

  async beforeRequest(context) {
    await attachImages(context)
  },
}
