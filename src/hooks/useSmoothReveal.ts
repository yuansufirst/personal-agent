import { useEffect, useRef, useState } from 'react';

interface SmoothRevealOptions {
  /** True while the assistant message is actively streaming live tokens. */
  streaming: boolean;
  /**
   * When true, even if `streaming` is false (e.g. a freshly recovered/refreshed
   * reply arriving as a block), animate newly appended text smoothly into view.
   */
  smoothAppend?: boolean;
  /**
   * When true, animate from 0 on initial mount (used ONLY for brand-new assistant
   * replies that arrive after a session is already open, never for initial history).
   */
  revealFromStart?: boolean;
}

function prefersReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** Avoid slicing in the middle of a UTF-16 surrogate pair (e.g. emoji). */
function safeSliceEnd(text: string, index: number): number {
  if (index <= 0) return 0;
  if (index >= text.length) return text.length;
  const code = text.charCodeAt(index - 1);
  if (code >= 0xd800 && code <= 0xdbff && index < text.length) {
    return index + 1;
  }
  return index;
}

/**
 * Smoothly glides displayed assistant text toward `targetText` via `requestAnimationFrame`
 * so bursty WebSocket chunks and post-interruption recovery snapshots appear with a soft,
 * natural flow instead of snapping instantaneously — while adapting catch-up speed so it
 * NEVER lags behind real reception or delays completion.
 */
export function useSmoothReveal(
  targetText: string,
  { streaming, smoothAppend = false, revealFromStart = false }: SmoothRevealOptions
): { displayText: string; isRevealing: boolean } {
  const reduced = prefersReducedMotion();

  // For already-loaded history messages (!streaming && !revealFromStart), start fully revealed immediately.
  // For streaming or newly arrived/recovered replies, start from 0 so text glides into view.
  const [shownLen, setShownLen] = useState<number>(() => {
    if (reduced) return targetText.length;
    if (streaming || revealFromStart) return targetText.length <= 2 ? targetText.length : 0;
    return targetText.length;
  });

  const shownLenRef = useRef<number>(shownLen);
  const prevTargetRef = useRef<string>(targetText);
  const rafRef = useRef<number>(0);

  // Sync ref when state updates
  shownLenRef.current = shownLen;

  useEffect(() => {
    const prevTarget = prevTargetRef.current;
    prevTargetRef.current = targetText;

    if (reduced) {
      if (rafRef.current) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      shownLenRef.current = targetText.length;
      setShownLen(targetText.length);
      return;
    }

    const currentShown = shownLenRef.current;

    // If text shrank or was replaced with a different prefix (e.g. authoritative sync overwrite
    // or session switch), align immediately so stale characters never linger.
    if (
      targetText.length < currentShown ||
      (prevTarget.length > 0 &&
        currentShown > 0 &&
        !targetText.startsWith(prevTarget.slice(0, Math.min(24, currentShown))))
    ) {
      if (rafRef.current) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
      shownLenRef.current = targetText.length;
      setShownLen(targetText.length);
      return;
    }

    const shouldAnimateGrowth = streaming || smoothAppend || currentShown < prevTarget.length;
    if (!shouldAnimateGrowth) {
      if (currentShown !== targetText.length) {
        shownLenRef.current = targetText.length;
        setShownLen(targetText.length);
      }
      return;
    }

    if (currentShown >= targetText.length) {
      return;
    }

    // Already running an rAF loop — it reads the latest `targetText.length` via closure?
    // Cancel and restart cleanly with the fresh target length while keeping `shownLenRef.current`.
    if (rafRef.current) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    }

    const targetLen = targetText.length;
    let lastTs = 0;

    const step = (ts: number) => {
      const dt = lastTs ? Math.min(48, Math.max(8, ts - lastTs)) : 16;
      lastTs = ts;

      const cur = shownLenRef.current;
      const remaining = targetLen - cur;
      if (remaining <= 0) {
        rafRef.current = 0;
        return;
      }

      // Adaptive horizon: ~150ms during active streaming, ~220ms for post-interruption burst
      // recovery — always silky, never artificially slow even on 2000+ char recoveries.
      const horizonMs = streaming ? 150 : 210;
      const minStep = remaining <= 12 ? 2 : 3;
      const adaptiveStep = Math.ceil((remaining * dt) / horizonMs);
      const next = safeSliceEnd(targetText, Math.min(targetLen, cur + Math.max(minStep, adaptiveStep)));

      shownLenRef.current = next;
      setShownLen(next);

      if (next < targetLen) {
        rafRef.current = window.requestAnimationFrame(step);
      } else {
        rafRef.current = 0;
      }
    };

    rafRef.current = window.requestAnimationFrame(step);

    return () => {
      if (rafRef.current) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = 0;
      }
    };
  }, [targetText, streaming, smoothAppend, reduced]);

  const clampedLen = Math.min(shownLen, targetText.length);
  const isRevealing = clampedLen < targetText.length;
  const displayText = isRevealing ? targetText.slice(0, clampedLen) : targetText;

  return { displayText, isRevealing };
}
