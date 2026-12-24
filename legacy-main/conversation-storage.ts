import { promises as fs } from 'node:fs'
import path from 'node:path'
import type { ChatMessage, PersistedConversation } from '../shared/types'

type ConversationMetadata = Omit<PersistedConversation, 'messages'> & {
  messageIds: string[]
}

function safeSegment(value: string): string {
  return encodeURIComponent(value).replace(/%/g, '_')
}

function conversationDirectory(root: string, conversationId: string): string {
  return path.join(root, safeSegment(conversationId))
}

function metadataPath(root: string, conversationId: string): string {
  return path.join(conversationDirectory(root, conversationId), 'meta.json')
}

function messagePath(root: string, conversationId: string, messageId: string): string {
  return path.join(conversationDirectory(root, conversationId), 'messages', `${safeSegment(messageId)}.json`)
}

async function writeJsonAtomic(target: string, value: unknown): Promise<void> {
  const temporary = `${target}.${process.pid}.${Date.now()}.tmp`
  await fs.mkdir(path.dirname(target), { recursive: true })
  await fs.writeFile(temporary, JSON.stringify(value), 'utf8')
  try {
    await fs.rename(temporary, target)
  } catch {
    await fs.rm(target, { force: true })
    await fs.rename(temporary, target)
  }
}

async function readJson<T>(target: string): Promise<T | null> {
  try {
    return JSON.parse(await fs.readFile(target, 'utf8')) as T
  } catch {
    return null
  }
}

function metadataOf(conversation: PersistedConversation): ConversationMetadata {
  const { messages, ...metadata } = conversation
  return { ...metadata, messageIds: messages.map((message) => message.id) }
}

export async function saveConversationSnapshot(
  root: string,
  conversation: PersistedConversation
): Promise<void> {
  const directory = conversationDirectory(root, conversation.id)
  await fs.mkdir(path.join(directory, 'messages'), { recursive: true })
  for (const message of conversation.messages) {
    await writeJsonAtomic(messagePath(root, conversation.id, message.id), message)
  }
  await writeJsonAtomic(metadataPath(root, conversation.id), metadataOf(conversation))
}

export async function migrateLegacyConversations(
  root: string,
  conversations: PersistedConversation[]
): Promise<void> {
  await fs.mkdir(root, { recursive: true })
  for (const conversation of conversations) {
    await saveConversationSnapshot(root, conversation)
  }
}

export async function loadConversations(root: string): Promise<PersistedConversation[]> {
  let entries: import('node:fs').Dirent[]
  try {
    entries = await fs.readdir(root, { withFileTypes: true })
  } catch {
    return []
  }
  const conversations: PersistedConversation[] = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const directory = path.join(root, entry.name)
    const metadata = await readJson<ConversationMetadata>(path.join(directory, 'meta.json'))
    if (!metadata?.id) continue
    const messages: ChatMessage[] = []
    for (const messageId of metadata.messageIds ?? []) {
      const message = await readJson<ChatMessage>(
        path.join(directory, 'messages', `${safeSegment(messageId)}.json`)
      )
      if (message) messages.push(message)
    }
    const { messageIds: _messageIds, ...conversation } = metadata
    conversations.push({ ...conversation, messages })
  }
  return conversations.sort((left, right) => right.updatedAt - left.updatedAt)
}

export async function upsertConversationMetadata(
  root: string,
  conversation: Omit<PersistedConversation, 'messages'>
): Promise<void> {
  const current = await readJson<ConversationMetadata>(metadataPath(root, conversation.id))
  await writeJsonAtomic(metadataPath(root, conversation.id), {
    ...conversation,
    messageIds: current?.messageIds ?? []
  })
}

export async function upsertConversationMessage(
  root: string,
  conversationId: string,
  message: ChatMessage,
  updatedAt: number
): Promise<void> {
  await writeJsonAtomic(messagePath(root, conversationId, message.id), message)
  const current = await readJson<ConversationMetadata>(metadataPath(root, conversationId))
  if (!current) return
  const messageIds = current.messageIds.includes(message.id)
    ? current.messageIds
    : [...current.messageIds, message.id]
  await writeJsonAtomic(metadataPath(root, conversationId), {
    ...current,
    messageIds,
    updatedAt
  })
}

export async function deleteConversationStorage(
  root: string,
  conversationId: string
): Promise<void> {
  await fs.rm(conversationDirectory(root, conversationId), { recursive: true, force: true })
}
