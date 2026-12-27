import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion } from 'motion/react';
import {
  Check,
  Copy,
  ThumbsUp,
  ThumbsDown,
  Download,
  Loader2,
  MessageSquareText,
  Paperclip,
  X,
} from 'lucide-react';
import {
  ArrowDown,
  ArrowUp,
  CalendarBlank,
  ClipboardText,
  Clock,
  ComposerCardsIcon,
  ComposerDeviceIcon,
  ComposerFileIcon,
  ComposerImageIcon,
  ComposerMicIcon,
  FeedReminderIcon,
  FileText,
  FolderOpen,
  MapPinArea,
  PaperPlaneTilt,
  NavSettingsIcon,
  Plus,
  Sparkle,
  Stop,
  TerminalWindow,
  Trash,
} from './AppIcons';
import type {
  AgentProfile,
  BriefingItem,
  ChatAttachment,
  ChatMessage,
  MessageQuote,
  ConnectionConfig,
  DeviceActionItem,
  DeviceCapabilityKey,
  MapCardItem,
  MeshFileItem,
  ReminderItem,
  SessionRecord,
} from '../types/relay';
import { SLASH_COMMANDS } from '../data/initialData';
import { InteractiveCardRenderer } from './InteractiveCards';
import { MarkdownMessage } from './MarkdownMessage';
import { MuseAvatarHeader } from './MuseAvatarHeader';
import { MessageActions } from './MessageActions';
import { ChatCardPreview } from './ChatCardPreview';
import { A2UIReadingCard } from './A2UIReadingCard';
import { splitAssistantMessageSegments } from '../services/a2uiProtocol';
import { visibleAssistantText } from '../services/messagePresentation';
import { chatMessagePresentation } from '../services/chatConnection';
import { CenteredDialog } from './CenteredDialog';
import { OfflineIndicator } from './PWAComponents';
import { resolveAvatarSrc } from '../services/avatarPresets';
import { startVoiceRecognition, type SpeechSessionHandle } from '../services/nativeSpeech';
import { captureCapabilityContext } from '../services/deviceBridge';
import {
  INTERACTIVE_CARD_TRIGGERS,
  RELAY_CARDS_PROTOCOL_PROMPT,
  type CardQuickTrigger,
} from '../services/cardProtocol';
import {
  TEXT_FILE_EXT_REGEX,
  formatFileBytes,
  getFileTypeMeta,
  inferMimeTypeFromName,
  saveAttachmentToLocalDevice,
} from '../services/fileTransfer';
import { AttachmentCategoryIcon, FileAttachmentCard } from './CloudMedia';

interface ChatViewProps {
  messages: ChatMessage[];
  activeSession?: SessionRecord;
  agentProfile: AgentProfile;
  isLoadingHistory: boolean;
  config: ConnectionConfig;
  isStreaming: boolean;
  isStopping?: boolean;
  onSendMessage: (text: string, attachments?: ChatAttachment[], quote?: MessageQuote) => void;
  onMessageFeedback: (id: string, feedback?: 'like' | 'dislike') => void;
  onStopStreaming: () => void;
  onNewSession: () => void;
  onOpenSettings: () => void;
  onRecoverConnection?: () => Promise<void>;
  onOpenDrawer?: () => void;
  onToggleSaveBriefing: (item: BriefingItem) => void;
  onOpenBriefing: (item: BriefingItem) => void;
  onAskAboutBriefing: (item: BriefingItem) => void;
  onToggleReminder: (item: ReminderItem) => void;
  onSnoozeReminder: (item: ReminderItem) => void;
  onSyncReminder: (item: ReminderItem) => void;
  onResolveApproval: (actionId: string, decision: 'approved' | 'rejected') => void;
  onExecuteDeviceAction?: (action: DeviceActionItem) => void;
  onOpenDeviceHub?: () => void;
  onPreviewFile?: (file: MeshFileItem) => void;
  onAskAboutFile: (file: MeshFileItem) => void;
  onAskAboutMap?: (item: MapCardItem) => void;
  onPreviewFiveCards?: () => void;
  onShowToast: (msg: string) => void;
}

// File transfer helpers imported from ../services/fileTransfer

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取文件失败'));
    reader.readAsDataURL(file);
  });
}

function readFileAsText(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(new Error('读取文本文件失败'));
    reader.readAsText(file);
  });
}

/**
 * Optional gentler image compression (only used when the user explicitly turns on "省流压缩").
 * Default behavior is original-quality upload (原图直传) without any downscaling or re-encoding.
 */
async function compressImageOptional(
  file: File
): Promise<{ file: File; dataUrl: string; mimeType: string; sizeBytes: number }> {
  const mime = file.type || inferMimeTypeFromName(file.name, 'image/jpeg');
  if (file.size <= 300_000 && (mime === 'image/jpeg' || mime === 'image/webp')) {
    return {
      file,
      dataUrl: file.size <= 160_000 ? await readFileAsDataUrl(file) : URL.createObjectURL(file),
      mimeType: mime,
      sizeBytes: file.size,
    };
  }

  const rawDataUrl = await readFileAsDataUrl(file);
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      const maxDim = 1600;
      let { width, height } = img;
      if (width > maxDim || height > maxDim) {
        const scale = Math.min(maxDim / width, maxDim / height);
        width = Math.max(1, Math.round(width * scale));
        height = Math.max(1, Math.round(height * scale));
      }
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        resolve({ file, dataUrl: URL.createObjectURL(file), mimeType: mime, sizeBytes: file.size });
        return;
      }
      ctx.drawImage(img, 0, 0, width, height);
      canvas.toBlob(
        (blob) => {
          if (!blob || blob.size >= file.size) {
            resolve({ file, dataUrl: URL.createObjectURL(file), mimeType: mime, sizeBytes: file.size });
            return;
          }
          const outName = file.name
            ? file.name.replace(/\.[a-z0-9]+$/i, '.jpg')
            : `image-${Date.now()}.jpg`;
          const compressedFile = new File([blob], outName, { type: 'image/jpeg' });
          resolve({
            file: compressedFile,
            dataUrl: URL.createObjectURL(compressedFile),
            mimeType: 'image/jpeg',
            sizeBytes: compressedFile.size,
          });
        },
        'image/jpeg',
        0.82
      );
    };
    img.onerror = () =>
      resolve({ file, dataUrl: URL.createObjectURL(file), mimeType: mime, sizeBytes: file.size });
    img.src = rawDataUrl;
  });
}

async function createPersistentImageThumbnail(file: File, maxDim = 640): Promise<string> {
  if (file.size <= 160_000) {
    return readFileAsDataUrl(file);
  }
  const objectUrl = URL.createObjectURL(file);
  try {
    return await new Promise<string>((resolve) => {
      const img = new Image();
      img.onload = () => {
        try {
          let { width, height } = img;
          if (width > maxDim || height > maxDim) {
            const scale = Math.min(maxDim / width, maxDim / height);
            width = Math.max(1, Math.round(width * scale));
            height = Math.max(1, Math.round(height * scale));
          }
          const canvas = document.createElement('canvas');
          canvas.width = width;
          canvas.height = height;
          const ctx = canvas.getContext('2d');
          if (!ctx) {
            resolve(objectUrl);
            return;
          }
          ctx.drawImage(img, 0, 0, width, height);
          let dataUrl = canvas.toDataURL('image/jpeg', 0.74);
          if (dataUrl.length >= 190_000) {
            dataUrl = canvas.toDataURL('image/jpeg', 0.56);
          }
          URL.revokeObjectURL(objectUrl);
          resolve(dataUrl);
        } catch {
          resolve(objectUrl);
        }
      };
      img.onerror = () => resolve(objectUrl);
      img.src = objectUrl;
    });
  } catch {
    return objectUrl;
  }
}

