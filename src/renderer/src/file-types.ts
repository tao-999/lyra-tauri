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

export function localImageSource(filePath: string, revision?: number): string {
  const normalized = filePath.replace(/\\/g, '/')
  const source = encodeURI(`local-file:///${normalized}`)
  return revision ? `${source}?revision=${revision}` : source
}
