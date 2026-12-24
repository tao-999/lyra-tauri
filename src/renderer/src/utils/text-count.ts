/**
 * 界面统一“字数”口径：剔除所有空白字符（空格、制表符、空行、全角空格等）后计数，
 * 与编辑器状态栏“总字数”保持一致，避免选区提示或附件名把空格与空行算进字数。
 * 需要字节数或含空白字符数时请另用 Blob.size 或 text.length。
 */
export function countWords(text: string): number {
  return text.replace(/\s/g, '').length
}
