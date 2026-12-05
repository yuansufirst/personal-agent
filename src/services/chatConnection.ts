import type { ChatMessage } from '../types/relay';

const legacyFailure = '连接云端 Agent 遇到问题：';
/** Keep transport failures out of the assistant's answer and preserve received text. */
export function replyConnectionFailure(message: ChatMessage, error: unknown): ChatMessage {
  if (message.role !== 'assistant' || message.replyReceipt) return message;
  return { ...message, streaming:false,
    connectionError:(error instanceof Error ? error.message : '连接暂时中断').slice(0,2000) };
}
export function chatMessagePresentation(message: ChatMessage) {
  if (message.role==='assistant' && message.content.startsWith(legacyFailure)) {
    return { content:'', connectionError:message.connectionError || message.content.slice(legacyFailure.length) };
  }
  return { content:message.content, connectionError:message.replyReceipt ? undefined : message.connectionError };
}
