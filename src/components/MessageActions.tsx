import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Copy, Quote, TextSelect, ThumbsUp, ThumbsDown } from 'lucide-react';
import type { ChatMessage, MessageQuote } from '../types/relay';
import { messageActionText } from '../services/messagePresentation';
import { writeDeviceClipboard } from '../services/deviceBridge';
import { CenteredDialog } from './CenteredDialog';

export function MessageActions({ messages, sessionId, agentName, onQuote, onFeedback, onShowToast, children }: {
  messages: ChatMessage[]; sessionId: string; agentName: string;
  onQuote: (quote: MessageQuote) => void; onFeedback: (id: string, feedback?: 'like'|'dislike') => void;
  onShowToast: (message: string) => void; children: React.ReactNode;
}) {
  const root = useRef<HTMLDivElement>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const press = useRef<{x: number; y: number} | null>(null);
  const suppressClick = useRef(0);
  const menuRef = useRef<HTMLDivElement>(null);
  const [menu, setMenu] = useState<{id: string; x: number; y: number} | null>(null);
  const [selection, setSelection] = useState<ChatMessage | null>(null);
  const [selectedText, setSelectedText] = useState('');
  const selectionRef = useRef<HTMLDivElement>(null);
  const message = messages.find(msg => msg.id === menu?.id);
  useEffect(() => { if (menu && !message) setMenu(null); }, [menu, message]);
  const cancelPress = () => { if (timer.current) clearTimeout(timer.current); timer.current = null; press.current = null; };
  useEffect(() => { setMenu(null); setSelection(null); cancelPress(); }, [sessionId]);
  useEffect(() => () => cancelPress(), []);
  useEffect(() => {
    const cancel = () => { cancelPress(); setMenu(null); };
    root.current?.closest('.chat-message-stream')?.addEventListener('scroll', cancel, { passive: true });
    window.addEventListener('resize', cancel);
    return () => { root.current?.closest('.chat-message-stream')?.removeEventListener('scroll', cancel); window.removeEventListener('resize', cancel); };
  }, []);
  useEffect(() => {
    if (!menu) return;
    const previous = document.activeElement as HTMLElement;
    const app = document.getElementById('root'); const priorInert = app?.inert;
    if (app) app.inert = true;
    menuRef.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const key = (event: KeyboardEvent) => {
      const buttons = [...(menuRef.current?.querySelectorAll<HTMLButtonElement>('button') || [])];
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); setMenu(null); }
      if (['Tab','ArrowDown','ArrowUp','Home','End'].includes(event.key)) {
        event.preventDefault(); event.stopImmediatePropagation();
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length-1 : (index + (event.key === 'ArrowUp' || (event.key === 'Tab' && event.shiftKey) ? -1 : 1) + buttons.length) % buttons.length;
        buttons[next]?.focus();
      }
    };
    document.addEventListener('keydown', key, true);
    return () => { if (app) app.inert = priorInert || false; document.removeEventListener('keydown', key, true); previous?.isConnected && previous.focus({preventScroll:true}); };
  }, [menu?.id]);
  useEffect(() => {
    const read = () => { const range = window.getSelection(); const el = selectionRef.current; setSelectedText(el && range?.anchorNode && range.focusNode && el.contains(range.anchorNode) && el.contains(range.focusNode) ? range.toString() : ''); };
    document.addEventListener('selectionchange', read);
    return () => document.removeEventListener('selectionchange', read);
  }, []);
  const find = (target: EventTarget) => {
    const element = (target as Element).closest<HTMLElement>('[data-message-id]');
    return messages.find(msg => msg.id === element?.dataset.messageId);
  };
  const open = (msg: ChatMessage, x: number, y: number) => {
    if (!messageActionText(msg)) return;
    const height = msg.role === 'assistant' ? 264 : 164;
    setMenu({id:msg.id, x:Math.max(16,Math.min(x,window.innerWidth-224)),y:Math.max(16,Math.min(y+10,window.innerHeight-height-16))});
  };
  const quote = (msg: ChatMessage, content = messageActionText(msg)) => {
    onQuote({messageId:msg.id, role:msg.role, author:msg.role === 'assistant' ? agentName : '你', content}); setMenu(null); setSelection(null);
  };
  const copy = async (text: string) => {
    try { await writeDeviceClipboard(text); onShowToast('已复制'); return true; }
    catch { onShowToast('复制失败，可在“选择文本”中手动复制'); return false; }
  };
  return <>
    <div ref={root} className="relay-message-actions-root" onPointerDown={event => {
      if (event.button !== 0 || event.isPrimary === false) return;
      if ((event.target as Element).closest('button,input,textarea,a')) return;
      const msg = find(event.target); if (!msg || !messageActionText(msg)) return;
      cancelPress(); suppressClick.current = 0; press.current = {x:event.clientX,y:event.clientY};
      timer.current = setTimeout(() => { const point = press.current; if (point) { suppressClick.current = Date.now()+900; window.getSelection()?.removeAllRanges(); open(msg,point.x,point.y); } }, 520);
    }} onPointerMove={event => { if (press.current && Math.hypot(event.clientX-press.current.x,event.clientY-press.current.y)>10) cancelPress(); }} onPointerUp={cancelPress} onPointerCancel={cancelPress}
      onClickCapture={event => { if (Date.now()<suppressClick.current) { event.preventDefault(); event.stopPropagation(); } }}
      onContextMenu={event => { const msg = find(event.target); if (msg) { event.preventDefault(); cancelPress(); open(msg,event.clientX,event.clientY); } }}
      onKeyDown={event => { if (event.key === 'ContextMenu' || event.key === 'F10' && event.shiftKey) { const msg = find(event.target); if (msg) { event.preventDefault(); const box=(event.target as HTMLElement).getBoundingClientRect(); open(msg,box.left,box.bottom); } } }}>
      {children}
    </div>
    {menu && message && createPortal(<div className="relay-message-menu-layer" onContextMenu={e=>e.preventDefault()} onClick={e=>{if(e.target===e.currentTarget)setMenu(null)}}>
      <button type="button" hidden data-relay-overlay-close onClick={()=>setMenu(null)} aria-label="关闭消息菜单"/>
      <div ref={menuRef} className="relay-message-menu" role="menu" aria-label="消息操作" style={{left:menu.x,top:menu.y}}>
        <button role="menuitem" onClick={()=>quote(message)}><Quote/>引用</button>
        <button role="menuitem" onClick={()=>{void copy(messageActionText(message));setMenu(null)}}><Copy/>复制</button>
        <button role="menuitem" onClick={()=>{setSelection(message);setSelectedText('');setMenu(null)}}><TextSelect/>选择文本</button>
        {message.role==='assistant' && <><hr/>{(['like','dislike'] as const).map(value=><button key={value} role="menuitemcheckbox" aria-checked={message.feedback===value} onClick={()=>{onFeedback(message.id,message.feedback===value?undefined:value);setMenu(null)}}>{value==='like'?<ThumbsUp/>:<ThumbsDown/>}{value==='like'?'赞同':'不赞同'}</button>)}</>}
      </div>
    </div>,document.body)}
    {selection && <CenteredDialog title="选择文本" onClose={()=>setSelection(null)}>
      <div ref={selectionRef} className="relay-selectable-message" tabIndex={0} aria-label="可选择的消息正文">{messageActionText(selection)}</div>
      <div className="relay-selection-toolbar"><button onClick={()=>{const range=document.createRange();range.selectNodeContents(selectionRef.current!);const selected=window.getSelection();selected?.removeAllRanges();selected?.addRange(range);setSelectedText(messageActionText(selection))}}>全选</button><button disabled={!selectedText} onClick={()=>void copy(selectedText)}>复制所选</button><button disabled={!selectedText} onClick={()=>quote(selection,selectedText)}>引用所选</button></div>
    </CenteredDialog>}
  </>;
}
