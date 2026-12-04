import React, { useEffect, useRef } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';

export function CenteredDialog({ title, onClose, children }: {title: string; onClose: () => void; children: React.ReactNode}) {
  const overlay = useRef<HTMLDivElement>(null);
  const closeRef = useRef(onClose); closeRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    const inert = [...document.body.children].filter(el => el !== overlay.current && el instanceof HTMLElement).map(el => [el as HTMLElement, (el as HTMLElement).inert] as const);
    inert.forEach(([el]) => { el.inert = true; });
    overlay.current?.querySelector<HTMLButtonElement>('button')?.focus();
    const keydown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); event.stopImmediatePropagation(); closeRef.current(); }
      if (event.key === 'Tab') {
        const controls = [...(overlay.current?.querySelectorAll<HTMLElement>('button:not(:disabled),input:not(:disabled),textarea:not(:disabled),select:not(:disabled),a[href],[tabindex="0"]') || [])].filter(el => el.getClientRects().length);
        if (!controls.length) return;
        if (event.shiftKey && document.activeElement === controls[0]) { event.preventDefault(); controls.at(-1)?.focus(); }
        else if (!event.shiftKey && document.activeElement === controls.at(-1)) { event.preventDefault(); controls[0].focus(); }
      }
    };
    document.addEventListener('keydown', keydown, true);
    return () => { document.removeEventListener('keydown', keydown, true); inert.forEach(([el, value]) => { el.inert = value; }); previous?.isConnected && previous.focus({ preventScroll: true }); };
  }, []);
  return createPortal(<div ref={overlay} className="relay-dialog-overlay" onClick={e => { if (e.target === e.currentTarget) onClose(); }}>
    <section role="dialog" aria-modal="true" aria-label={title} className="relay-dialog-panel">
      <header><h2>{title}</h2><button type="button" data-relay-overlay-close onClick={onClose} aria-label="关闭详情"><X /></button></header>
      <div className="relay-dialog-content">{children}</div>
    </section>
  </div>, document.body);
}