async function buildChatAttachment(file: File, compressImages: boolean): Promise<ChatAttachment> {
  const mimeType = file.type || inferMimeTypeFromName(file.name, 'application/octet-stream');

  if (mimeType.startsWith('image/')) {
    if (compressImages) {
      const compressed = await compressImageOptional(file);
      const persistentPreview = compressed.dataUrl.startsWith('blob:')
        ? await createPersistentImageThumbnail(compressed.file)
        : compressed.dataUrl;
      if (compressed.dataUrl.startsWith('blob:') && persistentPreview !== compressed.dataUrl) {
        URL.revokeObjectURL(compressed.dataUrl);
      }
      return {
        name: compressed.file.name || file.name || `image-${Date.now()}.jpg`,
        size: formatFileBytes(compressed.sizeBytes),
        sizeBytes: compressed.sizeBytes,
        mimeType: compressed.mimeType,
        dataUrl: persistentPreview,
        rawFile: compressed.file,
        direction: 'upload',
      };
    }

    // Default: Original quality passthrough (原图直传 via rawFile), paired with a compact
    // persistent thumbnail dataUrl so sent images still render after page reload/refresh.
    const previewUrl = await createPersistentImageThumbnail(file);
    return {
      name: file.name || `image-${Date.now()}.jpg`,
      size: formatFileBytes(file.size),
      sizeBytes: file.size,
      mimeType: mimeType || 'image/jpeg',
      dataUrl: previewUrl,
      rawFile: file,
      direction: 'upload',
    };
  }

  const size = formatFileBytes(file.size);

  if (file.size <= 1_000_000 && (mimeType.startsWith('text/') || TEXT_FILE_EXT_REGEX.test(file.name))) {
    const textContent = await readFileAsText(file);
    return {
      name: file.name,
      size,
      sizeBytes: file.size,
      mimeType: mimeType || inferMimeTypeFromName(file.name, 'text/plain'),
      textContent: textContent.slice(0, 120_000),
      rawFile: file,
      direction: 'upload',
    };
  }

  // Binary files (PDF, Word, Excel, PPT, ZIP, audio, video, large files):
  // Keep native File handle directly so multi-MB files stream as raw bytes without base64 memory bloat
  return {
    name: file.name,
    size,
    sizeBytes: file.size,
    mimeType,
    dataUrl:
      mimeType.startsWith('audio/') || mimeType.startsWith('video/')
        ? URL.createObjectURL(file)
        : undefined,
    rawFile: file,
    direction: 'upload',
  };
}

interface ChatMessageRowCallbacks
  extends Pick<
    ChatViewProps,
    | 'onToggleSaveBriefing'
    | 'onOpenBriefing'
    | 'onAskAboutBriefing'
    | 'onToggleReminder'
    | 'onSnoozeReminder'
    | 'onSyncReminder'
    | 'onResolveApproval'
    | 'onExecuteDeviceAction'
    | 'onPreviewFile'
    | 'onAskAboutFile'
    | 'onAskAboutMap'
    | 'onRecoverConnection'
    | 'onShowToast'
  > {
  onOpenLightbox: (img: { src: string; name: string }) => void;
  onSetConnectionDetail: (detail: string) => void;
  onSetRecoveringConnection: (busy: boolean) => void;
  onRevealFrame: () => void;
}

interface ChatMessageRowProps {
  msg: ChatMessage;
  serverUrl: string;
  activeRemoteSessionId?: string;
  revealFromStart: boolean;
  isStreamingSession: boolean;
  recoveringConnection: boolean;
  callbacksRef: React.MutableRefObject<ChatMessageRowCallbacks>;
}

