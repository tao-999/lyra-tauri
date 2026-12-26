import { convertFileSrc } from '@tauri-apps/api/core'

const imageExtensions = new Set([
  'apng',
  'avif',
  'bmp',
  'gif',
  'ico',
  'jfif',
  'jpeg',
  'jpg',
  'png',
  'svg',
  'webp'
])

export function fileExtension(name: string): string {
  const baseName = name.split(/[\\/]/).pop() ?? name
  const separator = baseName.lastIndexOf('.')
  return separator >= 0 ? baseName.slice(separator + 1).toLowerCase() : ''
}

export function isImageFile(name: string): boolean {
  return imageExtensions.has(fileExtension(name))
}

/**
 * 把存储的图片引用转成 webview 真正能加载的 URL。
 * Tauri 2 的 webview 不会把自定义 local-file 协议路由给处理器（处理器从未被调用），
 * 官方做法是 Asset Protocol：convertFileSrc 把文件路径转成 asset URL。
 * data:/blob:/http(s) 原样返回；local-file URL 剥出路径后转换；其余视为文件路径。
 */
export function toAssetSrc(source: string): string {
  if (!source) return ''
  if (source.startsWith('local-file:')) {
    return convertFileSrc(source.replace(/^local-file:\/+/, ''))
  }
  if (
    source.startsWith('data:') ||
    source.startsWith('blob:') ||
    source.startsWith('http://') ||
    source.startsWith('https://')
  ) {
    return source
  }
  return convertFileSrc(source)
}

export function localImageSource(filePath: string, revision?: number): string {
  const source = convertFileSrc(filePath)
  return revision ? `${source}?revision=${revision}` : source
}
