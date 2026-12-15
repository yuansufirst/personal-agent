import type { ChatMessage, MessageQuote } from '../types/relay';
import { stripInlineCardSlots } from './a2uiProtocol';

/** Reasoning is never presentation text, including incomplete streamed tags. */
export function visibleAssistantText(text: string): string {
  return text.replace(/<(think|thinking|analysis|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, '')
    .replace(/<\/(?:think|thinking|analysis|reasoning)\s*>/gi, '');
}
export function isReasoningPart(part: Record<string, unknown>): boolean {
  return /^(?:thinking|reasoning|analysis)(?:[-_].*)?$/i.test(String(part.type || part.kind || ''));
}
export function quotedPrompt(content: string, quote?: MessageQuote): string {
  return quote ? `[Relay 引用]\n${JSON.stringify(quote)}\n[/Relay 引用]\n\n${content}` : content;
}
export function parseQuotedPrompt(content: string): { content: string; quote?: MessageQuote } {
  const match = content.match(/^\[Relay 引用\]\r?\n([^\n]*)\r?\n\[\/Relay 引用\]\r?\n\s*/);
  if (!match) return { content };
  try {
    const quote = JSON.parse(match[1]);
    if (typeof quote.messageId !== 'string' || typeof quote.content !== 'string' || typeof quote.author !== 'string' || !['user','assistant'].includes(quote.role)) return { content };
    return { content: content.slice(match[0].length), quote };
  } catch { return { content }; }
}
export function messageActionText(message: ChatMessage): string {
  const text =
    message.role === 'assistant'
      ? stripInlineCardSlots(visibleAssistantText(message.content))
      : message.content;
  return text.trim() || message.cards?.map(card => 'title' in card.data ? card.data.title : 'name' in card.data ? card.data.name : '').filter(Boolean).join('\n') || '';
}
