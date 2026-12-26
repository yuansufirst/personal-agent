import React, { useEffect, useState } from 'react';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { Check, Copy, Download, Loader2 } from 'lucide-react';
import { CloudImage } from './CloudMedia';
import { useSmoothReveal } from '../hooks/useSmoothReveal';
import {
  extractCloudFilePath,
  isLikelyDownloadableLink,
  resolveCloudFileUrl,
  saveAttachmentToLocalDevice,
} from '../services/fileTransfer';

interface MarkdownMessageProps {
  content: string;
  streaming?: boolean;
  smoothReveal?: boolean;
  revealFromStart?: boolean;
  onRevealFrame?: () => void;
  serverUrl?: string;
  sessionId?: string;
  onOpenLightbox?: (img: { src: string; name: string }) => void;
  onShowToast?: (msg: string) => void;
}

const CodeBlock: React.FC<{ language?: string; code: string }> = ({ language, code }) => {
  const [copied, setCopied] = useState(false);

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(code);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="my-3 overflow-hidden rounded-2xl border border-stone-200/80 bg-[#17181C] text-zinc-100 dark:border-zinc-800">
      <div className="flex items-center justify-between border-b border-white/10 px-3.5 py-2 text-[11px] text-zinc-400">
        <span className="font-mono-tabular uppercase tracking-wide">{language || 'code'}</span>
        <button
          type="button"
          onClick={handleCopy}
          className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-zinc-300 transition-colors hover:bg-white/10 hover:text-white"
        >
          {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
          <span>{copied ? '已复制' : '复制'}</span>
        </button>
      </div>
      <pre className="overflow-x-auto p-3.5 font-mono-tabular text-[13px] leading-relaxed">
        <code>{code}</code>
      </pre>
    </div>
  );
};

const MarkdownLink: React.FC<{
  href?: string;
  children: React.ReactNode;
  serverUrl?: string;
  sessionId?: string;
  onShowToast?: (msg: string) => void;
}> = ({ href, children, serverUrl, sessionId, onShowToast }) => {
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  const cloudFilePath = extractCloudFilePath(href);
  const resolvedHref = cloudFilePath ? '' : resolveCloudFileUrl(href, serverUrl);
  const downloadable = Boolean(cloudFilePath) || isLikelyDownloadableLink(resolvedHref || href || '');

  const guessFilename = (): string => {
    const label = typeof children === 'string' ? children.trim() : '';
    if (label && /\.[a-z0-9]{1,8}$/i.test(label) && !label.includes('/')) {
      return label;
    }
    if (cloudFilePath) {
      const leaf = cloudFilePath.split('/').filter(Boolean).pop();
      if (leaf) return leaf;
    }
    try {
      const parsed = new URL(resolvedHref);
      const seg = parsed.pathname.split('/').filter(Boolean).pop();
      if (seg && seg.includes('.')) return decodeURIComponent(seg);
    } catch {
      // ignore
    }
    return label && label.length <= 64 ? label : `relay-file-${Date.now()}`;
  };

  const handleDownload = async (e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (saving || (!resolvedHref && !cloudFilePath)) return;
    setSaving(true);
    try {
      const res = await saveAttachmentToLocalDevice(
        {
          name: guessFilename(),
          dataUrl: resolvedHref.startsWith('data:') ? resolvedHref : undefined,
          url: resolvedHref && !resolvedHref.startsWith('data:') ? resolvedHref : undefined,
          filePath: cloudFilePath,
          sessionId,
        },
        serverUrl
      );
      setSaved(true);
      onShowToast?.(`已保存「${res.filename}」到 ${res.location}`);
      window.setTimeout(() => setSaved(false), 2200);
    } catch (err) {
      onShowToast?.(err instanceof Error ? err.message : '下载文件失败');
    } finally {
      setSaving(false);
    }
  };

  const isDataUrl = resolvedHref.startsWith('data:');
  const isDirectCloudDownload =
    isDataUrl ||
    Boolean(cloudFilePath) ||
    Boolean(
      serverUrl &&
        resolvedHref &&
        resolvedHref.startsWith(serverUrl.trim().replace(/\/+$/, '')) &&
        downloadable
    );

  return (
    <span className="inline-flex flex-wrap items-center gap-1.5 align-baseline">
      <a
        href={isDirectCloudDownload ? undefined : resolvedHref || href}
        target={isDirectCloudDownload ? undefined : '_blank'}
        rel={isDirectCloudDownload ? undefined : 'noopener noreferrer'}
        onClick={isDirectCloudDownload ? (e) => void handleDownload(e) : undefined}
        className="cursor-pointer font-medium text-[#1B6EF3] underline decoration-[#1B6EF3]/30 underline-offset-4 transition-colors hover:decoration-[#1B6EF3] dark:text-blue-400"
      >
        {children}
      </a>
      {downloadable && (
        <button
          type="button"
          onClick={(e) => void handleDownload(e)}
          disabled={saving}
          aria-label="下载保存文件"
          className="inline-flex items-center gap-1 rounded-lg border border-black/[0.08] bg-zinc-50 px-1.5 py-0.5 text-[11px] font-medium text-[var(--relay-text)] transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-white/15 dark:bg-white/10 dark:hover:bg-white/18"
        >
          {saving ? (
            <Loader2 className="h-3 w-3 animate-spin" />
          ) : saved ? (
            <Check className="h-3 w-3 text-emerald-400" />
          ) : (
            <Download className="h-3 w-3" />
          )}
          <span>{saved ? '已保存' : '保存'}</span>
        </button>
      )}
    </span>
  );
};