const ChatMessageRow: React.FC<ChatMessageRowProps> = React.memo(
  ({
    msg,
    serverUrl,
    activeRemoteSessionId,
    revealFromStart,
    isStreamingSession,
    recoveringConnection,
    callbacksRef,
  }) => {
    const cb = callbacksRef.current;
    const isUser = msg.role === 'user';
    const presentation = chatMessagePresentation(msg);
    const displayedContent = isUser ? presentation.content : visibleAssistantText(presentation.content);
    const assistantFlow = !isUser
      ? splitAssistantMessageSegments(displayedContent, msg.cards)
      : null;
    const lastMarkdownIdx = assistantFlow
      ? assistantFlow.segments.reduce(
          (last, seg, i) => (seg.kind === 'markdown' ? i : last),
          -1
        )
      : -1;

    const renderInteractiveCard = (card: NonNullable<ChatMessage['cards']>[number], key: string) =>
      card.type === 'a2ui' ? (
        <A2UIReadingCard
          key={key}
          surface={card.data}
          serverUrl={serverUrl}
          sessionId={activeRemoteSessionId}
          onOpenLightbox={cb.onOpenLightbox}
          onShowToast={cb.onShowToast}
        />
      ) : card.type === 'file' ? (
        <InteractiveCardRenderer
          key={key}
          card={card}
          onToggleSaveBriefing={cb.onToggleSaveBriefing}
          onOpenBriefing={cb.onOpenBriefing}
          onAskAboutBriefing={cb.onAskAboutBriefing}
          onToggleReminder={cb.onToggleReminder}
          onSnoozeReminder={cb.onSnoozeReminder}
          onSyncReminder={cb.onSyncReminder}
          onResolveApproval={cb.onResolveApproval}
          onExecuteDeviceAction={cb.onExecuteDeviceAction}
          onPreviewFile={cb.onPreviewFile}
          onAskAboutFile={cb.onAskAboutFile}
          onAskAboutMap={cb.onAskAboutMap}
          serverUrl={serverUrl}
          sessionId={activeRemoteSessionId}
          onOpenLightbox={cb.onOpenLightbox}
          onShowToast={cb.onShowToast}
        />
      ) : (
        <ChatCardPreview
          key={key}
          card={card}
          onToggleSaveBriefing={cb.onToggleSaveBriefing}
          onOpenBriefing={cb.onOpenBriefing}
          onAskAboutBriefing={cb.onAskAboutBriefing}
          onToggleReminder={cb.onToggleReminder}
          onSnoozeReminder={cb.onSnoozeReminder}
          onSyncReminder={cb.onSyncReminder}
          onResolveApproval={cb.onResolveApproval}
          onExecuteDeviceAction={cb.onExecuteDeviceAction}
          onPreviewFile={cb.onPreviewFile}
          onAskAboutFile={cb.onAskAboutFile}
          onAskAboutMap={cb.onAskAboutMap}
          serverUrl={serverUrl}
          sessionId={activeRemoteSessionId}
          onOpenLightbox={cb.onOpenLightbox}
          onShowToast={cb.onShowToast}
        />
      );

    return (
      <motion.div
        data-message-id={msg.id}
        tabIndex={0}
        aria-haspopup="menu"
        initial={revealFromStart || msg.streaming ? { opacity: 0, y: 7 } : false}
        animate={{ opacity: 1, y: 0 }}
        transition={{ duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
        className={
          isUser
            ? 'relay-message-row relay-message-row-user'
            : 'relay-message-row relay-message-row-assistant group'
        }
      >
        {isUser ? (
          <div className="relay-user-message">
            {msg.attachments?.length ? (
              <div className="flex flex-wrap justify-end gap-2">
                {msg.attachments.map((att, idx) => (
                  <FileAttachmentCard
                    key={idx}
                    att={att}
                    serverUrl={serverUrl}
                    sessionId={activeRemoteSessionId}
                    compact
                    onOpenLightbox={cb.onOpenLightbox}
                    onShowToast={cb.onShowToast}
                  />
                ))}
              </div>
            ) : null}
            {(msg.content || msg.quote) && (
              <div className="chat-bubble-user px-4 py-3 whitespace-pre-wrap break-words">
                {msg.quote && (
                  <button
                    type="button"
                    className="relay-sent-quote"
                    onClick={() => {
                      const element = [
                        ...document.querySelectorAll<HTMLElement>('[data-message-id]'),
                      ].find((el) => el.dataset.messageId === msg.quote!.messageId);
                      element?.scrollIntoView({ block: 'center', behavior: 'smooth' });
                    }}
                  >
                    <strong>{msg.quote.author}</strong>
                    <span>{msg.quote.content}</span>
                  </button>
                )}
                {msg.content}
              </div>
            )}
          </div>
        ) : (
          <div className="relay-assistant-message min-w-0">
            <div className="relay-assistant-flow w-full min-w-0 space-y-3.5">
              {assistantFlow &&
                assistantFlow.segments.map((seg, idx) =>
                  seg.kind === 'markdown' ? (
                    <div
                      key={`${msg.id}-md-${idx}`}
                      className="chat-bubble-assistant text-[var(--relay-text)]"
                    >
                      <MarkdownMessage
                        content={seg.text}
                        streaming={Boolean(msg.streaming) && idx === lastMarkdownIdx}
                        smoothReveal
                        revealFromStart={revealFromStart}
                        onRevealFrame={cb.onRevealFrame}
                        serverUrl={serverUrl}
                        sessionId={activeRemoteSessionId}
                        onOpenLightbox={cb.onOpenLightbox}
                        onShowToast={cb.onShowToast}
                      />
                    </div>
                  ) : (
                    <div key={`${msg.id}-slot-${seg.cardIndex}`} className="relay-inline-card-slot">
                      {renderInteractiveCard(seg.card, `${msg.id}-inline-card-${seg.cardIndex}`)}
                    </div>
                  )
                )}

              {msg.attachments && msg.attachments.length > 0 && (
                <div className="relay-assistant-card-group flex flex-wrap gap-2 pt-0.5">
                  {msg.attachments.map((att, idx) => (
                    <FileAttachmentCard
                      key={`${msg.id}-aatt-${idx}`}
                      att={att}
                      serverUrl={serverUrl}
                      sessionId={activeRemoteSessionId}
                      onOpenLightbox={cb.onOpenLightbox}
                      onShowToast={cb.onShowToast}
                    />
                  ))}
                </div>
              )}

              {assistantFlow && assistantFlow.remainingCards.length > 0 && (
                <div className="relay-assistant-card-group space-y-3.5 pt-0.5">
                  {assistantFlow.remainingCards.map(({ card, cardIndex }) =>
                    renderInteractiveCard(card, `${msg.id}-card-${cardIndex}`)
                  )}
                </div>
              )}
              {presentation.connectionError && (
                <div className="relay-chat-connection-notice" role="status">
                  <span>{displayedContent ? '连接中断，已保留收到的内容' : '暂时没连上'}</span>
                  <div>
                    {cb.onRecoverConnection && (
                      <button
                        type="button"
                        disabled={recoveringConnection || isStreamingSession}
                        onClick={async () => {
                          cb.onSetRecoveringConnection(true);
                          try {
                            await cb.onRecoverConnection?.();
                          } catch {
                            cb.onShowToast('暂时无法恢复连接，请稍后重试');
                          } finally {
                            cb.onSetRecoveringConnection(false);
                          }
                        }}
                      >
                        {recoveringConnection ? '正在连接…' : '恢复连接'}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => cb.onSetConnectionDetail(presentation.connectionError!)}
                    >
                      详情
                    </button>
                  </div>
                </div>
              )}
              {msg.streaming && !displayedContent && !msg.cards?.length && (
                <span className="relay-reply-waiting" role="status">
                  <span className="relay-reply-waiting-dot" aria-hidden="true" />
                  <span className="relay-reply-waiting-text">正在回复…</span>
                </span>
              )}
              {msg.feedback && (
                <span
                  className="relay-message-feedback"
                  aria-label={msg.feedback === 'like' ? '已赞同' : '已评价为不赞同'}
                >
                  {msg.feedback === 'like' ? <ThumbsUp /> : <ThumbsDown />}
                </span>
              )}
            </div>
          </div>
        )}
      </motion.div>
    );
  },
  (prev, next) => {
    if (prev.msg !== next.msg) return false;
    if (prev.serverUrl !== next.serverUrl) return false;
    if (prev.activeRemoteSessionId !== next.activeRemoteSessionId) return false;
    if (prev.revealFromStart !== next.revealFromStart) return false;
    if (prev.msg.connectionError || next.msg.connectionError) {
      if (prev.recoveringConnection !== next.recoveringConnection) return false;
      if (prev.isStreamingSession !== next.isStreamingSession) return false;
    }
    return true;
  }
);

export const ChatView: React.FC<ChatViewProps> = ({
  messages,
  activeSession,
  agentProfile,
  isLoadingHistory,
  config,
  isStreaming,
  isStopping = false,
  onSendMessage,
  onMessageFeedback,
  onStopStreaming,
  onNewSession,
  onOpenDrawer,
  onOpenSettings,
  onRecoverConnection,
  onToggleSaveBriefing,
  onOpenBriefing,
  onAskAboutBriefing,
  onToggleReminder,
  onSnoozeReminder,
  onSyncReminder,
  onResolveApproval,
  onExecuteDeviceAction,
  onOpenDeviceHub,
  onPreviewFile,
  onAskAboutFile,
  onAskAboutMap,
  onPreviewFiveCards,
  onShowToast,
}) => {
  const [trayOpen, setTrayOpen] = useState(false);
  const [traySubPanel, setTraySubPanel] = useState<'none' | 'cards' | 'device'>('none');
  const [compressImages, setCompressImages] = useState(false);
  const [isDraggingOver, setIsDraggingOver] = useState(false);
  const [savingLightbox, setSavingLightbox] = useState(false);
  const [pendingCardTrigger, setPendingCardTrigger] = useState<CardQuickTrigger | null>(null);
  const [capturingCap, setCapturingCap] = useState<DeviceCapabilityKey | null>(null);

  const handleSelectCardTrigger = (trigger: CardQuickTrigger) => {
    setTrayOpen(false);
    setTraySubPanel('none');
    setPendingCardTrigger(trigger);
    setInput((prev) => (prev.trim() ? prev : trigger.promptPrefix));
    textareaRef.current?.focus();
  };

  const handleTeachCardProtocol = () => {
    setTrayOpen(false);
    setTraySubPanel('none');
    onSendMessage(RELAY_CARDS_PROTOCOL_PROMPT);
    onShowToast('已将 5 种交互卡片协议发给云端助理');
  };

  const handleInjectDeviceContext = async (cap: DeviceCapabilityKey) => {
    setCapturingCap(cap);
    try {
      const snap = await captureCapabilityContext(cap);
      setInput((prev) => (prev.trim() ? `${prev.trim()}\n\n${snap.text}` : snap.text));
      setTrayOpen(false);
      setTraySubPanel('none');
      onShowToast(`已插入「${snap.title}」到输入框`);
      textareaRef.current?.focus();
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '获取手机上下文失败');
    } finally {
      setCapturingCap(null);
    }
  };

  const safeSession: SessionRecord = activeSession || {
    id: 'fallback',
    title: '新会话',
    updatedAt: '',
    source: 'local',
    messages: [],
  };

  const avatarSrc = resolveAvatarSrc(agentProfile);

  const [input, setInput] = useState('');
  const [pendingQuote, setPendingQuote] = useState<MessageQuote | null>(null);
  const composerDockRef = useRef<HTMLDivElement>(null);
  useEffect(() => setPendingQuote(null), [safeSession.id]);
  useEffect(() => {
    if (!pendingQuote) return;
    const id = window.setTimeout(() => textareaRef.current?.focus(), 0);
    return () => window.clearTimeout(id);
  }, [pendingQuote]);
  useEffect(() => {
    const dock = composerDockRef.current; if (!dock) return;
    const resize = new ResizeObserver(() => {
      const stream = scrollContainerRef.current; if (!stream) return;
      stream.style.paddingBottom = `${dock.getBoundingClientRect().height + 20}px`;
      if (isNearBottomRef.current) stream.scrollTop = stream.scrollHeight;
    });
    resize.observe(dock); return () => resize.disconnect();
  }, []);
  const [attachments, setAttachments] = useState<ChatAttachment[]>([]);
  const [processingFiles, setProcessingFiles] = useState(false);
  const [listening, setListening] = useState(false);
  const [transcribing, setTranscribing] = useState(false);
  const [voiceSeconds, setVoiceSeconds] = useState(0);
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const [lightboxImage, setLightboxImage] = useState<{ src: string; name: string } | null>(null);
  const [showScrollDown, setShowScrollDown] = useState(false);

  const scrollContainerRef = useRef<HTMLDivElement | null>(null);
  const bottomRef = useRef<HTMLDivElement | null>(null);
  const isNearBottomRef = useRef<boolean>(true);
  const didInitialScrollRef = useRef<boolean>(false);
  const prevSessionIdRef = useRef<string>(safeSession.id);
  const prevMsgCountRef = useRef<number>(messages.length);
  const imageInputRef = useRef<HTMLInputElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const speechSessionRef = useRef<SpeechSessionHandle | null>(null);
  const voiceRunRef = useRef(0);
  const voiceStartingRef = useRef(false);
  const voiceBaseInputRef = useRef<string>('');
  const voiceDiscardRef = useRef<boolean>(false);
  const voiceAutoSendRef = useRef<boolean>(false);
  const voicePreviewRef = useRef<HTMLDivElement | null>(null);
  const latestInputRef = useRef<string>('');

  useEffect(() => {
    latestInputRef.current = input;
  }, [input]);

  // Live MM:SS voice recording timer
  useEffect(() => {
    if (!listening) return;
    setVoiceSeconds(0);
    const id = window.setInterval(() => {
      setVoiceSeconds((s) => s + 1);
    }, 1000);
    return () => window.clearInterval(id);
  }, [listening]);

  const formattedVoiceTime = useMemo(() => {
    const mins = Math.floor(voiceSeconds / 60);
    const secs = voiceSeconds % 60;
    return `${mins}:${secs.toString().padStart(2, '0')}`;
  }, [voiceSeconds]);

  const showSlashMenu = input.startsWith('/') && !input.includes(' ');
  const matchingCommands = showSlashMenu
    ? SLASH_COMMANDS.filter((c) => c.cmd.startsWith(input.toLowerCase()))
    : [];

  const handleStreamScroll = () => {
    const el = scrollContainerRef.current;
    if (!el) return;
    const distanceToBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    isNearBottomRef.current = distanceToBottom < 140;
    setShowScrollDown(distanceToBottom > 240);
  };

  const scrollToBottom = (behavior: ScrollBehavior = 'smooth') => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (behavior === 'auto') {
      el.scrollTop = el.scrollHeight;
    } else {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
    }
    isNearBottomRef.current = true;
    setShowScrollDown(false);
  };

  const scrollRafRef = useRef<number>(0);
  const scheduleScrollToBottom = useCallback((smooth = false) => {
    const el = scrollContainerRef.current;
    if (!el) return;
    if (smooth) {
      el.scrollTo({ top: el.scrollHeight, behavior: 'smooth' });
      return;
    }
    if (scrollRafRef.current) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = 0;
      const streamEl = scrollContainerRef.current;
      if (streamEl && isNearBottomRef.current) {
        streamEl.scrollTop = streamEl.scrollHeight;
      }
    });
  }, []);

  useEffect(
    () => () => {
      if (scrollRafRef.current) {
        window.cancelAnimationFrame(scrollRafRef.current);
        scrollRafRef.current = 0;
      }
    },
    []
  );

  // Smooth FLIP glide for mobile keyboard open/close on web & older WebViews where viewport
  // height jumps in a single frame instead of interpolating per-frame.
  useEffect(() => {
    const dock = composerDockRef.current;
    if (!dock || typeof window === 'undefined') return;
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return;

    let lastBottom = dock.getBoundingClientRect().bottom;
    let activeAnim: Animation | null = null;

    const handleViewportShift = () => {
      const currentDock = composerDockRef.current;
      if (!currentDock) return;
      const nextBottom = currentDock.getBoundingClientRect().bottom;
      const deltaY = lastBottom - nextBottom;
      lastBottom = nextBottom;

      // Only trigger FLIP on sudden keyboard jumps (>36px in one tick); per-frame native
      // WindowInsetsAnimationCompat updates move smoothly in small steps and won't double-animate.
      if (Math.abs(deltaY) > 36 && Math.abs(deltaY) < window.innerHeight * 0.75) {
        activeAnim?.cancel();
        if (typeof currentDock.animate === 'function') {
          activeAnim = currentDock.animate(
            [
              { transform: `translate3d(0, ${deltaY}px, 0)` },
              { transform: 'translate3d(0, 0, 0)' },
            ],
            {
              duration: 280,
              easing: 'cubic-bezier(0.22, 1, 0.36, 1)',
            }
          );
        }
        if (deltaY > 0 && isNearBottomRef.current) {
          scheduleScrollToBottom(true);
        }
      }
    };

    const vv = window.visualViewport;
    window.addEventListener('resize', handleViewportShift, { passive: true });
    vv?.addEventListener('resize', handleViewportShift, { passive: true });
    return () => {
      activeAnim?.cancel();
      window.removeEventListener('resize', handleViewportShift);
      vv?.removeEventListener('resize', handleViewportShift);
    };
  }, [scheduleScrollToBottom]);

  // Track which message IDs belonged to initial/switched session history so only newly arriving
  // or freshly recovered replies animate from start while history renders instantaneously.
  const seenSessionIdRef = useRef<string>('');
  const initialMsgIdsRef = useRef<Set<string>>(new Set());
  if (seenSessionIdRef.current !== safeSession.id) {
    seenSessionIdRef.current = safeSession.id;
    initialMsgIdsRef.current = new Set(messages.map((m) => m.id));
  } else if (initialMsgIdsRef.current.size === 0 && messages.length > 2) {
    // Bulk remote history hydration (0 -> many messages) should appear cleanly without animating old rows
    for (const m of messages) initialMsgIdsRef.current.add(m.id);
  }

  const [connectionDetail, setConnectionDetail] = useState('');
  const [recoveringConnection, setRecoveringConnection] = useState(false);

  const handleRevealFrame = useCallback(() => {
    if (isNearBottomRef.current) {
      scheduleScrollToBottom(false);
    }
  }, [scheduleScrollToBottom]);

  const rowCallbacksRef = useRef<ChatMessageRowCallbacks>({
    onToggleSaveBriefing,
    onOpenBriefing,
    onAskAboutBriefing,
    onToggleReminder,
    onSnoozeReminder,
    onSyncReminder,
    onResolveApproval,
    onExecuteDeviceAction,
    onPreviewFile,
    onAskAboutFile,
    onAskAboutMap,
    onRecoverConnection,
    onOpenLightbox: setLightboxImage,
    onShowToast,
    onSetConnectionDetail: setConnectionDetail,
    onSetRecoveringConnection: setRecoveringConnection,
    onRevealFrame: handleRevealFrame,
  });
  rowCallbacksRef.current = {
    onToggleSaveBriefing,
    onOpenBriefing,
    onAskAboutBriefing,
    onToggleReminder,
    onSnoozeReminder,
    onSyncReminder,
    onResolveApproval,
    onExecuteDeviceAction,
    onPreviewFile,
    onAskAboutFile,
    onAskAboutMap,
    onRecoverConnection,
    onOpenLightbox: setLightboxImage,
    onShowToast,
    onSetConnectionDetail: setConnectionDetail,
    onSetRecoveringConnection: setRecoveringConnection,
    onRevealFrame: handleRevealFrame,
  };

  useEffect(() => {
    const el = scrollContainerRef.current;
    if (!el) return;

    const sessionChanged = prevSessionIdRef.current !== safeSession.id;
    const msgCountIncreased = messages.length > prevMsgCountRef.current;
    prevSessionIdRef.current = safeSession.id;
    prevMsgCountRef.current = messages.length;

    if (!didInitialScrollRef.current) {
      didInitialScrollRef.current = true;
      el.scrollTop = el.scrollHeight;
      isNearBottomRef.current = true;
      setShowScrollDown(false);
      return;
    }

    if (sessionChanged) {
      el.scrollTop = el.scrollHeight;
      isNearBottomRef.current = true;
      setShowScrollDown(false);
      return;
    }

    if (msgCountIncreased) {
      scheduleScrollToBottom(!isStreaming);
    } else if (isStreaming && isNearBottomRef.current) {
      scheduleScrollToBottom(false);
    }
  }, [safeSession.id, messages, isStreaming, scheduleScrollToBottom]);

  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    if (!input) {
      el.style.height = '40px';
      return;
    }
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 144)}px`;
  }, [input]);

  useEffect(() => {
    return () => {
      voiceRunRef.current += 1;
      speechSessionRef.current?.cancel();
    };
  }, []);

  const appendFiles = async (fileList: File[]) => {
    if (fileList.length === 0) return;
    setProcessingFiles(true);
    try {
      const processed: ChatAttachment[] = [];
      for (const file of fileList) {
        if (file.size > 100 * 1024 * 1024) {
          onShowToast(`${file.name} 超过 100 MB 限制，已跳过`);
          continue;
        }
        const att = await buildChatAttachment(file, compressImages);
        processed.push(att);
      }
      if (processed.length > 0) {
        setAttachments((prev) => [...prev, ...processed]);
      }
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '读取附件失败');
    } finally {
      setProcessingFiles(false);
    }
  };

  const handleAttachFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const selected = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    setTrayOpen(false);
    setTraySubPanel('none');
    await appendFiles(selected);
  };

  const handleSaveLightboxImage = async () => {
    if (!lightboxImage || savingLightbox) return;
    setSavingLightbox(true);
    try {
      const res = await saveAttachmentToLocalDevice(
        {
          name:
            lightboxImage.name && /\.[a-z0-9]{2,5}$/i.test(lightboxImage.name)
              ? lightboxImage.name
              : `${lightboxImage.name || 'relay-image'}.png`,
          dataUrl: lightboxImage.src.startsWith('data:') ? lightboxImage.src : undefined,
          url: !lightboxImage.src.startsWith('data:') ? lightboxImage.src : undefined,
        },
        config.serverUrl
      );
      onShowToast(`已保存图片「${res.filename}」到 ${res.location}`);
    } catch (err) {
      onShowToast(err instanceof Error ? err.message : '保存图片失败');
    } finally {
      setSavingLightbox(false);
    }
  };

  const handlePaste = async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items || []);
    const pastedFiles: File[] = [];
    for (const item of items) {
      if (item.kind === 'file') {
        const f = item.getAsFile();
        if (f) pastedFiles.push(f);
      }
    }
    if (pastedFiles.length > 0) {
      e.preventDefault();
      await appendFiles(pastedFiles);
    }
  };

  const dispatchMessageText = (textOverride?: string) => {
    const trimmed = (textOverride ?? latestInputRef.current).trim();
    if ((!trimmed && attachments.length === 0) || processingFiles || isStopping) return;

    if (trimmed === '/new') {
      onNewSession();
      setInput('');
      return;
    }

    const rawBody =
      trimmed ||
      (attachments.some((a) => a.mimeType.startsWith('image/'))
        ? '请查看这张图片'
        : '请查看这些附件');

    const finalPayload =
      pendingCardTrigger && config.mode !== 'sandbox'
        ? `${rawBody}\n\n[卡片格式提示] ${pendingCardTrigger.protocolHint}`
        : rawBody;

    onSendMessage(finalPayload, attachments.length > 0 ? attachments : undefined, pendingQuote || undefined);
    setPendingQuote(null);
    setInput('');
    setAttachments([]);
    setPendingCardTrigger(null);
    setTrayOpen(false);
    setTraySubPanel('none');
  };

  const handleSubmit = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (listening) {
      speechSessionRef.current?.stop();
      speechSessionRef.current = null;
      setListening(false);
    }
    dispatchMessageText();
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const handleCopyMessage = async (msgId: string, content: string) => {
    try {
      await navigator.clipboard.writeText(content);
      setCopiedMsgId(msgId);
      window.setTimeout(() => setCopiedMsgId((prev) => (prev === msgId ? null : prev)), 1800);
    } catch {
      onShowToast('复制失败，请手动长按选择文本');
    }
  };

  const handleStartVoice = async () => {
    if (listening || transcribing || voiceStartingRef.current) return;
    voiceStartingRef.current = true;
    const run = ++voiceRunRef.current;
    setTrayOpen(false);
    setTraySubPanel('none');
    voiceDiscardRef.current = false;
    voiceAutoSendRef.current = false;
    voiceBaseInputRef.current = input;
    const draftBeforeRecording = input.trim();

    const session = await startVoiceRecognition(
      {
        onTranscript: (transcript, isFinal) => {
          if (run !== voiceRunRef.current || voiceDiscardRef.current) return;
          const prefix = draftBeforeRecording;
          const combined = prefix ? `${prefix} ${transcript}` : transcript;
          latestInputRef.current = combined;
          setInput(combined);
          if (voicePreviewRef.current) {
            voicePreviewRef.current.scrollTop = voicePreviewRef.current.scrollHeight;
          }
          if (isFinal) {
            speechSessionRef.current = null;
            if (voiceAutoSendRef.current && combined.trim()) {
              voiceAutoSendRef.current = false;
              dispatchMessageText(combined);
            } else if (combined.trim()) {
              window.requestAnimationFrame(() => textareaRef.current?.focus());
            }
          }
        },
        onStateChange: (active) => {
          if (run !== voiceRunRef.current) return;
          setListening(active);
        },
        onError: (msg) => {
          if (run !== voiceRunRef.current) return;
          speechSessionRef.current = null;
          voiceAutoSendRef.current = false;
          setListening(false);
          if (!voiceDiscardRef.current) {
            onShowToast(msg);
          }
        },
      },
      {
        serverUrl: config.serverUrl,
        token: config.token,
        onBusyChange: (busy) => {
          if (run !== voiceRunRef.current) return;
          if (voiceDiscardRef.current) {
            setTranscribing(false);
            return;
          }
          setTranscribing(busy);
        },
      }
    );

    voiceStartingRef.current = false;
    if (run !== voiceRunRef.current) {
      session?.cancel();
      return;
    }
    if (session) {
      speechSessionRef.current = session;
    }
  };

  const handleCancelVoice = () => {
    voiceRunRef.current += 1;
    voiceDiscardRef.current = true;
    voiceAutoSendRef.current = false;
    speechSessionRef.current?.cancel();
    speechSessionRef.current = null;
    setListening(false);
    setTranscribing(false);
    setVoiceSeconds(0);
    latestInputRef.current = voiceBaseInputRef.current;
    setInput(voiceBaseInputRef.current);
  };

  const handleStopVoice = () => {
    voiceDiscardRef.current = false;
    voiceAutoSendRef.current = false;
    if (listening) {
      speechSessionRef.current?.stop();
      setListening(false);
    }
  };

  const handleConfirmSendVoice = () => {
    voiceDiscardRef.current = false;
    voiceAutoSendRef.current = true;
    if (listening) {
      speechSessionRef.current?.stop();
      setListening(false);
    } else if (!transcribing && latestInputRef.current.trim()) {
      voiceAutoSendRef.current = false;
      dispatchMessageText(latestInputRef.current);
    }
  };

  // connectionDetail & recoveringConnection states hoisted above rowCallbacksRef
  const isVoiceMode = listening || transcribing;
  const hasDraftToSend = input.trim().length > 0 || attachments.length > 0;

  return (
    <div
      className="chat-view relative flex h-full min-h-0 flex-col bg-transparent"
      onDragOver={(e) => {
        if (e.dataTransfer?.types?.includes('Files')) {
          e.preventDefault();
          if (!isDraggingOver) setIsDraggingOver(true);
        }
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDraggingOver(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDraggingOver(false);
        const dropped = Array.from(e.dataTransfer?.files || []);
        if (dropped.length > 0) {
          void appendFiles(dropped);
        }
      }}
    >
      {isDraggingOver && (
        <div className="pointer-events-none absolute inset-3 z-40 flex flex-col items-center justify-center rounded-3xl border-2 border-dashed border-[#1B6EF3]/60 bg-white/90 backdrop-blur-md dark:bg-zinc-900/90">
          <FolderOpen weight="duotone" className="h-9 w-9 text-[#1B6EF3]" />
          <p className="mt-2 text-sm font-semibold text-[var(--relay-text)]">松手添加</p>
        </div>
      )}

      <header className="chat-floating-header" aria-label="对话顶部">
        <div className="mx-auto w-full max-w-[740px]">
          <MuseAvatarHeader
            agentProfile={agentProfile}
            isVoiceActive={isVoiceMode}
            onOpenDrawer={onOpenDrawer}
            onTapAvatar={() => (isVoiceMode ? handleCancelVoice() : void handleStartVoice())}
            rightSlot={
              <button
                type="button"
                onClick={onOpenSettings}
                aria-label="设置"
                className="flex h-10 w-10 items-center justify-center rounded-full border border-black/[0.07] bg-white text-zinc-600 shadow-xs transition-colors hover:bg-zinc-50 dark:border-white/10 dark:bg-zinc-900 dark:text-zinc-300"
              >
                <NavSettingsIcon className="h-[19px] w-[19px]" />
              </button>
            }
          />
        </div>
      </header>
      <OfflineIndicator/>

      {/* Editorial Message Stream */}
      <div
        ref={scrollContainerRef}
        onScroll={handleStreamScroll}
        className="chat-message-stream min-h-0 flex-1 overflow-y-auto px-4 pb-4 sm:px-6"
        aria-label="对话消息"
      >
        <MessageActions messages={messages} sessionId={safeSession.id} agentName={agentProfile.name} onQuote={quote => { setPendingQuote(quote); textareaRef.current?.focus(); }} onFeedback={onMessageFeedback} onShowToast={onShowToast}>
        <div className="mx-auto max-w-[740px] space-y-6 pb-3">
          {isLoadingHistory && messages.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-28 text-center text-[var(--relay-text-faint)]">
              <Loader2 className="h-5 w-5 animate-spin text-[#1B6EF3]" />
            </div>
          ) : messages.length === 0 ? (
            <motion.div
              initial={{ opacity: 0, y: 12 }}
              animate={{ opacity: 1, y: 0 }}
              transition={{ duration: 0.28, ease: [0.22, 1, 0.36, 1] }}
              className="flex flex-col items-center justify-center py-24 sm:py-32 text-center"
            >
              <h2 className="text-lg font-semibold tracking-tight text-[var(--relay-text)]">
                {agentProfile.name}
              </h2>
              <p className="mt-2 text-sm text-[var(--relay-text-faint)]">想聊点什么？</p>
            </motion.div>
          ) : (
            messages.map((msg) => {
              const activeRemoteSessionId =
                safeSession.remoteSessionId ||
                (safeSession.source === 'remote' ? safeSession.id : undefined);
              const isFreshMessage = !initialMsgIdsRef.current.has(msg.id);
              return (
                <ChatMessageRow
                  key={msg.id}
                  msg={msg}
                  serverUrl={config.serverUrl}
                  activeRemoteSessionId={activeRemoteSessionId}
                  revealFromStart={isFreshMessage}
                  isStreamingSession={isStreaming}
                  recoveringConnection={recoveringConnection}
                  callbacksRef={rowCallbacksRef}
                />
              );
            })
          )}
          <div ref={bottomRef} />
        </div>
        </MessageActions>
      </div>

      {/* Muse Floating Bottom Composer Dock */}
      {connectionDetail && <CenteredDialog title="连接详情" onClose={()=>setConnectionDetail('')}><p className="relay-connection-detail">{connectionDetail}</p><button type="button" className="relay-text-action" onClick={()=>{setConnectionDetail('');onOpenSettings();}}>连接设置</button></CenteredDialog>}
      <div ref={composerDockRef} className="chat-composer-dock shrink-0 px-4 pt-2 pb-2 sm:px-6">
        <div className="relative mx-auto max-w-[740px]">
          {/* Floating Jump-to-Bottom Button when user scrolled up */}
          <AnimatePresence>
            {showScrollDown && !trayOpen && (
              <motion.button
                type="button"
                initial={{ opacity: 0, y: 8, scale: 0.9 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 8, scale: 0.9 }}
                transition={{ duration: 0.16 }}
                onClick={() => scrollToBottom('smooth')}
                aria-label="回到底部"
                className="muse-pill absolute -top-12 right-1 z-20 flex h-9 w-9 items-center justify-center rounded-full text-zinc-700 hover:text-zinc-950 active:scale-95 dark:text-zinc-200"
              >
                <ArrowDown weight="bold" className="h-4 w-4" />
              </motion.button>
            )}
          </AnimatePresence>

          {pendingQuote && <div className="relay-composer-quote"><div><strong>引用 {pendingQuote.author}</strong><span>{pendingQuote.content}</span></div><button type="button" aria-label="取消引用" onClick={()=>setPendingQuote(null)}><X/></button></div>}
          {/* Live Streaming Voice Transcript Preview */}
          <AnimatePresence>
            {isVoiceMode && (
              <motion.div
                initial={{ opacity: 0, y: 8, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 6, scale: 0.98 }}
                transition={{ duration: 0.18, ease: [0.22, 1, 0.36, 1] }}
                className="relay-voice-preview mb-2.5"
                aria-live="polite"
              >
                <div className="flex items-center gap-2 text-[12px] font-medium text-[var(--relay-text-muted)]">
                  {transcribing ? (
                    <>
                      <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-[#0E8AA6] dark:text-[#38BDF8]" />
                      <span>正在转文字…</span>
                    </>
                  ) : (
                    <>
                      <span className="relay-voice-live-dot" aria-hidden="true" />
                      <span>
                        {input.trim() ? '实时识别中，说完点停止' : '正在录音，说完后点停止按钮转文字'}
                      </span>
                    </>
                  )}
                </div>
                {input.trim() && (
                  <div
                    ref={voicePreviewRef}
                    className="mt-1.5 max-h-36 overflow-y-auto text-[15px] leading-relaxed whitespace-pre-wrap break-words text-[var(--relay-text)]"
                  >
                    <span>{input}</span>
                    {listening && <span className="relay-voice-live-caret" aria-hidden="true" />}
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>

          {/* Slash Command Picker */}
          {matchingCommands.length > 0 && !isVoiceMode && (
            <div className="mac-card absolute bottom-full left-0 right-0 mb-2 overflow-hidden rounded-2xl">
              <div className="divide-y divide-black/[0.06] dark:divide-white/10">
                {matchingCommands.map((item) => (
                  <button
                    key={item.cmd}
                    type="button"
                    onClick={() => setInput(`${item.cmd} `)}
                    className="flex min-h-[44px] w-full items-center justify-between gap-3 px-4 py-2 text-left text-xs hover:bg-zinc-50 dark:hover:bg-zinc-800/60"
                  >
                    <span className="font-mono-tabular font-semibold text-[#1B6EF3] dark:text-blue-400">
                      {item.cmd}
                    </span>
                    <span className="truncate text-[var(--relay-text-muted)]">{item.hint}</span>
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Pending Attachments Strip */}
          {(attachments.length > 0 || processingFiles) && (
            <div className="mb-2 flex flex-wrap items-center gap-2">
              {attachments.map((att, idx) => {
                const meta = getFileTypeMeta(att.name, att.mimeType);
                return (
                  <div
                    key={`${att.name}-${idx}`}
                    className="mini-tile inline-flex items-center gap-2 rounded-2xl p-1.5 pr-2.5 text-xs text-[var(--relay-text)]"
                  >
                    {att.mimeType.startsWith('image/') && att.dataUrl ? (
                      <img
                        src={att.dataUrl}
                        alt={att.name}
                        className="h-9 w-9 rounded-xl object-cover shrink-0"
                      />
                    ) : (
                      <div
                        className={`flex h-9 w-9 flex-col items-center justify-center rounded-xl bg-zinc-100 dark:bg-zinc-800 shrink-0 ${meta.accentClass}`}
                      >
                        <AttachmentCategoryIcon category={meta.category} className="h-3.5 w-3.5" />
                        <span className="mt-0.5 text-[8px] font-bold tracking-wider leading-none">
                          {meta.badge}
                        </span>
                      </div>
                    )}
                    <div className="min-w-0">
                      <div className="max-w-[140px] truncate font-medium">{att.name}</div>
                      <div className="font-mono-tabular text-[11px] text-[var(--relay-text-faint)]">
                        {att.size}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setAttachments((prev) => prev.filter((_, i) => i !== idx))}
                      aria-label="移除附件"
                      className="ml-0.5 flex h-6 w-6 items-center justify-center rounded-lg text-zinc-400 hover:bg-zinc-100 hover:text-zinc-700 dark:hover:bg-zinc-800 dark:hover:text-zinc-200"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                );
              })}
              {processingFiles && (
                <div className="mini-tile inline-flex items-center gap-1.5 rounded-2xl px-3 py-2 text-xs text-[var(--relay-text-muted)]">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>正在处理附件…</span>
                </div>
              )}
            </div>
          )}

          {/* Active Card Mode Chip */}
          {pendingCardTrigger && (
            <div className="mb-2 flex items-center gap-2">
              <div className="mini-tile inline-flex items-center gap-2 rounded-full px-3 py-1 text-[11px] font-medium text-[var(--relay-text)]">
                <ComposerCardsIcon className="h-3.5 w-3.5" />
                <span>{pendingCardTrigger.label}</span>
                <button
                  type="button"
                  onClick={() => setPendingCardTrigger(null)}
                  aria-label="取消"
                  className="ml-0.5 rounded-full p-0.5 text-[var(--relay-text-muted)] hover:bg-black/[0.06] hover:text-[var(--relay-text)] dark:hover:bg-white/10"
                >
                  <X className="h-3 w-3" />
                </button>
              </div>
            </div>
          )}

          {/* Expandable '+' Action Tray */}
          <AnimatePresence>
            {trayOpen && !isVoiceMode && (
              <motion.div
                initial={{ opacity: 0, y: 10, scale: 0.98 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                exit={{ opacity: 0, y: 8, scale: 0.98 }}
                transition={{ duration: 0.16, ease: [0.22, 1, 0.36, 1] }}
                className="mac-card mb-2.5 overflow-hidden rounded-[26px] p-3.5"
              >
                {/* Primary 4-Icon Quick Row with Colored Duotone Icons */}
                <div className="grid grid-cols-4 gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      setTrayOpen(false);
                      imageInputRef.current?.click();
                    }}
                    className="flex min-h-[66px] flex-col items-center justify-center gap-1.5 rounded-2xl bg-emerald-50/70 px-2 py-2.5 text-zinc-700 transition-colors hover:bg-emerald-50 active:scale-95 dark:bg-emerald-500/10 dark:text-zinc-200"
                  >
                    <ComposerImageIcon className="h-[22px] w-[22px]" />
                    <span className="text-[11px] font-medium">图片</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      setTrayOpen(false);
                      fileInputRef.current?.click();
                    }}
                    className="flex min-h-[66px] flex-col items-center justify-center gap-1.5 rounded-2xl bg-amber-50/70 px-2 py-2.5 text-zinc-700 transition-colors hover:bg-amber-50 active:scale-95 dark:bg-amber-500/10 dark:text-zinc-200"
                  >
                    <ComposerFileIcon className="h-[22px] w-[22px]" />
                    <span className="text-[11px] font-medium">文件</span>
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      setTraySubPanel((prev) => (prev === 'cards' ? 'none' : 'cards'))
                    }
                    className={`flex min-h-[66px] flex-col items-center justify-center gap-1.5 rounded-2xl px-2 py-2.5 transition-colors active:scale-95 ${
                      traySubPanel === 'cards'
                        ? 'bg-violet-100/90 text-violet-950 ring-1 ring-violet-300 dark:bg-violet-500/25 dark:text-white dark:ring-violet-500/40'
                        : 'bg-violet-50/70 text-zinc-700 hover:bg-violet-50 dark:bg-violet-500/10 dark:text-zinc-200'
                    }`}
                  >
                    <ComposerCardsIcon className="h-[22px] w-[22px]" />
                    <span className="text-[11px] font-medium">卡片</span>
                  </button>

                  <button
                    type="button"
                    onClick={() =>
                      setTraySubPanel((prev) => (prev === 'device' ? 'none' : 'device'))
                    }
                    className={`flex min-h-[66px] flex-col items-center justify-center gap-1.5 rounded-2xl px-2 py-2.5 transition-colors active:scale-95 ${
                      traySubPanel === 'device'
                        ? 'bg-blue-100/90 text-blue-950 ring-1 ring-blue-300 dark:bg-blue-500/25 dark:text-white dark:ring-blue-500/40'
                        : 'bg-blue-50/70 text-zinc-700 hover:bg-blue-50 dark:bg-blue-500/10 dark:text-zinc-200'
                    }`}
                  >
                    <ComposerDeviceIcon className="h-[22px] w-[22px]" />
                    <span className="text-[11px] font-medium">手机</span>
                  </button>
                </div>

                {/* Compact Quality Toggle */}
                {traySubPanel === 'none' && (
                  <button
                    type="button"
                    onClick={() => setCompressImages((v) => !v)}
                    className="mt-2.5 flex w-full items-center justify-between rounded-xl border border-black/[0.06] bg-zinc-50/80 px-3 py-2 text-[11px] text-[var(--relay-text-muted)] transition-colors hover:bg-zinc-100 dark:border-white/10 dark:bg-zinc-800/50 dark:hover:bg-zinc-800"
                  >
                    <span className="font-mono-tabular">
                      {compressImages ? '压缩 ≤1600px' : '原图 · ≤100MB'}
                    </span>
                    <span className="font-medium text-[#1B6EF3] dark:text-blue-400">
                      {compressImages ? '切原图' : '原图'}
                    </span>
                  </button>
                )}

                {/* Sub-panel: 5 Interactive Cards */}
                {traySubPanel === 'cards' && (
                  <div className="mt-3 border-t border-black/[0.06] pt-3 dark:border-white/10">
                    <div className="mb-2 flex items-center justify-end gap-1.5">
                      {onPreviewFiveCards && (
                        <button
                          type="button"
                          onClick={() => {
                            setTrayOpen(false);
                            setTraySubPanel('none');
                            onPreviewFiveCards();
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-black/[0.08] bg-white px-2.5 py-1 text-[11px] font-medium text-[var(--relay-text)] hover:bg-zinc-50 dark:border-white/10 dark:bg-zinc-800"
                        >
                          <Sparkle weight="regular" className="h-3.5 w-3.5 text-zinc-700 dark:text-zinc-200" />
                          <span>预览</span>
                        </button>
                      )}
                      {config.mode !== 'sandbox' && (
                        <button
                          type="button"
                          onClick={handleTeachCardProtocol}
                          className="inline-flex items-center gap-1 rounded-lg bg-zinc-950 px-2.5 py-1 text-[11px] font-medium text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-950"
                        >
                          <PaperPlaneTilt weight="regular" className="h-3.5 w-3.5" />
                          <span>协议</span>
                        </button>
                      )}
                    </div>
                    <div className="grid grid-cols-5 gap-1.5">
                      {INTERACTIVE_CARD_TRIGGERS.map((trigger) => {
                        const iconNode =
                          trigger.key === 'map' ? (
                            <MapPinArea weight="regular" className="h-4 w-4 text-zinc-800 dark:text-zinc-100" />
                          ) : trigger.key === 'briefing' ? (
                            <FileText weight="regular" className="h-4 w-4 text-zinc-800 dark:text-zinc-100" />
                          ) : trigger.key === 'reminder' ? (
                            <CalendarBlank weight="regular" className="h-4 w-4 text-zinc-800 dark:text-zinc-100" />
                          ) : trigger.key === 'file' ? (
                            <Paperclip className="h-4 w-4 text-zinc-800 dark:text-zinc-100" />
                          ) : (
                            <TerminalWindow weight="regular" className="h-4 w-4 text-zinc-800 dark:text-zinc-100" />
                          );
                        return (
                          <button
                            key={trigger.key}
                            type="button"
                            onClick={() => handleSelectCardTrigger(trigger)}
                            className="mini-tile flex min-h-[54px] flex-col items-center justify-center gap-1 rounded-2xl p-2 text-center transition-transform active:scale-95"
                          >
                            {iconNode}
                            <span className="text-[11px] font-medium text-[var(--relay-text)]">
                              {trigger.label}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {/* Sub-panel: Phone Context */}
                {traySubPanel === 'device' && (
                  <div className="mt-3 border-t border-black/[0.06] pt-3 dark:border-white/10">
                    {onOpenDeviceHub && (
                      <div className="mb-2 flex justify-end">
                        <button
                          type="button"
                          onClick={() => {
                            setTrayOpen(false);
                            setTraySubPanel('none');
                            onOpenDeviceHub();
                          }}
                          className="text-[11px] font-medium text-zinc-700 hover:underline dark:text-zinc-300"
                        >
                          权限 →
                        </button>
                      </div>
                    )}
                    <div className="grid grid-cols-4 gap-1.5 sm:grid-cols-7">
                      {(
                        [
                          ['files', '文件夹', <FolderOpen weight="regular" className="h-4 w-4 text-zinc-800 dark:text-zinc-100" />],
                          ['clipboard', '剪贴板', <ClipboardText weight="regular" className="h-4 w-4 text-zinc-800 dark:text-zinc-100" />],
                          ['calendar', '日程', <CalendarBlank weight="regular" className="h-4 w-4 text-zinc-800 dark:text-zinc-100" />],
                          ['notifications', '通知', <FeedReminderIcon className="h-4 w-4" />],
                          ['sms', '短信', <MessageSquareText className="h-4 w-4 text-zinc-800 dark:text-zinc-100" />],
                          ['location', '位置', <MapPinArea weight="regular" className="h-4 w-4 text-zinc-800 dark:text-zinc-100" />],
                          ['time', '状态', <Clock weight="regular" className="h-4 w-4 text-zinc-800 dark:text-zinc-100" />],
                        ] as [DeviceCapabilityKey, string, React.ReactNode][]
                      ).map(([cap, label, iconNode]) => {
                        const busy = capturingCap === cap;
                        return (
                          <button
                            key={cap}
                            type="button"
                            disabled={Boolean(capturingCap)}
                            onClick={() => void handleInjectDeviceContext(cap)}
                            className="flex min-h-[52px] flex-col items-center justify-center gap-1 rounded-2xl border border-black/[0.07] bg-zinc-50 px-2 py-2 text-[11px] font-medium text-[var(--relay-text)] transition-colors hover:bg-zinc-100 disabled:opacity-50 dark:border-white/10 dark:bg-zinc-800/70 dark:hover:bg-zinc-800"
                          >
                            {busy ? (
                              <Loader2 className="h-4 w-4 animate-spin text-[#1B6EF3]" />
                            ) : (
                              iconNode
                            )}
                            <span className="whitespace-nowrap">{label}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>

          {/* Hidden File Inputs */}
          <input
            ref={imageInputRef}
            type="file"
            multiple
            accept="image/*"
            className="hidden"
            onChange={handleAttachFile}
          />
          <input
            ref={fileInputRef}
            type="file"
            multiple
            className="hidden"
            onChange={handleAttachFile}
          />

          {/* Floating Muse Capsule Composer: Normal Message Mode vs Voice Recording Bar */}
          {isVoiceMode ? (
            <div className="chat-composer-glass flex min-h-[58px] items-center gap-2 rounded-full px-3 py-2">
              {/* Trash / Cancel Recording */}
              <button
                type="button"
                onClick={handleCancelVoice}
                aria-label="取消语音输入"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full text-zinc-500 transition-colors hover:bg-zinc-100 hover:text-zinc-900 active:scale-95 dark:text-zinc-400 dark:hover:bg-zinc-800 dark:hover:text-zinc-100"
              >
                <Trash weight="duotone" className="h-[18px] w-[18px]" />
              </button>

              {/* Elapsed Recording Timer */}
              <span className="font-mono-tabular w-9 shrink-0 text-[13px] font-medium text-zinc-500 dark:text-zinc-400">
                {formattedVoiceTime}
              </span>

              {/* Live Animated Waveform Bars + Trailing Dots */}
              <div className="flex min-w-0 flex-1 items-center justify-center gap-[3px] overflow-hidden px-1">
                {[10, 14, 18, 22, 16, 24, 20, 14, 18, 12, 15, 10].map((h, idx) => (
                  <span
                    key={`bar-${idx}`}
                    style={{
                      height: `${h}px`,
                      animationDelay: `${idx * 75}ms`,
                    }}
                    className={`w-[2.5px] shrink-0 rounded-full bg-zinc-800 dark:bg-zinc-200 ${
                      listening ? 'voice-wave-bar' : 'opacity-40'
                    }`}
                  />
                ))}
                {Array.from({ length: 8 }).map((_, idx) => (
                  <span
                    key={`dot-${idx}`}
                    className="h-[2.5px] w-[2.5px] shrink-0 rounded-full bg-zinc-400/80 dark:bg-zinc-500"
                  />
                ))}
              </div>

              {listening ? (
                <button
                  type="button"
                  onClick={handleStopVoice}
                  aria-label="停止录音并转文字"
                  className="flex h-9 shrink-0 items-center gap-1.5 rounded-full bg-zinc-900 px-3 text-[12px] font-medium text-white transition-all hover:bg-zinc-800 active:scale-95 dark:bg-zinc-100 dark:text-zinc-950 dark:hover:bg-zinc-200"
                >
                  <Stop weight="fill" className="h-3 w-3" />
                  <span>停止</span>
                </button>
              ) : (
                <Loader2 className="h-4 w-4 shrink-0 animate-spin text-zinc-500 dark:text-zinc-400" />
              )}

              {/* Cyan-Blue Up-Arrow Voice Send Button */}
              <button
                type="button"
                onClick={handleConfirmSendVoice}
                disabled={transcribing}
                aria-label="完成并发送语音"
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-[#CFEBF4] text-[#0B5A70] transition-all hover:bg-[#BBE3F0] active:scale-95 disabled:opacity-50 dark:bg-[#173B4B] dark:text-[#7CD6EC] dark:hover:bg-[#1F4C60]"
              >
                <ArrowUp weight="bold" className="h-[18px] w-[18px]" />
              </button>
            </div>
          ) : (
            <form
              onSubmit={handleSubmit}
              className="chat-composer-glass flex items-end gap-1.5 rounded-[30px] px-2.5 py-2.5 transition-shadow focus-within:border-black/[0.15] dark:focus-within:border-white/20"
            >
              {/* Left '+' Expandable Drawer Button */}
              <button
                type="button"
                onClick={() => {
                  setTrayOpen((prev) => {
                    if (prev) setTraySubPanel('none');
                    return !prev;
                  });
                }}
                aria-label={trayOpen ? '收起' : '展开'}
                className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-full border transition-all active:scale-95 ${
                  trayOpen
                    ? 'border-zinc-900 bg-zinc-900 text-white rotate-45 dark:border-zinc-100 dark:bg-zinc-100 dark:text-zinc-950'
                    : 'border-black/[0.08] bg-white text-zinc-700 hover:bg-zinc-50 dark:border-white/12 dark:bg-zinc-800 dark:text-zinc-200 dark:hover:bg-zinc-700'
                }`}
              >
                <Plus weight="bold" className="h-[18px] w-[18px]" />
              </button>

              {/* Center Message Textarea */}
              <textarea
                ref={textareaRef}
                rows={1}
                value={input}
                onChange={(e) => setInput(e.target.value)}
                onKeyDown={handleKeyDown}
                onPaste={handlePaste}
                placeholder="和 Relay 说点什么…"
                aria-label="输入消息"
                className={`max-h-40 min-h-[46px] flex-1 resize-none bg-transparent px-1.5 py-2.5 text-[15px] leading-6 text-[var(--relay-text)] placeholder:text-zinc-400 focus:outline-none dark:placeholder:text-zinc-500 ${
                  !input ? 'h-[46px] overflow-hidden whitespace-nowrap' : ''
                }`}
              />

              {/* Right Morphing Button: Stop (streaming) / Up-Arrow (has text or files) / Mic (empty default) */}
              {isStreaming ? (
                <button
                  type="button"
                  onClick={onStopStreaming}
                  disabled={isStopping}
                  aria-label={isStopping ? '正在停止' : '停止'}
                  title={isStopping ? '正在请求停止云端 Agent' : '停止'}
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-zinc-950 text-white transition-transform active:scale-95 hover:bg-zinc-800 disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950"
                >
                  {isStopping ? <Loader2 className="h-4 w-4 animate-spin" /> : <Stop weight="fill" className="h-4 w-4" />}
                </button>
              ) : hasDraftToSend ? (
                <button
                  type="submit"
                  disabled={processingFiles}
                  aria-label="发送"
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full bg-zinc-950 text-white transition-all active:scale-95 hover:bg-[#1B6EF3] disabled:opacity-45 dark:bg-[#1B6EF3] dark:hover:bg-blue-500"
                >
                  <ArrowUp weight="bold" className="h-[18px] w-[18px]" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={() => void handleStartVoice()}
                  aria-label="语音输入"
                  className="flex h-10 w-10 shrink-0 items-center justify-center rounded-full border border-black/[0.08] bg-sky-50/70 transition-all hover:bg-sky-100/80 active:scale-95 dark:border-white/12 dark:bg-sky-500/15 dark:hover:bg-sky-500/25"
                >
                  <ComposerMicIcon className="h-[19px] w-[19px]" />
                </button>
              )}
            </form>
          )}
        </div>
      </div>

      {/* Attachment lightbox stays above the navigation. */}
      {typeof document !== 'undefined' &&
        createPortal(
          <>
            <AnimatePresence>
              {lightboxImage && (
                <motion.div
                  initial={{ opacity: 0 }}
                  animate={{ opacity: 1 }}
                  exit={{ opacity: 0 }}
                  className="fixed inset-0 z-[100] flex items-center justify-center bg-black/85 p-4 backdrop-blur-xs"
                  onClick={() => setLightboxImage(null)}
                >
                  <div
                    className="absolute top-4 right-4 flex items-center gap-2"
                    onClick={(e) => e.stopPropagation()}
                  >
                    <button
                      type="button"
                      onClick={() => void handleSaveLightboxImage()}
                      disabled={savingLightbox}
                      className="inline-flex h-10 items-center gap-1.5 rounded-full bg-white/15 px-4 text-xs font-medium text-white backdrop-blur-md transition-colors hover:bg-white/25 disabled:opacity-50"
                    >
                      {savingLightbox ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Download className="h-4 w-4" />
                      )}
                      <span>保存图片</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => setLightboxImage(null)}
                      aria-label="关闭大图"
                      className="flex h-10 w-10 items-center justify-center rounded-full bg-white/15 text-white hover:bg-white/25"
                    >
                      <X className="h-5 w-5" />
                    </button>
                  </div>
                  <motion.img
                    initial={{ scale: 0.94, opacity: 0 }}
                    animate={{ scale: 1, opacity: 1 }}
                    exit={{ scale: 0.94, opacity: 0 }}
                    src={lightboxImage.src}
                    alt={lightboxImage.name}
                    className="max-h-[86vh] max-w-[94vw] rounded-2xl object-contain"
                    onClick={(e) => e.stopPropagation()}
                  />
                </motion.div>
              )}
            </AnimatePresence>
          </>,
          document.body
        )}
    </div>
  );
};
