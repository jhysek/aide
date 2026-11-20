import type { AideApi } from '@shared/api'
import type { Service } from './types'
import { cancelChat, chatHistory, clearChat, sendChat } from '../chat/service'

export const chat: Service<AideApi['chat']> = {
  history: (projectId: string) => chatHistory(projectId),
  send: (projectId: string, content: string) => sendChat(projectId, content),
  cancel: (projectId: string, messageId: string) => cancelChat(projectId, messageId),
  clear: (projectId: string) => clearChat(projectId)
}