function safeUrlTransform(url: string): string {
  const trimmed = (url || '').trim();
  if (!trimmed) return '';
  if (/^(javascript|vbscript):/i.test(trimmed)) return '';
  if (/^(https?:|mailto:|tel:|file:|data:image\/|data:application\/|data:text\/|data:audio\/|data:video\/|blob:|\/|#|\.)/i.test(trimmed)) {
    return trimmed;
  }
  return trimmed;
}

export const MarkdownMessage: React.FC<MarkdownMessageProps> = React.memo(({
  content,
  streaming = false,
  smoothReveal = false,
  revealFromStart = false,
  onRevealFrame,
  serverUrl,
  sessionId,
  onOpenLightbox,
  onShowToast,
}) => {
  const { displayText, isRevealing } = useSmoothReveal(content, {
    streaming,
    smoothAppend: smoothReveal,
    revealFromStart,
  });

  useEffect(() => {
    if (isRevealing && onRevealFrame) {
      onRevealFrame();
    }
  }, [displayText, isRevealing, onRevealFrame]);

  const showRevealMotion = streaming || isRevealing;

  return (
    <div
      className={`relay-markdown leading-[1.75] text-zinc-800 dark:text-zinc-200 break-words${
        showRevealMotion ? ' relay-markdown-revealing' : ''
      }`}
    >
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={safeUrlTransform}
        components={{
          h1: ({ children }) => (
            <h1 className="mt-6 mb-2.5 text-[21px] font-semibold tracking-tight text-[var(--relay-text)] first:mt-0">
              {children}
            </h1>
          ),
          h2: ({ children }) => (
            <h2 className="mt-6 mb-2 text-[19px] font-semibold tracking-tight text-[var(--relay-text)] first:mt-0">
              {children}
            </h2>
          ),
          h3: ({ children }) => (
            <h3 className="mt-4 mb-1.5 text-[16px] font-semibold text-[var(--relay-text)] first:mt-0">
              {children}
            </h3>
          ),
          p: ({ children }) => <p className="my-2.5 first:mt-0 last:mb-0">{children}</p>,
          ul: ({ children }) => (
            <ul className="my-2.5 list-disc space-y-1.5 pl-5 marker:text-zinc-400">{children}</ul>
          ),
          ol: ({ children }) => (
            <ol className="my-2.5 list-decimal space-y-1.5 pl-5 marker:text-zinc-400">{children}</ol>
          ),
          li: ({ children }) => <li className="pl-0.5">{children}</li>,
          blockquote: ({ children }) => (
            <blockquote className="my-3 rounded-r-xl border-l-2 border-stone-300 bg-stone-100/70 py-2 pr-3 pl-3.5 text-zinc-600 dark:border-zinc-700 dark:bg-zinc-900/70 dark:text-zinc-400">
              {children}
            </blockquote>
          ),
          hr: () => <hr className="my-5 border-black/[0.08] dark:border-white/[0.09]" />,
          img: ({ src, alt }) => {
            const cloudPath = extractCloudFilePath(src);
            return (
              <span className="my-2.5 block">
                <CloudImage
                  src={cloudPath ? undefined : src}
                  filePath={cloudPath}
                  sessionId={sessionId}
                  alt={alt || '图片'}
                  serverUrl={serverUrl}
                  onOpenLightbox={onOpenLightbox}
                  onShowToast={onShowToast}
                />
              </span>
            );
          },
          a: ({ href, children }) => (
            <MarkdownLink
              href={href}
              serverUrl={serverUrl}
              sessionId={sessionId}
              onShowToast={onShowToast}
            >
              {children}
            </MarkdownLink>
          ),
          strong: ({ children }) => (
            <strong className="font-semibold text-[var(--relay-text)]">{children}</strong>
          ),
          table: ({ children }) => (
            <div className="my-3.5 overflow-x-auto rounded-[18px] border border-black/[0.08] bg-white dark:border-white/[0.09] dark:bg-[#161B24]">
              <table className="w-full border-collapse text-left text-[14.5px]">{children}</table>
            </div>
          ),
          thead: ({ children }) => (
            <thead className="text-[13px] text-[var(--relay-text-muted)]">
              {children}
            </thead>
          ),
          th: ({ children }) => (
            <th className="border-b border-black/[0.08] px-3.5 py-2.5 font-medium dark:border-white/[0.09]">
              {children}
            </th>
          ),
          td: ({ children }) => (
            <td className="border-b border-black/[0.05] px-3.5 py-2.5 last:border-b-0 dark:border-white/[0.06]">
              {children}
            </td>
          ),
          code: ({ className, children }) => {
            const match = /language-([\w-]+)/.exec(className || '');
            const text = String(children).replace(/\n$/, '');
            const isBlock = Boolean(match) || text.includes('\n');
            if (isBlock) {
              return <CodeBlock language={match?.[1]} code={text} />;
            }
            return (
              <code className="rounded-md bg-stone-200/70 px-1.5 py-0.5 font-mono-tabular text-[13px] text-zinc-900 dark:bg-zinc-800 dark:text-zinc-100">
                {children}
              </code>
            );
          },
          pre: ({ children }) => <>{children}</>,
        }}
      >
        {displayText}
      </ReactMarkdown>
      {streaming && displayText.length > 0 && (
        <span className="relay-stream-caret" aria-hidden="true" />
      )}
    </div>
  );
});
