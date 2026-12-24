import type { AgentChange, AgentFilePatch } from '../shared/types'

export function createLiveFilePatch(change: AgentChange): AgentFilePatch {
  if (change.afterExists === false) {
    return {
      path: change.path,
      startOffset: 0,
      endOffset: change.before.length,
      text: '',
      beforeLength: change.before.length,
      beforeExists: change.beforeExists,
      afterExists: false
    }
  }
  if (change.beforeExists === false) {
    return {
      path: change.path,
      startOffset: 0,
      endOffset: 0,
      text: change.after,
      beforeLength: 0,
      beforeExists: false,
      afterExists: true
    }
  }

  let prefix = 0
  const maximumPrefix = Math.min(change.before.length, change.after.length)
  while (prefix < maximumPrefix && change.before[prefix] === change.after[prefix]) prefix += 1

  let suffix = 0
  const maximumSuffix = Math.min(
    change.before.length - prefix,
    change.after.length - prefix
  )
  while (
    suffix < maximumSuffix &&
    change.before[change.before.length - 1 - suffix] ===
      change.after[change.after.length - 1 - suffix]
  ) {
    suffix += 1
  }

  return {
    path: change.path,
    startOffset: prefix,
    endOffset: change.before.length - suffix,
    text: change.after.slice(prefix, change.after.length - suffix),
    beforeLength: change.before.length,
    beforeExists: true,
    afterExists: true
  }
}
